/**
 * Server-side notification catalogue. Every supported event type lives here:
 * category, user-facing label, whether it can be disabled by a shop owner, and
 * which permissions make a staff member a legitimate recipient.
 *
 * Rules:
 * - `mandatory: true` events (account security / forced sign-out) can never be
 *   disabled, muted or quiet-hours-suppressed by shop settings or personal
 *   preferences.
 * - `adminOverride: true` events are platform broadcasts managed by the admin
 *   product; shop preferences do not suppress them.
 * - `ownerOnly: true` events may only ever target owners (never staff), even
 *   if a settings payload lists a staff member.
 * - For non-owner-only events, staff recipients must hold at least one of
 *   `permissions` (when listed). Owners are always authorized.
 * - Only events with a real producer in this codebase are listed. Offline
 *   queue / sync failures are client-local state and are surfaced by the
 *   mobile sync centre rather than fabricated server events.
 */
export const NOTIFICATION_CATEGORIES = Object.freeze([
  'sales',
  'inventory',
  'purchasing',
  'staff',
  'system',
]);

export const CATEGORY_LABELS = Object.freeze({
  sales: 'Sales',
  inventory: 'Inventory',
  purchasing: 'Purchasing',
  staff: 'Staff & security',
  system: 'System',
});

const both = Object.freeze({ inApp: true, push: true });

export const NOTIFICATION_EVENTS = Object.freeze({
  security_alert: {
    category: 'staff',
    label: 'Account security alerts',
    description: 'Password changes, sign-ins and account changes.',
    mandatory: true,
    defaultEnabled: true,
    defaultChannels: both,
    defaultIncludeOwners: false,
    defaultRecipients: 'target',
    ownerOnly: false,
    permissions: null,
  },
  force_logout: {
    category: 'staff',
    label: 'Remote sign-out',
    description: 'Sign-out requested by the owner or another device sign-in.',
    mandatory: true,
    defaultEnabled: true,
    defaultChannels: both,
    defaultIncludeOwners: false,
    defaultRecipients: 'target',
    ownerOnly: false,
    permissions: null,
  },
  negative_stock_alert: {
    category: 'inventory',
    label: 'Oversold / negative stock',
    description: 'A sale took a product below zero stock.',
    mandatory: false,
    defaultEnabled: true,
    defaultChannels: both,
    defaultIncludeOwners: true,
    defaultRecipients: 'owners',
    ownerOnly: false,
    permissions: ['view_products', 'edit_product_stock'],
  },
  depletion_alert: {
    category: 'inventory',
    label: 'Predicted stock-out',
    description: 'Products expected to run out within three days at current sales pace.',
    mandatory: false,
    defaultEnabled: true,
    defaultChannels: both,
    defaultIncludeOwners: true,
    defaultRecipients: 'owners',
    ownerOnly: false,
    permissions: ['view_products'],
  },
  low_stock_alert: {
    category: 'inventory',
    label: 'Low stock threshold',
    description: 'Products at or below the shop low-stock threshold.',
    mandatory: false,
    defaultEnabled: true,
    defaultChannels: both,
    defaultIncludeOwners: true,
    defaultRecipients: 'owners',
    ownerOnly: false,
    permissions: ['view_products'],
  },
  staff_access_changed: {
    category: 'staff',
    label: 'Staff account changes',
    description: 'Staff added, deactivated, removed or had permissions changed.',
    mandatory: false,
    defaultEnabled: true,
    defaultChannels: both,
    defaultIncludeOwners: true,
    defaultRecipients: 'owners',
    ownerOnly: true,
    permissions: null,
  },
  purchase_recorded: {
    category: 'purchasing',
    label: 'Purchase recorded / stock received',
    description: 'A purchase or stock receipt was recorded.',
    mandatory: false,
    defaultEnabled: true,
    defaultChannels: both,
    defaultIncludeOwners: true,
    defaultRecipients: 'owners',
    ownerOnly: false,
    permissions: ['view_purchases'],
  },
  purchase_pending_approval: {
    category: 'purchasing',
    label: 'Purchase awaiting approval',
    description: 'A staff purchase is waiting for owner approval before stock updates.',
    mandatory: false,
    defaultEnabled: true,
    defaultChannels: both,
    defaultIncludeOwners: true,
    defaultRecipients: 'owners',
    ownerOnly: true,
    permissions: null,
  },
  refund_void_alert: {
    category: 'sales',
    label: 'Refund / void above threshold',
    description: 'A refund or void at or above the shop refund alert threshold.',
    mandatory: false,
    defaultEnabled: true,
    defaultChannels: both,
    defaultIncludeOwners: true,
    defaultRecipients: 'owners',
    ownerOnly: true,
    permissions: null,
  },
  daily_sales_anomaly: {
    category: 'sales',
    label: 'Unusual daily sales',
    description: 'Sales significantly above or below the shop’s usual daily average.',
    mandatory: false,
    defaultEnabled: true,
    defaultChannels: both,
    defaultIncludeOwners: true,
    defaultRecipients: 'owners',
    ownerOnly: true,
    permissions: null,
  },
  payment_received: {
    category: 'sales',
    label: 'M-Pesa payment received',
    description: 'Confirmed M-Pesa payment recorded for a sale.',
    mandatory: false,
    defaultEnabled: true,
    defaultChannels: both,
    defaultIncludeOwners: true,
    defaultRecipients: 'owners',
    ownerOnly: true,
    permissions: null,
  },
  credit_overdue: {
    category: 'sales',
    label: 'Credit overdue',
    description: 'Customer credit debts that have passed their due date.',
    mandatory: false,
    defaultEnabled: true,
    defaultChannels: both,
    defaultIncludeOwners: true,
    defaultRecipients: 'owners',
    ownerOnly: true,
    permissions: null,
  },
  daily_summary: {
    category: 'system',
    label: 'Daily business summary',
    description: 'End-of-day totals, payment breakdown, alerts and sections chosen by the owner.',
    mandatory: false,
    defaultEnabled: null, // resolved from legacy shiftManagementEnabled unless explicitly set
    defaultChannels: both,
    defaultIncludeOwners: true,
    defaultRecipients: 'owners',
    ownerOnly: true,
    permissions: null,
  },
  shift_closed: {
    category: 'system',
    label: 'Shift closed',
    description: 'A staff shift was closed and the drawer summary is ready.',
    mandatory: false,
    defaultEnabled: true,
    defaultChannels: both,
    defaultIncludeOwners: true,
    defaultRecipients: 'owners',
    ownerOnly: true,
    permissions: null,
  },
  subscription_reminder: {
    category: 'system',
    label: 'Subscription reminders',
    description: 'Renewal and grace-period reminders for the shop subscription.',
    mandatory: false,
    defaultEnabled: true,
    defaultChannels: both,
    defaultIncludeOwners: true,
    defaultRecipients: 'owners',
    ownerOnly: true,
    permissions: null,
  },
  campaign: {
    category: 'system',
    label: 'Platform announcements',
    description: 'Messages sent by the Duqana platform team to selected shops.',
    mandatory: false,
    adminOverride: true,
    defaultEnabled: true,
    defaultChannels: both,
    defaultIncludeOwners: false,
    defaultRecipients: 'target',
    ownerOnly: false,
    permissions: null,
  },
  general: {
    category: 'system',
    label: 'General notifications',
    description: 'Other operational notifications.',
    mandatory: false,
    defaultEnabled: true,
    defaultChannels: both,
    defaultIncludeOwners: false,
    defaultRecipients: 'target',
    ownerOnly: false,
    permissions: null,
  },
});

