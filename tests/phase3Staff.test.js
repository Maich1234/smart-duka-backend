import { beforeEach, mock, test } from 'node:test';
import assert from 'node:assert/strict';
import mongoose from 'mongoose';
import User from '../src/models/User.js';
import Shop from '../src/models/Shop.js';
import Subscription from '../src/models/Subscription.js';
import RefreshToken from '../src/models/RefreshToken.js';
import AuditLog from '../src/models/AuditLog.js';
import Notification from '../src/models/Notification.js';
import DevicePushToken from '../src/models/DevicePushToken.js';
import Sale from '../src/models/Sale.js';
import { updateStaff, deleteStaff, getStaff } from '../src/controllers/staffController.js';
import { getStaffDashboard } from '../src/controllers/dashboardController.js';

beforeEach(() => {
  mock.restoreAll();
});

const makeRes = () => ({
  statusCode: 200,
  body: undefined,
  status(code) { this.statusCode = code; return this; },
  json(body) { this.body = body; return this; },
});

const makeStaff = (overrides = {}) => ({
  _id: 'staff-1',
  role: 'staff',
  shop: 'shop-1',
  name: 'Jane',
  email: 'jane@shop.test',
  phone: '',
  permissions: ['view_products'],
  isActive: true,
  accessVersion: 4,
  save: mock.fn(async () => {}),
  deleteOne: mock.fn(async () => {}),
  $session: () => {},
  toObject() {
    return {
      _id: this._id,
      name: this.name,
      email: this.email,
      permissions: this.permissions,
      isActive: this.isActive,
      accessVersion: this.accessVersion,
    };
  },
  ...overrides,
});

function stubBillingTransaction(staff, findOneImpl) {
  mock.method(mongoose, 'startSession', async () => ({
    withTransaction: async (fn) => fn(),
    endSession() {},
  }));
  mock.method(Shop, 'updateOne', async () => ({ matchedCount: 1 }));
  mock.method(User, 'countDocuments', () => ({ session: async () => 2 }));
  mock.method(Subscription, 'findOne', () => ({ session: () => ({ populate: async () => null }) }));
  mock.method(User, 'findOne', findOneImpl ?? (() => ({ session: async () => staff })));
}

const stubSideEffects = () => {
  const auditCreate = mock.method(AuditLog, 'create', async () => ({}));
  mock.method(Notification, 'exists', async () => null);
  mock.method(Notification, 'create', async () => ({ _id: 'n1' }));
  mock.method(DevicePushToken, 'find', () => ({ select: () => ({ lean: async () => [] }) }));
  mock.method(DevicePushToken, 'deleteMany', async () => ({}));
  return { auditCreate };
};

test('deactivating a staff member bumps accessVersion and revokes sessions in the same transaction', async () => {
  const staff = makeStaff();
  stubBillingTransaction(staff);
  stubSideEffects();
  const revokeUpdate = mock.method(RefreshToken, 'updateMany', async () => ({ modifiedCount: 1 }));

  const res = makeRes();
  await updateStaff({
    params: { id: 'staff-1' },
    body: { isActive: false, expectedAccessVersion: 4 },
    user: { _id: 'owner-1', role: 'owner', shop: { _id: 'shop-1' } },
  }, res);

  assert.equal(res.statusCode, 200);
  assert.equal(staff.isActive, false);
  assert.equal(staff.accessVersion, 5);
  assert.equal(staff.save.mock.callCount(), 1);
  assert.equal(revokeUpdate.mock.callCount(), 1);
  const [filter, update] = revokeUpdate.mock.calls[0].arguments;
  assert.equal(filter.user, 'staff-1');
  assert.equal(update.$set.revokedReason, 'staff_deactivated');
  assert.ok(update.$set.revokedAt instanceof Date);
});

test('reactivating a staff member does not revoke their sessions', async () => {
  const staff = makeStaff({ isActive: false });
  stubBillingTransaction(staff);
  stubSideEffects();
  const revokeUpdate = mock.method(RefreshToken, 'updateMany', async () => ({ modifiedCount: 0 }));

  const res = makeRes();
  await updateStaff({
    params: { id: 'staff-1' },
    body: { isActive: true, expectedAccessVersion: 4 },
    user: { _id: 'owner-1', role: 'owner', shop: { _id: 'shop-1' } },
  }, res);

  assert.equal(res.statusCode, 200);
  assert.equal(staff.isActive, true);
  assert.equal(staff.accessVersion, 5);
  assert.equal(revokeUpdate.mock.callCount(), 0);
});

