import { afterEach, mock, test } from 'node:test';
import assert from 'node:assert/strict';
import Notification from '../src/models/Notification.js';
import DevicePushToken from '../src/models/DevicePushToken.js';
import {
  listNotifications,
  getUnreadCount,
  getNotificationById,
  markNotificationRead,
  markAllNotificationsRead,
} from '../src/controllers/notificationController.js';
import { buildSystemPush, sendPushToUser } from '../src/utils/push.js';
import { isValidCalendarDate, getDailySummary } from '../src/controllers/summaryController.js';

afterEach(() => mock.restoreAll());

const USER_ID = 'user-1';
const SHOP_ID = 'shop-1';

const makeRes = () => {
  const res = {
    statusCode: 200,
    body: undefined,
    status(code) { res.statusCode = code; return res; },
    json(body) { res.body = body; return res; },
  };
  return res;
};

const req = (overrides = {}) => ({
  params: {},
  query: {},
  user: { _id: USER_ID, role: 'owner', shop: { _id: SHOP_ID } },
  ...overrides,
});

const chain = (result) => {
  const query = {
    sort: () => query,
    skip: () => query,
    limit: () => query,
    select: () => query,
    lean: async () => result,
  };
  return query;
};

test('inbox list, unread count, read and read-all are scoped to both recipient and active shop', async () => {
  const filters = [];
  mock.method(Notification, 'find', (filter) => { filters.push(filter); return chain([{ _id: 'n1', title: 'Hi' }]); });
  mock.method(Notification, 'countDocuments', async (filter) => {
    filters.push(filter);
    return 1;
  });
  mock.method(Notification, 'updateMany', async (filter) => {
    filters.push(filter);
    return { modifiedCount: 2 };
  });

  const listRes = makeRes();
  await listNotifications(req({ query: { unread: 'true' } }), listRes);
  assert.equal(listRes.body.success, true);
  assert.equal(filters[0].user, USER_ID);
  assert.equal(filters[0].shop, SHOP_ID);
  assert.equal(filters[0].read, false);

  const countRes = makeRes();
  await getUnreadCount(req(), countRes);
  assert.equal(countRes.body.data.count, 1);
  assert.deepEqual(filters[2], { user: USER_ID, shop: SHOP_ID, inAppVisible: { $ne: false }, read: false });

  const allRes = makeRes();
  await markAllNotificationsRead(req(), allRes);
  assert.equal(allRes.body.data.modifiedCount, 2);
  assert.equal(filters[3].user, USER_ID);
  assert.equal(filters[3].shop, SHOP_ID);
  assert.equal(filters[3].read, false);
});

test('a notification from another user or shop is not found and cannot be read', async () => {
  const seenFilters = [];
  mock.method(Notification, 'findOne', (filter) => {
    seenFilters.push(filter);
    return seenFilters.length === 1 ? { lean: async () => null } : null;
  });

  const detailRes = makeRes();
  await getNotificationById(req({ params: { id: 'other' } }), detailRes);
  assert.equal(detailRes.statusCode, 404);
  assert.deepEqual(seenFilters[0], { _id: 'other', user: USER_ID, shop: SHOP_ID });

  const readRes = makeRes();
  await markNotificationRead(req({ params: { id: 'other' } }), readRes);
  assert.equal(readRes.statusCode, 404);
  assert.deepEqual(seenFilters[1], { _id: 'other', user: USER_ID, shop: SHOP_ID });
});

test('mark-read is idempotent and preserves the first read timestamp', async () => {
  const firstReadAt = new Date('2026-12-01T08:00:00.000Z');
  const unread = {
    read: false,
    readAt: null,
    save: mock.fn(async () => {}),
  };
  mock.method(Notification, 'findOne', async () => unread);

  const first = makeRes();
  await markNotificationRead(req({ params: { id: 'n1' } }), first);
  assert.equal(first.body.data.read, true);
  assert.ok(first.body.data.readAt instanceof Date);
  assert.equal(unread.save.mock.callCount(), 1);

  unread.read = true;
  unread.readAt = firstReadAt;
  const second = makeRes();
  await markNotificationRead(req({ params: { id: 'n1' } }), second);
  assert.equal(second.body.data.readAt, firstReadAt);
  assert.equal(unread.save.mock.callCount(), 1, 'already-read notification must not be saved again');
});

test('mark-read refuses when the session has no shop scope', async () => {
  const res = makeRes();
  await markNotificationRead(req({ user: { _id: USER_ID, role: 'staff' }, params: { id: 'n1' } }), res);
  assert.equal(res.statusCode, 403);
});

test('push payload adds only the opaque notification id when one exists', () => {
  const withId = buildSystemPush(USER_ID, {
    title: 'Daily summary',
    body: 'Summary ready',
    data: { type: 'daily_summary', amount: 5000 },
    notificationId: 'notif-1',
  });
  assert.deepEqual(withId.data, { recipientId: USER_ID, notificationId: 'notif-1' });

  const withoutId = buildSystemPush(USER_ID, {
    data: { type: 'daily_summary', amount: 5000 },
  });
  assert.deepEqual(withoutId.data, { recipientId: USER_ID });
});

test('sendPushToUser persists before delivery and never throws when push delivery is unavailable', async () => {
  let existsCalls = 0;
  let createCalls = 0;
  mock.method(Notification, 'exists', async () => { existsCalls += 1; return null; });
  mock.method(Notification, 'create', async (doc) => { createCalls += 1; return { _id: 'notif-1', ...doc }; });
  mock.method(DevicePushToken, 'find', () => ({ select: () => ({ lean: async () => [] }) }));

  const result = await sendPushToUser(
    { _id: USER_ID, name: 'Owner', shop: { _id: SHOP_ID, name: 'Shop' } },
    { title: 'Hello {{name}}', body: 'Body', data: { type: 'general' }, dedupeKey: 'k1' },
  );
  assert.equal(existsCalls, 1);
  assert.equal(createCalls, 1);
  assert.equal(result.notificationId, 'notif-1');
  assert.equal(result.sent, 0);
});

test('sendPushToUser deduplicates a persisted notification without delivering again', async () => {
  mock.method(Notification, 'exists', async () => ({ _id: 'existing' }));
  const create = mock.method(Notification, 'create', async () => ({ _id: 'should-not-happen' }));

  const result = await sendPushToUser(
    { _id: USER_ID, name: 'Owner', shop: { _id: SHOP_ID } },
    { title: 'Hello', body: 'Body', data: { type: 'general' }, dedupeKey: 'k1' },
  );
  assert.equal(result.deduplicated, true);
  assert.equal(create.mock.callCount(), 0);
});

test('daily summary dates must be real calendar dates and not in the future', async () => {
  assert.equal(isValidCalendarDate('2026-12-26'), true);
  assert.equal(isValidCalendarDate('2026-02-28'), true);
  assert.equal(isValidCalendarDate('2026-02-31'), false);
  assert.equal(isValidCalendarDate('2026-13-01'), false);
  assert.equal(isValidCalendarDate('26-12-2026'), false);

  const invalid = makeRes();
  await getDailySummary(req({ params: { date: '2026-02-31' } }), invalid);
  assert.equal(invalid.statusCode, 400);

  const future = makeRes();
  await getDailySummary(req({ params: { date: '2999-01-01' } }), future);
  assert.equal(future.statusCode, 400);
});
