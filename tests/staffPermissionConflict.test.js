import { beforeEach, mock, test } from 'node:test';
import assert from 'node:assert/strict';
import mongoose from 'mongoose';
import User from '../src/models/User.js';
import Shop from '../src/models/Shop.js';
import Subscription from '../src/models/Subscription.js';
import Notification from '../src/models/Notification.js';
import DevicePushToken from '../src/models/DevicePushToken.js';
import { updateStaff } from '../src/controllers/staffController.js';
import { updateStaffSchema } from '../src/validations/staffValidation.js';

beforeEach(() => {
  mock.restoreAll();
});

const makeRes = () => ({
  statusCode: 200,
  body: undefined,
  status(code) { this.statusCode = code; return this; },
  json(body) { this.body = body; return this; },
});

function stubBillingTransaction(staff) {
  mock.method(mongoose, 'startSession', async () => ({
    withTransaction: async (fn) => fn(),
    endSession() {},
  }));
  mock.method(Shop, 'updateOne', async () => ({ matchedCount: 1 }));
  mock.method(User, 'countDocuments', () => ({ session: async () => 2 }));
  mock.method(Subscription, 'findOne', () => ({ session: () => ({ populate: async () => null }) }));
  mock.method(User, 'findOne', () => ({ session: async () => staff }));
}

test('updateStaff rejects a stale expectedAccessVersion with 409 STAFF_ACCESS_CONFLICT and no save', async () => {
  const staff = {
    _id: 'staff-1',
    role: 'staff',
    shop: 'shop-1',
    name: 'Jane',
    email: 'jane@shop.test',
    permissions: ['view_products'],
    accessVersion: 4,
    save: mock.fn(async () => {}),
  };
  stubBillingTransaction(staff);

  await assert.rejects(
    () => updateStaff({
      params: { id: 'staff-1' },
      body: { permissions: ['view_products', 'record_sale'], expectedAccessVersion: 3 },
      user: { _id: 'owner-1', role: 'owner', shop: { _id: 'shop-1' } },
    }, makeRes()),
    (err) => err.status === 409 && err.publicCode === 'STAFF_ACCESS_CONFLICT',
  );

  assert.equal(staff.save.mock.callCount(), 0);
  assert.deepEqual(staff.permissions, ['view_products']);
  assert.equal(staff.accessVersion, 4);
});

test('updateStaff saves when expectedAccessVersion matches the current server version', async () => {
  const staff = {
    _id: 'staff-1',
    role: 'staff',
    shop: 'shop-1',
    name: 'Jane',
    permissions: ['view_products'],
    accessVersion: 4,
    $session: () => {},
    save: mock.fn(async () => {}),
    toObject() { return { _id: this._id, name: this.name, permissions: this.permissions, accessVersion: this.accessVersion }; },
  };
  stubBillingTransaction(staff);
  mock.method(Notification, 'create', async () => ({}));
  mock.method(DevicePushToken, 'find', () => ({ select: () => ({ lean: async () => [] }) }));
  mock.method(DevicePushToken, 'deleteMany', async () => ({}));

  const res = makeRes();
  await updateStaff({
    params: { id: 'staff-1' },
    body: { name: 'Janet', permissions: ['view_products', 'record_sale'], expectedAccessVersion: 4 },
    user: { _id: 'owner-1', role: 'owner', shop: { _id: 'shop-1' } },
  }, res);

  assert.equal(res.statusCode, 200);
  assert.equal(res.body.success, true);
  assert.equal(staff.save.mock.callCount(), 1);
  assert.equal(staff.accessVersion, 5);
  assert.deepEqual(staff.permissions, ['view_products', 'record_sale']);
});

test('updateStaffSchema accepts optional expectedAccessVersion and keeps validation strict', () => {
  const ok = updateStaffSchema.validate({ permissions: ['view_products'], expectedAccessVersion: 4 });
  assert.equal(ok.error, undefined);
  assert.equal(ok.value.expectedAccessVersion, 4);

  assert.ok(updateStaffSchema.validate({ expectedAccessVersion: 'four' }).error);
  assert.ok(updateStaffSchema.validate({ unexpectedField: true }).error);
});
