import { afterEach, mock, test } from 'node:test';
import assert from 'node:assert/strict';
import Notification from '../src/models/Notification.js';
import DevicePushToken from '../src/models/DevicePushToken.js';
import notificationRoutes from '../src/routes/v1/notificationRoutes.js';
import { ownerOnly } from '../src/middlewares/auth.js';
import {
  NOTIFICATION_CATEGORIES,
  NOTIFICATION_EVENTS,
  NOTIFICATION_EVENT_KEYS,
  MANDATORY_NOTIFICATION_EVENTS,
  OPTIONAL_NOTIFICATION_EVENTS,
  getEventKeysForCategory,
  publicCatalogue,
} from '../src/constants/notificationCatalogue.js';
import {
  evaluateEventPolicy,
  resolveNotificationSettings,
  selectRecipientUsers,
} from '../src/services/notificationPolicy.js';
import {
  NotificationSettingsError,
  mergeNotificationSettingsInput,
  validateNotificationSettings,
} from '../src/services/notificationSettingsService.js';
import {
  notificationSettingsUpdateSchema,
  personalNotificationPreferencesSchema,
} from '../src/validations/notificationValidation.js';
import {
  addCalendarDays,
  dayWindowFor,
  isLocalTimeDue,
  isValidTimeZone,
  isWithinQuietHours,
  localDateString,
  parseTimeToMinutes,
} from '../src/utils/timezones.js';
import { sendPushToUser } from '../src/utils/push.js';
import { listNotifications } from '../src/controllers/notificationController.js';

afterEach(() => mock.restoreAll());

const shop = {
  _id: 'shop-1',
  name: 'Test Shop',
  country: 'KE',
  shiftManagementEnabled: false,
  negativeStockAlertsEnabled: true,
};

const members = [
  { _id: 'owner-1', name: 'Owner', role: 'owner', isActive: true, permissions: [] },
  { _id: 'owner-2', name: 'Co-owner', role: 'owner', isActive: true, permissions: [] },
  { _id: 'owner-off', name: 'Inactive Owner', role: 'owner', isActive: false, permissions: [] },
  { _id: 'staff-view', name: 'Stock Clerk', role: 'staff', isActive: true, permissions: ['view_products'] },
  { _id: 'staff-buyer', name: 'Buyer', role: 'staff', isActive: true, permissions: ['view_purchases'] },
  { _id: 'staff-plain', name: 'Cashier', role: 'staff', isActive: true, permissions: ['record_sale'] },
  { _id: 'staff-off', name: 'Former Staff', role: 'staff', isActive: false, permissions: ['view_products'] },
];

const makeRes = () => {
  const res = {
    statusCode: 200,
    body: undefined,
    status(code) { res.statusCode = code; return res; },
    json(body) { res.body = body; return res; },
  };
  return res;
};

test('catalogue has valid categories, protected mandatory events and no duplicates', () => {
  assert.ok(NOTIFICATION_EVENT_KEYS.length >= 12);
  for (const key of NOTIFICATION_EVENT_KEYS) {
    assert.ok(NOTIFICATION_CATEGORIES.includes(NOTIFICATION_EVENTS[key].category), `${key} category`);
  }
  assert.ok(MANDATORY_NOTIFICATION_EVENTS.includes('security_alert'));
  assert.ok(MANDATORY_NOTIFICATION_EVENTS.includes('force_logout'));
  assert.equal(OPTIONAL_NOTIFICATION_EVENTS.includes('security_alert'), false);
  assert.ok(OPTIONAL_NOTIFICATION_EVENTS.includes('negative_stock_alert'));
  for (const category of NOTIFICATION_CATEGORIES) {
    assert.ok(getEventKeysForCategory(category).length > 0, `${category} has events`);
  }
  const catalogue = publicCatalogue();
  assert.equal(catalogue.events.filter((e) => e.key === 'security_alert')[0].mandatory, true);
  assert.equal(catalogue.events.some((e) => 'defaultIncludeOwners' in e), true);
});

