import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  isTrackInventoryEnabled,
  productTracksInventory,
} from '../src/utils/trackInventory.js';
import { resolveSaleLine } from '../src/services/pricingEngine.js';
import { resolvePurchaseTarget } from '../src/services/purchaseStockService.js';
import { classifyProductStock } from '../src/services/stockStateService.js';
import { restoreSaleStock } from '../src/services/saleStockService.js';
import Product from '../src/models/Product.js';
import { mock, afterEach } from 'node:test';

afterEach(() => mock.restoreAll());

test('trackInventory contract: missing legacy field defaults to tracked; only explicit false is untracked', () => {
  assert.equal(isTrackInventoryEnabled(undefined), true);
  assert.equal(isTrackInventoryEnabled(null), true);
  assert.equal(isTrackInventoryEnabled(true), true);
  assert.equal(isTrackInventoryEnabled(false), false);
  assert.equal(productTracksInventory({}), true);
  assert.equal(productTracksInventory({ trackInventory: undefined }), true);
  assert.equal(productTracksInventory({ trackInventory: true }), true);
  assert.equal(productTracksInventory({ trackInventory: false }), false);
});

test('legacy missing trackInventory deducts and restores under the same rule as explicit true', async () => {
  const base = {
    _id: 'p1',
    name: 'Legacy Bread',
    productType: 'standard',
    sellingPrice: 50,
    costPrice: 30,
    quantity: 1,
    promotions: [],
  };
  const ctx = () => ({ shop: 'shop1', session: null, productCache: new Map(), negativeStockAlerts: [] });

  const missing = { ...base };
  const missingAlerts = [];
  await resolveSaleLine(missing, { quantity: 2 }, ctx());
  assert.equal(missing.quantity, -1, 'missing trackInventory behaves as tracked/default true');

  const explicitTrue = { ...base, trackInventory: true };
  await resolveSaleLine(explicitTrue, { quantity: 2 }, ctx());
  assert.equal(explicitTrue.quantity, -1);

  const explicitFalse = { ...base, trackInventory: false };
  await resolveSaleLine(explicitFalse, { quantity: 2 }, ctx());
  assert.equal(explicitFalse.quantity, 1, 'explicit false remains untracked');

  assert.equal(classifyProductStock({ ...base, trackInventory: undefined }).tracked, true);
  assert.equal(classifyProductStock({ ...base, trackInventory: false }).status, 'not_tracked');
  void missingAlerts;
});

test('legacy missing trackInventory is purchasable while explicit false is rejected', () => {
  const base = {
    _id: 'p1',
    name: 'Legacy Bread',
    productType: 'standard',
    quantity: 0,
    variants: [],
  };
  assert.equal(resolvePurchaseTarget({ ...base }, { quantity: 1 })._id, 'p1');
  assert.equal(resolvePurchaseTarget({ ...base, trackInventory: true }, { quantity: 1 })._id, 'p1');
  assert.throws(
    () => resolvePurchaseTarget({ ...base, trackInventory: false }, { quantity: 1 }),
    /does not track inventory/i,
  );
});

test('legacy sale stock restoration treats missing trackInventory as tracked and explicit false as untracked', async () => {
  const makeDoc = (over = {}) => ({
    _id: 'p1',
    shop: 'shop1',
    productType: 'standard',
    quantity: 5,
    save: async () => {},
    ...over,
  });
  const legacySale = {
    shop: 'shop1',
    items: [{ productId: 'p1', quantity: 2, productType: 'standard' }],
  };

  const missingDoc = makeDoc({});
  mock.method(Product, 'findOne', () => ({ session: async () => missingDoc }));
  await restoreSaleStock(legacySale, null);
  assert.equal(missingDoc.quantity, 7, 'missing trackInventory restores like default true');

  mock.restoreAll();
  const falseDoc = makeDoc({ trackInventory: false });
  mock.method(Product, 'findOne', () => ({ session: async () => falseDoc }));
  await restoreSaleStock(legacySale, null);
  assert.equal(falseDoc.quantity, 5, 'explicit false is not restored as tracked stock');

  mock.restoreAll();
  const trueDoc = makeDoc({ trackInventory: true });
  mock.method(Product, 'findOne', () => ({ session: async () => trueDoc }));
  await restoreSaleStock(legacySale, null);
  assert.equal(trueDoc.quantity, 7);
});
