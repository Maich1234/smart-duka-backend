import mongoose from 'mongoose';
import NotificationSettings from '../models/NotificationSettings.js';
import User from '../models/User.js';
import {
  MANDATORY_NOTIFICATION_EVENTS,
  NOTIFICATION_CATEGORIES,
  NOTIFICATION_EVENT_KEYS,
  OPTIONAL_NOTIFICATION_EVENTS,
  getNotificationEvent,
  publicCatalogue,
} from '../constants/notificationCatalogue.js';
import {
  evaluateEventPolicy,
  resolveNotificationSettings,
  selectRecipientUsers,
} from './notificationPolicy.js';
import {
  clearNotificationSettingsCache,
  loadNotificationContext,
  loadShopAndStoredSettings,
} from './notificationContext.js';
import { isValidTimeZone, parseTimeToMinutes } from '../utils/timezones.js';
import { sendPushToUser } from '../utils/push.js';
import { logAudit } from './auditLogService.js';

export class NotificationSettingsError extends Error {
  constructor(message, status = 400, code = 'NOTIFICATION_SETTINGS_INVALID') {
    super(message);
    this.status = status;
    this.code = code;
    this.publicCode = code;
  }
}

const cloneJson = (value) => JSON.parse(JSON.stringify(value ?? {}));

/** Pure merge of a partial update over the stored document shape. */
export const mergeNotificationSettingsInput = (stored, input) => {
  const base = stored && typeof stored === 'object' ? stored : {};
  const events = cloneJson(base.events ?? {});
  for (const [key, patch] of Object.entries(input.events ?? {})) {
    const prev = events[key] && typeof events[key] === 'object' ? events[key] : {};
    events[key] = {
      ...prev,
      ...(patch.enabled !== undefined ? { enabled: patch.enabled } : {}),
      channels: {
        ...(prev.channels ?? {}),
        ...(patch.channels ?? {}),
      },
      recipients: {
        ...(prev.recipients ?? {}),
        ...(patch.recipients ?? {}),
        ...(patch.recipients?.userIds !== undefined
          ? { userIds: patch.recipients.userIds.map((id) => String(id)) }
          : {}),
      },
    };
  }

  const baseSummary = base.dailySummary && typeof base.dailySummary === 'object' ? base.dailySummary : {};
  const inputSummary = input.dailySummary ?? {};
  const dailySummary = {
    ...baseSummary,
    ...inputSummary,
    sections: {
      ...(baseSummary.sections ?? {}),
      ...(inputSummary.sections ?? {}),
    },
  };
  if (Object.keys(dailySummary.sections).length === 0) delete dailySummary.sections;

  const quietHours = {
    ...(base.quietHours && typeof base.quietHours === 'object' ? base.quietHours : {}),
    ...(input.quietHours ?? {}),
  };
  const rules = {
    ...(base.rules && typeof base.rules === 'object' ? base.rules : {}),
    ...(input.rules ?? {}),
  };

  return { events, dailySummary, quietHours, rules };
};

const memberPermissions = (member) => new Set(member?.permissions ?? []);

/**
 * Validates mandatory protections, channels, quiet hours and recipient
 * selections against the shop's real members. Throws NotificationSettingsError
 * (400/403) with a user-safe message.
 */