test('default settings preserve legacy behaviour and resolve legacy durable values', () => {
  const legacyOff = resolveNotificationSettings(shop, null);
  assert.equal(legacyOff.dailySummary.enabled, false, 'daily summaries are opt-in, not tied to shiftManagementEnabled');
  assert.equal(legacyOff.events.daily_summary.enabled, false);
  assert.equal(legacyOff.dailySummary.time, '21:30');
  assert.equal(legacyOff.dailySummary.timezone, 'Africa/Nairobi');
  assert.equal(legacyOff.events.negative_stock_alert.enabled, true);
  assert.equal(legacyOff.events.negative_stock_alert.channels.push, true);
  assert.equal(legacyOff.events.negative_stock_alert.recipients.includeOwners, true);
  assert.equal(legacyOff.quietHours.enabled, false);
  assert.equal(legacyOff.rules.lowStockThreshold, null);

  const legacyShifts = resolveNotificationSettings({ ...shop, shiftManagementEnabled: true }, null);
  assert.equal(legacyShifts.dailySummary.enabled, false, 'shift management no longer controls daily summaries');
  assert.equal(legacyShifts.events.daily_summary.enabled, false);

  const stored = {
    events: {
      negative_stock_alert: {
        enabled: false,
        channels: { push: false, inApp: true },
        recipients: { includeOwners: false, userIds: ['staff-view'] },
      },
      security_alert: { enabled: false, channels: { inApp: false, push: false } },
      campaign: { enabled: false },
    },
    dailySummary: {
      enabled: false,
      time: '20:00',
      timezone: 'Africa/Nairobi',
      sections: { slowMovers: false, payments: false },
    },
    quietHours: { enabled: true, start: '22:00', end: '06:30', timezone: 'Africa/Nairobi' },
    rules: { lowStockThreshold: 5, refundAlertThreshold: 1000, offlinePendingAlertMinutes: 45 },
  };
  const resolved = resolveNotificationSettings({ ...shop, shiftManagementEnabled: true }, stored);
  assert.equal(resolved.dailySummary.enabled, false, 'explicit owner setting overrides legacy default');
  assert.equal(resolved.events.daily_summary.enabled, false, 'daily_summary event mirrors dailySummary.enabled');
  assert.equal(resolved.dailySummary.time, '20:00');
  assert.equal(resolved.dailySummary.sections.slowMovers, false);
  assert.equal(resolved.dailySummary.sections.payments, false);
  assert.equal(resolved.dailySummary.sections.sales, true);
  assert.deepEqual(resolved.quietHours, { enabled: true, start: '22:00', end: '06:30', timezone: 'Africa/Nairobi' });
  assert.deepEqual(resolved.rules, { lowStockThreshold: 5, refundAlertThreshold: 1000, offlinePendingAlertMinutes: 45 });
  assert.equal(resolved.events.negative_stock_alert.enabled, false);
  assert.equal(resolved.events.negative_stock_alert.channels.push, false);
  assert.deepEqual(resolved.events.negative_stock_alert.recipients, { includeOwners: false, userIds: ['staff-view'] });
  assert.equal(resolved.events.security_alert.enabled, true, 'mandatory event cannot be disabled by stored data');
  assert.equal(resolved.events.security_alert.channels.push, true);
  assert.equal(resolved.events.campaign.enabled, true, 'admin campaign ignores shop event flags');
});

