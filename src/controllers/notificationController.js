import Notification from '../models/Notification.js';
import { parsePagination } from '../utils/pagination.js';
import { escapeRegex } from '../utils/escapeRegex.js';
import {
  NOTIFICATION_CATEGORIES,
  getEventKeysForCategory,
  publicCatalogue,
} from '../constants/notificationCatalogue.js';
import {
  getOwnerNotificationSettings,
  getPersonalNotificationPreferences,
  updateOwnerNotificationSettings,
  updatePersonalNotificationPreferences,
} from '../services/notificationSettingsService.js';

const shopIdOf = (req) => req.user?.shop?._id ?? req.user?.shop;

/**
 * Every inbox query is scoped to the signed-in recipient AND their active
 * shop. Hidden push-only rows (`inAppVisible: false`) never appear in the
 * inbox or unread counts.
 */
const inboxScope = (req, res) => {
  const shop = shopIdOf(req);
  if (!shop) {
    res.status(403).json({ success: false, message: 'Access denied.' });
    return null;
  }
  return { user: req.user._id, shop };
};

/** GET /notifications — paginated inbox, newest first. Supports ?unread=true, ?category=, ?search=. */
export const listNotifications = async (req, res) => {
  const scope = inboxScope(req, res);
  if (!scope) return;
  const { page, limit, skip } = parsePagination(req.query, { defaultLimit: 20, maxLimit: 100 });
  const filter = { ...scope, inAppVisible: { $ne: false } };
  if (req.query.unread === 'true') filter.read = false;

  if (req.query.category !== undefined && req.query.category !== '') {
    const category = String(req.query.category);
    if (!NOTIFICATION_CATEGORIES.includes(category)) {
      return res.status(400).json({ success: false, message: 'Unknown notification category.' });
    }
    // Filter by event type rather than the denormalised category field so
    // legacy rows created before `category` existed still appear correctly.
    filter.type = { $in: getEventKeysForCategory(category) };
  }

  if (req.query.search !== undefined && String(req.query.search).trim()) {
    const search = String(req.query.search).trim().slice(0, 80);
    const pattern = { $regex: escapeRegex(search), $options: 'i' };
    filter.$and = [{ $or: [{ title: pattern }, { body: pattern }] }];
  }

  const [notifications, total] = await Promise.all([
    Notification.find(filter).sort({ createdAt: -1 }).skip(skip).limit(limit).lean(),
    Notification.countDocuments(filter),
  ]);

  res.json({ success: true, data: notifications, pagination: { page, limit, total, pages: Math.ceil(total / limit) } });
};

/** GET /notifications/unread-count — feeds the bell badge. */
export const getUnreadCount = async (req, res) => {
  const scope = inboxScope(req, res);
  if (!scope) return;
  const count = await Notification.countDocuments({ ...scope, inAppVisible: { $ne: false }, read: false });
  res.json({ success: true, data: { count } });
};

/** GET /notifications/catalogue — static metadata for building settings UIs. */
export const getNotificationCatalogue = (_req, res) => {
  res.json({ success: true, data: publicCatalogue() });
};

/** GET /notifications/settings — owner notification configuration + members. */
export const getOwnerNotificationSettingsHandler = async (req, res) => {
  const result = await getOwnerNotificationSettings(req.user.shop._id);
  res.json({ success: true, ...result });
};

/** PUT /notifications/settings — owner-only validated partial update. */
export const updateOwnerNotificationSettingsHandler = async (req, res) => {
  const input = req.body;
  const result = await updateOwnerNotificationSettings({
    shopId: req.user.shop._id,
    shop: req.user.shop,
    input,
    actor: req.user,
    req,
  });
  res.json({ success: true, ...result });
};

/** GET /notifications/personal — this user's personal push-mute preferences. */
export const getPersonalNotificationPreferencesHandler = async (req, res) => {
  res.json({ success: true, data: getPersonalNotificationPreferences(req.user) });
};

/** PUT /notifications/personal — staff/owner can mute optional push alerts only. */
export const updatePersonalNotificationPreferencesHandler = async (req, res) => {
  const data = await updatePersonalNotificationPreferences({ user: req.user, input: req.body });
  const catalogue = getPersonalNotificationPreferences(req.user).catalogue;
  res.json({
    success: true,
    data: {
      mutedEventKeys: data.mutedEventKeys,
      catalogue,
    },
  });
};

/** GET /notifications/:id — one inbox record, scoped to its recipient and shop. */
export const getNotificationById = async (req, res) => {
  const scope = inboxScope(req, res);
  if (!scope) return;
  const notification = await Notification.findOne({ _id: req.params.id, ...scope }).lean();
  if (!notification) {
    return res.status(404).json({ success: false, message: 'Notification not found' });
  }
  res.json({ success: true, data: notification });
};

/** PATCH /notifications/:id/read — idempotent; readAt records the first read only. */
export const markNotificationRead = async (req, res) => {
  const scope = inboxScope(req, res);
  if (!scope) return;
  const notification = await Notification.findOne({ _id: req.params.id, ...scope });
  if (!notification) {
    return res.status(404).json({ success: false, message: 'Notification not found' });
  }
  if (!notification.read) {
    notification.read = true;
    notification.readAt = new Date();
    await notification.save();
  }
  res.json({ success: true, data: notification });
};

/** PATCH /notifications/read-all — marks only the caller's own visible unread records. */
export const markAllNotificationsRead = async (req, res) => {
  const scope = inboxScope(req, res);
  if (!scope) return;
  const now = new Date();
  const result = await Notification.updateMany(
    { ...scope, inAppVisible: { $ne: false }, read: false },
    { $set: { read: true, readAt: now } }
  );
  res.json({
    success: true,
    message: 'All notifications marked as read',
    data: { modifiedCount: result?.modifiedCount ?? 0 },
  });
};
