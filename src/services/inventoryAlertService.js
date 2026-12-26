import crypto from 'crypto';
import NotificationLog from '../models/NotificationLog.js';
import { getDepletionAnalytics } from './depletionService.js';
import { getInventoryOverview } from './stockStateService.js';
import {
  getShopNotificationContext,
  notifyShopEvent,
} from './notificationSettingsService.js';

export const STOCKOUT_CRITICAL_DAYS = 3;

/**
 * Stable, bounded per-recipient notification dedupe key. Hashing keeps long
 * run keys (e.g. a list of debt ids) under the index-key limit while still
 * identifying the same logical notification across cron retries.
 */
export const notificationDedupeKey = (type, runKey) =>
  `${type}:${crypto.createHash('sha256').update(String(runKey)).digest('hex').slice(0, 40)}`;

/** Records the shop-level cron log once; a concurrent run losing the unique race is fine. */
export const recordNotificationLog = async ({ shop, type, key }) => {
  try {
    await NotificationLog.create({ shop, type, key });
    return true;
  } catch (err) {
    if (err?.code === 11000) return false;
    throw err;
  }
};

/** Shared stock filter for the owner-configured low-stock threshold rule. */
export const selectLowStockItems = (overview, threshold) => (
  (overview?.items ?? [])
    .filter((item) => item.tracked
      && item.productType !== 'bundle'
      && item.status !== 'not_tracked'
      && item.quantity <= threshold)
    .sort((a, b) => a.quantity - b.quantity)
);

/**
 * Predictive stock-out alerts (depletion_alert). Independent of the owner's
 * low-stock threshold rule: its log/dedupe key is type-specific and a failure
 * or absence of critical items does not affect low-stock evaluation.
 */
export const notifyDepletionAlertForShop = async (shop, todayStr, deps = {}) => {
  const {
    loadDepletionAnalytics = getDepletionAnalytics,
    findLog = (query) => NotificationLog.findOne(query),
    recordLog = recordNotificationLog,
    notify = notifyShopEvent,
  } = deps;

  const analytics = await loadDepletionAnalytics(shop._id, { windowDays: 30 });
  const critical = (analytics?.items ?? [])
    .filter((i) => i.daysUntilStockout != null && i.daysUntilStockout <= STOCKOUT_CRITICAL_DAYS);
  if (critical.length === 0) return { count: 0, notified: false, reason: 'no_critical_items' };

  const alreadySent = await findLog({ shop: shop._id, type: 'depletion_alert', key: todayStr });
  if (alreadySent) return { count: critical.length, notified: false, reason: 'already_sent' };

  const names = critical.slice(0, 3).map((c) => c.name).join(', ');
  const extra = critical.length > 3 ? ` and ${critical.length - 3} more` : '';
  const title = `⚠️ ${critical.length} product${critical.length === 1 ? '' : 's'} running low`;
  const body = `${names}${extra} will run out within ${STOCKOUT_CRITICAL_DAYS} days at current sales pace.`;

  const result = await notify({
    shopId: shop._id,
    eventKey: 'depletion_alert',
    title,
    body,
    data: { type: 'depletion_alert' },
    dedupeKey: notificationDedupeKey('depletion_alert', todayStr),
  });
  if (result?.failed) throw new Error('depletion notification delivery failed');
  if (!result?.skipped) {
    await recordLog({ shop: shop._id, type: 'depletion_alert', key: todayStr });
  }
  return { count: critical.length, notified: true, skipped: !!result?.skipped };
};

/**
 * Owner-configured low-stock threshold alerts (low_stock_alert).
 *
 * Evaluated for every eligible shop regardless of whether any product is
 * predicted to deplete within three days, and with its own NotificationLog
 * type/key so depletion state never suppresses it. A failed send leaves no log
 * row so the next scheduled run retries the same day; a successful send logs
 * the shop/type/day so repeated runs are idempotent.
 */
export const notifyLowStockThresholdForShop = async (shop, todayStr, deps = {}) => {
  const {
    loadContext = (shopId) => getShopNotificationContext(shopId, { bypassCache: true }),
    loadOverview = getInventoryOverview,
    findLog = (query) => NotificationLog.findOne(query),
    recordLog = recordNotificationLog,
    notify = notifyShopEvent,
  } = deps;

  const context = await loadContext(shop._id);
  const threshold = context?.settings?.rules?.lowStockThreshold;
  const eventEnabled = context?.settings?.events?.low_stock_alert?.enabled;
  if (threshold == null || !eventEnabled) {
    return { evaluated: false, count: 0, notified: false, reason: 'disabled' };
  }

  const existing = await findLog({ shop: shop._id, type: 'low_stock_alert', key: todayStr });
  if (existing) return { evaluated: false, count: 0, notified: false, reason: 'already_sent' };

  const overview = await loadOverview(shop._id);
  const lowItems = selectLowStockItems(overview, threshold);
  if (lowItems.length === 0) {
    return { evaluated: true, count: 0, notified: false, reason: 'no_low_stock' };
  }

  const names = lowItems.slice(0, 3).map((item) => `${item.name} (${item.quantity})`).join(', ');
  const extra = lowItems.length > 3 ? ` and ${lowItems.length - 3} more` : '';
  const result = await notify({
    shopId: shop._id,
    eventKey: 'low_stock_alert',
    title: `${lowItems.length} product${lowItems.length === 1 ? '' : 's'} at or below ${threshold} units`,
    body: `${names}${extra} need restocking.`,
    data: { type: 'low_stock_alert' },
    dedupeKey: notificationDedupeKey('low_stock_alert', todayStr),
  });
  if (result?.failed) throw new Error('low stock notification delivery failed');
  if (result?.skipped) {
    return { evaluated: true, count: lowItems.length, notified: false, skipped: true, reason: result.reason ?? 'skipped' };
  }
  if ((result?.recipients ?? 0) === 0) {
    throw new Error('No eligible recipients for low stock alert');
  }
  await recordLog({ shop: shop._id, type: 'low_stock_alert', key: todayStr });
  return { evaluated: true, count: lowItems.length, notified: true };
};

/**
 * Sweeps active shops for both inventory alert types. Failure isolation is per
 * shop and per alert type: a depletion failure never prevents low-stock
 * evaluation, and vice versa.
 */
export const runInventoryAlertSweep = async ({ shops, todayStr, deps = {} }) => {
  const notified = [];
  const failed = [];
  const lowStockNotified = [];

  for (const shop of shops) {
    try {
      const depletion = await notifyDepletionAlertForShop(shop, todayStr, deps);
      if (depletion.notified) notified.push({ shop: shop._id, count: depletion.count });
    } catch (err) {
      console.error('[cron] depletion alerts failed for shop', String(shop._id), err.message);
      failed.push(String(shop._id));
    }

    try {
      const low = await notifyLowStockThresholdForShop(shop, todayStr, deps);
      if (low.notified) lowStockNotified.push({ shop: shop._id, count: low.count });
    } catch (err) {
      console.error('[cron] low stock alert failed for shop', String(shop._id), err.message);
      if (!failed.includes(String(shop._id))) failed.push(String(shop._id));
    }
  }

  return { notified, failed, lowStockNotified };
};