export const validateNotificationSettings = ({
  shop,
  stored,
  input,
  members,
}) => {
  // Mandatory security events can never be disabled or stripped of channels.
  for (const key of MANDATORY_NOTIFICATION_EVENTS) {
    const patch = input?.events?.[key];
    if (!patch) continue;
    const def = getNotificationEvent(key);
    if (patch.enabled === false
      || patch.channels?.inApp === false
      || patch.channels?.push === false) {
      throw new NotificationSettingsError(
        `${def.label} are essential security protections and cannot be disabled.`,
        400,
        'MANDATORY_NOTIFICATION_PROTECTED',
      );
    }
  }

  const merged = mergeNotificationSettingsInput(stored, input);
  // dailySummary.enabled is the single source of truth for the daily_summary
  // event. Keep any stored event copy aligned so legacy readers agree.
  const summaryEnabled = merged.dailySummary?.enabled === true;
  merged.events.daily_summary = {
    ...(merged.events.daily_summary ?? {}),
    enabled: summaryEnabled,
  };
  const effective = resolveNotificationSettings(shop, merged);

  for (const key of ['dailySummary', 'quietHours']) {
    const zone = merged?.[key]?.timezone;
    if (zone !== undefined && !isValidTimeZone(zone)) {
      throw new NotificationSettingsError('Timezone must be a valid IANA timezone, e.g. Africa/Nairobi.');
    }
  }

  if (merged.quietHours?.enabled) {
    const start = parseTimeToMinutes(effective.quietHours.start);
    const end = parseTimeToMinutes(effective.quietHours.end);
    if (start == null || end == null || start === end) {
      throw new NotificationSettingsError('Quiet hours start and end must be different times.', 400, 'QUIET_HOURS_INVALID');
    }
  }

  const memberById = new Map((members ?? []).map((member) => [String(member._id), member]));

  for (const key of NOTIFICATION_EVENT_KEYS) {
    const def = getNotificationEvent(key);
    const config = effective.events[key];
    const explicitIds = config.recipients.userIds ?? [];
    let eligibleExplicit = 0;

    for (const id of explicitIds) {
      const member = memberById.get(String(id));
      if (!member || member.isActive === false) {
        throw new NotificationSettingsError(
          `One of the selected recipients for "${def.label}" is no longer an active member of this shop.`,
          400,
          'RECIPIENT_NOT_ACTIVE',
        );
      }
      if (def.ownerOnly && member.role !== 'owner') {
        throw new NotificationSettingsError(
          `"${def.label}" can only be sent to shop owners.`,
          400,
          'OWNER_ONLY_RECIPIENT',
        );
      }
      if (member.role !== 'owner' && !def.ownerOnly) {
        const required = def.permissions ?? [];
        if (required.length > 0) {
          const owned = memberPermissions(member);
          if (!required.some((permission) => owned.has(permission))) {
            throw new NotificationSettingsError(
              `The selected staff member does not have permission to receive "${def.label}".`,
              400,
              'RECIPIENT_NOT_AUTHORIZED',
            );
          }
        }
      }
      eligibleExplicit += 1;
    }

    if (def.mandatory || def.adminOverride || !config.enabled) continue;
    // System-targeted events (e.g. general) always target their explicit
    // recipient rather than resolving a shop-wide audience.
    if (def.defaultRecipients === 'target') continue;

    if (!config.channels.inApp && !config.channels.push) {
      throw new NotificationSettingsError(
        `Choose at least one delivery channel for "${def.label}" or turn the notification off.`,
        400,
        'NO_DELIVERY_CHANNEL',
      );
    }

    if (def.ownerOnly) {
      const explicitOwners = explicitIds.filter((id) => memberById.get(String(id))?.role === 'owner').length;
      if (!config.recipients.includeOwners && explicitOwners === 0) {
        throw new NotificationSettingsError(
          `Choose at least one owner recipient for "${def.label}".`,
          400,
          'NO_RECIPIENT_SELECTED',
        );
      }
    } else if (!config.recipients.includeOwners && eligibleExplicit === 0) {
      throw new NotificationSettingsError(
        `Choose at least one recipient for "${def.label}".`,
        400,
        'NO_RECIPIENT_SELECTED',
      );
    }
  }

  return { merged, effective };
};

const formatMember = (member) => ({
  _id: String(member._id),
  name: member.name ?? 'Team member',
  role: member.role === 'owner' ? 'owner' : 'staff',
  isActive: member.isActive !== false,
  permissions: Array.isArray(member.permissions) ? member.permissions : [],
});

const loadMembers = async (shopId) => {
  const members = await User.find({ shop: shopId })
    .select('_id name role isActive permissions')
    .lean();
  return members ?? [];
};

