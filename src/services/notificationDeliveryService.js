import mongoose from 'mongoose';
import Notification from '../models/Notification.js';
import User from '../models/User.js';
import { getNotificationEvent } from '../constants/notificationCatalogue.js';
import { loadNotificationContext } from './notificationContext.js';
import { isWithinQuietHours } from '../utils/timezones.js';
import { deliverNotificationPush } from '../utils/push.js';

export const MAX_PUSH_DELIVERY_ATTEMPTS = 3;
const RETRY_WINDOW_HOURS = 48;

/**
 * Pure decision for whether a persisted notification should have its push
 * delivery retried now. Quiet-hours skips are deferred until the shop's quiet
 * window ends; personal mutes / deliberately disabled push channels are never
 * retried; failed/no-token attempts are retried up to MAX_PUSH_DELIVERY_ATTEMPTS.
 */
export function shouldRetryNotificationDelivery({ notification, settings, now, user }) {
  if (!notification) return { retry: false, reason: 'missing' };
  if ((notification.deliveryAttempts ?? 0) >= MAX_PUSH_DELIVERY_ATTEMPTS) {
    return { retry: false, reason: 'max_attempts' };
  }
  const status = notification.deliveryStatus;
  if (!['failed', 'no_tokens', 'not_configured', 'skipped'].includes(status)) {
    return { retry: false, reason: 'not_retryable' };
  }

  const def = getNotificationEvent(notification.type);
  const muted = user?.notificationPreferences?.mutedEventKeys ?? [];
  if (!def.mandatory && !def.adminOverride && Array.isArray(muted) && muted.includes(notification.type)) {
    return { retry: false, reason: 'personal_mute' };
  }

  if (status === 'skipped') {
    if (notification.deliveryError !== 'quiet_hours') {
      return { retry: false, reason: 'intentional_skip' };
    }
    if (settings?.quietHours?.enabled
      && isWithinQuietHours(now, settings.quietHours, settings.quietHours.timezone)) {
      return { retry: false, reason: 'quiet_hours' };
    }
    return { retry: true, reason: 'quiet_hours_ended' };
  }

  return { retry: true, reason: status };
}

/**
 * Bounded maintenance pass: retries quiet-hours-deferred and failed/no-token
 * push deliveries for already-persisted inbox records. Never creates new inbox
 * rows; delivery status/attempts are updated by the delivery helper.
 */
export async function retryNotificationDeliveries({ now = new Date(), limit = 100 } = {}) {
  if (mongoose.connection.readyState !== 1) {
    return { processed: 0, attempted: 0, sent: 0, failed: 0, skipped: 0 };
  }
  const cutoff = new Date(now.getTime() - RETRY_WINDOW_HOURS * 60 * 60 * 1000);
  const candidates = await Notification.find({
    deliveryStatus: { $in: ['failed', 'no_tokens', 'not_configured', 'skipped'] },
    deliveryAttempts: { $lt: MAX_PUSH_DELIVERY_ATTEMPTS },
    createdAt: { $gte: cutoff },
  })
    .sort({ deliveryUpdatedAt: 1, createdAt: 1 })
    .limit(Math.max(1, Math.min(limit, 500)))
    .lean();

  let processed = 0;
  let attempted = 0;
  let sent = 0;
  let failed = 0;
  let skipped = 0;

  for (const notification of candidates) {
    processed += 1;
    const context = await loadNotificationContext(notification.shop);
    const user = await User.findById(notification.user)
      .select('_id name shop role permissions isActive notificationPreferences')
      .lean();
    if (!user || user.isActive === false) {
      skipped += 1;
      continue;
    }
    const decision = shouldRetryNotificationDelivery({
      notification,
      settings: context.settings,
      now,
      user,
    });
    if (!decision.retry) {
      skipped += 1;
      continue;
    }

    const data = notification.data instanceof Map
      ? Object.fromEntries(notification.data)
      : { ...(notification.data ?? {}) };
    attempted += 1;
    const result = await deliverNotificationPush(user, {
      title: notification.title,
      body: notification.body,
      data,
      notificationId: String(notification._id),
    });
    if (result.deliveryStatus === 'sent') sent += 1;
    else if (result.deliveryStatus === 'failed') failed += 1;
    else skipped += 1;
  }

  return { processed, attempted, sent, failed, skipped };
}
