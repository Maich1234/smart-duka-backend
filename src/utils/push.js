import mongoose from 'mongoose';
import { getMessaging } from 'firebase-admin/messaging';
import { getFirebaseAdmin, isFirebaseConfigured } from '../config/firebaseAdmin.js';
import DevicePushToken from '../models/DevicePushToken.js';
import Notification from '../models/Notification.js';
import { loadNotificationContext } from '../services/notificationContext.js';
import { evaluateEventPolicy } from '../services/notificationPolicy.js';

/** Fills {{name}}/{{shopName}}/etc from a per-recipient vars object. No-op when the string has no placeholders. */
const interpolate = (str, vars = {}) =>
  typeof str === 'string' ? str.replace(/\{\{\s*(\w+)\s*\}\}/g, (match, key) => vars[key] ?? match) : str;

/** shop may be a populated doc, a bare ObjectId ref, or absent. */
const shopIdOf = (user) => user.shop?._id ?? user.shop;
const shopNameOf = (user) => (typeof user.shop === 'object' ? user.shop?.name : undefined) ?? '';
const shopLocationOf = (user) => (typeof user.shop === 'object' ? user.shop?.county : undefined) ?? '';
const personalizationVars = (user) => ({ name: user.name, shopName: shopNameOf(user), location: shopLocationOf(user) });

export const buildSystemPush = (userId, options = {}) => {
  // Keep accepting the old data-only call shape for internal callers/tests;
  // normal pushes now pass { title, body, data } so the device preview matches
  // the in-app inbox content.
  const { title, body, data = options.title || options.body ? undefined : options, notificationId } = options;
  const legacyDataOnlyCall = !options.title && !options.body && !options.data;
  // FCM data is an allowlist: business details stay in the persisted inbox.
  // Security access events carry only the metadata needed to trigger a
  // lightweight permission re-sync on the device. The opaque inbox record id
  // (when the notification was persisted) lets a tap open that exact inbox
  // item without putting any business detail in the push payload.
  const securitySyncData = data?.type === 'security_alert'
    ? {
        type: 'security_alert',
        ...(data.event ? { event: String(data.event) } : {}),
        ...(data.accessVersion != null ? { accessVersion: String(data.accessVersion) } : {}),
      }
    : {};
  // Privacy allowlist: FCM previews never include the persisted title/body
  // (which can contain revenue, customer, receipt, stock or staff details).
  // The device uses recipientId/notificationId to fetch the real content from
  // the authenticated inbox API after the tap/foreground event.
  return {
    notification: {
      title: 'Duqana',
      body: legacyDataOnlyCall ? 'Open Duqana to view your notifications.' : 'You have a new notification.',
    },
    data: {
      recipientId: String(userId),
      ...(notificationId ? { notificationId: String(notificationId) } : {}),
      ...securitySyncData,
      ...(data?.type === 'force_logout' && data.deviceId
        ? { type: 'force_logout', deviceId: String(data.deviceId) }
        : {}),
    },
  };
};

/**
 * Persists the in-app inbox record for a push, independent of whether the
 * Firebase send itself succeeds — this is what makes the Notifications
 * screen useful even when a device never had push permission granted.
 * Never throws: a logging failure must not block the push.
 */
const persistNotification = async (user, {
  title, body, data, dedupeKey, category, inAppVisible, deliveryStatus, deliveryError,
}) => {
  try {
    if (dedupeKey) {
      const existing = await Notification.exists({ user: user._id, dedupeKey });
      if (existing) return { created: false, notification: null };
    }
    const notification = await Notification.create({
      user: user._id,
      shop: shopIdOf(user),
      title,
      body,
      data,
      dedupeKey,
      type: data?.type ?? 'general',
      category: category ?? 'system',
      inAppVisible: inAppVisible !== false,
      deliveryStatus: deliveryStatus ?? 'pending',
      deliveryError: deliveryError ? String(deliveryError).slice(0, 240) : null,
      deliveryUpdatedAt: deliveryStatus && deliveryStatus !== 'pending' ? new Date() : null,
    });
    return { created: true, notification };
  } catch (err) {
    if (dedupeKey && err?.code === 11000) return { created: false, notification: null };
    console.error('[push] failed to persist notification', err.message);
    return { created: true, notification: null };
  }
};