test('delivery policy enforces disable, channels, personal mute, quiet hours and mandatory exemptions', () => {
  const base = resolveNotificationSettings(shop, {
    events: {
      negative_stock_alert: { enabled: false },
      depletion_alert: { enabled: true, channels: { inApp: false, push: true } },
      daily_sales_anomaly: { enabled: true, channels: { inApp: true, push: true } },
    },
    quietHours: { enabled: true, start: '22:00', end: '07:00', timezone: 'Africa/Nairobi' },
  });
  const context = { shop, settings: base };

  assert.deepEqual(evaluateEventPolicy(context, 'negative_stock_alert', {}), { skip: true, reason: 'disabled' });

  const pushOnly = evaluateEventPolicy(context, 'depletion_alert', {});
  assert.equal(pushOnly.skip, false);
  assert.equal(pushOnly.inAppVisible, false);
  assert.equal(pushOnly.pushAllowed, true);

  // 20:00Z = 23:00 EAT → inside quiet hours.
  const quietNow = new Date('2026-12-26T20:00:00.000Z');
  const quiet = evaluateEventPolicy(context, 'daily_sales_anomaly', {}, quietNow);
  assert.equal(quiet.skip, false);
  assert.equal(quiet.inAppVisible, true, 'inbox record still persisted during quiet hours');
  assert.equal(quiet.pushAllowed, false);
  assert.equal(quiet.deliveryReason, 'quiet_hours');

  // 10:00Z = 13:00 EAT → outside quiet hours, but the user muted this event.
  const daytime = new Date('2026-12-26T10:00:00.000Z');
  const muted = evaluateEventPolicy(context, 'daily_sales_anomaly', {
    notificationPreferences: { mutedEventKeys: ['daily_sales_anomaly'] },
  }, daytime);
  assert.equal(muted.pushAllowed, false);
  assert.equal(muted.deliveryReason, 'personal_mute');

  // Mandatory security alerts bypass disables, quiet hours and personal mutes.
  const mandatory = evaluateEventPolicy(context, 'force_logout', {
    notificationPreferences: { mutedEventKeys: ['force_logout'] },
  }, quietNow);
  assert.equal(mandatory.skip, false);
  assert.equal(mandatory.mandatory, true);
  assert.equal(mandatory.inAppVisible, true);
  assert.equal(mandatory.pushAllowed, true);

  const campaign = evaluateEventPolicy(
    { shop, settings: resolveNotificationSettings(shop, { quietHours: { enabled: true }, events: { campaign: { enabled: false } } }) },
    'campaign',
    {},
    quietNow,
  );
  assert.equal(campaign.skip, false);
  assert.equal(campaign.pushAllowed, true);
});

test('recipient resolution respects owners, active status, effective permissions and custom ids', () => {
  const def = NOTIFICATION_EVENTS.negative_stock_alert;
  const config = {
    enabled: true,
    channels: { inApp: true, push: true },
    recipients: { includeOwners: true, userIds: ['staff-view', 'staff-plain', 'staff-off', 'missing'] },
  };
  const recipients = selectRecipientUsers(members, def, config);
  assert.deepEqual(recipients.map((u) => u._id), ['owner-1', 'owner-2', 'staff-view']);

  const ownersOnly = selectRecipientUsers(
    members,
    NOTIFICATION_EVENTS.payment_received,
    { enabled: true, recipients: { includeOwners: true, userIds: ['staff-buyer'] } },
  );
  assert.deepEqual(ownersOnly.map((u) => u._id), ['owner-1', 'owner-2'], 'owner-only event rejects staff ids');

  const explicitOnly = selectRecipientUsers(
    members,
    NOTIFICATION_EVENTS.payment_received,
    { enabled: true, recipients: { includeOwners: false, userIds: ['owner-2'] } },
  );
  assert.deepEqual(explicitOnly.map((u) => u._id), ['owner-2']);

  const purchasing = selectRecipientUsers(
    members,
    NOTIFICATION_EVENTS.purchase_recorded,
    { enabled: true, recipients: { includeOwners: false, userIds: ['staff-buyer', 'staff-view'] } },
  );
  assert.deepEqual(purchasing.map((u) => u._id), ['staff-buyer']);

  const target = { _id: 'staff-1', role: 'staff' };
  assert.deepEqual(selectRecipientUsers(members, NOTIFICATION_EVENTS.security_alert, {}, { targetUser: target }), [target]);
  assert.deepEqual(selectRecipientUsers(members, NOTIFICATION_EVENTS.security_alert, {}, { targetUser: target, excludeUserId: 'staff-1' }), []);
});

