import {
  DAILY_SUMMARY_SECTION_KEYS,
  DEFAULT_DAILY_SUMMARY_SECTIONS,
  DEFAULT_DAILY_SUMMARY_TIME,
  DEFAULT_QUIET_END,
  DEFAULT_QUIET_START,
  NOTIFICATION_EVENT_KEYS,
  getNotificationEvent,
} from '../constants/notificationCatalogue.js';
import {
  countryTimeZone,
  isValidTimeZone,
  isWithinQuietHours,
  parseTimeToMinutes,
} from '../utils/timezones.js';

const boolOr = (value, fallback) => (typeof value === 'boolean' ? value : fallback);
const firstDefinedBoolean = (value, fallback) => (typeof value === 'boolean' ? value : fallback);

export const buildDefaultEventPreference = (eventKey, shop) => {
  const def = getNotificationEvent(eventKey);
  let enabled;
  if (def.mandatory) enabled = true;
  // Events whose default is null are opt-in (daily summary is governed by
  // dailySummary.enabled below, never by the unrelated shift-management flag).
  else if (def.defaultEnabled === null) enabled = false;
  else enabled = def.defaultEnabled !== false;
  if (def.adminOverride) enabled = true;
  return {
    enabled,
    channels: {
      inApp: def.mandatory || def.adminOverride ? true : !!def.defaultChannels.inApp,
      push: def.mandatory || def.adminOverride ? true : !!def.defaultChannels.push,
    },
    recipients: {
      includeOwners: def.mandatory || def.adminOverride ? false : !!def.defaultIncludeOwners,
      userIds: [],
    },
  };
};

/**
 * Resolves stored settings against catalogue defaults without mutating the
 * stored document. Daily summary delivery is governed solely by
 * `dailySummary.enabled` (opt-in, independent of shiftManagementEnabled); the
 * `daily_summary` event's enabled flag is always derived from it so there is
 * one source of truth.
 */
export const resolveNotificationSettings = (shop, stored) => {
  const shopDoc = shop ?? {};
  const storedEvents = stored?.events && typeof stored.events === 'object' ? stored.events : {};

  const storedSummary = stored?.dailySummary && typeof stored.dailySummary === 'object' ? stored.dailySummary : {};
  const storedSections = storedSummary.sections && typeof storedSummary.sections === 'object' ? storedSummary.sections : {};
  const sections = {};
  for (const key of DAILY_SUMMARY_SECTION_KEYS) {
    sections[key] = boolOr(storedSections[key], DEFAULT_DAILY_SUMMARY_SECTIONS[key]);
  }
  const dailySummaryTime = parseTimeToMinutes(storedSummary.time) != null
    ? storedSummary.time
    : DEFAULT_DAILY_SUMMARY_TIME;
  const defaultZone = countryTimeZone(shopDoc.country);
  const summaryTimezone = isValidTimeZone(storedSummary.timezone) ? storedSummary.timezone : defaultZone;
  const dailySummaryEnabled = firstDefinedBoolean(storedSummary.enabled, false);
  const enabledAt = (() => {
    if (!dailySummaryEnabled) return null;
    const raw = storedSummary.enabledAt;
    if (!raw) return null;
    const parsed = raw instanceof Date ? raw : new Date(raw);
    return Number.isNaN(parsed.getTime()) ? null : parsed.toISOString();
  })();

  const events = {};
  for (const key of NOTIFICATION_EVENT_KEYS) {
    const def = getNotificationEvent(key);
    const base = buildDefaultEventPreference(key, shopDoc);
    const saved = storedEvents[key] && typeof storedEvents[key] === 'object' ? storedEvents[key] : null;
    let enabled = boolOr(saved?.enabled, base.enabled);
    let inApp = boolOr(saved?.channels?.inApp, base.channels.inApp);
    let push = boolOr(saved?.channels?.push, base.channels.push);
    if (key === 'daily_summary') {
      // Single source of truth: the owner's daily-summary card governs this.
      enabled = dailySummaryEnabled;
    }
    if (def.mandatory) {
      enabled = true;
      inApp = true;
      push = true;
    }
    if (def.adminOverride) {
      enabled = true;
      inApp = true;
      push = true;
    }
    events[key] = {
      enabled,
      channels: { inApp, push },
      recipients: {
        includeOwners: boolOr(saved?.recipients?.includeOwners, base.recipients.includeOwners),
        userIds: Array.isArray(saved?.recipients?.userIds)
          ? saved.recipients.userIds.map((id) => String(id))
          : [],
      },
    };
  }

  const storedQuiet = stored?.quietHours && typeof stored.quietHours === 'object' ? stored.quietHours : {};
  const quietStart = parseTimeToMinutes(storedQuiet.start) != null ? storedQuiet.start : DEFAULT_QUIET_START;
  const quietEnd = parseTimeToMinutes(storedQuiet.end) != null ? storedQuiet.end : DEFAULT_QUIET_END;
  const quietTimezone = isValidTimeZone(storedQuiet.timezone) ? storedQuiet.timezone : summaryTimezone;

  const storedRules = stored?.rules && typeof stored.rules === 'object' ? stored.rules : {};
  const ruleNumber = (value) => (typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null);

  return {
    events,
    dailySummary: {
      enabled: dailySummaryEnabled,
      enabledAt,
      time: dailySummaryTime,
      timezone: summaryTimezone,
      sections,
      sectionsConfigured: Object.keys(storedSections).length > 0,
    },
    quietHours: {
      enabled: !!storedQuiet.enabled,
      start: quietStart,
      end: quietEnd,
      timezone: quietTimezone,
    },
    rules: {
      lowStockThreshold: ruleNumber(storedRules.lowStockThreshold),
      refundAlertThreshold: ruleNumber(storedRules.refundAlertThreshold),
      offlinePendingAlertMinutes: ruleNumber(storedRules.offlinePendingAlertMinutes),
    },
  };
};

