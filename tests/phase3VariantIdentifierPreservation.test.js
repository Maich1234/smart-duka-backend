import { afterEach, mock, test } from 'node:test';
import assert from 'node:assert/strict';
import mongoose from 'mongoose';
import Product from '../src/models/Product.js';
import ProductPriceChange from '../src/models/ProductPriceChange.js';
import Shop from '../src/models/Shop.js';
import { updateProduct, lookupProductByBarcode } from '../src/controllers/productController.js';
import { preserveVariantIdentifiers } from '../src/services/variantIdentifiers.js';
import { mergeVariantsForStaff } from '../src/services/productVisibility.js';

afterEach(() => mock.restoreAll());

const makeRes = () => ({
  statusCode: 200,
  body: undefined,
  status(code) { this.statusCode = code; return this; },
  json(body) { this.body = body; return this; },
});

const makeProduct = (variants, overrides = {}) => {
  const stored = variants.map((v) => ({ ...v }));
  stored.id = function findVariant(id) {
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
    variants: stored,
    updatedAt: new Date('2026-01-01T00:00:00Z'),
    ...overrides,
  };
  return {
    ...plain,
    toObject: () => ({
      ...plain,
      variants: plain.variants.map((v) => ({ ...v })),
    }),
  };
};

const variant = (id, extra = {}) => ({
  _id: id,
  name: id === 'v1' ? '1L' : '2L',
  sku: id === 'v1' ? 'OIL-1L' : 'OIL-2L',
  barcode: id === 'v1' ? '555000' : '555001',
  sellingPrice: 250,
  costPrice: 150,
  quantity: 4,
  lowStockAlert: 2,
  commission: { enabled: true, basePrice: 200, employeeSharePercent: 50 },
  ...extra,
});

function stubUpdateMocks(product, { duplicateCandidates = [] } = {}) {
  mock.restoreAll();
  const state = { product, updateDoc: null, updateCalls: 0, duplicateQueries: [] };
  mock.method(Product, 'findOne', () => {
    const query = {
      select: () => query,
      lean: async () => state.product,
      then: (resolve, reject) => Promise.resolve(state.product).then(resolve, reject),
      catch: (reject) => Promise.resolve(state.product).catch(reject),
      finally: (fn) => Promise.resolve(state.product).finally(fn),
    };
    return query;
  });
  mock.method(Product, 'find', (filter) => {
    state.duplicateQueries.push(filter);
    const chain = {
      select: () => chain,
      limit: () => chain,
      session: () => chain,
      lean: async () => duplicateCandidates,
    };
    return chain;
  });
  mock.method(Product, 'findOneAndUpdate', async (_guard, doc) => {
    state.updateCalls += 1;
    state.updateDoc = doc;
    const updatedPlain = {
      ...product.toObject(),
      ...doc.$set,
    };
    state.product = {
      ...updatedPlain,
      toObject: () => ({ ...updatedPlain, variants: (updatedPlain.variants ?? []).map((v) => ({ ...v })) }),
    };
    return state.product;
  });
  mock.method(ProductPriceChange, 'create', async () => []);
  mock.method(Shop.collection, 'updateOne', async () => ({ matchedCount: 1 }));
  mock.method(mongoose, 'startSession', async () => ({
    withTransaction: async (fn) => fn(),
    endSession() {},
  }));
  return state;
}

const owner = { _id: 'o1', role: 'owner', shop: { _id: 'shop1' } };
const staff = { _id: 'u1', role: 'staff', permissions: ['edit_product', 'edit_product_stock'], shop: { _id: 'shop1' } };

