import { test, mock, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import mongoose from 'mongoose';
import Product from '../src/models/Product.js';
import ProductPriceChange from '../src/models/ProductPriceChange.js';
import AuditLog from '../src/models/AuditLog.js';
import Shop from '../src/models/Shop.js';
import {
  createProduct,
  getInventoryStats,
  updateProduct,
  updateStock,
} from '../src/controllers/productController.js';

afterEach(() => mock.restoreAll());

const makeRes = () => ({
  statusCode: 200,
  body: undefined,
  status(code) { this.statusCode = code; return this; },
  json(body) { this.body = body; return this; },
});

const configurableDoc = () => {
  const variants = [
    {
      _id: 'v1',
      name: 'Small',
      sellingPrice: 500,
      costPrice: 300,
      quantity: 5,
      lowStockAlert: 2,
      commission: { enabled: false },
    },
  ];
  variants.id = function findVariant(id) {
    return this.find((v) => String(v._id) === String(id)) ?? null;
  };
  const plain = {
    _id: 'p1',
    shop: 'shop1',
    name: 'Shirt',
    category: 'clothes',
    productType: 'configurable',
    sellingPrice: 0,
    costPrice: 0,
    quantity: 0,
    lowStockAlert: 5,
    trackInventory: false,
    variants,
    updatedAt: new Date('2026-01-01T00:00:00Z'),
  };
  return {
    ...plain,
    toObject: () => ({
      ...plain,
      variants: plain.variants.map((v) => ({ ...v })),
    }),
  };
};

test('createProduct: staff-created variant without a cost is rejected, never persisted as 0', async () => {
  const req = {
    user: { _id: 'u1', role: 'staff', permissions: ['create_product'], shop: { _id: 'shop1' } },
    body: {
      name: 'Shirt',
      category: 'clothes',
      productType: 'configurable',
      sellingPrice: 0,
      costPrice: 0,
      variants: [{ name: 'Large', sellingPrice: 600, quantity: 2 }],
    },
  };
  const res = makeRes();
  await createProduct(req, res);
  assert.equal(res.statusCode, 400);
  assert.equal(res.body.code, 'VARIANT_COST_REQUIRED');
});

test('createProduct: staff-created variant with zero cost is rejected', async () => {
  const req = {
    user: { _id: 'u1', role: 'staff', permissions: ['create_product'], shop: { _id: 'shop1' } },
    body: {
      name: 'Shirt',
      category: 'clothes',
      productType: 'configurable',
      sellingPrice: 0,
      costPrice: 0,
      variants: [{ name: 'Large', sellingPrice: 600, costPrice: 0, quantity: 2 }],
    },
  };
  const res = makeRes();
  await createProduct(req, res);
  assert.equal(res.statusCode, 400);
  assert.equal(res.body.code, 'VARIANT_COST_REQUIRED');
});

test('updateProduct: staff adding a new variant without cost is rejected while stored variant cost is preserved', async () => {
  const product = configurableDoc();
  mock.method(Product, 'findOne', async () => product);

  const req = {
    user: {
      _id: 'u1',
      role: 'staff',
      permissions: ['edit_product', 'edit_product_stock'],
      shop: { _id: 'shop1' },
    },
    params: { id: 'p1' },
    body: {
      variants: [
        { _id: 'v1', name: 'Small', sellingPrice: 500, quantity: 5 },
        { name: 'Large', sellingPrice: 700, quantity: 1 },
      ],
    },
  };
  const res = makeRes();
  await updateProduct(req, res);
  assert.equal(res.statusCode, 400);
  assert.equal(res.body.code, 'VARIANT_COST_REQUIRED');
  assert.equal(product.toObject().variants[0].costPrice, 300);
});

test('createProduct: bundle items cannot include the same product twice', async () => {
  const res = makeRes();
  await createProduct({
    user: { _id: 'o1', role: 'owner', shop: { _id: 'shop1' } },
    body: {
      name: 'Duplicate Bundle',
      category: 'food',
      productType: 'bundle',
      sellingPrice: 200,
      costPrice: 0,
      trackInventory: false,
      bundleItems: [
        { product: 'comp1', quantity: 1 },
        { product: 'comp1', quantity: 2 },
      ],
    },
  }, res);
  assert.equal(res.statusCode, 400);
  assert.match(res.body.message, /only be included once/i);
});

test('updateProduct: composite products reject promotions supplied on update', async () => {
  const bundle = {
    _id: 'b1',
    shop: 'shop1',
    name: 'Combo',
    productType: 'bundle',
    sellingPrice: 250,
    costPrice: 0,
    quantity: 0,
    lowStockAlert: 5,
    trackInventory: false,
    bundleItems: [{ product: 'comp1', quantity: 1 }],
    variants: [],
    promotions: [],
    updatedAt: new Date('2026-01-01T00:00:00Z'),
    toObject() { return { ...this }; },
  };
  mock.method(Product, 'findOne', async () => bundle);

  const req = {
    user: { _id: 'o1', role: 'owner', shop: { _id: 'shop1' } },
    params: { id: 'b1' },
    body: { promotions: [{ label: '2+1', buyQty: 2, freeQty: 1 }] },
  };
  const res = makeRes();
  await updateProduct(req, res);
  assert.equal(res.statusCode, 400);
  assert.match(res.body.message, /not supported/i);
});

test('updateProduct: switching a variable product to bundle clears stale type fields and legacy promotions', async () => {
  const variants = [];
  variants.id = () => null;
  const beforePlain = {
    _id: 'p1',
    shop: 'shop1',
    name: 'Legacy Variable',
    category: 'food',
    productType: 'variable',
    sellingPrice: 100,
    costPrice: 60,
    quantity: 4,
    lowStockAlert: 5,
    trackInventory: true,
    unitOfMeasure: 'unit',
    minPrice: 80,
    maxPrice: 120,
    allowPriceOverride: false,
    promotions: [{ label: 'old promo', buyQty: 2, freeQty: 1 }],
    variants,
    bundleItems: [],
    updatedAt: new Date('2026-01-01T00:00:00Z'),
  };
  const product = { ...beforePlain, toObject: () => ({ ...beforePlain, variants: [] }) };
  let updateDoc;
  mock.method(Product, 'findOne', async () => product);
  mock.method(Product, 'countDocuments', async () => 1);
  mock.method(Product, 'find', () => ({
    select() { return this; },
    limit() { return this; },
    session() { return this; },
    lean: async () => [],
  }));
  mock.method(Product, 'findOneAndUpdate', async (_guard, doc) => {
    updateDoc = doc;
    return {
      ...beforePlain,
      ...doc.$set,
      toObject: () => ({ ...beforePlain, ...doc.$set }),
    };
  });
  mock.method(ProductPriceChange, 'create', async () => []);
  mock.method(Shop.collection, 'updateOne', async () => ({ matchedCount: 1 }));
  mock.method(mongoose, 'startSession', async () => ({
    withTransaction: async (fn) => fn(),
    endSession() {},
  }));

  const req = {
    user: { _id: 'o1', role: 'owner', shop: { _id: 'shop1' } },
    params: { id: 'p1' },
    body: {
      productType: 'bundle',
      bundleItems: [{ product: 'comp1', quantity: 2 }],
    },
  };
  const res = makeRes();
  await updateProduct(req, res);

  assert.equal(res.statusCode, 200, JSON.stringify(res.body));
  assert.equal(updateDoc.$set.productType, 'bundle');
  assert.deepEqual(updateDoc.$set.promotions, []);
  assert.deepEqual(updateDoc.$set.variants, []);
  assert.equal(updateDoc.$set.trackInventory, false);
  assert.deepEqual(updateDoc.$set.bundleItems, [{ product: 'comp1', quantity: 2 }]);
  assert.deepEqual(
    Object.keys(updateDoc.$unset).sort(),
    ['allowPriceOverride', 'maxPrice', 'minPrice'],
  );
});

test('updateProduct: switching to bundle without bundle items is rejected', async () => {
  const product = configurableDoc();
  mock.method(Product, 'findOne', async () => product);
  const req = {
    user: { _id: 'o1', role: 'owner', shop: { _id: 'shop1' } },
    params: { id: 'p1' },
    body: { productType: 'bundle', sellingPrice: 100, confirmRemoveVariants: true },
  };
  const res = makeRes();
  await updateProduct(req, res);
  assert.equal(res.statusCode, 400);
  assert.match(res.body.message, /bundle needs at least one/i);
});

test('updateStock: adjusts a configurable variant and logs the variant in the audit trail', async () => {
  const variants = [
    { _id: 'v1', name: 'Small', quantity: 3 },
    { _id: 'v2', name: 'Large', quantity: 8 },
  ];
  variants.id = function findVariant(id) {
    return this.find((v) => String(v._id) === String(id)) ?? null;
  };
  const product = {
    _id: 'p1',
    shop: 'shop1',
    name: 'Shirt',
    productType: 'configurable',
    quantity: 0,
    variants,
  };
  mock.method(Product, 'findOne', async () => product);
  let filter;
  let update;
  mock.method(Product, 'findOneAndUpdate', async (f, u) => {
    filter = f;
    update = u;
    return { _id: 'p1', name: 'Shirt', quantity: 0, variants, toObject: () => ({ _id: 'p1', name: 'Shirt', quantity: 0, variants }) };
  });
  let audit;
  mock.method(AuditLog, 'create', async (doc) => { audit = doc; return doc; });

  const req = {
    user: { _id: 'o1', role: 'owner', shop: { _id: 'shop1', shiftManagementEnabled: false } },
    params: { id: 'p1' },
    body: { quantity: -2, variantId: 'v1' },
  };
  const res = makeRes();
  await updateStock(req, res);

  assert.equal(res.statusCode, 200, JSON.stringify(res.body));
  assert.equal(filter['variants._id'], 'v1');
  assert.equal(filter['variants.quantity'], 3);
  assert.deepEqual(update, { $set: { 'variants.$.quantity': -2 } });
  assert.equal(audit.details.variantName, 'Small');
  assert.equal(audit.details.variantId, 'v1');
  assert.equal(audit.details.from, 3);
  assert.equal(audit.details.to, -2);
});

test('getInventoryStats: owner receives valuation, staff receives counts only, missing permission is denied', async () => {
  mock.method(Product, 'find', () => ({
    lean: async () => [
      { _id: 'p1', name: 'Bread', productType: 'standard', quantity: 10, lowStockAlert: 5, costPrice: 4, sellingPrice: 10, trackInventory: true },
      { _id: 'p2', name: 'Service', productType: 'service', quantity: 0, lowStockAlert: 5, costPrice: 0, sellingPrice: 500, trackInventory: false },
      { _id: 'p3', name: 'Oversold', productType: 'standard', quantity: -2, lowStockAlert: 5, costPrice: 3, sellingPrice: 8, trackInventory: true },
    ],
  }));

  const ownerRes = makeRes();
  await getInventoryStats({ user: { role: 'owner', shop: { _id: 'shop1' } } }, ownerRes);
  assert.equal(ownerRes.statusCode, 200);
  assert.equal(ownerRes.body.data.totalProducts, 3);
  assert.equal(ownerRes.body.data.negativeStockCount, 1);
  assert.equal(ownerRes.body.data.stockValue, 34); // 10*4 + (-2)*3
  assert.equal(ownerRes.body.data.potentialSalesValue, 84); // 10*10 + (-2)*8
  assert.equal(ownerRes.body.data.potentialMargin, 50);

  const staffRes = makeRes();
  await getInventoryStats({ user: { role: 'staff', permissions: ['view_products'], shop: { _id: 'shop1' } } }, staffRes);
  assert.equal(staffRes.statusCode, 200);
  assert.equal(staffRes.body.data.totalProducts, 3);
  assert.equal(staffRes.body.data.trackedProducts, 2);
  assert.equal(staffRes.body.data.lowStockCount, 1);
  assert.equal(staffRes.body.data.negativeStockCount, 1);
  for (const field of ['stockValue', 'potentialSalesValue', 'potentialMargin']) {
    assert.equal(Object.hasOwn(staffRes.body.data, field), false, `${field} must not be sent to staff`);
  }

  const deniedRes = makeRes();
  await getInventoryStats({ user: { role: 'staff', permissions: [], shop: { _id: 'shop1' } } }, deniedRes);
  assert.equal(deniedRes.statusCode, 403);
});

const variableDoc = () => {
  const plain = {
    _id: 'p1',
    shop: 'shop1',
    name: 'Fish',
    category: 'food',
    productType: 'variable',
    sellingPrice: 100,
    costPrice: 50,
    minPrice: 80,
    maxPrice: 120,
    quantity: 5,
    lowStockAlert: 5,
    trackInventory: true,
    variants: [],
    bundleItems: [],
    updatedAt: new Date('2026-01-01T00:00:00Z'),
  };
  return { ...plain, toObject: () => ({ ...plain, variants: [] }) };
};

test('updateProduct: rejects maxPrice below effective minPrice on partial and full payloads', async () => {
  mock.method(Product, 'findOne', async () => variableDoc());
  for (const body of [{ minPrice: 150, maxPrice: 100 }, { maxPrice: 70 }]) {
    const res = makeRes();
    await updateProduct({
      user: { _id: 'o1', role: 'owner', shop: { _id: 'shop1' } },
      params: { id: 'p1' },
      body,
    }, res);
    assert.equal(res.statusCode, 400, JSON.stringify(body));
    assert.match(res.body.message, /Maximum price must be greater than or equal to minimum price/i);
  }
});

test('updateProduct: destructive configurable-to-standard switch requires stock permission and explicit confirmation', async () => {
  // Staff without edit_product_stock cannot remove stored variants by switching type.
  mock.method(Product, 'findOne', async () => configurableDoc());
  const staffRes = makeRes();
  await updateProduct({
    user: { _id: 'u1', role: 'staff', permissions: ['edit_product'], shop: { _id: 'shop1' } },
    params: { id: 'p1' },
    body: { productType: 'standard', sellingPrice: 100, confirmRemoveVariants: true },
  }, staffRes);
  assert.equal(staffRes.statusCode, 403);
  assert.equal(staffRes.body.code, 'PERMISSION_DENIED');

  // Owner without explicit confirmation gets a clear confirmation-required error.
  mock.restoreAll();
  mock.method(Product, 'findOne', async () => configurableDoc());
  const unconfirmedRes = makeRes();
  await updateProduct({
    user: { _id: 'o1', role: 'owner', shop: { _id: 'shop1' } },
    params: { id: 'p1' },
    body: { productType: 'standard', sellingPrice: 100 },
  }, unconfirmedRes);
  assert.equal(unconfirmedRes.statusCode, 400);
  assert.equal(unconfirmedRes.body.code, 'VARIANT_REMOVAL_CONFIRMATION_REQUIRED');
});

test('updateProduct: confirmed owner type switch clears variants and stale variant fields', async () => {
  mock.method(Product, 'findOne', async () => configurableDoc());
  let updateDoc;
  mock.method(Product, 'find', () => ({
    select() { return this; },
    limit() { return this; },
    session() { return this; },
    lean: async () => [],
  }));
  mock.method(Product, 'findOneAndUpdate', async (_guard, doc) => {
    updateDoc = doc;
    return { _id: 'p1', name: 'Shirt', productType: 'standard', sellingPrice: 100, variants: [], toObject: () => ({ _id: 'p1', name: 'Shirt', productType: 'standard', sellingPrice: 100, variants: [] }) };
  });
  mock.method(ProductPriceChange, 'create', async () => []);
  mock.method(Shop.collection, 'updateOne', async () => ({ matchedCount: 1 }));
  mock.method(mongoose, 'startSession', async () => ({
    withTransaction: async (fn) => fn(),
    endSession() {},
  }));

  const res = makeRes();
  await updateProduct({
    user: { _id: 'o1', role: 'owner', shop: { _id: 'shop1' } },
    params: { id: 'p1' },
    body: { productType: 'standard', sellingPrice: 100, confirmRemoveVariants: true },
  }, res);

  assert.equal(res.statusCode, 200, JSON.stringify(res.body));
  assert.equal(updateDoc.$set.productType, 'standard');
  assert.deepEqual(updateDoc.$set.variants, []);
  assert.equal(updateDoc.$set.confirmRemoveVariants, undefined);
});

test('updateStock: rejects bundle and untracked product adjustments', async () => {
  mock.method(Product, 'findOne', async () => ({
    _id: 'b1', shop: 'shop1', name: 'Combo', productType: 'bundle', trackInventory: false, quantity: 5, variants: [],
  }));
  const bundleRes = makeRes();
  await updateStock({
    user: { _id: 'o1', role: 'owner', shop: { _id: 'shop1' } },
    params: { id: 'b1' },
    body: { quantity: 3 },
  }, bundleRes);
  assert.equal(bundleRes.statusCode, 400);
  assert.match(bundleRes.body.message, /do not have their own stock/i);

  mock.method(Product, 'findOne', async () => ({
    _id: 's1', shop: 'shop1', name: 'Haircut', productType: 'service', trackInventory: false, quantity: 0, variants: [],
  }));
  const serviceRes = makeRes();
  await updateStock({
    user: { _id: 'o1', role: 'owner', shop: { _id: 'shop1' } },
    params: { id: 's1' },
    body: { quantity: 1 },
  }, serviceRes);
  assert.equal(serviceRes.statusCode, 400);
  assert.match(serviceRes.body.message, /does not track inventory/i);
});

test('updateStock: rejects parent-only stock updates for configurable products and variant ids for others', async () => {
  mock.method(Product, 'findOne', async () => ({
    _id: 'p1', shop: 'shop1', name: 'Shirt', productType: 'configurable', quantity: 0,
    variants: Object.assign([{ _id: 'v1', name: 'Small', quantity: 1 }], {
      id(id) { return this.find((v) => v._id === id) ?? null; },
    }),
  }));
  const configurableRes = makeRes();
  await updateStock({
    user: { _id: 'o1', role: 'owner', shop: { _id: 'shop1' } },
    params: { id: 'p1' },
    body: { quantity: 4 },
  }, configurableRes);
  assert.equal(configurableRes.statusCode, 400);
  assert.match(configurableRes.body.message, /choose a variant/i);

  mock.method(Product, 'findOne', async () => ({
    _id: 'p2', shop: 'shop1', name: 'Bread', productType: 'standard', quantity: 4, variants: [],
  }));
  const standardRes = makeRes();
  await updateStock({
    user: { _id: 'o1', role: 'owner', shop: { _id: 'shop1' } },
    params: { id: 'p2' },
    body: { quantity: 4, variantId: 'v1' },
  }, standardRes);
  assert.equal(standardRes.statusCode, 400);
  assert.match(standardRes.body.message, /only configurable/i);
});
