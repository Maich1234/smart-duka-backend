import { afterEach, mock, test } from 'node:test';
import assert from 'node:assert/strict';
import mongoose from 'mongoose';
import Notification from '../src/models/Notification.js';
import NotificationSettings from '../src/models/NotificationSettings.js';
import Shop from '../src/models/Shop.js';
import User from '../src/models/User.js';
import DevicePushToken from '../src/models/DevicePushToken.js';
import Product from '../src/models/Product.js';
import { NOTIFICATION_EVENTS } from '../src/constants/notificationCatalogue.js';
import { selectRecipientUsers } from '../src/services/notificationPolicy.js';
import {
  notifyLowStockThresholdForShop,
  runInventoryAlertSweep,
  selectLowStockItems,
} from '../src/services/inventoryAlertService.js';
import { clearNotificationSettingsCache } from '../src/services/notificationContext.js';

afterEach(() => {
  mock.restoreAll();
  clearNotificationSettingsCache();
});

const TODAY = '2026-12-26';

const logId = (shop, type, key) => `${shop}|${type}|${key}`;

const makeHarness = ({ shops, analytics = {}, overviews = {}, contexts = {}, logs = new Map(), failLowStock = null } = {}) => {
  const notifications = [];
  const recordedLogs = [];
  let lowStockFailure = failLowStock;
  const deps = {
    loadDepletionAnalytics: async (shopId) => analytics[shopId] ?? { items: [] },
    loadContext: async (shopId) => contexts[shopId] ?? { settings: { rules: { lowStockThreshold: null }, events: { low_stock_alert: { enabled: false } } } },
    loadOverview: async (shopId) => overviews[shopId] ?? { items: [] },
    findLog: async (query) => logs.get(logId(query.shop, query.type, query.key)) ?? null,
    recordLog: async ({ shop, type, key }) => {
      recordedLogs.push({ shop, type, key });
      logs.set(logId(shop, type, key), { shop, type, key });
      return true;
    },
    notify: async (args) => {
      notifications.push(args);
      if (args.eventKey === 'low_stock_alert' && lowStockFailure) {
        lowStockFailure = false;
        return { failed: true };
      }
      return { recipients: 2 };
    },
  };
  return { deps, notifications, recordedLogs, logs, setFailLowStock: (v) => { lowStockFailure = v; } };
};

const lowStockContext = (threshold = 5, enabled = true) => ({
  settings: {
    rules: { lowStockThreshold: threshold },
    events: { low_stock_alert: { enabled } },
  },
});

const lowStockOverview = () => ({
  items: [
    { name: 'Soap', tracked: true, productType: 'standard', status: 'low', quantity: 3 },
    { name: 'Combo', tracked: true, productType: 'bundle', status: 'low', quantity: 1 },
    { name: 'Service', tracked: false, productType: 'service', status: 'not_tracked', quantity: 0 },
    { name: 'Healthy', tracked: true, productType: 'standard', status: 'healthy', quantity: 20 },
  ],
});
const healthyOverview = () => ({
  items: [{ name: 'Soap', tracked: true, productType: 'standard', status: 'healthy', quantity: 20 }],
});

test('H-02.1 low stock with no critical depletion still triggers a low-stock alert', async () => {
  const shops = [{ _id: 'shop-1' }];
  const h = makeHarness({
    shops,
    analytics: { 'shop-1': { items: [{ name: 'Slow Mover', quantity: 3, daysUntilStockout: null }] } },
    contexts: { 'shop-1': lowStockContext(5) },
    overviews: { 'shop-1': lowStockOverview() },
  });
  const result = await runInventoryAlertSweep({ shops, todayStr: TODAY, deps: h.deps });

  assert.equal(h.notifications.length, 1);
  assert.equal(h.notifications[0].eventKey, 'low_stock_alert');
  assert.equal(h.notifications[0].shopId, 'shop-1');
  assert.match(h.notifications[0].title, /1 product at or below 5 units/);
  assert.match(h.notifications[0].body, /Soap \(3\)/);
  assert.equal(h.notifications[0].dedupeKey.startsWith('low_stock_alert:'), true);
  assert.deepEqual(h.recordedLogs, [{ shop: 'shop-1', type: 'low_stock_alert', key: TODAY }]);
  assert.deepEqual(result.lowStockNotified, [{ shop: 'shop-1', count: 1 }]);
  assert.equal(result.notified.length, 0);
});