test('updating a staff email already used by another account returns a clear 409 before saving', async () => {
  const staff = makeStaff();
  stubBillingTransaction(staff, (query) => {
    if (query.email) {
      return { select: () => ({ session: async () => ({ _id: 'someone-else' }) }) };
    }
    return { session: async () => staff };
  });
  stubSideEffects();

  await assert.rejects(
    () => updateStaff({
      params: { id: 'staff-1' },
      body: { email: 'taken@shop.test' },
      user: { _id: 'owner-1', role: 'owner', shop: { _id: 'shop-1' } },
    }, makeRes()),
    (err) => err.status === 409 && err.publicCode === 'STAFF_EMAIL_IN_USE' && /already exists/.test(err.message),
  );
  assert.equal(staff.save.mock.callCount(), 0);
  assert.equal(staff.email, 'jane@shop.test');
});

test('staff update audit records the acting owner, not the edited staff member', async () => {
  const staff = makeStaff();
  stubBillingTransaction(staff);
  const { auditCreate } = stubSideEffects();

  const res = makeRes();
  await updateStaff({
    params: { id: 'staff-1' },
    body: { name: 'Janet' },
    user: { _id: 'owner-1', role: 'owner', shop: { _id: 'shop-1' } },
  }, res);

  assert.equal(res.statusCode, 200);
  const entry = auditCreate.mock.calls[0].arguments[0];
  assert.equal(entry.userId, 'owner-1');
  assert.equal(entry.entityId, 'staff-1');
  assert.equal(entry.details.staffId, 'staff-1');
  assert.equal(entry.details.performedBy, 'owner-1');
});

test('deleting a staff member revokes their sessions inside the transaction', async () => {
  const staff = makeStaff();
  stubBillingTransaction(staff);
  const revokeUpdate = mock.method(RefreshToken, 'updateMany', async () => ({ modifiedCount: 1 }));

  const res = makeRes();
  await deleteStaff({
    params: { id: 'staff-1' },
    user: { _id: 'owner-1', role: 'owner', shop: { _id: 'shop-1' } },
  }, res);

  assert.equal(res.statusCode, 200);
  assert.equal(staff.deleteOne.mock.callCount(), 1);
  assert.equal(revokeUpdate.mock.callCount(), 1);
  assert.equal(revokeUpdate.mock.calls[0].arguments[1].$set.revokedReason, 'staff_removed');
});

test('staff list returns whole-team summary counts independent of pagination', async () => {
  const listChain = {
    select: () => listChain,
    sort: () => listChain,
    skip: () => listChain,
    limit: async () => [makeStaff()],
  };
  mock.method(User, 'find', () => listChain);
  let countCall = 0;
  mock.method(User, 'countDocuments', async () => {
    countCall += 1;
    if (countCall === 1) return 1; // search/page total
    if (countCall === 2) return 12; // whole team
    return 4; // inactive
  });
  mock.method(RefreshToken, 'find', async () => []);

  const res = makeRes();
  await getStaff({
    query: {},
    user: { _id: 'owner-1', role: 'owner', shop: { _id: 'shop-1' } },
  }, res);

  assert.equal(res.body.pagination.total, 1);
  assert.deepEqual(res.body.summary, { total: 12, active: 8, inactive: 4 });
});

test('staff dashboard rejects a staff member without view_sales and scopes reads to their own sales', async () => {
  const denied = makeRes();
  await getStaffDashboard({
    user: { _id: 'staff-1', role: 'staff', shop: { _id: 'shop-1' }, permissions: [] },
  }, denied);
  assert.equal(denied.statusCode, 403);
  assert.equal(denied.body.code, 'PERMISSION_DENIED');

  const matches = [];
  mock.method(Sale, 'aggregate', async (pipeline) => { matches.push(pipeline[0].$match); return []; });
  const saleChain = {
    select: () => saleChain,
    sort: () => saleChain,
    limit: async () => [],
  };
  mock.method(Sale, 'find', () => saleChain);

  const ok = makeRes();
  await getStaffDashboard({
    user: { _id: 'staff-1', role: 'staff', shop: { _id: 'shop-1' }, permissions: ['view_sales'] },
  }, ok);
  assert.equal(ok.statusCode, 200);
  assert.equal(matches.length, 2);
  for (const match of matches) {
    assert.equal(String(match.shop), 'shop-1');
    assert.equal(String(match.staff), 'staff-1');
  }
});
