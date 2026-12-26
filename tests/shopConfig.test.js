import { test, afterEach, mock } from 'node:test';
import assert from 'node:assert/strict';
import mongoose from 'mongoose';
import Shop from '../src/models/Shop.js';
import shopRoutes from '../src/routes/v1/shopRoutes.js';
import { ownerOnly } from '../src/middlewares/auth.js';
import { updateShopConfigSchema } from '../src/validations/shopValidation.js';
import { getShopConfig, updateShopConfig } from '../src/controllers/shopController.js';
import {
  SHOP_CONFIG_DEFAULTS,
  SHOP_CONFIG_FIELDS,
  PURCHASE_COST_ALLOCATION_METHODS,
  inspectShopConfig,
} from '../src/constants/shopConfig.js';

afterEach(() => {
  mock.restoreAll();
});

const OWNER_ID = new mongoose.Types.ObjectId();

const shopRaw = (overrides = {}) => ({
  _id: new mongoose.Types.ObjectId(),
  owner: OWNER_ID,
  name: 'Test Shop',
  address: '1 Market Road',
  county: 'Nairobi',
  subCounty: 'Westlands',
  phone: '0700000000',
  email: 'owner@example.com',
  taxRate: 16,
  country: 'KE',
  currency: 'KES',
  receiptThankYouNote: 'Asante',
  logoUrl: 'https://example.test/logo.png',
  motto: 'Quality goods',
  accentColor: '#0F766E',
  barcodeScanningEnabled: true,
  quotationTemplate: 'classic',
  isActive: true,
  aiEnabled: false,
  aiConsentVersion: 1,
  aiConsentAt: new Date('2026-01-01T00:00:00.000Z'),
  referredByCode: 'REF-SECRET',
  referredByType: 'shop',
  referredByShopId: new mongoose.Types.ObjectId(),
  referredByStaffId: new mongoose.Types.ObjectId(),
  referredByAgentId: new mongoose.Types.ObjectId(),
  myReferralCode: 'MINE-SECRET',
  referralRewardGranted: true,
  invoiceSeq: 42,
  quoteNumberSeq: 17,
  staffBillingRevision: 9,
  purchasingEnabled: false,
  shiftManagementEnabled: true,
  showStaffCommission: true,
  purchaseCostAllocationMethod: 'value',
  negativeStockAlertsEnabled: false,
  creditSettings: {
    enabled: true,
    defaultCreditLimit: 5000,
    defaultCollectionPeriodDays: 7,
    productPolicy: 'ALL_PRODUCTS',
    overduePolicy: 'BLOCK',
  },
  ...overrides,
});

const makeRes = () => {
  const res = {
    statusCode: 200,
    body: undefined,
    status(code) { res.statusCode = code; return res; },
    json(body) { res.body = body; return res; },
  };
  return res;
};

const mockLeanShop = (raw) => mock.method(Shop, 'findById', () => ({
  lean: async () => raw,
}));

// 1. New shop creation defaults
test('new shop documents receive the approved configuration defaults', () => {
  const shop = new Shop({ name: 'New Shop', owner: OWNER_ID });

  assert.equal(shop.purchasingEnabled, true);
  assert.equal(shop.shiftManagementEnabled, false);
  assert.equal(shop.showStaffCommission, false);
  assert.equal(shop.purchaseCostAllocationMethod, 'none');
  assert.equal(shop.negativeStockAlertsEnabled, true);

  for (const [field, expected] of Object.entries(SHOP_CONFIG_DEFAULTS)) {
    assert.equal(shop[field], expected, `${field} new-shop default`);
  }
  assert.deepEqual(
    Shop.schema.path('purchaseCostAllocationMethod').options.enum,
    PURCHASE_COST_ALLOCATION_METHODS,
  );

  const invalid = new Shop({
    name: 'Invalid Shop',
    owner: OWNER_ID,
    purchaseCostAllocationMethod: 'weighted',
  });
  assert.match(invalid.validateSync()?.message ?? '', /purchaseCostAllocationMethod/);
});

