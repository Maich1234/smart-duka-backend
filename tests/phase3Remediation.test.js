import { afterEach, mock, test } from 'node:test';
import assert from 'node:assert/strict';
import mongoose from 'mongoose';
import User from '../src/models/User.js';
import Notification from '../src/models/Notification.js';
import CreditTransaction from '../src/models/CreditTransaction.js';
import Message from '../src/models/Message.js';
import Conversation from '../src/models/Conversation.js';
import DevicePushToken from '../src/models/DevicePushToken.js';
import Subscription from '../src/models/Subscription.js';
import Shop from '../src/models/Shop.js';
import NotificationSettings from '../src/models/NotificationSettings.js';
import RefreshToken from '../src/models/RefreshToken.js';
import AuditLog from '../src/models/AuditLog.js';
import { purgeScheduledDeletions } from '../src/controllers/auth/deleteAccount.js';
import {
  buildDefaultEventPreference,
  evaluateEventPolicy,
  resolveNotificationSettings,
} from '../src/services/notificationPolicy.js';
import {
  NotificationSettingsError,
  getPersonalNotificationPreferences,
  updateOwnerNotificationSettings,
  updatePersonalNotificationPreferences,
  validateNotificationSettings,
} from '../src/services/notificationSettingsService.js';
import {
  planDailySummaryDates,
  isSummaryLogCompleted,
} from '../src/services/dailySummaryScheduler.js';
import {
  MAX_PUSH_DELIVERY_ATTEMPTS,
  shouldRetryNotificationDelivery,
} from '../src/services/notificationDeliveryService.js';
import { businessDatesFor, dayWindowFor } from '../src/utils/timezones.js';
import { buildSystemPush } from '../src/utils/push.js';

afterEach(() => mock.restoreAll());

const shop = { _id: 'shop-1', name: 'Shop', country: 'KE', shiftManagementEnabled: false };
const members = [
  { _id: 'owner-1', name: 'Owner', role: 'owner', isActive: true, permissions: [] },
  { _id: 'staff-view', name: 'Clerk', role: 'staff', isActive: true, permissions: ['view_products'] },
  { _id: 'staff-plain', name: 'Cashier', role: 'staff', isActive: true, permissions: ['record_sale'] },
];

test('AUD-01: dailySummary.enabled is the single source of truth for the daily_summary event', () => {
  // Default shop: summaries are opt-in, never derived from shift management.
  assert.equal(buildDefaultEventPreference('daily_summary', shop).enabled, false);
  assert.equal(buildDefaultEventPreference('daily_summary', { ...shop, shiftManagementEnabled: true }).enabled, false);

  // Enabling the summary card enables the resolved event even if a legacy
  // event copy says disabled.
  const enabled = resolveNotificationSettings(shop, {
    dailySummary: { enabled: true, time: '20:00', timezone: 'Africa/Nairobi' },
    events: { daily_summary: { enabled: false, channels: { inApp: true, push: true }, recipients: { includeOwners: true, userIds: [] } } },
  });
  assert.equal(enabled.dailySummary.enabled, true);
  assert.equal(enabled.events.daily_summary.enabled, true);

  const policy = evaluateEventPolicy({ shop, settings: enabled }, 'daily_summary', {}, new Date('2026-12-26T17:00:00Z'));
  assert.equal(policy.skip, false);
  assert.equal(policy.inAppVisible, true);
  assert.equal(policy.pushAllowed, true);

  const disabled = resolveNotificationSettings(shop, { dailySummary: { enabled: false }, events: { daily_summary: { enabled: true } } });
  assert.equal(disabled.dailySummary.enabled, false);
  assert.equal(disabled.events.daily_summary.enabled, false);
  assert.deepEqual(evaluateEventPolicy({ shop, settings: disabled }, 'daily_summary', {}), { skip: true, reason: 'disabled' });

  // Saving with the card on keeps the event copy aligned.
  const validated = validateNotificationSettings({
    shop,
    stored: null,
    input: { dailySummary: { enabled: true, time: '20:00' }, events: { daily_summary: { enabled: false } } },
    members,
  });
  assert.equal(validated.merged.events.daily_summary.enabled, true);
  assert.equal(validated.effective.events.daily_summary.enabled, true);

  // Saving with card off disables even a previously enabled event copy.
  const off = validateNotificationSettings({
    shop,
    stored: null,
    input: { dailySummary: { enabled: false }, events: { daily_summary: { enabled: true } } },
    members,
  });
  assert.equal(off.merged.events.daily_summary.enabled, false);
});

