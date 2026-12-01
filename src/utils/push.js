import { getMessaging } from 'firebase-admin/messaging';
import { getFirebaseAdmin, isFirebaseConfigured } from '../config/firebaseAdmin.js';
import DevicePushToken from '../models/DevicePushToken.js';
import Notification from '../models/Notification.js';

/** Fills {{name}}/{{shopName}}/etc from a per-recipient vars object. No-op when the string has no placeholders. */
const interpolate = (str, vars = {}) =>
  typeof str === 'string' ? str.replace(/\{\{\s*(\w+)\s*\}\}/g, (match, key) => vars[key] ?? match) : str;

/** shop may be a populated doc, a bare ObjectId ref, or absent. */
const shopIdOf = (user) => user.shop?._id ?? user.shop;
const shopNameOf = (user) => (typeof user.shop === 'object' ? user.shop?.name : undefined) ?? '';
const shopLocationOf = (user) => (typeof user.shop === 'object' ? user.shop?.county : undefined) ?? '';
const personalizationVars = (user) => ({ name: user.name, shopName: shopNameOf(user), location: shopLocationOf(user) });

export const buildSystemPush = (userId, data) => ({
  notification: { title: 'Duqana', body: 'Open Duqana to view your notifications.' },
  data: {
    recipientId: String(userId),
    ...(data?.type === 'force_logout' && data.deviceId
      ? { type: 'force_logout', deviceId: String(data.deviceId) }
      : {}),
  },
});

/**
 * Persists the in-app inbox record for a push, independent of whether the
 * Firebase send itself succeeds — this is what makes the Notifications
 * screen useful even when a device never had push permission granted.
 * Never throws: a logging failure must not block the push.
 */
const persistNotification = async (user, { title, body, data, dedupeKey }) => {
  try {
    if (dedupeKey) {
      const existing = await Notification.exists({ user: user._id, dedupeKey });
      if (existing) return false;
    }
    await Notification.create({
      user: user._id,
      shop: shopIdOf(user),
      title,
      body,
      data,
      dedupeKey,
      type: data?.type ?? 'general',
    });
    return true;
  } catch (err) {
    if (dedupeKey && err?.code === 11000) return false;
    console.error('[push] failed to persist notification', err.message);
    return true;
  }
};

const persistNotifications = async (records) =>
  Notification.insertMany(records, { ordered: false }).catch((err) =>
    console.error('[push] failed to persist notifications', err.message)
  );

/**
 * Sends a push notification to every device token registered for a user,
 * via the Firebase Admin SDK, and records it in the recipient's in-app
 * inbox. Automatically prunes tokens Firebase reports as
 * invalid/unregistered so the list doesn't grow stale.
 */
export const sendPushToUser = async (user, { title, body, data, dedupeKey } = {}) => {
  const vars = personalizationVars(user);
  const finalTitle = interpolate(title, vars);
  const finalBody = interpolate(body, vars);

  const isNew = await persistNotification(user, { title: finalTitle, body: finalBody, data, dedupeKey });
  if (!isNew) return { sent: 0, failed: 0, deduplicated: true };

  if (!isFirebaseConfigured()) {
    console.warn('Firebase Admin not configured — skipping push notification');
    return { sent: 0, failed: 0 };
  }

  const registrations = await DevicePushToken.find({ user: user._id }).select('_id').lean();
  const tokens = registrations.map(({ _id }) => _id);
  if (tokens.length === 0) return { sent: 0, failed: 0 };

  const app = getFirebaseAdmin();
  const response = await getMessaging(app).sendEachForMulticast({
    tokens,
    ...buildSystemPush(user._id, data),
  });

  const invalidTokens = [];
  response.responses.forEach((res, i) => {
    if (!res.success) {
      const code = res.error?.code;
      if (code === 'messaging/invalid-registration-token' || code === 'messaging/registration-token-not-registered') {
        invalidTokens.push(tokens[i]);
      }
    }
  });

  if (invalidTokens.length > 0) {
    await DevicePushToken.deleteMany({ user: user._id, _id: { $in: invalidTokens } });
  }

  return { sent: response.successCount, failed: response.failureCount };
};

const MULTICAST_CHUNK_SIZE = 500; // Firebase's per-call message limit for sendEach

/** Records personalized inbox entries and sends generic device previews. */
export const sendPushToUsers = async (users, { title, body, data } = {}) => {
  // Interpolation is applied only to authenticated inbox content.
  const rendered = users.map((user) => {
    const vars = personalizationVars(user);
    return { user, title: interpolate(title, vars), body: interpolate(body, vars) };
  });

  await persistNotifications(
    rendered.map((r) => ({
      user: r.user._id,
      shop: shopIdOf(r.user),
      title: r.title,
      body: r.body,
      data,
      type: data?.type ?? 'general',
    }))
  );

  if (!isFirebaseConfigured()) {
    console.warn('Firebase Admin not configured — skipping push notification');
    return { targeted: users.length, sent: 0, failed: 0 };
  }

  const registrations = await DevicePushToken.find({ user: { $in: users.map((user) => user._id) } }).select('_id user').lean();
  const messages = [];
  const tokenOwners = [];
  for (const { _id: token, user: userId } of registrations) {
    messages.push({ token, ...buildSystemPush(userId, data) });
    tokenOwners.push({ token, userId });
  }
  if (messages.length === 0) return { targeted: users.length, sent: 0, failed: 0 };

  const app = getFirebaseAdmin();
  const messaging = getMessaging(app);

  let sent = 0;
  let failed = 0;
  const invalidByUser = new Map();

  for (let i = 0; i < messages.length; i += MULTICAST_CHUNK_SIZE) {
    const msgChunk = messages.slice(i, i + MULTICAST_CHUNK_SIZE);
    const ownerChunk = tokenOwners.slice(i, i + MULTICAST_CHUNK_SIZE);
    const response = await messaging.sendEach(msgChunk);
    sent += response.successCount;
    failed += response.failureCount;
    response.responses.forEach((res, idx) => {
      if (res.success) return;
      const code = res.error?.code;
      if (code === 'messaging/invalid-registration-token' || code === 'messaging/registration-token-not-registered') {
        const key = String(ownerChunk[idx].userId);
        if (!invalidByUser.has(key)) invalidByUser.set(key, []);
        invalidByUser.get(key).push(ownerChunk[idx].token);
      }
    });
  }

  await Promise.all(
    Array.from(invalidByUser.entries()).map(([userId, tokens]) =>
      DevicePushToken.deleteMany({ user: userId, _id: { $in: tokens } })
    )
  );

  return { targeted: users.length, sent, failed };
};