// 2. Legacy documents with valid existing values
test('legacy documents keep valid stored configuration values instead of new-shop defaults', () => {
  const legacy = Shop.hydrate(shopRaw({
    purchasingEnabled: false,
    shiftManagementEnabled: true,
    showStaffCommission: true,
    purchaseCostAllocationMethod: 'value',
  }));

  const { values, issues } = inspectShopConfig(legacy);

  assert.deepEqual(values, {
    purchasingEnabled: false,
    shiftManagementEnabled: true,
    showStaffCommission: true,
    purchaseCostAllocationMethod: 'value',
    negativeStockAlertsEnabled: false,
  });
  assert.deepEqual(issues, []);
});

// 3. Legacy documents missing each configuration field
test('each missing legacy configuration field resolves to the approved default without hydration filling it', () => {
  for (const field of SHOP_CONFIG_FIELDS) {
    const raw = shopRaw();
    delete raw[field];

    const legacy = Shop.hydrate(raw);

    assert.equal(legacy[field], undefined, `${field} must stay missing on hydration`);
    const { values, issues } = inspectShopConfig(legacy);
    assert.equal(values[field], SHOP_CONFIG_DEFAULTS[field], `${field} default`);
    assert.deepEqual(issues, [], `${field} missing is not invalid`);
  }
});

// 4. Legacy documents with invalid values
test('invalid legacy configuration values are preserved and reported, never silently replaced', () => {
  const raw = shopRaw({
    purchasingEnabled: 'yes',
    shiftManagementEnabled: null,
    showStaffCommission: 1,
    purchaseCostAllocationMethod: 'weighted',
  });

  const { values, issues } = inspectShopConfig(raw);

  assert.equal(values.purchasingEnabled, 'yes');
  assert.equal(values.shiftManagementEnabled, null);
  assert.equal(values.showStaffCommission, 1);
  assert.equal(values.purchaseCostAllocationMethod, 'weighted');
  assert.deepEqual(issues, [
    { field: 'purchasingEnabled', reason: 'invalid_type' },
    { field: 'shiftManagementEnabled', reason: 'invalid_type' },
    { field: 'showStaffCommission', reason: 'invalid_type' },
    { field: 'purchaseCostAllocationMethod', reason: 'invalid_value' },
  ]);

  const hydratedInvalidEnum = Shop.hydrate(shopRaw({
    purchaseCostAllocationMethod: 'weighted',
  }));
  const hydratedInspection = inspectShopConfig(hydratedInvalidEnum);
  assert.equal(hydratedInspection.values.purchaseCostAllocationMethod, 'weighted');
  assert.deepEqual(hydratedInspection.issues, [
    { field: 'purchaseCostAllocationMethod', reason: 'invalid_value' },
  ]);
});

// 5. Saving an unrelated field on a legacy document without changing configuration
test('saving an unrelated field leaves legacy configuration paths untouched on disk', async () => {
  let capturedUpdate;
  mock.method(Shop.collection, 'updateOne', async (_where, update) => {
    capturedUpdate = update;
    return { matchedCount: 1, modifiedCount: 1 };
  });

  const validLegacy = Shop.hydrate(shopRaw({
    purchasingEnabled: false,
    shiftManagementEnabled: true,
    showStaffCommission: true,
    purchaseCostAllocationMethod: 'value',
  }));
  validLegacy.name = 'Renamed Legacy';
  await validLegacy.save();

  assert.equal(capturedUpdate.$set.name, 'Renamed Legacy');
  for (const field of SHOP_CONFIG_FIELDS) {
    assert.equal(
      Object.hasOwn(capturedUpdate.$set, field),
      false,
      `${field} must not be rewritten on an unrelated save`,
    );
  }

  const missingLegacy = Shop.hydrate((() => {
    const raw = shopRaw();
    for (const field of SHOP_CONFIG_FIELDS) delete raw[field];
    return raw;
  })());
  missingLegacy.name = 'Missing Config Legacy';
  capturedUpdate = undefined;
  await missingLegacy.save();

  assert.equal(capturedUpdate.$set.name, 'Missing Config Legacy');
  for (const field of SHOP_CONFIG_FIELDS) {
    assert.equal(
      Object.hasOwn(capturedUpdate.$set, field),
      false,
      `${field} missing default must not be persisted by an unrelated save`,
    );
  }
});

