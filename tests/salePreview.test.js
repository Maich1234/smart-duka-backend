import { test, mock, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import mongoose from 'mongoose';
import Product from '../src/models/Product.js';
import Sale from '../src/models/Sale.js';
import { previewSaleTotal } from '../src/services/salePreviewService.js';
import { resolveSaleLine } from '../src/services/pricingEngine.js';
import { createSale, notifyOwnersNegativeStock } from '../src/controllers/saleController.js';
import User from '../src/models/User.js';
import Notification from '../src/models/Notification.js';

process.env.RECEIPT_TOKEN_SECRET ||= 'test-secret';
afterEach(() => mock.restoreAll());

const makeRes = () => ({
  statusCode: 200,
  body: undefined,
  status(code) { this.statusCode = code; return this; },
  json(body) { this.body = body; return this; },
});

const stubNegativeSale = () => {
  const product = {
    _id: new mongoose.Types.ObjectId(),
    name: 'Bread',
    productType: 'standard',
    sellingPrice: 100,
    costPrice: 60,
    quantity: 1,
    trackInventory: true,
    promotions: [],
    save: async () => {},
  };
  mock.method(Product, 'find', () => ({ session: async () => [product] }));
  mock.method(Sale, 'create', async ([doc]) => [{ ...doc, _id: 'sale1', toObject: () => ({ ...doc, _id: 'sale1' }) }]);
  mock.method(mongoose, 'startSession', async () => ({
    withTransaction: async (fn) => fn(),
    endSession() {},
  }));
  return product;
};

const saleRequest = (overrides = {}) => ({
  user: {
    _id: 'u1',
    name: 'Amina',
    role: 'staff',
    commissionEligible: false,
    permissions: ['record_sale'],
    shop: {
      _id: 'shop1',
      currency: 'KES',
      paymentMethods: [{ key: 'cash', enabled: true }],
      shiftManagementEnabled: false,
      negativeStockAlertsEnabled: true,
      ...overrides.shop,
    },
  },
  body: {
    items: [{ productId: overrides.productId, quantity: 2 }],
    paymentMethod: 'cash',
  },
  headers: {},
});

const productFindReturning = (rows) => mock.method(Product, 'find', () => ({
  lean: async () => rows,
  session: async () => rows,
}));

test('preview: server preview applies the same promotions as checkout and detects quotation drift', async () => {
  const cola = {
    _id: 'p1',
    name: 'Cola',
    productType: 'standard',
    sellingPrice: 100,
    costPrice: 60,
    quantity: 10,
    trackInventory: true,
    promotions: [{ label: '2+1', buyQty: 2, freeQty: 1, isActive: true }],
  };
  productFindReturning([cola]);
  const preview = await previewSaleTotal({
    shop: 'shop1',
    items: [{ productId: 'p1', quantity: 3, unitPrice: 100 }],
  });
  assert.equal(preview.total, 200, '3 colas under 2+1 costs 2');

  // The old quotation total (300) no longer matches current promotion price.
  assert.notEqual(preview.total, 300);
});

test('preview: legacy promotions on composite products are ignored like checkout', async () => {
  const bundle = {
    _id: 'b1',
    name: 'Combo',
    productType: 'bundle',
    sellingPrice: 250,
    costPrice: 0,
    quantity: 0,
    trackInventory: false,
    promotions: [{ label: 'legacy', buyQty: 1, freeQty: 1, isActive: true }],
    bundleItems: [{ product: 'c1', quantity: 1 }],
  };
  const component = { _id: 'c1', name: 'Item', productType: 'standard', sellingPrice: 100, costPrice: 50, quantity: 10, trackInventory: true };
  productFindReturning([bundle, component]);

  const preview = await previewSaleTotal({ shop: 'shop1', items: [{ productId: 'b1', quantity: 2 }] });
  assert.equal(preview.total, 500, 'bundle carries no promotion discount');
});

test('preview: configurable variant line prices from the selected variant for payment-intent checks', async () => {
  const variants = [
    { _id: 'v1', name: 'Small', sellingPrice: 200, costPrice: 100, quantity: 5 },
    { _id: 'v2', name: 'Large', sellingPrice: 450, costPrice: 300, quantity: 3 },
  ];
  const product = {
    _id: 'p1',
    name: 'Shirt',
    productType: 'configurable',
    sellingPrice: 0,
    costPrice: 0,
    quantity: 0,
    trackInventory: false,
    promotions: [],
    variants,
  };
  productFindReturning([product]);
  const preview = await previewSaleTotal({
    shop: 'shop1',
    items: [{ productId: 'p1', variantId: 'v2', quantity: 2, unitPrice: 999 }],
  });
  assert.equal(preview.total, 900);
  assert.equal(String(preview.lines[0].variantId), 'v2');
  assert.equal(preview.lines[0].unitPrice, 450);
});

test('pricing: negative-stock alerts fire only when crossing below zero', async () => {
  const product = {
    _id: 'p1',
    name: 'Bread',
    productType: 'standard',
    sellingPrice: 50,
    costPrice: 30,
    quantity: 1,
    trackInventory: true,
    promotions: [],
  };
  const ctx = () => ({ shop: 'shop1', session: null, productCache: new Map(), negativeStockAlerts: [] });

  const first = ctx();
  await resolveSaleLine(product, { quantity: 2 }, first);
  assert.equal(product.quantity, -1);
  assert.deepEqual(first.negativeStockAlerts, [{ productName: 'Bread', resultingQuantity: -1 }]);

  const second = ctx();
  await resolveSaleLine(product, { quantity: 1 }, second);
  assert.equal(product.quantity, -2);
  assert.deepEqual(second.negativeStockAlerts, [], 'already-negative stock does not re-alert');

  product.quantity = 2; // stock restored above zero re-arms the crossing
  const third = ctx();
  await resolveSaleLine(product, { quantity: 3 }, third);
  assert.deepEqual(third.negativeStockAlerts, [{ productName: 'Bread', resultingQuantity: -1 }]);
});

test('pricing: untracked default service creates no stock alert and keeps quantity untouched', async () => {
  const service = {
    _id: 's1',
    name: 'Haircut',
    productType: 'service',
    sellingPrice: 500,
    costPrice: 0,
    quantity: 0,
    trackInventory: false,
    promotions: [],
  };
  const alerts = [];
  await resolveSaleLine(service, { quantity: 2 }, { shop: 'shop1', session: null, productCache: new Map(), negativeStockAlerts: alerts });
  assert.equal(service.quantity, 0);
  assert.deepEqual(alerts, []);
});

test('pricing: promotions apply to standard/variable/weighted/refillable/service but not composite lines', async () => {
  const promo = [{ label: '2+1', buyQty: 2, freeQty: 1, isActive: true }];
  const lineFor = async (over, item = { quantity: 3 }) => resolveSaleLine({
    _id: 'x', name: 'X', productType: 'standard', sellingPrice: 100, costPrice: 50,
    quantity: 10, trackInventory: true, promotions: promo, ...over,
  }, item, { shop: 'shop1', session: null, productCache: new Map(), negativeStockAlerts: [] });

  assert.equal((await lineFor({ productType: 'standard' })).subtotal, 200);
  assert.equal((await lineFor({ productType: 'variable', minPrice: 50 }, { quantity: 3, unitPrice: 100 })).subtotal, 200);
  assert.equal((await lineFor({ productType: 'weighted', unitOfMeasure: 'kg' })).subtotal, 200);
  assert.equal((await lineFor({ productType: 'refillable', unitOfMeasure: 'l' })).subtotal, 200);
  assert.equal((await lineFor({ productType: 'service', trackInventory: false })).subtotal, 200);

  const configurable = await lineFor({
    productType: 'configurable',
    trackInventory: false,
    variants: Object.assign([{ _id: 'v1', name: 'Large', sellingPrice: 100, costPrice: 50, quantity: 10 }], {
      id(id) { return this.find((v) => v._id === id) ?? null; },
    }),
  }, { quantity: 3, variantId: 'v1' });
  assert.equal(configurable.subtotal, 300, 'configurable ignores legacy promotions');
});

test('negative-stock notification dedupes repeated lines and targets only active owners', async () => {
  let userFilter;
  mock.method(User, 'find', async (filter) => {
    userFilter = filter;
    return [{ _id: 'owner1', shop: 'shop1', name: 'Owner' }];
  });
  let created;
  mock.method(Notification, 'create', async (doc) => { created = doc; return doc; });
  mock.method(Notification, 'exists', async () => null);
  const warn = mock.method(console, 'warn', () => {});

  await notifyOwnersNegativeStock('shop1', 'Amina', [
    { productName: 'Bread', resultingQuantity: -1 },
    { productName: 'Bread', resultingQuantity: -1 },
    { productName: 'Milk', resultingQuantity: -2 },
  ]);

  assert.deepEqual(userFilter, { shop: 'shop1', role: 'owner', isActive: { $ne: false } });
  assert.equal(created.title, '⚠️ 2 items went below zero stock');
  assert.equal(created.body, 'Amina sold past available stock — Bread: -1, Milk: -2');
  assert.equal(created.data.type, 'negative_stock_alert');
  assert.ok(warn.mock.callCount() >= 0);
});

test('negative-stock alerts respect the shop setting and never turn a committed sale into an error', async () => {
  const product = stubNegativeSale();
  const ownerLookup = mock.method(User, 'find', async () => []);

  const disabledRes = makeRes();
  await createSale(saleRequest({
    productId: String(product._id),
    shop: { negativeStockAlertsEnabled: false },
  }), disabledRes);
  assert.equal(disabledRes.statusCode, 201, JSON.stringify(disabledRes.body));
  assert.equal(ownerLookup.mock.callCount(), 0, 'alerts disabled means no owner lookup/push');

  mock.restoreAll();
  const product2 = stubNegativeSale();
  mock.method(User, 'find', async () => { throw new Error('DB unavailable'); });
  const consoleError = mock.method(console, 'error', () => {});
  const enabledRes = makeRes();
  await createSale(saleRequest({ productId: String(product2._id) }), enabledRes);
  assert.equal(enabledRes.statusCode, 201, 'notification failure must not fail the sale');
  assert.ok(consoleError.mock.callCount() >= 1);
});