test('preserveVariantIdentifiers matches stored variants only by stable id and leaves new/removed rows alone', () => {
  const stored = [variant('v1'), variant('v2')];
  const incoming = [
    { _id: 'v1', name: '1L', sellingPrice: 275, quantity: 4 },
    { name: 'New', sellingPrice: 500, barcode: '999000' },
  ];
  const merged = preserveVariantIdentifiers(incoming, stored);
  assert.equal(merged[0].sku, 'OIL-1L');
  assert.equal(merged[0].barcode, '555000');
  assert.equal(merged[1].sku, undefined);
  assert.equal(merged[1].barcode, '999000');
  // v2 was omitted from the incoming array and is not re-added.
  assert.equal(merged.some((v) => v._id === 'v2'), false);
});

test('updateProduct owner: editing price/name/stock preserves existing variant sku/barcode and lookup still resolves it', async () => {
  const state = stubUpdateMocks(makeProduct([variant('v1'), variant('v2')]));
  const res = makeRes();
  await updateProduct({
    user: owner,
    params: { id: 'p1' },
    body: {
      variants: [
        { _id: 'v1', name: '1L Updated', sellingPrice: 275, costPrice: 150, quantity: 3, lowStockAlert: 2 },
        { _id: 'v2', name: '2L', sellingPrice: 260, costPrice: 150, quantity: 4, lowStockAlert: 2 },
      ],
    },
  }, res);

  assert.equal(res.statusCode, 200, JSON.stringify(res.body));
  assert.equal(state.updateDoc.$set.variants[0].sku, 'OIL-1L');
  assert.equal(state.updateDoc.$set.variants[0].barcode, '555000');
  assert.equal(state.updateDoc.$set.variants[0].sellingPrice, 275);
  assert.equal(state.updateDoc.$set.variants[1].sku, 'OIL-2L');
  assert.equal(state.updateDoc.$set.variants[1].barcode, '555001');

  // After the edit the shop-scoped exact lookup still resolves the preserved
  // variant barcode to the updated product.
  const lookupRes = makeRes();
  await lookupProductByBarcode({
    user: { _id: 'u1', role: 'staff', permissions: ['view_products'], shop: { _id: 'shop1' } },
    query: { barcode: '555001' },
  }, lookupRes);
  assert.equal(lookupRes.statusCode, 200);
  assert.deepEqual(lookupRes.body.data, {
    _id: 'p1', name: 'Shirt', productType: 'configurable', variantName: '2L',
  });
});

test('updateProduct owner: intentionally editing, adding, removing and clearing variant identifiers works', async () => {
  const state = stubUpdateMocks(makeProduct([variant('v1'), variant('v2'), variant('v3', { name: 'Legacy', sku: undefined, barcode: undefined })]));
  const res = makeRes();
  await updateProduct({
    user: owner,
    params: { id: 'p1' },
    body: {
      variants: [
        { _id: 'v1', name: '1L', sku: 'OIL-1L-NEW', barcode: '555999', sellingPrice: 250, costPrice: 150, quantity: 4, lowStockAlert: 2 },
        { name: 'New', sku: 'NEW-SKU', barcode: '777777', sellingPrice: 400, costPrice: 200, quantity: 1, lowStockAlert: 2 },
        { _id: 'v3', name: 'Legacy', sellingPrice: 100, costPrice: 50, quantity: 1, lowStockAlert: 2 },
      ],
    },
  }, res);

  assert.equal(res.statusCode, 200, JSON.stringify(res.body));
  const next = state.updateDoc.$set.variants;
  assert.equal(next.length, 3);
  assert.equal(next[0].sku, 'OIL-1L-NEW');
  assert.equal(next[0].barcode, '555999');
  assert.equal(next.some((v) => v._id === 'v2'), false, 'removed variant is not resurrected');
  assert.deepEqual(
    { sku: next[1].sku, barcode: next[1].barcode, name: next[1].name },
    { sku: 'NEW-SKU', barcode: '777777', name: 'New' },
  );
  // Existing legacy variant with no identifiers stays without identifiers.
  assert.equal(next[2].sku, undefined);
  assert.equal(next[2].barcode, undefined);

  // Explicit empty values are an intentional clear for a matched variant.
  const state2 = stubUpdateMocks(makeProduct([variant('v1')]));
  const res2 = makeRes();
  await updateProduct({
    user: owner,
    params: { id: 'p1' },
    body: {
      variants: [
        { _id: 'v1', name: '1L', sku: '', barcode: '', sellingPrice: 250, costPrice: 150, quantity: 4, lowStockAlert: 2 },
      ],
    },
  }, res2);
  assert.equal(res2.statusCode, 200, JSON.stringify(res2.body));
  assert.equal(state2.updateDoc.$set.variants[0].sku, '');
  assert.equal(state2.updateDoc.$set.variants[0].barcode, '');
});