export const NOTIFICATION_EVENT_KEYS = Object.freeze(Object.keys(NOTIFICATION_EVENTS));
export const MANDATORY_NOTIFICATION_EVENTS = Object.freeze(
  NOTIFICATION_EVENT_KEYS.filter((key) => NOTIFICATION_EVENTS[key].mandatory),
);
export const OPTIONAL_NOTIFICATION_EVENTS = Object.freeze(
  NOTIFICATION_EVENT_KEYS.filter((key) => !NOTIFICATION_EVENTS[key].mandatory && !NOTIFICATION_EVENTS[key].adminOverride),
);

export const DAILY_SUMMARY_SECTION_KEYS = Object.freeze([
  'sales',
  'payments',
  'discountsRefunds',
  'inventoryAlerts',
  'purchasing',
  'topProducts',
  'staffPerformance',
  'slowMovers',
]);

export const DEFAULT_DAILY_SUMMARY_SECTIONS = Object.freeze(
  Object.fromEntries(DAILY_SUMMARY_SECTION_KEYS.map((key) => [key, true])),
);

export const DEFAULT_DAILY_SUMMARY_TIME = '21:30';
export const DEFAULT_QUIET_START = '22:00';
export const DEFAULT_QUIET_END = '07:00';
export const DEFAULT_OFFLINE_PENDING_ALERT_MINUTES = 30;

export const getNotificationEvent = (eventKey) =>
  NOTIFICATION_EVENTS[eventKey] ?? NOTIFICATION_EVENTS.general;

export const getEventKeysForCategory = (category) =>
  NOTIFICATION_EVENT_KEYS.filter((key) => getNotificationEvent(key).category === category);

export const publicCatalogue = () => ({
  categories: NOTIFICATION_CATEGORIES.map((key) => ({ key, label: CATEGORY_LABELS[key] })),
  events: NOTIFICATION_EVENT_KEYS.map((key) => {
    const def = NOTIFICATION_EVENTS[key];
    return {
      key,
      category: def.category,
      label: def.label,
      description: def.description,
      mandatory: !!def.mandatory,
      adminOverride: !!def.adminOverride,
      ownerOnly: !!def.ownerOnly,
      permissions: def.permissions ?? [],
      defaultEnabled: def.defaultEnabled,
      defaultChannels: def.defaultChannels,
      defaultIncludeOwners: def.defaultIncludeOwners,
    };
  }),
});