/**
 * Decides whether an event should produce an inbox row and/or push for a
 * specific recipient. Pure function so delivery policy is unit-testable
 * without database or Firebase.
 */
export const evaluateEventPolicy = (context, eventKey, user, now = new Date()) => {
  const def = getNotificationEvent(eventKey);
  const settings = context?.settings;
  const config = settings?.events?.[eventKey] ?? buildDefaultEventPreference(eventKey, context?.shop);

  if (def.mandatory) {
    return {
      skip: false,
      eventKey,
      category: def.category,
      mandatory: true,
      adminOverride: false,
      inAppVisible: true,
      pushAllowed: true,
      deliveryStatus: 'pending',
      deliveryReason: null,
    };
  }
  if (def.adminOverride) {
    return {
      skip: false,
      eventKey,
      category: def.category,
      mandatory: false,
      adminOverride: true,
      inAppVisible: true,
      pushAllowed: true,
      deliveryStatus: 'pending',
      deliveryReason: null,
    };
  }

  if (!config.enabled) {
    return { skip: true, reason: 'disabled' };
  }
  const inApp = config.channels?.inApp !== false;
  const pushChannel = config.channels?.push !== false;
  if (!inApp && !pushChannel) {
    return { skip: true, reason: 'disabled' };
  }

  const mutedKeys = user?.notificationPreferences?.mutedEventKeys ?? [];
  const personalMuted = Array.isArray(mutedKeys) && mutedKeys.includes(eventKey);
  let pushAllowed = pushChannel && !personalMuted;
  let deliveryReason = null;
  if (personalMuted) deliveryReason = 'personal_mute';
  else if (!pushChannel) deliveryReason = 'push_disabled';

  let quiet = false;
  if (pushAllowed && settings?.quietHours?.enabled) {
    quiet = isWithinQuietHours(now, settings.quietHours, settings.quietHours.timezone);
    if (quiet) {
      pushAllowed = false;
      deliveryReason = 'quiet_hours';
    }
  }

  return {
    skip: false,
    eventKey,
    category: def.category,
    mandatory: false,
    adminOverride: false,
    inAppVisible: inApp,
    pushAllowed,
    deliveryStatus: pushAllowed ? 'pending' : 'skipped',
    deliveryReason,
    quiet,
  };
};

const staffHasEventPermission = (user, def) => {
  if (user?.role === 'owner') return true;
  if (def.ownerOnly) return false;
  if (!Array.isArray(def.permissions) || def.permissions.length === 0) return true;
  const owned = new Set(user?.permissions ?? []);
  return def.permissions.some((permission) => owned.has(permission));
};

/**
 * Resolves final recipients from actual active shop members, event catalogue
 * authorization and owner-selected recipient ids. Stored ids are re-validated
 * here at send time, so a user who was deactivated or lost permission stops
 * receiving the event immediately.
 */
export const selectRecipientUsers = (users, def, eventConfig, { targetUser = null, excludeUserId = null } = {}) => {
  if (def.mandatory) {
    if (!targetUser) return [];
    if (excludeUserId && String(targetUser._id) === String(excludeUserId)) return [];
    return [targetUser];
  }

  const active = (users ?? []).filter((user) => user && user.isActive !== false);
  const byId = new Map(active.map((user) => [String(user._id), user]));
  const selected = new Map();
  const explicitIds = new Set((eventConfig?.recipients?.userIds ?? []).map((id) => String(id)));
  const includeOwners = eventConfig?.recipients?.includeOwners !== false;

  if (def.ownerOnly) {
    // Owner-only events can only ever reach owners, whether via the broad
    // owner switch or an explicit owner id.
    for (const user of active) {
      if (user.role !== 'owner') continue;
      if (includeOwners || explicitIds.has(String(user._id))) {
        selected.set(String(user._id), user);
      }
    }
  } else {
    if (includeOwners) {
      for (const user of active) {
        if (user.role === 'owner') selected.set(String(user._id), user);
      }
    }
    for (const id of explicitIds) {
      const user = byId.get(id);
      if (!user) continue; // removed / deactivated / other shop — ignore safely
      if (user.role === 'owner' || staffHasEventPermission(user, def)) {
        selected.set(id, user);
      }
    }
  }

  if (excludeUserId) selected.delete(String(excludeUserId));
  return [...selected.values()];
};

export const enabledOptionalEvents = (settings) =>
  NOTIFICATION_EVENT_KEYS.filter((key) => {
    const def = getNotificationEvent(key);
    return !def.mandatory && !def.adminOverride && settings?.events?.[key]?.enabled;
  });