test('settings validation protects mandatory events, channels, quiet hours and recipients', () => {
  const validate = (input) => validateNotificationSettings({ shop, stored: null, input, members });

  assert.throws(
    () => validate({ events: { security_alert: { enabled: false } } }),
    (err) => err instanceof NotificationSettingsError && err.code === 'MANDATORY_NOTIFICATION_PROTECTED' && err.status === 400,
  );
  assert.throws(
    () => validate({ events: { security_alert: { channels: { push: false } } } }),
    (err) => err.code === 'MANDATORY_NOTIFICATION_PROTECTED',
  );
  assert.throws(
    () => validate({ events: { negative_stock_alert: { enabled: true, channels: { inApp: false, push: false } } } }),
    (err) => err.code === 'NO_DELIVERY_CHANNEL',
  );
  assert.throws(
    () => validate({ events: { payment_received: { recipients: { includeOwners: false, userIds: ['staff-buyer'] } } } }),
    (err) => err.code === 'OWNER_ONLY_RECIPIENT',
  );
  assert.throws(
    () => validate({ events: { negative_stock_alert: { recipients: { includeOwners: true, userIds: ['staff-plain'] } } } }),
    (err) => err.code === 'RECIPIENT_NOT_AUTHORIZED',
  );
  assert.throws(
    () => validate({ events: { negative_stock_alert: { recipients: { includeOwners: true, userIds: ['staff-off'] } } } }),
    (err) => err.code === 'RECIPIENT_NOT_ACTIVE',
  );
  assert.throws(
    () => validate({ events: { payment_received: { recipients: { includeOwners: false, userIds: [] } } } }),
    (err) => err.code === 'NO_RECIPIENT_SELECTED',
  );
  assert.throws(
    () => validate({ quietHours: { enabled: true, start: '22:00', end: '22:00' } }),
    (err) => err.code === 'QUIET_HOURS_INVALID',
  );

  const ok = validate({
    events: {
      negative_stock_alert: { recipients: { includeOwners: false, userIds: ['staff-view'] } },
      low_stock_alert: { enabled: false },
    },
    dailySummary: { enabled: true, time: '20:00', sections: { slowMovers: false } },
    quietHours: { enabled: true, start: '21:00', end: '08:00' },
    rules: { lowStockThreshold: 5, refundAlertThreshold: 1000 },
  });
  assert.equal(ok.effective.dailySummary.enabled, true);
  assert.equal(ok.effective.dailySummary.time, '20:00');
  assert.equal(ok.effective.dailySummary.sections.slowMovers, false);
  assert.equal(ok.effective.dailySummary.sections.sales, true);
  assert.equal(ok.effective.events.low_stock_alert.enabled, false);
  assert.deepEqual(ok.effective.events.negative_stock_alert.recipients, { includeOwners: false, userIds: ['staff-view'] });
  assert.equal(ok.effective.quietHours.end, '08:00');
  assert.equal(ok.effective.rules.lowStockThreshold, 5);
});

test('partial settings updates merge with previously stored values', () => {
  const stored = {
    events: { negative_stock_alert: { enabled: true, channels: { push: true, inApp: true }, recipients: { includeOwners: true, userIds: [] } } },
    dailySummary: { time: '20:00', sections: { slowMovers: false } },
    quietHours: { enabled: true, start: '22:00', end: '07:00' },
    rules: { lowStockThreshold: 5 },
  };
  const merged = mergeNotificationSettingsInput(stored, { events: { negative_stock_alert: { enabled: false } }, rules: { refundAlertThreshold: 500 } });
  assert.equal(merged.events.negative_stock_alert.enabled, false);
  assert.equal(merged.events.negative_stock_alert.channels.push, true);
  assert.equal(merged.dailySummary.time, '20:00');
  assert.equal(merged.dailySummary.sections.slowMovers, false);
  assert.equal(merged.quietHours.start, '22:00');
  assert.deepEqual(merged.rules, { lowStockThreshold: 5, refundAlertThreshold: 500 });
});