test('AUD-02: FCM payload never contains business title/body, only generic preview + opaque ids', () => {
  const sensitiveTitle = 'M-Pesa payment received';
  const sensitiveBody = 'KES 12,500 received from Jane Wanjiku. Receipt QWE123XYZ.';
  const message = buildSystemPush('owner-1', {
    title: sensitiveTitle,
    body: sensitiveBody,
    data: { type: 'payment_received', transactionId: 'tx1' },
    notificationId: 'notif-1',
  });
  assert.deepEqual(message, {
    notification: { title: 'Duqana', body: 'You have a new notification.' },
    data: { recipientId: 'owner-1', notificationId: 'notif-1' },
  });
  const serialized = JSON.stringify(message);
  for (const secret of ['12,500', 'Jane', 'QWE123XYZ', 'M-Pesa', 'payment_received']) {
    assert.equal(serialized.includes(secret), false, `FCM payload leaked ${secret}`);
  }

  // Legacy data-only call shape remains generic too.
  const legacy = buildSystemPush('owner-1', { type: 'daily_summary', amount: 5000 });
  assert.equal(legacy.notification.title, 'Duqana');
  assert.equal(legacy.notification.body, 'Open Duqana to view your notifications.');
  assert.deepEqual(legacy.data, { recipientId: 'owner-1' });
});

test('AUD-03: business dates resolve shop-locally across the UTC midnight boundary', () => {
  // 00:30 EAT on 27 Dec = 21:30 UTC on 26 Dec.
  const now = new Date('2026-12-26T21:30:00.000Z');
  assert.deepEqual(businessDatesFor(now, 'Africa/Nairobi'), {
    today: '2026-12-27', yesterday: '2026-12-26', timeZone: 'Africa/Nairobi',
  });
  assert.deepEqual(businessDatesFor(now, 'UTC'), {
    today: '2026-12-26', yesterday: '2026-12-25', timeZone: 'UTC',
  });

  const todayWindow = dayWindowFor('2026-12-27', 'Africa/Nairobi');
  assert.equal(todayWindow.start.toISOString(), '2026-12-26T21:00:00.000Z');
  assert.equal(todayWindow.end.toISOString(), '2026-12-27T21:00:00.000Z');
  // The instant 00:30 EAT falls inside local today's window.
  assert.ok(now >= todayWindow.start && now < todayWindow.end);
});

