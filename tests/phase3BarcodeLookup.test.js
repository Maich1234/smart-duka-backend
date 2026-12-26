import { afterEach, mock, test } from 'node:test';
import assert from 'node:assert/strict';
import Product from '../src/models/Product.js';
import { lookupProductByBarcode } from '../src/controllers/productController.js';

afterEach(() => mock.restoreAll());

const makeRes = () => {
  const res = {
    statusCode: 200,
    body: undefined,
    status(code) { res.statusCode = code; return res; },
    json(body) { res.body = body; return res; },
  };
  return res;
};

const req = (overrides = {}) => ({
  query: {},
  user: { _id: 'user-1', role: 'staff', shop: { _id: 'shop-1' }, permissions: ['create_product'] },
  ...overrides,
});

const mockProductFindOne = (product, capture) => mock.method(Product, 'findOne', (filter) => {
  if (capture) capture(filter);
  const chain = {
    select: () => chain,
    lean: async () => product,
  };
  return chain;
});

test('barcode lookup rejects staff without a product permission', async () => {
  const res = makeRes();
  await lookupProductByBarcode(req({
    query: { barcode: '123' },
    user: { _id: 'user-1', role: 'staff', shop: { _id: 'shop-1' }, permissions: [] },
  }), res);
  assert.equal(res.statusCode, 403);
  assert.equal(res.body.code, 'PERMISSION_DENIED');
});

test('barcode lookup requires a valid barcode', async () => {
  for (const barcode of ['', '   ', 'bad\u0001code', 'x'.repeat(129)]) {
    const res = makeRes();
    await lookupProductByBarcode(req({ query: { barcode } }), res);
    assert.equal(res.statusCode, 400, `expected 400 for ${JSON.stringify(barcode)}`);
  }
});

test('barcode lookup matches the exact parent barcode in the active shop and exposes only minimal fields', async () => {
  let captured;
  mockProductFindOne({
    _id: 'prod-1',
    name: 'Soda 500ml',
    productType: 'standard',
    barcode: '00123',
    costPrice: 30,
    commission: { enabled: true, basePrice: 20 },
    variants: [],
  }, (filter) => { captured = filter; });

  const res = makeRes();
  await lookupProductByBarcode(req({
    query: { barcode: ' 00123 ' },
    user: { _id: 'user-1', role: 'staff', shop: { _id: 'shop-1' }, permissions: ['edit_product'] },
  }), res);

  assert.equal(res.statusCode, 200);
  assert.equal(captured.shop, 'shop-1');
  assert.deepEqual(captured.$or, [{ barcode: '00123' }, { 'variants.barcode': '00123' }]);
  assert.deepEqual(res.body.data, { _id: 'prod-1', name: 'Soda 500ml', productType: 'standard' });
  assert.equal(JSON.stringify(res.body.data).includes('costPrice'), false);
  assert.equal(JSON.stringify(res.body.data).includes('commission'), false);
});

test('barcode lookup reports a matching variant name and honours excludeId', async () => {
  let captured;
  mockProductFindOne({
    _id: 'prod-2',
    name: 'Cooking Oil',
    productType: 'configurable',
    barcode: 'parent-code',
    variants: [{ name: '1L', barcode: '555000' }, { name: '2L', barcode: '555001' }],
  }, (filter) => { captured = filter; });

  const excludeId = 'b'.repeat(24);
  const res = makeRes();
  await lookupProductByBarcode(req({ query: { barcode: '555001', excludeId } }), res);

  assert.equal(res.statusCode, 200);
  assert.equal(captured._id.$ne, excludeId);
  assert.deepEqual(res.body.data, {
    _id: 'prod-2',
    name: 'Cooking Oil',
    productType: 'configurable',
    variantName: '2L',
  });
});

test('barcode lookup returns null when no product in the shop uses the code', async () => {
  mockProductFindOne(null);
  const res = makeRes();
  await lookupProductByBarcode(req({ query: { barcode: 'new-code' } }), res);
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.data, null);
});