/** Records push outcome without ever touching the persisted inbox record's existence. */
const recordDeliveryStatus = async (notificationId, status, error = null) => {
  if (!notificationId || mongoose.connection.readyState !== 1) return;
  try {
    await Notification.updateOne(
      { _id: notificationId },
      {
        $set: {
          deliveryStatus: status,
          deliveryError: error ? String(error).slice(0, 240) : null,
          deliveryUpdatedAt: new Date(),
        },
        $inc: { deliveryAttempts: 1 },
      },
    );
  } catch (err) {
    console.error('[push] failed to record delivery status', err.message);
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
export const sendPushToUser = async (user, {
  title, body, data, dedupeKey, eventKey,
} = {}, policyContext = null) => {
  const vars = personalizationVars(user);
  const finalTitle = interpolate(title, vars);
  const finalBody = interpolate(body, vars);

  // Delivery policy comes from the shop's notification settings + catalogue +
  // quiet hours + this recipient's personal mutes. Mandatory security events
  // always pass. Existing callers/tests can inject a policy context when no
  // database connection is available.
  const context = policyContext ?? await loadNotificationContext(shopIdOf(user));
  const resolvedEventKey = eventKey ?? data?.type ?? 'general';
  const policy = evaluateEventPolicy(context, resolvedEventKey, user);
  if (policy.skip) return { sent: 0, failed: 0, skipped: true, reason: policy.reason };

  const { created, notification } = await persistNotification(user, {
    title: finalTitle,
    body: finalBody,
    data,
    dedupeKey,
    category: policy.category,
    inAppVisible: policy.inAppVisible,
    deliveryStatus: policy.deliveryStatus,
    deliveryError: policy.deliveryReason,
  });
  if (!created) return { sent: 0, failed: 0, deduplicated: true };

  const notificationId = notification?._id ? String(notification._id) : undefined;
  const withId = notificationId ? { notificationId } : {};

  if (!policy.pushAllowed) {
    // Quiet hours / personal mute / push channel off: the inbox record is
    // already durable. Quiet-hours deferrals are picked up later by the
    // delivery retry job; personal mutes / disabled push remain intentional
    // skips (the retry job ignores those reasons).
    return {
      sent: 0,
      failed: 0,
      skipped: true,
      reason: policy.deliveryReason,
      deliveryStatus: 'skipped',
      ...withId,
    };
  }

  return deliverNotificationPush(user, {
    title: finalTitle,
    body: finalBody,
    data: { ...(data ?? {}), type: resolvedEventKey },
    notificationId,
  });
};

/**
 * Sends the actual FCM message for an already-persisted Notification record
 * and records the delivery outcome. Safe to call for initial delivery and for
 * retry/deferred delivery (quiet hours): the inbox record is never duplicated.
 */
export const deliverNotificationPush = async (user, {
  title, body, data, notificationId,
} = {}) => {
  const withId = notificationId ? { notificationId } : {};

  if (!isFirebaseConfigured()) {
    console.warn('Firebase Admin not configured — skipping push notification');
    await recordDeliveryStatus(notificationId, 'not_configured', 'firebase_not_configured');
    return { sent: 0, failed: 0, deliveryStatus: 'not_configured', ...withId };
  }

  let tokens;
  try {
    const registrations = await DevicePushToken.find({ user: user._id }).select('_id').lean();
    tokens = registrations.map(({ _id }) => _id);
  } catch (err) {
    // The inbox record is already durable; a token lookup failure must not
    // make the caller treat the whole notification (or its business action) as
    // failed or cause a retry that would duplicate persisted records.
    console.error('[push] failed to load device tokens', err.message);
    await recordDeliveryStatus(notificationId, 'failed', 'token_lookup_failed');
    return { sent: 0, failed: 0, deliveryFailed: true, deliveryStatus: 'failed', ...withId };
  }
  if (tokens.length === 0) {
    await recordDeliveryStatus(notificationId, 'no_tokens', 'no_device_tokens');
    return { sent: 0, failed: 0, deliveryStatus: 'no_tokens', ...withId };
  }

  try {
    const app = getFirebaseAdmin();
    const response = await getMessaging(app).sendEachForMulticast({
      tokens,
      ...buildSystemPush(user._id, { title, body, data, notificationId }),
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
      await DevicePushToken.deleteMany({ user: user._id, _id: { $in: invalidTokens } }).catch((err) =>
        console.error('[push] failed to prune invalid tokens', err.message));
    }

    const deliveryStatus = response.successCount > 0 ? 'sent' : (response.failureCount > 0 ? 'failed' : 'sent');
    await recordDeliveryStatus(notificationId, deliveryStatus, deliveryStatus === 'failed' ? 'fcm_rejected' : null);
    return { sent: response.successCount, failed: response.failureCount, deliveryStatus, ...withId };
  } catch (err) {
    // Delivery is best-effort after persistence. Never throw: callers must not
    // roll back or retry a committed business operation because FCM was down.
    console.error('[push] delivery failed', err.message);
    await recordDeliveryStatus(notificationId, 'failed', err.message);
    return { sent: 0, failed: tokens.length, deliveryFailed: true, deliveryStatus: 'failed', ...withId };
  }
};

const MULTICAST_CHUNK_SIZE = 500; // Firebase's per-call message limit for sendEach

/** Records personalized inbox entries and sends personalized device previews. */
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

  const messages = [];
  const tokenOwners = [];
  try {
    const registrations = await DevicePushToken.find({ user: { $in: users.map((user) => user._id) } }).select('_id user').lean();
    for (const { _id: token, user: userId } of registrations) {
      const recipient = rendered.find((item) => String(item.user._id) === String(userId));
      messages.push({
        token,
        ...buildSystemPush(userId, { title: recipient?.title, body: recipient?.body, data }),
      });
      tokenOwners.push({ token, userId });
    }
    if (messages.length === 0) return { targeted: users.length, sent: 0, failed: 0 };
  } catch (err) {
    console.error('[push] failed to load device tokens', err.message);
    return { targeted: users.length, sent: 0, failed: 0, deliveryFailed: true };
  }

  try {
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
        DevicePushToken.deleteMany({ user: userId, _id: { $in: tokens } }).catch((err) =>
          console.error('[push] failed to prune invalid tokens', err.message))
      )
    );

    return { targeted: users.length, sent, failed };
  } catch (err) {
    // Inbox records above are already persisted; report delivery failure
    // instead of throwing so the caller's campaign isn't marked failed in a way
    // that would encourage a duplicate retry.
    console.error('[push] bulk delivery failed', err.message);
    return { targeted: users.length, sent: 0, failed: messages.length, deliveryFailed: true };
  }
};
