// Approved owner-level shop configuration defaults and validation helpers.
// New shops receive these defaults from the Shop schema. Legacy documents keep
// missing paths absent on disk; reads resolve defaults without writing them.
export const PURCHASE_COST_ALLOCATION_METHODS = Object.freeze(['none', 'quantity', 'value']);

export const SHOP_CONFIG_DEFAULTS = Object.freeze({
  purchasingEnabled: true,
  shiftManagementEnabled: false,
  showStaffCommission: false,
  purchaseCostAllocationMethod: 'none',
  negativeStockAlertsEnabled: true,
});

export const SHOP_CONFIG_FIELDS = Object.freeze(Object.keys(SHOP_CONFIG_DEFAULTS));

const BOOLEAN_CONFIG_FIELDS = Object.freeze([
  'purchasingEnabled',
  'shiftManagementEnabled',
  'showStaffCommission',
  'negativeStockAlertsEnabled',
]);

const plainShop = (shop) => (
  typeof shop?.toObject === 'function' ? shop.toObject() : (shop ?? {})
);

/**
 * Resolve the four configuration fields without mutating the source document.
 *
 * - Missing fields receive the approved default.
 * - Valid stored values are preserved exactly (even when they differ from the
 *   new-shop default).
 * - Invalid stored values are preserved in `values` and listed in `issues` so
 *   callers can report them without silently repairing or overwriting them.
 */
export const inspectShopConfig = (shop) => {
  const source = plainShop(shop);
  const values = {};
  const issues = [];

  for (const field of BOOLEAN_CONFIG_FIELDS) {
    const raw = source[field];
    if (raw === undefined) {
      values[field] = SHOP_CONFIG_DEFAULTS[field];
    } else if (typeof raw === 'boolean') {
      values[field] = raw;
    } else {
      values[field] = raw;
      issues.push({ field, reason: 'invalid_type' });
    }
  }

  const allocationMethod = source.purchaseCostAllocationMethod;
  if (allocationMethod === undefined) {
    values.purchaseCostAllocationMethod = SHOP_CONFIG_DEFAULTS.purchaseCostAllocationMethod;
  } else if (typeof allocationMethod !== 'string') {
    values.purchaseCostAllocationMethod = allocationMethod;
    issues.push({ field: 'purchaseCostAllocationMethod', reason: 'invalid_type' });
  } else if (!PURCHASE_COST_ALLOCATION_METHODS.includes(allocationMethod)) {
    values.purchaseCostAllocationMethod = allocationMethod;
    issues.push({ field: 'purchaseCostAllocationMethod', reason: 'invalid_value' });
  } else {
    values.purchaseCostAllocationMethod = allocationMethod;
  }

  return { values, issues };
};

export const resolveShopConfig = (shop) => inspectShopConfig(shop).values;