test('AUD-04: scheduler plans due local dates, retries failed business dates, never duplicates sent dates', () => {
  const tz = 'Africa/Nairobi';
  // 21:30 EAT = 18:30 UTC; scheduled 21:30.
  const atDue = new Date('2026-12-26T18:30:00.000Z');
  const beforeDue = new Date('2026-12-26T17:00:00.000Z'); // 20:00 EAT
  const enabledAt = new Date('2026-12-20T10:00:00.000Z'); // 13:00 EAT on 20th

  const dueNow = planDailySummaryDates({
    now: atDue, timeZone: tz, scheduledTime: '21:30', enabledAt, completedDates: new Set(['2026-12-20', '2026-12-21', '2026-12-22', '2026-12-23', '2026-12-24']),
  });
  assert.equal(dueNow.latestDue, '2026-12-26');
  // 25th failed (no completed log) and must be retried before today's 26th.
  assert.deepEqual(dueNow.dates, ['2026-12-25', '2026-12-26']);

  const afterRetry = planDailySummaryDates({
    now: new Date('2026-12-27T18:30:00.000Z'), timeZone: tz, scheduledTime: '21:30', enabledAt,
    completedDates: new Set(['2026-12-20', '2026-12-21', '2026-12-22', '2026-12-23', '2026-12-24', '2026-12-25', '2026-12-26']),
  });
  assert.deepEqual(afterRetry.dates, ['2026-12-27']);

  // Before today's scheduled time only the previous complete day is due.
  const before = planDailySummaryDates({
    now: beforeDue, timeZone: tz, scheduledTime: '21:30', enabledAt,
    completedDates: new Set(['2026-12-20', '2026-12-21', '2026-12-22', '2026-12-23', '2026-12-24', '2026-12-25']),
  });
  assert.equal(before.latestDue, '2026-12-25');
  assert.deepEqual(before.dates, []);

  // Late configured time (23:00) on 26th at 21:30 local: 26th is not due yet,
  // yesterday 25th is the latest due date (and is not mislabelled as 26th).
  const late = planDailySummaryDates({
    now: atDue, timeZone: tz, scheduledTime: '23:00', enabledAt,
    completedDates: new Set(['2026-12-20', '2026-12-21', '2026-12-22', '2026-12-23', '2026-12-24']),
  });
  assert.equal(late.latestDue, '2026-12-25');
  assert.deepEqual(late.dates, ['2026-12-25']);

  // Newly enabled shop does not backfill dates before enabledAt.
  const fresh = planDailySummaryDates({
    now: atDue, timeZone: tz, scheduledTime: '21:30',
    enabledAt: new Date('2026-12-26T10:00:00.000Z'),
    completedDates: new Set(),
  });
  assert.deepEqual(fresh.dates, ['2026-12-26']);

  // Existing config without enabledAt gets only the latest due date.
  const legacy = planDailySummaryDates({
    now: atDue, timeZone: tz, scheduledTime: '21:30', enabledAt: null, completedDates: new Set(),
  });
  assert.deepEqual(legacy.dates, ['2026-12-26']);

  // Log status semantics.
  assert.equal(isSummaryLogCompleted(null), false);
  assert.equal(isSummaryLogCompleted({ status: 'sent' }), true);
  assert.equal(isSummaryLogCompleted({}), true, 'legacy log without status counts as sent');
  assert.equal(isSummaryLogCompleted({ status: 'pending' }), false);
  assert.equal(isSummaryLogCompleted({ status: 'failed' }), false);
});

test('AUD-06/07: delivery retry policy defers quiet hours, respects mutes, caps attempts', () => {
  const quietSettings = {
    quietHours: { enabled: true, start: '22:00', end: '07:00', timezone: 'Africa/Nairobi' },
  };
  const insideQuiet = new Date('2026-12-26T20:00:00.000Z'); // 23:00 EAT
  const afterQuiet = new Date('2026-12-27T04:30:00.000Z'); // 07:30 EAT
  const quietNotification = {
    type: 'depletion_alert', deliveryStatus: 'skipped', deliveryError: 'quiet_hours', deliveryAttempts: 0,
  };

  assert.deepEqual(
    shouldRetryNotificationDelivery({ notification: quietNotification, settings: quietSettings, now: insideQuiet, user: {} }),
    { retry: false, reason: 'quiet_hours' },
  );
  assert.deepEqual(
    shouldRetryNotificationDelivery({ notification: quietNotification, settings: quietSettings, now: afterQuiet, user: {} }),
    { retry: true, reason: 'quiet_hours_ended' },
  );
  // Deliberate skips are never retried.
  assert.equal(shouldRetryNotificationDelivery({
    notification: { ...quietNotification, deliveryError: 'personal_mute' }, settings: quietSettings, now: afterQuiet, user: {},
  }).retry, false);
  assert.equal(shouldRetryNotificationDelivery({
    notification: { ...quietNotification, deliveryError: 'push_disabled' }, settings: quietSettings, now: afterQuiet, user: {},
  }).retry, false);

  // Personal mute suppresses retry except for mandatory events.
  const failed = { type: 'depletion_alert', deliveryStatus: 'failed', deliveryError: 'fcm_rejected', deliveryAttempts: 1 };
  assert.equal(shouldRetryNotificationDelivery({
    notification: failed, settings: quietSettings, now: afterQuiet,
    user: { notificationPreferences: { mutedEventKeys: ['depletion_alert'] } },
  }).retry, false);
  assert.equal(shouldRetryNotificationDelivery({
    notification: { ...failed, type: 'security_alert' }, settings: quietSettings, now: afterQuiet,
    user: { notificationPreferences: { mutedEventKeys: ['security_alert'] } },
  }).retry, true);

  // Attempt cap.
  assert.equal(shouldRetryNotificationDelivery({
    notification: { ...failed, deliveryAttempts: MAX_PUSH_DELIVERY_ATTEMPTS }, settings: quietSettings, now: afterQuiet, user: {},
  }).retry, false);
  assert.equal(shouldRetryNotificationDelivery({
    notification: { ...failed, deliveryStatus: 'no_tokens', deliveryAttempts: 1 }, settings: quietSettings, now: afterQuiet, user: {},
  }).retry, true);
  assert.equal(shouldRetryNotificationDelivery({
    notification: { ...failed, deliveryStatus: 'sent' }, settings: quietSettings, now: afterQuiet, user: {},
  }).retry, false);
});

