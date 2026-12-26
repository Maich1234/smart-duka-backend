import mongoose from 'mongoose';
import NotificationSettings from '../models/NotificationSettings.js';
import Shop from '../models/Shop.js';
import { resolveNotificationSettings } from './notificationPolicy.js';

const CACHE_TTL_MS = 30_000;
const cache = new Map();

export const clearNotificationSettingsCache = (shopId) => {
  if (shopId) cache.delete(String(shopId));
  else cache.clear();
};

export const markNotificationSettingsCacheStale = (shopId) => clearNotificationSettingsCache(shopId);

/**
 * Loads (and briefly caches) the shop + resolved notification settings used by
 * delivery policy. Cache is invalidated immediately on settings writes; TTL is
 * deliberately short because this only affects notification preferences, not
 * financial, inventory or permission data.
 *
 * When there is no live database connection (unit tests with mocked models),
 * the resolved defaults are returned without issuing unmocked queries.
 */
export const loadNotificationContext = async (shopId, { bypassCache = false } = {}) => {
  const key = String(shopId ?? '');
  if (!key) return { shop: null, settings: resolveNotificationSettings({}, null) };

  if (!bypassCache) {
    const cached = cache.get(key);
    if (cached && cached.expiresAt > Date.now()) return cached.context;
  }

  if (mongoose.connection.readyState !== 1) {
    const context = { shop: { _id: key }, settings: resolveNotificationSettings({}, null) };
    return context;
  }

  try {
    const [shop, stored] = await Promise.all([
      Shop.findById(key).select('name country shiftManagementEnabled negativeStockAlertsEnabled').lean(),
      NotificationSettings.findOne({ shop: key }).lean(),
    ]);
    const context = {
      shop: shop ?? { _id: key },
      settings: resolveNotificationSettings(shop ?? {}, stored),
    };
    cache.set(key, { context, expiresAt: Date.now() + CACHE_TTL_MS });
    return context;
  } catch (err) {
    console.error('[notifications] failed to load settings; using defaults', err.message);
    return { shop: { _id: key }, settings: resolveNotificationSettings({}, null) };
  }
};

/** Unconditional load used by the owner settings endpoints/tests. */
export const loadShopAndStoredSettings = async (shopId) => {
  const [shop, stored] = await Promise.all([
    Shop.findById(shopId).select('name country shiftManagementEnabled negativeStockAlertsEnabled').lean(),
    NotificationSettings.findOne({ shop: shopId }).lean(),
  ]);
  return { shop, stored };
};