test('H-02.2 critical depletion and low stock simultaneously emit both independent alert types', async () => {
  const shops = [{ _id: 'shop-1' }];
  const h = makeHarness({
    shops,
    analytics: { 'shop-1': { items: [{ name: 'Fast Mover', quantity: 1, daysUntilStockout: 1 }] } },
    contexts: { 'shop-1': lowStockContext(5) },
    overviews: { 'shop-1': lowStockOverview() },
  });
  const result = await runInventoryAlertSweep({ shops, todayStr: TODAY, deps: h.deps });

  assert.deepEqual(h.notifications.map((n) => n.eventKey), ['depletion_alert', 'low_stock_alert']);
  assert.notEqual(h.notifications[0].dedupeKey, h.notifications[1].dedupeKey);
  assert.deepEqual(h.recordedLogs.map((l) => l.type), ['depletion_alert', 'low_stock_alert']);
  assert.equal(result.notified.length, 1);
  assert.equal(result.lowStockNotified.length, 1);
});

test('H-02.3 an existing depletion log does not suppress a new low-stock condition', async () => {
  const shops = [{ _id: 'shop-1' }];
  const logs = new Map([[logId('shop-1', 'depletion_alert', TODAY), { shop: 'shop-1', type: 'depletion_alert', key: TODAY }]]);
  const h = makeHarness({
    shops,
    analytics: { 'shop-1': { items: [{ name: 'Fast Mover', quantity: 1, daysUntilStockout: 1 }] } },
    contexts: { 'shop-1': lowStockContext(5) },
    overviews: { 'shop-1': lowStockOverview() },
    logs,
  });
  const result = await runInventoryAlertSweep({ shops, todayStr: TODAY, deps: h.deps });

  assert.deepEqual(h.notifications.map((n) => n.eventKey), ['low_stock_alert']);
  assert.deepEqual(h.recordedLogs, [{ shop: 'shop-1', type: 'low_stock_alert', key: TODAY }]);
  assert.equal(result.lowStockNotified.length, 1);
});

test('H-02.4 failed low-stock notification stays retryable and records no success log', async () => {
  const shops = [{ _id: 'shop-1' }];
  const h = makeHarness({
    shops,
    contexts: { 'shop-1': lowStockContext(5) },
    overviews: { 'shop-1': lowStockOverview() },
  });
  h.setFailLowStock(true);
  const first = await runInventoryAlertSweep({ shops, todayStr: TODAY, deps: h.deps });
  assert.deepEqual(first.failed, ['shop-1']);
  assert.equal(first.lowStockNotified.length, 0);
  assert.equal(h.recordedLogs.length, 0);
  assert.equal(h.logs.size, 0);
  const firstDedupeKey = h.notifications[0].dedupeKey;

  const second = await runInventoryAlertSweep({ shops, todayStr: TODAY, deps: h.deps });
  assert.deepEqual(second.failed, []);
  assert.deepEqual(second.lowStockNotified, [{ shop: 'shop-1', count: 1 }]);
  assert.equal(h.notifications.length, 2);
  assert.equal(h.notifications[1].dedupeKey, firstDedupeKey, 'retry keeps the same logical dedupe key');
  assert.deepEqual(h.recordedLogs, [{ shop: 'shop-1', type: 'low_stock_alert', key: TODAY }]);
});

test('H-02.5 successful low-stock notification is idempotent on repeated cron runs, but re-arms on a new day', async () => {
  const shops = [{ _id: 'shop-1' }];
  const h = makeHarness({
    shops,
    contexts: { 'shop-1': lowStockContext(5) },
    overviews: { 'shop-1': lowStockOverview() },
  });
  const first = await runInventoryAlertSweep({ shops, todayStr: TODAY, deps: h.deps });
  assert.equal(first.lowStockNotified.length, 1);
  assert.equal(h.notifications.length, 1);

  const second = await runInventoryAlertSweep({ shops, todayStr: TODAY, deps: h.deps });
  assert.equal(second.lowStockNotified.length, 0);
  assert.equal(h.notifications.length, 1, 'same shop/type/day is not notified twice');
  assert.equal(h.recordedLogs.length, 1);

  await runInventoryAlertSweep({ shops, todayStr: '2026-12-27', deps: h.deps });
  assert.equal(h.notifications.length, 2, 'the next business date is a new dedupe key');
  assert.equal(h.recordedLogs.length, 2);
});