test('AUD-11: staff personal preferences only expose authorized optional events and reject owner-only keys', async () => {
  const owner = { _id: 'owner-1', role: 'owner', shop: 'shop-1', permissions: [] };
  const staffView = { _id: 'staff-view', role: 'staff', shop: 'shop-1', permissions: ['view_products'] };
  const staffPlain = { _id: 'staff-plain', role: 'staff', shop: 'shop-1', permissions: ['record_sale'] };

  const ownerKeys = getPersonalNotificationPreferences(owner).catalogue.events.map((e) => e.key);
  assert.ok(ownerKeys.includes('daily_summary'));
  assert.ok(ownerKeys.includes('payment_received'));

  const viewKeys = getPersonalNotificationPreferences(staffView).catalogue.events.map((e) => e.key);
  assert.ok(viewKeys.includes('negative_stock_alert'));
  assert.ok(viewKeys.includes('depletion_alert'));
  assert.equal(viewKeys.includes('daily_summary'), false);
  assert.equal(viewKeys.includes('payment_received'), false);
  assert.equal(viewKeys.includes('credit_overdue'), false);
  assert.equal(viewKeys.includes('purchase_recorded'), false);

  const plainKeys = getPersonalNotificationPreferences(staffPlain).catalogue.events.map((e) => e.key);
  assert.equal(plainKeys.includes('negative_stock_alert'), false);

  const updateQuery = mock.method(User, 'updateOne', async () => ({ modifiedCount: 1 }));

  await assert.rejects(
    () => updatePersonalNotificationPreferences({ user: staffView, input: { mutedEventKeys: ['daily_summary'] } }),
    (err) => err instanceof NotificationSettingsError && err.code === 'PERSONAL_EVENT_NOT_AUTHORIZED' && err.status === 400,
  );
  await assert.rejects(
    () => updatePersonalNotificationPreferences({ user: staffPlain, input: { mutedEventKeys: ['negative_stock_alert'] } }),
    (err) => err.code === 'PERSONAL_EVENT_NOT_AUTHORIZED',
  );
  assert.equal(updateQuery.mock.callCount(), 0);

  const saved = await updatePersonalNotificationPreferences({ user: staffView, input: { mutedEventKeys: ['depletion_alert'] } });
  assert.deepEqual(saved, { mutedEventKeys: ['depletion_alert'] });
  assert.equal(updateQuery.mock.callCount(), 1);
});