test('saving an unrelated field refuses to overwrite an invalid legacy enum value', async () => {
  let writes = 0;
  mock.method(Shop.collection, 'updateOne', async () => {
    writes += 1;
    return { matchedCount: 1, modifiedCount: 1 };
  });

  const invalidLegacy = Shop.hydrate(shopRaw({
    purchaseCostAllocationMethod: 'weighted',
  }));
  invalidLegacy.name = 'Renamed Invalid Legacy';

  await assert.rejects(
    invalidLegacy.save(),
    /purchaseCostAllocationMethod/,
  );
  assert.equal(writes, 0, 'invalid legacy configuration must not be silently rewritten');
});

// 6. Updating and reading back all four configuration fields
test('updateShopConfig assigns, saves and returns all four configuration fields', async () => {
  const shop = Shop.hydrate(shopRaw());
  let saved = 0;
  shop.save = async () => { saved += 1; return shop; };
  mock.method(Shop, 'findById', async () => shop);

  const res = makeRes();
  await updateShopConfig({
    user: { role: 'owner', _id: OWNER_ID, shop: { _id: shop._id } },
    body: {
      purchasingEnabled: false,
      shiftManagementEnabled: true,
      showStaffCommission: true,
      purchaseCostAllocationMethod: 'quantity',
      negativeStockAlertsEnabled: true,
    },
  }, res);

  assert.equal(saved, 1);
  assert.equal(shop.purchasingEnabled, false);
  assert.equal(shop.shiftManagementEnabled, true);
  assert.equal(shop.showStaffCommission, true);
  assert.equal(shop.purchaseCostAllocationMethod, 'quantity');
  assert.equal(shop.negativeStockAlertsEnabled, true);
  assert.equal(res.body.success, true);
  assert.equal(res.body.data.purchasingEnabled, false);
  assert.equal(res.body.data.shiftManagementEnabled, true);
  assert.equal(res.body.data.showStaffCommission, true);
  assert.equal(res.body.data.purchaseCostAllocationMethod, 'quantity');
  assert.equal(res.body.data.negativeStockAlertsEnabled, true);
});

// 7. Rejecting invalid allocation values and malformed booleans
test('shop validation accepts booleans and approved allocation values only', () => {
  for (const method of PURCHASE_COST_ALLOCATION_METHODS) {
    const { error, value } = updateShopConfigSchema.validate({
      purchasingEnabled: true,
      shiftManagementEnabled: false,
      showStaffCommission: false,
      purchaseCostAllocationMethod: method,
    });
    assert.equal(error, undefined);
    assert.equal(value.purchaseCostAllocationMethod, method);
  }

  assert.match(
    updateShopConfigSchema.validate({ purchaseCostAllocationMethod: 'weighted' }).error?.message ?? '',
    /purchaseCostAllocationMethod/,
  );
  for (const field of ['purchasingEnabled', 'shiftManagementEnabled', 'showStaffCommission', 'negativeStockAlertsEnabled']) {
    assert.ok(updateShopConfigSchema.validate({ [field]: 'true' }).error, `${field} string must be rejected`);
  }
});

// 8 & 9. County/subCounty persistence, trimming and clearing with empty strings
test('county and subCounty persist trimmed strings and empty strings clear them', async () => {
  const shop = Shop.hydrate(shopRaw({ county: 'Nairobi', subCounty: 'Westlands' }));
  shop.save = async () => shop;
  mock.method(Shop, 'findById', async () => shop);

  const validated = updateShopConfigSchema.validate({
    county: '  Nakuru  ',
    subCounty: '  Naivasha  ',
  });
  assert.equal(validated.error, undefined);
  assert.equal(validated.value.county, 'Nakuru');
  assert.equal(validated.value.subCounty, 'Naivasha');

  let res = makeRes();
  await updateShopConfig({
    user: { role: 'owner', shop: { _id: shop._id } },
    body: validated.value,
  }, res);

  assert.equal(shop.county, 'Nakuru');
  assert.equal(shop.subCounty, 'Naivasha');
  assert.equal(res.body.data.county, 'Nakuru');
  assert.equal(res.body.data.subCounty, 'Naivasha');

  res = makeRes();
  await updateShopConfig({
    user: { role: 'owner', shop: { _id: shop._id } },
    body: { county: '', subCounty: '' },
  }, res);

  assert.equal(shop.county, '');
  assert.equal(shop.subCounty, '');
  assert.equal(res.body.data.county, '');
  assert.equal(res.body.data.subCounty, '');
});

