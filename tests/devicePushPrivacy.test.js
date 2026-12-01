import { afterEach, mock, test } from 'node:test';
import assert from 'node:assert/strict';
import DevicePushToken from '../src/models/DevicePushToken.js';
import { registerDeviceToken, unregisterDeviceToken } from '../src/controllers/auth/deviceToken.js';
import { buildSystemPush } from '../src/utils/push.js';

const reply = () => ({ status(code) { this.code = code; return this; }, json(body) { this.body = body; } });
const request = (id, authSessionId, token = 'shared-device-token') => ({
  user: { _id: id }, authSessionId, body: { token },
});
afterEach(() => mock.restoreAll());

test('a token moves to the new session and an old sign-out cannot remove it', async () => {
  const records = new Map();
  const update = mock.method(DevicePushToken, 'updateOne', async ({ _id }, { $set }) => records.set(_id, $set));
  mock.method(DevicePushToken, 'deleteOne', async ({ _id, user, sessionId }) => {
    const current = records.get(_id);
    if (user === current?.user && sessionId === current.sessionId) records.delete(_id);
  });
  const first = request('owner-a', 'session-a');
  const second = request('owner-b', 'session-b');
  await registerDeviceToken(first, reply());
  await registerDeviceToken(second, reply());
  await unregisterDeviceToken(first, reply());

  assert.deepEqual(update.mock.calls[1].arguments[0], { _id: 'shared-device-token' });
  assert.deepEqual(records.get('shared-device-token'), { user: 'owner-b', sessionId: 'session-b' });

  await unregisterDeviceToken(second, reply());
  assert.equal(records.size, 0);
});

test('system previews omit business details and preserve only recipient and revocation routing', () => {
  const message = buildSystemPush('owner-a', {
    type: 'daily_summary', actionUrl: 'https://example.com/private', shopName: 'private shop',
    amount: 36000, revenue: 'private revenue',
  });
  assert.deepEqual(message, {
    notification: { title: 'Duqana', body: 'Open Duqana to view your notifications.' },
    data: { recipientId: 'owner-a' },
  });
  assert.deepEqual(buildSystemPush('owner-a', { type: 'force_logout', deviceId: 'a', shopName: 'private shop' }).data,
    { recipientId: 'owner-a', type: 'force_logout', deviceId: 'a' },
  );
});