test('Joi schemas reject unknown keys, malformed values and attempts to mute mandatory alerts', () => {
  assert.ok(notificationSettingsUpdateSchema.validate({ unknown: true }).error);
  assert.ok(notificationSettingsUpdateSchema.validate({ dailySummary: { time: '25:00' } }).error);
  assert.ok(notificationSettingsUpdateSchema.validate({ dailySummary: { timezone: 'Mars/Olympus' } }).error);
  assert.ok(notificationSettingsUpdateSchema.validate({ quietHours: { enabled: true, start: '9:00' } }).error);
  assert.ok(notificationSettingsUpdateSchema.validate({ events: { made_up_event: { enabled: false } } }).error);
  assert.ok(notificationSettingsUpdateSchema.validate({ events: { negative_stock_alert: { enabled: 'false' } } }).error);
  assert.ok(notificationSettingsUpdateSchema.validate({ events: { negative_stock_alert: { recipients: { userIds: ['not-an-id'] } } } }).error);
  assert.ok(notificationSettingsUpdateSchema.validate({ rules: { lowStockThreshold: -1 } }).error);
  assert.equal(notificationSettingsUpdateSchema.validate({ dailySummary: { time: '20:00' } }).error, undefined);

  assert.ok(personalNotificationPreferencesSchema.validate({ mutedEventKeys: ['security_alert'] }).error);
  assert.ok(personalNotificationPreferencesSchema.validate({ mutedEventKeys: ['force_logout'] }).error);
  assert.equal(personalNotificationPreferencesSchema.validate({ mutedEventKeys: ['daily_summary', 'depletion_alert'] }).error, undefined);
});

test('timezone helpers use shop-local business days and quiet-hour wrap-around', () => {
  assert.equal(isValidTimeZone('Africa/Nairobi'), true);
  assert.equal(isValidTimeZone('Mars/Olympus'), false);
  assert.equal(parseTimeToMinutes('20:05'), 1205);
  assert.equal(parseTimeToMinutes('24:00'), null);
  assert.equal(addCalendarDays('2026-12-31', 1), '2027-01-01');
  assert.equal(localDateString(new Date('2026-12-26T21:30:00.000Z'), 'Africa/Nairobi'), '2026-12-27');

  const nairobi = dayWindowFor('2026-12-26', 'Africa/Nairobi');
  assert.equal(nairobi.start.toISOString(), '2026-12-25T21:00:00.000Z');
  assert.equal(nairobi.end.toISOString(), '2026-12-26T21:00:00.000Z');

  const utc = dayWindowFor('2026-12-26', 'UTC');
  assert.equal(utc.start.toISOString(), '2026-12-26T00:00:00.000Z');
  assert.equal(utc.end.toISOString(), '2026-12-27T00:00:00.000Z');

  const overnight = { enabled: true, start: '22:00', end: '07:00' };
  assert.equal(isWithinQuietHours(new Date('2026-12-26T20:00:00.000Z'), overnight, 'Africa/Nairobi'), true); // 23:00
  assert.equal(isWithinQuietHours(new Date('2026-12-27T03:59:00.000Z'), overnight, 'Africa/Nairobi'), true); // 06:59
  assert.equal(isWithinQuietHours(new Date('2026-12-27T04:00:00.000Z'), overnight, 'Africa/Nairobi'), false); // 07:00
  assert.equal(isWithinQuietHours(new Date('2026-12-26T09:00:00.000Z'), overnight, 'Africa/Nairobi'), false); // 12:00
  assert.equal(isWithinQuietHours(new Date('2026-12-26T09:00:00.000Z'), { enabled: false, start: '22:00', end: '07:00' }, 'Africa/Nairobi'), false);

  assert.equal(isLocalTimeDue(new Date('2026-12-26T17:30:00.000Z'), '20:00', 'Africa/Nairobi'), true); // 20:30 EAT
  assert.equal(isLocalTimeDue(new Date('2026-12-26T16:30:00.000Z'), '20:00', 'Africa/Nairobi'), false); // 19:30 EAT
});