test('AUD-01/AUD-09: owner settings save aligns daily_summary, records enabledAt and retries concurrent upsert race', async () => {
  mock.method(Shop, 'findById', () => ({ select: () => ({ lean: async () => ({ ...shop }) }) }));
  mock.method(NotificationSettings, 'findOne', () => ({ lean: async () => null }));
  mock.method(User, 'find', () => ({ select: () => ({ lean: async () => members }) }));
  mock.method(AuditLog, 'create', async () => ({}));
  let upsertCalls = 0;
  mock.method(NotificationSettings, 'findOneAndUpdate', (_filter, update) => ({
    lean: async () => {
      upsertCalls += 1;
      if (upsertCalls === 1) throw Object.assign(new Error('E11000 duplicate key'), { code: 11000 });
      return { _id: 'ns-1', shop: 'shop-1', ...update.$set };
    },
  }));

  const result = await updateOwnerNotificationSettings({
    shopId: 'shop-1',
    shop,
    input: {
      dailySummary: { enabled: true, time: '20:00' },
      // Simulates a stale client payload where the event copy is still false.
      events: { daily_summary: { enabled: false } },
    },
    actor: { _id: 'owner-1' },
    req: {},
  });

  assert.equal(upsertCalls, 2, 'concurrent first-save duplicate-key race is retried as an update');
  assert.equal(result.settings.dailySummary.enabled, true);
  assert.equal(result.settings.events.daily_summary.enabled, true);
  assert.ok(result.settings.dailySummary.enabledAt, 'enabledAt recorded when summaries are turned on');
});

test('AUD-08: owner account purge removes shop NotificationSettings inside the purge transaction', async () => {
  const shopId = 'shop-1';
  const owner = { _id: 'owner-1', role: 'owner', shop: shopId, deletionScheduledAt: new Date(0) };
  mock.method(mongoose, 'startSession', async () => ({
    withTransaction: async (fn) => fn(),
    endSession() {},
  }));
  mock.method(User, 'find', (query) => {
    if (query?.deletionScheduledAt) return [owner];
    const chain = {
      select: () => chain,
      session: async () => [],
    };
    return chain;
  });
  mock.method(User, 'findOne', () => ({ session: async () => owner }));
  const sessionReturning = (tracker) => () => ({ session: async () => { tracker.called += 1; } });
  const userDelete = { called: 0 };
  mock.method(User, 'deleteMany', sessionReturning(userDelete));
  const credit = { called: 0 };
  mock.method(CreditTransaction, 'updateMany', sessionReturning(credit));
  const messages = { called: 0 };
  mock.method(Message, 'deleteMany', sessionReturning(messages));
  const conversations = { called: 0 };
  mock.method(Conversation, 'deleteMany', sessionReturning(conversations));
  const tokens = { called: 0 };
  mock.method(DevicePushToken, 'deleteMany', sessionReturning(tokens));
  const subscriptions = { called: 0 };
  mock.method(Subscription, 'deleteOne', sessionReturning(subscriptions));
  const shops = { called: 0 };
  mock.method(Shop, 'deleteOne', sessionReturning(shops));
  const notificationSettings = { called: 0, filter: null };
  mock.method(NotificationSettings, 'deleteMany', (filter) => ({
    session: async () => { notificationSettings.called += 1; notificationSettings.filter = filter; },
  }));

  mock.method(AuditLog, 'create', async () => ({}));
  const originalTransaction = RefreshToken.db.transaction;
  RefreshToken.db.transaction = async () => ({ acknowledged: true });
  let result;
  try {
    result = await purgeScheduledDeletions(new Date('2026-12-26T00:00:00Z'));
  } finally {
    RefreshToken.db.transaction = originalTransaction;
  }

  assert.equal(result.ownersPurged, 1);
  assert.equal(notificationSettings.called, 1);
  assert.deepEqual(notificationSettings.filter, { shop: shopId });
  assert.equal(userDelete.called, 1);
  assert.equal(shops.called, 1);
});

test('database indexes cover category/type inbox filtering and delivery retry scans', () => {
  const indexes = Notification.schema.indexes().map(([spec]) => spec);
  assert.ok(indexes.some((spec) => spec.user === 1 && spec.shop === 1 && spec.type === 1 && spec.createdAt === -1));
  assert.ok(indexes.some((spec) => spec.deliveryStatus === 1 && spec.deliveryAttempts === 1));
});
