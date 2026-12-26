import { test, mock, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import Product from '../src/models/Product.js';
import Sale from '../src/models/Sale.js';
import {
  classifyProductStock,
  getInventoryOverview,
  stockStatusForQuantity,
  summarizeInventory,
} from '../src/services/stockStateService.js';
import { getDepletionAnalytics } from '../src/services/depletionService.js';

afterEach(() => mock.restoreAll());

const PRODUCTS = [
  { _id: 'standard', name: 'Standard', productType: 'standard', quantity: 10, lowStockAlert: 5, costPrice: 4, sellingPrice: 10, trackInventory: true },
  { _id: 'variable', name: 'Variable', productType: 'variable', quantity: 0, lowStockAlert: 2, costPrice: 6, sellingPrice: 12, trackInventory: true },
  { _id: 'weighted', name: 'Weighted', productType: 'weighted', quantity: 2.5, lowStockAlert: 3, costPrice: 2, sellingPrice: 5, trackInventory: true },
  { _id: 'refillable', name: 'Refillable', productType: 'refillable', quantity: -1.5, lowStockAlert: 1, costPrice: 3, sellingPrice: 7, trackInventory: true },
  { _id: 'service', name: 'Service', productType: 'service', quantity: 99, lowStockAlert: 5, costPrice: 0, sellingPrice: 500, trackInventory: false },
  { _id: 'bundle', name: 'Bundle', productType: 'bundle', quantity: 12, lowStockAlert: 5, costPrice: 1, sellingPrice: 50, trackInventory: false },
  {
    _id: 'configurable',
    name: 'Variants',
    productType: 'configurable',
    quantity: 0,
    lowStockAlert: 5,
    costPrice: 0,
    sellingPrice: 0,
    trackInventory: false,
    variants: [
      { _id: 'v1', name: 'Small', quantity: 8, lowStockAlert: 2, costPrice: 10, sellingPrice: 20 },
      { _id: 'v2', name: 'Large', quantity: 1, lowStockAlert: 2, costPrice: 12, sellingPrice: 25 },
    ],
  },
];

test('stock state: all seven product types classify consistently', () => {
  const byId = Object.fromEntries(PRODUCTS.map((p) => [p._id, classifyProductStock(p)]));

  assert.equal(byId.standard.status, 'healthy');
  assert.equal(byId.standard.tracked, true);
  assert.equal(byId.variable.status, 'out_of_stock');
  assert.equal(byId.weighted.status, 'low');
  assert.equal(byId.weighted.quantity, 2.5);
  assert.equal(byId.refillable.status, 'negative');
  assert.equal(byId.service.status, 'not_tracked');
  assert.equal(byId.service.tracked, false);
  assert.equal(byId.bundle.status, 'not_tracked');
  assert.equal(byId.bundle.tracked, false);
  assert.equal(byId.configurable.status, 'low');
  assert.equal(byId.configurable.tracked, true);
  assert.equal(byId.configurable.quantity, 9);
  assert.deepEqual(
    byId.configurable.variants.map((v) => [v._id, v.status]),
    [['v1', 'healthy'], ['v2', 'low']],
  );
});

test('stock state: configurable status escalates to oversold and out-of-stock', () => {
  const base = { productType: 'configurable', trackInventory: false };
  assert.equal(classifyProductStock({
    ...base,
    variants: [{ _id: 'v1', name: 'A', quantity: 5, lowStockAlert: 1 }, { _id: 'v2', name: 'B', quantity: -2, lowStockAlert: 1 }],
  }).status, 'negative');
  assert.equal(classifyProductStock({
    ...base,
    variants: [{ _id: 'v1', name: 'A', quantity: 0, lowStockAlert: 1 }, { _id: 'v2', name: 'B', quantity: 0, lowStockAlert: 1 }],
  }).status, 'out_of_stock');
});

test('stock state: lowStockAlert 0 is respected instead of being replaced by the default', () => {
  assert.equal(classifyProductStock({ productType: 'standard', quantity: 1, lowStockAlert: 0, trackInventory: true }).status, 'healthy');
  assert.equal(classifyProductStock({ productType: 'standard', quantity: 0, lowStockAlert: 0, trackInventory: true }).status, 'out_of_stock');
  assert.equal(stockStatusForQuantity(-1, 0), 'negative');
  assert.equal(stockStatusForQuantity(0, 0), 'out_of_stock');
});

test('inventory summary: counts, valuation and item lists share one definition', () => {
  const summary = summarizeInventory(PRODUCTS);

  assert.equal(summary.totalProducts, 7);
  assert.equal(summary.trackedProducts, 5); // standard, variable, weighted, refillable, configurable
  assert.equal(summary.lowOnlyCount, 2); // weighted + configurable
  assert.equal(summary.outOfStockCount, 1); // variable
  assert.equal(summary.negativeStockCount, 1); // refillable
  assert.equal(summary.lowStockCount, 4);

  // Cost: standard 40 + variable 0 + weighted 5 + refillable -4.5 + configurable (8*10 + 1*12) = 132.5
  assert.equal(summary.stockAtCost, 132.5);
  // Potential: 100 + 0 + 12.5 + -10.5 + (8*20 + 1*25) = 287
  assert.equal(summary.potentialSalesValue, 287);
  assert.deepEqual(
    summary.lowStockItems.map((item) => [item._id, item.status]),
    [['refillable', 'negative'], ['variable', 'out_of_stock'], ['weighted', 'low'], ['configurable', 'low']],
  );
  assert.deepEqual(summary.negativeStockItems.map((item) => item._id), ['refillable']);
});

test('getInventoryOverview reads the product collection once and delegates to the shared summary', async () => {
  mock.method(Product, 'find', () => ({ lean: async () => PRODUCTS }));
  const summary = await getInventoryOverview('shop1');
  assert.equal(summary.totalProducts, 7);
  assert.equal(summary.negativeStockCount, 1);
});

test('depletion: analytics use variants for configurable products and skip bundles/untracked services', async () => {
  const products = [
    { _id: 'std', name: 'Bread', category: 'food', productType: 'standard', trackInventory: true, quantity: 5, lowStockAlert: 2 },
    {
      _id: 'cfg', name: 'Shirt', category: 'clothes', productType: 'configurable', trackInventory: false,
      variants: [
        { _id: 'v1', name: 'Small', quantity: 3, lowStockAlert: 1 },
        { _id: 'v2', name: 'Large', quantity: 0, lowStockAlert: 1 },
      ],
    },
    { _id: 'bun', name: 'Combo', category: 'food', productType: 'bundle', trackInventory: false, quantity: 100, lowStockAlert: 1 },
    { _id: 'svc', name: 'Cut', category: 'services', productType: 'service', trackInventory: false, quantity: 99, lowStockAlert: 1 },
  ];
  mock.method(Product, 'find', () => ({ lean: async () => products }));
  mock.method(Sale, 'aggregate', async () => [{
    movements: [
      { _id: { productId: 'std', variantId: null }, unitsSold: 30 },
      { _id: { productId: 'cfg', variantId: 'v1' }, unitsSold: 60 },
    ],
    legacyItems: [],
  }]);

  const result = await getDepletionAnalytics('64b000000000000000000001', { windowDays: 30 });
  assert.deepEqual(result.items.map((i) => i.name).sort(), ['Bread', 'Shirt (Large)', 'Shirt (Small)']);

  const bread = result.items.find((i) => i.name === 'Bread');
  assert.equal(bread.avgDailyVelocity, 1);
  assert.equal(bread.daysUntilStockout, 5);

  const small = result.items.find((i) => i.name === 'Shirt (Small)');
  assert.equal(small.quantity, 3);
  assert.equal(small.avgDailyVelocity, 2);
  assert.equal(small.daysUntilStockout, 1.5);
  assert.equal(small.variantId, 'v1');

  const large = result.items.find((i) => i.name === 'Shirt (Large)');
  assert.equal(large.quantity, 0);
  assert.equal(large.daysUntilStockout, null);
});

test('depletion: bundle component consumption counts toward component velocity without counting the bundle parent', async () => {
  const products = [
    { _id: 'comp', name: 'Soda', category: 'drinks', productType: 'standard', trackInventory: true, quantity: 10, lowStockAlert: 2 },
    {
      _id: 'bundle', name: 'Snack Combo', category: 'drinks', productType: 'bundle', trackInventory: false,
      quantity: 100, lowStockAlert: 1, bundleItems: [{ product: 'comp', quantity: 2 }],
    },
  ];
  mock.method(Product, 'find', () => ({ lean: async () => products }));
  mock.method(Sale, 'aggregate', async () => [{
    // Movements include component consumption from bundles and direct sales.
    movements: [
      { _id: { productId: 'comp', variantId: null }, unitsSold: 8 },
    ],
    // Legacy bundle items fall back to line items; bundle parent must never be counted as stock.
    legacyItems: [
      { _id: { productId: 'bundle', variantId: null }, unitsSold: 5 },
      { _id: { productId: 'comp', variantId: null }, unitsSold: 2 },
    ],
  }]);

  const result = await getDepletionAnalytics('64b000000000000000000001', { windowDays: 30 });
  assert.deepEqual(result.items.map((i) => i.name), ['Soda']);
  const soda = result.items[0];
  assert.equal(soda.unitsSold, 10, 'new movement sales + legacy direct sales are summed, bundle parent excluded');
  assert.equal(soda.avgDailyVelocity, 10 / 30);
  assert.equal(soda.daysUntilStockout, 30);
});

test('depletion: legacy lines without movement snapshots are deterministically counted or explicitly reported unreconstructable', async () => {
  const products = [
    { _id: 'direct', name: 'Bread', category: 'food', productType: 'standard', trackInventory: true, quantity: 10, lowStockAlert: 2 },
    { _id: 'bundle', name: 'Old Combo', category: 'food', productType: 'bundle', trackInventory: false, quantity: 0, lowStockAlert: 1 },
  ];
  mock.method(Product, 'find', () => ({ lean: async () => products }));
  mock.method(Sale, 'aggregate', async () => [{
    movements: [],
    legacyItems: [
      { _id: { productId: 'direct', variantId: null }, unitsSold: 3 },
      { _id: { productId: 'bundle', variantId: null }, unitsSold: 2 },
      { _id: { productId: 'deleted-product', variantId: null }, unitsSold: 1 },
    ],
    legacyLines: [
      { productId: 'direct', productName: 'Bread', productType: 'standard', quantity: 3 },
      { productId: 'bundle', productName: 'Old Combo', productType: 'bundle', quantity: 2 },
      { productId: 'deleted-product', productName: 'Removed Item', productType: 'standard', quantity: 1 },
    ],
  }]);

  const result = await getDepletionAnalytics('64b000000000000000000001', { windowDays: 30 });
  assert.deepEqual(result.items.map((i) => i.name), ['Bread']);
  assert.equal(result.items[0].unitsSold, 3, 'direct legacy line counted once');
  assert.deepEqual(result.legacyReconstruction.unreconstructableBundles, [{
    productId: 'bundle', productName: 'Old Combo', quantity: 2, lineCount: 1,
  }]);
  assert.deepEqual(result.legacyReconstruction.unreconstructableMissingProducts, [{
    productId: 'deleted-product', productName: 'Removed Item', quantity: 1, lineCount: 1,
  }]);
});
