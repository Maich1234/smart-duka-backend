import { afterEach, mock, test } from 'node:test';
import assert from 'node:assert/strict';
import mongoose from 'mongoose';
import Purchase from '../src/models/Purchase.js';
import { updatePurchase, approvePurchase } from '../src/controllers/purchaseController.js';

afterEach(() => mock.restoreAll());

const makeRes = () => ({
  statusCode: 200,
  body: undefined,
  status(code) { this.statusCode = code; return this; },
  json(body) { this.body = body; return this; },
});

test('updatePurchase completed-purchase permission denial carries PERMISSION_DENIED', async () => {
  const purchase = {
    _id: 'purchase-1',
    shop: 'shop-1',
    status: 'completed',
    inventoryUpdated: true,
    session() { return this; },
    save: async () => { throw new Error('must not save on permission denial'); },
  };
  mock.method(mongoose, 'startSession', async () => ({
    withTransaction: async (fn) => fn(),
    endSession() {},
  }));
  mock.method(Purchase, 'findOne', () => purchase);

  const res = makeRes();
  await updatePurchase({
    params: { id: 'purchase-1' },
    body: {},
    user: {
      _id: 'staff-1',
      role: 'staff',
      permissions: ['edit_purchases'],
      shop: { _id: 'shop-1' },
    },
  }, res);

  assert.equal(res.statusCode, 403);
  assert.equal(res.body.success, false);
  assert.equal(res.body.code, 'PERMISSION_DENIED');
  assert.match(res.body.message, /update-inventory permission/);
});

test('updatePurchase still allows owner and staff with update-inventory permission', async () => {
  const makePurchase = () => {
    const purchase = {
      _id: 'purchase-1',
      shop: 'shop-1',
      staff: 'staff-1',
      status: 'completed',
      inventoryUpdated: false,
      items: [],
      additionalCosts: [],
      productsTotal: 100,
      additionalCostsTotal: 0,
      grandTotal: 100,
      session() { return this; },
      save: mock.fn(async () => {}),
      toObject() { return { _id: this._id, status: this.status, grandTotal: this.grandTotal }; },
    };
    return purchase;
  };
  mock.method(mongoose, 'startSession', async () => ({
    withTransaction: async (fn) => fn(),
    endSession() {},
  }));

  let purchase = makePurchase();
  mock.method(Purchase, 'findOne', () => purchase);
  for (const user of [
    { _id: 'owner-1', role: 'owner', permissions: [], shop: { _id: 'shop-1' } },
    {
      _id: 'staff-1',
      role: 'staff',
      permissions: ['edit_purchases', 'update_inventory_on_purchase'],
      shop: { _id: 'shop-1' },
    },
  ]) {
    purchase = makePurchase();
    const res = makeRes();
    await updatePurchase({ params: { id: 'purchase-1' }, body: {}, user }, res);
    assert.equal(res.statusCode, 200);
    assert.equal(res.body.success, true);
    assert.equal(purchase.save.mock.callCount(), 1);
  }
});

test('owner-only purchase approval 403 stays an unrelated uncoded 403', async () => {
  const res = makeRes();
  await approvePurchase({
    params: { id: 'purchase-1' },
    body: {},
    user: {
      _id: 'staff-1',
      role: 'staff',
      permissions: ['create_purchases'],
      shop: { _id: 'shop-1' },
    },
  }, res);

  assert.equal(res.statusCode, 403);
  assert.equal(res.body.success, false);
  assert.equal(res.body.code, undefined);
  assert.match(res.body.message, /Only the shop owner/);
});