test('H-02.6 multiple shops remain isolated and only eligible recipients are selected', async () => {
  const shops = [{ _id: 'shop-1' }, { _id: 'shop-2' }, { _id: 'shop-3' }];
  const h = makeHarness({
    shops,
    contexts: {
      'shop-1': lowStockContext(5),
      'shop-2': lowStockContext(5, false),
      'shop-3': lowStockContext(5),
    },
    overviews: {
      'shop-1': lowStockOverview(),
      'shop-2': lowStockOverview(),
      'shop-3': lowStockOverview(),
    },
  });
  const result = await runInventoryAlertSweep({ shops, todayStr: TODAY, deps: h.deps });

  assert.deepEqual(h.notifications.map((n) => n.shopId), ['shop-1', 'shop-3']);
  assert.deepEqual(h.recordedLogs.map((l) => l.shop), ['shop-1', 'shop-3']);
  assert.deepEqual(result.lowStockNotified.map((r) => r.shop), ['shop-1', 'shop-3']);

  // Same targeting rules as other inventory alerts: active owners plus selected
  // active staff holding view_products, strictly within the member list passed
  // for that shop (cross-shop users are not present and would be ignored).
  const def = NOTIFICATION_EVENTS.low_stock_alert;
  const members = [
    { _id: 'owner-1', role: 'owner', isActive: true, permissions: [] },
    { _id: 'owner-off', role: 'owner', isActive: false, permissions: [] },
    { _id: 'staff-view', role: 'staff', isActive: true, permissions: ['view_products'] },
    { _id: 'staff-plain', role: 'staff', isActive: true, permissions: ['record_sale'] },
    { _id: 'staff-off', role: 'staff', isActive: false, permissions: ['view_products'] },
  ];
  const config = {
    enabled: true,
    recipients: { includeOwners: true, userIds: ['staff-view', 'staff-plain', 'staff-off', 'other-shop-user'] },
  };
  assert.deepEqual(
    selectRecipientUsers(members, def, config).map((u) => u._id),
    ['owner-1', 'staff-view'],
  );
});

test('H-02.7 threshold alerts disabled or unset never notify, while depletion still works', async () => {
  const shops = [{ _id: 'shop-1' }];
  const h = makeHarness({
    shops,
    analytics: { 'shop-1': { items: [{ name: 'Fast', quantity: 1, daysUntilStockout: 1 }] } },
    contexts: { 'shop-1': lowStockContext(5, false) },
    overviews: { 'shop-1': lowStockOverview() },
  });
  const result = await runInventoryAlertSweep({ shops, todayStr: TODAY, deps: h.deps });
  assert.deepEqual(h.notifications.map((n) => n.eventKey), ['depletion_alert']);
  assert.equal(result.lowStockNotified.length, 0);
  assert.equal(h.recordedLogs.some((l) => l.type === 'low_stock_alert'), false);

  const h2 = makeHarness({
    shops,
    contexts: { 'shop-1': lowStockContext(null, true) },
    overviews: { 'shop-1': lowStockOverview() },
  });
  const result2 = await runInventoryAlertSweep({ shops, todayStr: TODAY, deps: h2.deps });
  assert.equal(h2.notifications.length, 0);
  assert.equal(h2.recordedLogs.length, 0);
  assert.equal(result2.lowStockNotified.length, 0);
});

test('H-02.8 replenished stock produces no alert or stale log, and re-arms if stock drops later', async () => {
  const shops = [{ _id: 'shop-1' }];
  const h = makeHarness({
    shops,
    contexts: { 'shop-1': lowStockContext(5) },
    overviews: { 'shop-1': lowStockOverview() },
  });
  await runInventoryAlertSweep({ shops, todayStr: TODAY, deps: h.deps });
  assert.equal(h.notifications.length, 1);

  // Stock replenished before a later run on a fresh date: nothing to send.
  const hFresh = makeHarness({
    shops,
    contexts: { 'shop-1': lowStockContext(5) },
    overviews: { 'shop-1': healthyOverview() },
  });
  const freshResult = await runInventoryAlertSweep({ shops, todayStr: '2026-12-27', deps: hFresh.deps });
  assert.equal(hFresh.notifications.length, 0);
  assert.equal(hFresh.recordedLogs.length, 0);
  assert.equal(freshResult.lowStockNotified.length, 0);

  // Once stock drops at/below the threshold again, the next date alerts again.
  const hDrop = makeHarness({
    shops,
    contexts: { 'shop-1': lowStockContext(5) },
    overviews: { 'shop-1': lowStockOverview() },
  });
  const dropResult = await runInventoryAlertSweep({ shops, todayStr: '2026-12-28', deps: hDrop.deps });
  assert.equal(dropResult.lowStockNotified.length, 1);
});

test('H-02 selection helper uses the exact existing tracked/non-bundle/threshold rules and sorts by quantity', () => {
  const items = selectLowStockItems({
    items: [
      { name: 'Zero', tracked: true, productType: 'standard', status: 'out_of_stock', quantity: 0 },
      { name: 'Lowest', tracked: true, productType: 'standard', status: 'negative', quantity: -2 },
      { name: 'Bundle', tracked: true, productType: 'bundle', status: 'low', quantity: 1 },
      { name: 'Service', tracked: false, productType: 'service', status: 'not_tracked', quantity: 0 },
      { name: 'Healthy', tracked: true, productType: 'standard', status: 'healthy', quantity: 20 },
    ],
  }, 5);
  assert.deepEqual(items.map((i) => i.name), ['Lowest', 'Zero']);
});