export const getOwnerNotificationSettings = async (shopId) => {
  const { shop, stored } = await loadShopAndStoredSettings(shopId);
  if (!shop) throw new NotificationSettingsError('Shop not found', 404, 'SHOP_NOT_FOUND');
  const settings = resolveNotificationSettings(shop, stored);
  const members = await loadMembers(shopId);
  return {
    settings,
    catalogue: publicCatalogue(),
    members: members.map(formatMember),
    meta: {
      country: shop.country ?? 'KE',
      legacyDailySummaryDefault: shop.shiftManagementEnabled === true,
      hasSavedSettings: !!stored,
    },
  };
};

export const updateOwnerNotificationSettings = async ({ shopId, shop, input, actor, req }) => {
  const { shop: shopDoc, stored } = shop
    ? { shop, stored: (await loadShopAndStoredSettings(shopId)).stored }
    : await loadShopAndStoredSettings(shopId);
  if (!shopDoc) throw new NotificationSettingsError('Shop not found', 404, 'SHOP_NOT_FOUND');
  const members = await loadMembers(shopId);
  const { merged } = validateNotificationSettings({ shop: shopDoc, stored, input, members });

  // Track when scheduled summaries were turned on so the scheduler does not
  // backfill historical business dates into a newly enabled shop.
  const previousExplicitlyEnabled = stored?.dailySummary?.enabled === true;
  const nextEnabled = merged.dailySummary?.enabled === true;
  let enabledAt = stored?.dailySummary?.enabledAt ?? null;
  if (!nextEnabled) {
    enabledAt = null;
  } else if (!previousExplicitlyEnabled || !enabledAt) {
    enabledAt = new Date();
  }
  merged.dailySummary = { ...merged.dailySummary, enabledAt };

  const setDoc = {
    events: merged.events,
    dailySummary: merged.dailySummary,
    quietHours: merged.quietHours,
    rules: merged.rules,
    updatedBy: actor._id,
  };
  const upsertSettings = () => NotificationSettings.findOneAndUpdate(
    { shop: shopId },
    { $set: setDoc },
    { new: true, upsert: true, setDefaultsOnInsert: true },
  ).lean();
  let saved;
  try {
    saved = await upsertSettings();
  } catch (err) {
    // Concurrent first-time saves can race the unique shop index; the loser
    // retries as a plain update of the now-existing document.
    if (err?.code !== 11000) throw err;
    saved = await NotificationSettings.findOneAndUpdate(
      { shop: shopId },
      { $set: setDoc },
      { new: true },
    ).lean();
  }

  clearNotificationSettingsCache(shopId);

  const changed = {
    events: Object.keys(input.events ?? {}),
    dailySummary: !!input.dailySummary,
    quietHours: !!input.quietHours,
    rules: !!input.rules,
  };
  await logAudit({
    shopId,
    userId: actor._id,
    action: 'notifications.settings.updated',
    entityType: 'NotificationSettings',
    entityId: saved?._id ?? shopId,
    details: { changed },
    req,
  });

  return {
    settings: resolveNotificationSettings(shopDoc, saved ?? stored),
    catalogue: publicCatalogue(),
    members: members.map(formatMember),
    meta: {
      country: shopDoc.country ?? 'KE',
      legacyDailySummaryDefault: shopDoc.shiftManagementEnabled === true,
      hasSavedSettings: true,
    },
  };
};

const userCanReceiveEvent = (user, eventDef) => {
  if (!user || !eventDef) return false;
  if (user.role === 'owner') return true;
  if (eventDef.ownerOnly) return false;
  const required = eventDef.permissions ?? [];
  if (required.length === 0) return true;
  const owned = new Set(user.permissions ?? []);
  return required.some((permission) => owned.has(permission));
};

export const getPersonalNotificationPreferences = (user) => ({
  mutedEventKeys: Array.isArray(user?.notificationPreferences?.mutedEventKeys)
    ? user.notificationPreferences.mutedEventKeys
    : [],
  catalogue: {
    categories: NOTIFICATION_CATEGORIES.map((key) => ({ key, label: publicCatalogue().categories.find((c) => c.key === key)?.label ?? key })),
    // Only optional events this member is actually authorized to receive.
    // Staff never see owner-only financial event types they cannot get.
    events: publicCatalogue().events.filter((event) => (
      !event.mandatory
      && !event.adminOverride
      && userCanReceiveEvent(user, getNotificationEvent(event.key))
    )),
  },
});