// 10. Owner-only shop configuration updates
test('shop configuration updates remain owner-only', () => {
  const putRoute = shopRoutes.stack.find(
    (layer) => layer.route?.path === '/' && layer.route?.methods?.put,
  );
  assert.ok(putRoute, 'PUT /shop route must exist');
  assert.ok(
    putRoute.route.stack.some((layer) => layer.handle === ownerOnly),
    'PUT /shop must keep ownerOnly middleware',
  );

  let nextCalled = false;
  ownerOnly({ user: { role: 'owner' } }, makeRes(), () => { nextCalled = true; });
  assert.equal(nextCalled, true);

  const res = makeRes();
  ownerOnly({ user: { role: 'staff' } }, res, () => {
    assert.fail('staff must not pass ownerOnly');
  });
  assert.equal(res.statusCode, 403);
  assert.equal(res.body.success, false);
});

// 11. Sanitized staff GET response
test('staff GET returns a deliberate sanitized projection with feature-gating fields', async () => {
  const raw = shopRaw();
  mockLeanShop(raw);

  const res = makeRes();
  await getShopConfig({
    user: { role: 'staff', shop: { _id: raw._id } },
  }, res);

  assert.equal(res.body.success, true);
  assert.deepEqual(Object.keys(res.body.data).sort(), [
    '_id',
    'barcodeScanningEnabled',
    'creditSettings',
    'currency',
    'logoUrl',
    'motto',
    'name',
    'negativeStockAlertsEnabled',
    'paymentMethods',
    'phone',
    'purchaseCostAllocationMethod',
    'purchasingEnabled',
    'receiptThankYouNote',
    'shiftManagementEnabled',
    'showStaffCommission',
    'taxRate',
  ].sort());

  assert.equal(res.body.data.purchasingEnabled, false);
  assert.equal(res.body.data.shiftManagementEnabled, true);
  assert.equal(res.body.data.showStaffCommission, true);
  assert.equal(res.body.data.purchaseCostAllocationMethod, 'value');
  assert.equal(res.body.data.negativeStockAlertsEnabled, false);
  assert.equal(res.body.data.name, raw.name);
  assert.equal(res.body.data.currency, 'KES');
  assert.equal(res.body.data.taxRate, 16);
  assert.equal(res.body.data.barcodeScanningEnabled, true);
  assert.equal(res.body.data.creditSettings.enabled, true);
  assert.ok(res.body.data.paymentMethods.length > 0);
});

// 12. Sensitive unrelated Shop fields must not be exposed to staff
test('staff GET omits sensitive/internal Shop fields while owner GET retains them', async () => {
  const raw = shopRaw();
  mockLeanShop(raw);

  const staffRes = makeRes();
  await getShopConfig({
    user: { role: 'staff', shop: { _id: raw._id } },
  }, staffRes);

  const staffJson = JSON.stringify(staffRes.body.data);
  for (const field of [
    'owner', 'email', 'address', 'county', 'subCounty', 'country',
    'referredByCode', 'referredByType', 'referredByShopId', 'referredByStaffId',
    'referredByAgentId', 'myReferralCode', 'referralRewardGranted',
    'invoiceSeq', 'quoteNumberSeq', 'staffBillingRevision',
    'aiConsentVersion', 'aiConsentAt', 'isActive', 'accentColor',
  ]) {
    assert.equal(Object.hasOwn(staffRes.body.data, field), false, `${field} must not be in staff payload`);
  }
  for (const secret of ['REF-SECRET', 'MINE-SECRET', 'owner@example.com', '1 Market Road']) {
    assert.equal(staffJson.includes(secret), false, `staff payload leaked ${secret}`);
  }

  const ownerRes = makeRes();
  await getShopConfig({
    user: { role: 'owner', shop: { _id: raw._id } },
  }, ownerRes);

  assert.equal(String(ownerRes.body.data.owner), String(OWNER_ID));
  assert.equal(ownerRes.body.data.email, 'owner@example.com');
  assert.equal(ownerRes.body.data.referredByCode, 'REF-SECRET');
  assert.equal(ownerRes.body.data.invoiceSeq, 42);
  assert.equal(ownerRes.body.data.purchaseCostAllocationMethod, 'value');
});