test('H-02 integration: low-stock alert persists inbox rows for eligible recipients independent of push delivery', async () => {
  const previousReadyState = mongoose.connection._readyState;
  const previousFirebase = {
    project: process.env.FIREBASE_PROJECT_ID,
    email: process.env.FIREBASE_CLIENT_EMAIL,
    key: process.env.FIREBASE_PRIVATE_KEY,
  };
  delete process.env.FIREBASE_PROJECT_ID;
  delete process.env.FIREBASE_CLIENT_EMAIL;
  delete process.env.FIREBASE_PRIVATE_KEY;
  mongoose.connection._readyState = 1;
  clearNotificationSettingsCache();

  const created = [];
  const deliveryUpdates = [];
  const shop = { _id: 'shop-1', name: 'Shop', country: 'KE' };
  const storedSettings = {
    shop: 'shop-1',
    events: {
      low_stock_alert: {
        enabled: true,
        channels: { inApp: true, push: true },
        recipients: { includeOwners: true, userIds: ['staff-view', 'staff-plain', 'staff-off'] },
      },
    },
    rules: { lowStockThreshold: 5 },
  };
  const chain = (result) => {
    const q = { select: () => q, lean: async () => result };
    return q;
  };

  mock.method(Shop, 'findById', () => chain(shop));
  mock.method(NotificationSettings, 'findOne', () => chain(storedSettings));
  mock.method(User, 'find', () => chain([
    { _id: 'owner-1', name: 'Owner', role: 'owner', shop: 'shop-1', isActive: true, permissions: [] },
    { _id: 'staff-view', name: 'Viewer', role: 'staff', shop: 'shop-1', isActive: true, permissions: ['view_products'] },
    { _id: 'staff-plain', name: 'Cashier', role: 'staff', shop: 'shop-1', isActive: true, permissions: ['record_sale'] },
    { _id: 'staff-off', name: 'Inactive', role: 'staff', shop: 'shop-1', isActive: false, permissions: ['view_products'] },
  ]));
  mock.method(Product, 'find', () => chain([
    {
      _id: 'p1', name: 'Soap', shop: 'shop-1', productType: 'standard', trackInventory: true,
      quantity: 3, lowStockAlert: 5, costPrice: 10, sellingPrice: 20,
    },
  ]));
  mock.method(Notification, 'exists', async () => null);
  mock.method(Notification, 'create', async (doc) => {
    created.push(doc);
    return { _id: `notif-${created.length}`, ...doc };
  });
  mock.method(Notification, 'updateOne', async (filter, update) => {
    deliveryUpdates.push({ filter, update });
    return { modifiedCount: 1 };
  });
  mock.method(DevicePushToken, 'find', () => chain([]));

  const recordedLogs = [];
  let result;
  try {
    result = await notifyLowStockThresholdForShop({ _id: 'shop-1' }, TODAY, {
      findLog: async () => null,
      recordLog: async (entry) => { recordedLogs.push(entry); return true; },
    });
  } finally {
    mongoose.connection._readyState = previousReadyState;
    clearNotificationSettingsCache();
    if (previousFirebase.project !== undefined) process.env.FIREBASE_PROJECT_ID = previousFirebase.project;
    if (previousFirebase.email !== undefined) process.env.FIREBASE_CLIENT_EMAIL = previousFirebase.email;
    if (previousFirebase.key !== undefined) process.env.FIREBASE_PRIVATE_KEY = previousFirebase.key;
  }

  assert.equal(result.notified, true);
  assert.equal(created.length, 2, 'owner + eligible staff get inbox rows; plain/inactive staff excluded');
  assert.deepEqual(created.map((n) => String(n.user)).sort(), ['owner-1', 'staff-view']);
  for (const doc of created) {
    assert.equal(String(doc.shop), 'shop-1');
    assert.equal(doc.type, 'low_stock_alert');
    assert.equal(doc.category, 'inventory');
    assert.equal(doc.inAppVisible, true);
    assert.match(doc.title, /1 product at or below 5 units/);
    assert.match(doc.body, /Soap \(3\)/);
  }
  // Push delivery was attempted after persistence; Firebase is not configured
  // in this unit test so delivery status was recorded without losing inbox rows.
  assert.equal(deliveryUpdates.length, 2);
  assert.equal(deliveryUpdates[0].update.$set.deliveryStatus, 'not_configured');
  assert.deepEqual(recordedLogs, [{ shop: 'shop-1', type: 'low_stock_alert', key: TODAY }]);
});