export const updatePersonalNotificationPreferences = async ({ user, input }) => {
  const requested = [...new Set(input.mutedEventKeys ?? [])];
  for (const key of requested) {
    if (!OPTIONAL_NOTIFICATION_EVENTS.includes(key) || !userCanReceiveEvent(user, getNotificationEvent(key))) {
      throw new NotificationSettingsError(
        'One of the selected alert types is not available for your account.',
        400,
        'PERSONAL_EVENT_NOT_AUTHORIZED',
      );
    }
  }
  const mutedEventKeys = requested;
  await User.updateOne(
    { _id: user._id, shop: user.shop?._id ?? user.shop },
    { $set: { 'notificationPreferences.mutedEventKeys': mutedEventKeys } },
  );
  return { mutedEventKeys };
};

/**
 * Resolves recipients from live shop membership + effective permissions and
 * delivers one event to each, honouring settings/quiet hours/personal mutes.
 * Never throws for delivery failures — the caller's business operation must
 * not fail because a notification could not be sent.
 */
export const notifyShopEvent = async ({
  shopId,
  eventKey,
  title,
  body,
  data = {},
  dedupeKey,
  targetUser = null,
  excludeUserId = null,
}) => {
  try {
    // No live database (unit tests with mocked models): never issue unmocked
    // membership queries or pretend a notification was sent.
    if (mongoose.connection.readyState !== 1) return { recipients: 0, skipped: true, reason: 'no_database' };
    const context = await loadNotificationContext(shopId);
    const def = getNotificationEvent(eventKey);
    const basePolicy = evaluateEventPolicy(context, eventKey, { notificationPreferences: {} });
    if (basePolicy.skip) return { recipients: 0, skipped: true, reason: basePolicy.reason };

    let recipients;
    if (def.mandatory && targetUser) {
      recipients = [targetUser];
    } else {
      const users = await User.find({ shop: shopId })
        .select('_id name shop role permissions isActive notificationPreferences')
        .lean();
      const config = context.settings.events[eventKey];
      recipients = selectRecipientUsers(users ?? [], def, config, { targetUser, excludeUserId });
    }
    if (recipients.length === 0) return { recipients: 0 };

    const results = [];
    for (const recipient of recipients) {
      const user = recipient.shop ? recipient : { ...recipient, shop: context.shop?._id ?? shopId };
      results.push(await sendPushToUser(
        user,
        {
          title,
          body,
          data: { ...data, type: eventKey },
          dedupeKey,
          eventKey,
        },
        context,
      ));
    }
    return { recipients: recipients.length, results };
  } catch (err) {
    console.error('[notifyShopEvent] failed', eventKey, err.message);
    return { recipients: 0, failed: true };
  }
};

export const getShopNotificationContext = async (shopId, options) => loadNotificationContext(shopId, options);

/**
 * Emits an owner-configured numeric-threshold event (e.g. refund above
 * KES X). No event is produced while the rule is unset (null).
 */
export const notifyThresholdRuleEvent = async ({
  shopId, ruleKey, amount, eventKey, title, body, data = {}, dedupeKey,
}) => {
  try {
    if (mongoose.connection.readyState !== 1) return { recipients: 0, skipped: true, reason: 'no_database' };
    const context = await loadNotificationContext(shopId, { bypassCache: true });
    const threshold = context.settings.rules?.[ruleKey];
    if (threshold == null || !(Number(amount) >= Number(threshold))) {
      return { recipients: 0, skipped: true, reason: 'below_threshold' };
    }
    if (!context.settings.events?.[eventKey]?.enabled) {
      return { recipients: 0, skipped: true, reason: 'disabled' };
    }
    return await notifyShopEvent({ shopId, eventKey, title, body, data, dedupeKey });
  } catch (err) {
    console.error('[notifyThresholdRuleEvent] failed', eventKey, err.message);
    return { recipients: 0, failed: true };
  }
};