test('GET reports invalid legacy values without replacing them', async () => {
  const raw = shopRaw({
    purchasingEnabled: 'yes',
    shiftManagementEnabled: null,
    showStaffCommission: 1,
    purchaseCostAllocationMethod: 'weighted',
  });
  mockLeanShop(raw);
  const warn = mock.method(console, 'warn', () => {});

  const res = makeRes();
  await getShopConfig({
    user: { role: 'owner', shop: { _id: raw._id } },
  }, res);

  assert.equal(res.body.data.purchasingEnabled, 'yes');
  assert.equal(res.body.data.shiftManagementEnabled, null);
  assert.equal(res.body.data.showStaffCommission, 1);
  assert.equal(res.body.data.purchaseCostAllocationMethod, 'weighted');
  assert.equal(warn.mock.callCount(), 1);
  const [message, details] = warn.mock.calls[0].arguments;
  assert.equal(message, '[shop-config] invalid legacy configuration');
  assert.equal(details.shopId, String(raw._id));
  assert.deepEqual(details.issues, [
    { field: 'purchasingEnabled', reason: 'invalid_type' },
    { field: 'shiftManagementEnabled', reason: 'invalid_type' },
    { field: 'showStaffCommission', reason: 'invalid_type' },
    { field: 'purchaseCostAllocationMethod', reason: 'invalid_value' },
  ]);
  assert.equal(JSON.stringify(details).includes('owner@example.com'), false);
});

// 13. Persistence across a fresh read / server restart simulation
test('updated configuration persists across a fresh hydrated read', async () => {
  const legacy = Shop.hydrate((() => {
    const raw = shopRaw();
    for (const field of SHOP_CONFIG_FIELDS) delete raw[field];
    raw.county = 'Nairobi';
    raw.subCounty = 'Westlands';
    return raw;
  })());

  let persistedRaw;
  legacy.save = async () => {
    persistedRaw = JSON.parse(JSON.stringify(legacy.toObject()));
    return legacy;
  };
  mock.method(Shop, 'findById', async () => legacy);

  const updateRes = makeRes();
  await updateShopConfig({
    user: { role: 'owner', shop: { _id: legacy._id } },
    body: {
      purchasingEnabled: false,
      shiftManagementEnabled: true,
      showStaffCommission: true,
      purchaseCostAllocationMethod: 'quantity',
      county: 'Mombasa',
      subCounty: 'Nyali',
    },
  }, updateRes);

  assert.equal(updateRes.statusCode, 200);
  assert.ok(persistedRaw);

  // Simulate a server restart + fresh database read of only what was saved.
  mock.restoreAll();
  mockLeanShop(persistedRaw);

  const freshRes = makeRes();
  await getShopConfig({
    user: { role: 'owner', shop: { _id: persistedRaw._id } },
  }, freshRes);

  assert.equal(freshRes.body.data.purchasingEnabled, false);
  assert.equal(freshRes.body.data.shiftManagementEnabled, true);
  assert.equal(freshRes.body.data.showStaffCommission, true);
  assert.equal(freshRes.body.data.purchaseCostAllocationMethod, 'quantity');
  assert.equal(freshRes.body.data.county, 'Mombasa');
  assert.equal(freshRes.body.data.subCounty, 'Nyali');

  const freshDoc = Shop.hydrate(persistedRaw);
  const freshInspection = inspectShopConfig(freshDoc);
  assert.equal(freshInspection.values.purchasingEnabled, false);
  assert.equal(freshInspection.values.shiftManagementEnabled, true);
  assert.equal(freshInspection.values.showStaffCommission, true);
  assert.equal(freshInspection.values.purchaseCostAllocationMethod, 'quantity');
  assert.deepEqual(freshInspection.issues, []);
});