test('updateProduct staff: protected cost/commission and omitted identifiers are preserved; identifiers remain editable', async () => {
  const state = stubUpdateMocks(makeProduct([variant('v1')]));
  const res = makeRes();
  await updateProduct({
    user: staff,
    params: { id: 'p1' },
    body: {
      variants: [
        { _id: 'v1', name: '1L Staff Edit', sellingPrice: 260, quantity: 4, lowStockAlert: 2 },
      ],
    },
  }, res);

  assert.equal(res.statusCode, 200, JSON.stringify(res.body));
  const next = state.updateDoc.$set.variants[0];
  assert.equal(next._id, 'v1');
  assert.equal(next.name, '1L Staff Edit');
  assert.equal(next.sku, 'OIL-1L');
  assert.equal(next.barcode, '555000');
  assert.equal(next.costPrice, 150);
  assert.deepEqual(next.commission, { enabled: true, basePrice: 200, employeeSharePercent: 50 });

  const state2 = stubUpdateMocks(makeProduct([variant('v1')]));
  const res2 = makeRes();
  await updateProduct({
    user: staff,
    params: { id: 'p1' },
    body: {
      variants: [
        { _id: 'v1', name: '1L', sku: 'STAFF-SKU', barcode: 'STAFF-BC', sellingPrice: 250, quantity: 4, lowStockAlert: 2 },
      ],
    },
  }, res2);
  assert.equal(res2.statusCode, 200, JSON.stringify(res2.body));
  assert.equal(state2.updateDoc.$set.variants[0].sku, 'STAFF-SKU');
  assert.equal(state2.updateDoc.$set.variants[0].barcode, 'STAFF-BC');
  assert.equal(state2.updateDoc.$set.variants[0].costPrice, 150);
  assert.deepEqual(state2.updateDoc.$set.variants[0].commission, { enabled: true, basePrice: 200, employeeSharePercent: 50 });

  // Direct service-level check: mergeVariantsForStaff preserves identifiers too.
  const merged = mergeVariantsForStaff(
    [{ _id: 'v1', name: '1L', sellingPrice: 250, quantity: 4, lowStockAlert: 2 }],
    [variant('v1')],
  );
  assert.equal(merged[0].sku, 'OIL-1L');
  assert.equal(merged[0].barcode, '555000');
  assert.equal(merged[0].costPrice, 150);
});

test('updateProduct rejects a duplicate barcode introduced on an existing variant', async () => {
  const state = stubUpdateMocks(
    makeProduct([variant('v1')]),
    { duplicateCandidates: [{ _id: 'p2', name: 'Other Product', sku: 'OTHER', barcode: '888888', variants: [] }] },
  );
  await assert.rejects(
    () => updateProduct({
      user: owner,
      params: { id: 'p1' },
      body: {
        variants: [
          { _id: 'v1', name: '1L', barcode: '888888', sellingPrice: 250, costPrice: 150, quantity: 4, lowStockAlert: 2 },
        ],
      },
    }, makeRes()),
    (err) => err.status === 409 && /barcode .*already used by Other Product/i.test(err.message),
  );
  assert.equal(state.updateCalls, 0, 'no write occurs when duplicate detection rejects');
});