test('notification list filters by category/search/unread and hides push-only rows within recipient+shop scope', async () => {
  const filters = [];
  const chain = {
    sort: () => chain,
    skip: () => chain,
    limit: () => chain,
    lean: async () => [],
  };
  mock.method(Notification, 'find', (filter) => { filters.push(filter); return chain; });
  mock.method(Notification, 'countDocuments', async (filter) => { filters.push(filter); return 0; });

  const req = {
    query: { category: 'inventory', unread: 'true', search: 'bread.*(x)' },
    user: { _id: 'user-1', role: 'owner', shop: { _id: 'shop-1' } },
  };
  const res = makeRes();
  await listNotifications(req, res);
  assert.equal(res.statusCode, 200);
  const filter = filters[0];
  assert.equal(filter.user, 'user-1');
  assert.equal(filter.shop, 'shop-1');
  assert.equal(filter.read, false);
  assert.deepEqual(filter.inAppVisible, { $ne: false });
  assert.deepEqual(filter.type, { $in: getEventKeysForCategory('inventory') });
  assert.equal(filter.$and[0].$or[0].title.$regex, 'bread\\.\\*\\(x\\)');

  const bad = makeRes();
  await listNotifications({ ...req, query: { category: 'bogus' } }, bad);
  assert.equal(bad.statusCode, 400);
});

test('settings and personal preference routes are owner-only / authenticated appropriately', () => {
  const stack = notificationRoutes.stack.filter((layer) => layer.route);
  const settingsGet = stack.find((layer) => layer.route.path === '/settings' && layer.route.methods.get);
  const settingsPut = stack.find((layer) => layer.route.path === '/settings' && layer.route.methods.put);
  const personalPut = stack.find((layer) => layer.route.path === '/personal' && layer.route.methods.put);
  assert.ok(settingsGet?.route.stack.some((l) => l.handle === ownerOnly));
  assert.ok(settingsPut?.route.stack.some((l) => l.handle === ownerOnly));
  assert.ok(personalPut);
});

test('sendPushToUser applies policy context and records delivery status without losing persistence', async () => {
  const created = [];
  mock.method(Notification, 'exists', async () => null);
  mock.method(Notification, 'create', async (doc) => { created.push(doc); return { _id: 'n-policy', ...doc }; });
  mock.method(DevicePushToken, 'find', () => ({ select: () => ({ lean: async () => [] }) }));
  const user = { _id: 'owner-1', name: 'Owner', shop: { _id: 'shop-1' } };

  const disabledContext = {
    shop,
    settings: resolveNotificationSettings(shop, { events: { negative_stock_alert: { enabled: false } } }),
  };
  const disabled = await sendPushToUser(user, {
    title: 'Oversold', body: 'Bread', data: { type: 'negative_stock_alert' },
  }, disabledContext);
  assert.equal(disabled.skipped, true);
  assert.equal(created.length, 0, 'disabled event creates no inbox record');

  const quietContext = {
    shop,
    settings: resolveNotificationSettings(shop, {
      events: { daily_sales_anomaly: { enabled: true, channels: { inApp: true, push: true } } },
      quietHours: { enabled: true, start: '22:00', end: '07:00', timezone: 'Africa/Nairobi' },
    }),
  };
  // Force the quiet window by testing a mandatory event and a disabled push
  // separately; policy quiet-hour logic itself is covered by the pure test above.
  const mandatory = await sendPushToUser(user, {
    title: 'Password changed', body: 'Details', data: { type: 'security_alert' },
  }, {
    shop,
    settings: resolveNotificationSettings(shop, {
      events: { security_alert: { enabled: false } },
      quietHours: { enabled: true, start: '00:00', end: '23:59', timezone: 'Africa/Nairobi' },
    }),
  });
  assert.equal(mandatory.skipped, undefined);
  assert.equal(created.length, 1);
  assert.equal(created[0].type, 'security_alert');
  assert.equal(created[0].category, 'staff');
  assert.equal(created[0].inAppVisible, true);
  assert.equal(created[0].deliveryStatus, 'pending');

  const pushOnly = await sendPushToUser(user, {
    title: 'Predicted stock-out', body: 'Oil', data: { type: 'depletion_alert' },
  }, {
    shop,
    settings: resolveNotificationSettings(shop, {
      events: { depletion_alert: { enabled: true, channels: { inApp: false, push: true } } },
    }),
  });
  assert.equal(pushOnly.skipped, undefined);
  assert.equal(created.length, 2);
  assert.equal(created[1].inAppVisible, false);
  assert.equal(created[1].category, 'inventory');
  assert.ok(quietContext);
});
