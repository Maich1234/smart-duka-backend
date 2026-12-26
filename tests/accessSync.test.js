import { afterEach, mock, test } from 'node:test';
import assert from 'node:assert/strict';
import User from '../src/models/User.js';
import Notification from '../src/models/Notification.js';
import DevicePushToken from '../src/models/DevicePushToken.js';
import staffRoutes from '../src/routes/v1/staffRoutes.js';
import { ownerOnly } from '../src/middlewares/auth.js';
import {
  ALL_PERMISSIONS,
  impliedPermissionsFor,
  withImpliedPermissions,
} from '../src/constants/permissions.js';
import { getAllPermissions } from '../src/controllers/permissionController.js';
import { getAccessVersion } from '../src/controllers/auth/profile.js';
import { updateStaffPermissions } from '../src/controllers/staffController.js';
import {
  createSale,
  getSales,
  getSaleById,
  getMySales,
  getSalesStats,
} from '../src/controllers/saleController.js';
import { createExpense } from '../src/controllers/expenseController.js';
import {
  createProduct,
  getProducts,
  getProductCategories,
  getProductById,
} from '../src/controllers/productController.js';
import { getStaffDashboard } from '../src/controllers/dashboardController.js';
import Sale from '../src/models/Sale.js';
import Product from '../src/models/Product.js';
import { hasPermission } from '../src/utils/permissionResponses.js';
import { buildSystemPush } from '../src/utils/push.js';
import authRoutes from '../src/routes/v1/authRoutes.js';

afterEach(() => mock.restoreAll());

const makeRes = () => ({
  statusCode: 200,
  body: undefined,
  status(code) { this.statusCode = code; return this; },
  json(body) { this.body = body; return this; },
});

test('permission implication expansion is complete and deduplicated', () => {
  assert.deepEqual(
    withImpliedPermissions(['refund_all_sales']).sort(),
    ['refund_all_sales', 'view_all_sales'],
  );
  assert.deepEqual(impliedPermissionsFor('edit_purchases'), ['view_purchases']);
  assert.deepEqual(impliedPermissionsFor('delete_purchases'), ['view_purchases']);
  assert.deepEqual(impliedPermissionsFor('view_all_credit'), ['view_own_credit']);
  assert.deepEqual(withImpliedPermissions(), []);
});

test('permissions catalogue exposes implied dependencies for the owner UI', () => {
  const res = makeRes();
  getAllPermissions({}, res);
  assert.equal(res.body.success, true);
  const byValue = new Map(res.body.data.map((permission) => [permission.value, permission]));
  assert.deepEqual(byValue.get('refund_all_sales').implies, ['view_all_sales']);
  assert.deepEqual(byValue.get('edit_purchases').implies, ['view_purchases']);
  assert.deepEqual(byValue.get('delete_purchases').implies, ['view_purchases']);
  assert.deepEqual(byValue.get('view_all_credit').implies, ['view_own_credit']);
  assert.deepEqual(byValue.get('record_sale').implies, []);
  assert.equal(res.body.data.length, ALL_PERMISSIONS.length);
});

test('new staff users start at accessVersion 1', () => {
  const user = new User({
    name: 'New Staff',
    email: 'staff@example.test',
    password: 'secret1',
    role: 'staff',
    shop: '507f1f77bcf86cd799439011',
  });
  assert.equal(user.accessVersion, 1);
});

test('updateStaffPermissions grants implied permissions, bumps accessVersion, and skips no-op saves', async () => {
  let saves = 0;
  const staff = {
    _id: 'staff-1',
    role: 'staff',
    shop: 'shop-1',
    permissions: ['view_products'],
    accessVersion: 3,
    save: async function save() { saves += 1; },
  };
  mock.method(User, 'findOne', async () => staff);
  mock.method(Notification, 'create', async () => ({}));
  mock.method(DevicePushToken, 'find', () => ({ select: () => ({ lean: async () => [] }) }));
  mock.method(DevicePushToken, 'deleteMany', async () => ({}));

  const req = {
    params: { id: 'staff-1' },
    body: { permissions: ['record_sale', 'refund_all_sales'] },
    user: { _id: 'owner-1', shop: { _id: 'shop-1' } },
    headers: {},
    ip: '127.0.0.1',
  };
  const res = makeRes();
  await updateStaffPermissions(req, res);

  assert.equal(saves, 1);
  assert.equal(staff.accessVersion, 4);
  assert.deepEqual(
    [...staff.permissions].sort(),
    ['record_sale', 'refund_all_sales', 'view_all_sales'],
  );
  assert.equal(res.body.success, true);
  assert.equal(res.body.changed, true);
  assert.equal(res.body.accessVersion, 4);
  assert.deepEqual([...res.body.data].sort(), [...staff.permissions].sort());

  // Resending the same effective set (including implied permissions) must not
  // bump the version, save, or create another notification.
  const sameRes = makeRes();
  await updateStaffPermissions({
    ...req,
    body: { permissions: ['record_sale', 'refund_all_sales', 'view_all_sales'] },
  }, sameRes);
  assert.equal(saves, 1);
  assert.equal(staff.accessVersion, 4);
  assert.equal(sameRes.body.changed, false);
  assert.equal(sameRes.body.accessVersion, 4);
});

test('revoking a permission bumps accessVersion so connected devices re-sync', async () => {
  let saves = 0;
  const staff = {
    _id: 'staff-1',
    role: 'staff',
    shop: 'shop-1',
    permissions: ['view_products', 'record_sale'],
    accessVersion: 7,
    save: async function save() { saves += 1; },
  };
  mock.method(User, 'findOne', async () => staff);
  mock.method(Notification, 'create', async () => ({}));
  mock.method(DevicePushToken, 'find', () => ({ select: () => ({ lean: async () => [] }) }));
  mock.method(DevicePushToken, 'deleteMany', async () => ({}));

  const res = makeRes();
  await updateStaffPermissions({
    params: { id: 'staff-1' },
    body: { permissions: ['view_products'] },
    user: { _id: 'owner-1', shop: { _id: 'shop-1' } },
    headers: {},
    ip: '127.0.0.1',
  }, res);

  assert.equal(saves, 1);
  assert.equal(staff.accessVersion, 8);
  assert.deepEqual(staff.permissions, ['view_products']);
  assert.equal(res.body.accessVersion, 8);
  assert.equal(res.body.changed, true);
});

test('getAccessVersion returns effective version for active accounts and rejects inactive ones', async () => {
  mock.method(User, 'findById', () => ({
    select: async () => ({ role: 'staff', isActive: true, accessVersion: 12 }),
  }));
  let res = makeRes();
  await getAccessVersion({ user: { _id: 'staff-1' } }, res);
  assert.deepEqual(res.body, {
    success: true,
    data: { accessVersion: 12, role: 'staff', isActive: true },
  });

  mock.method(User, 'findById', () => ({
    select: async () => ({ role: 'staff', isActive: false, accessVersion: 12 }),
  }));
  res = makeRes();
  await getAccessVersion({ user: { _id: 'staff-1' } }, res);
  assert.equal(res.statusCode, 401);
  assert.equal(res.body.success, false);
});

test('staff access-version route and owner-only staff permission route preserve authorization', () => {
  const accessRoute = authRoutes.stack.find(
    (layer) => layer.route?.path === '/access-version' && layer.route?.methods?.get,
  );
  assert.ok(accessRoute, 'GET /auth/access-version must be registered');
  assert.equal(accessRoute.route.stack.length, 2, 'protect + controller only');
  assert.equal(accessRoute.route.stack[0].handle.name, 'protect');

  const permissionRoute = staffRoutes.stack.find(
    (layer) => layer.route?.path === '/:id/permissions' && layer.route?.methods?.put,
  );
  assert.ok(permissionRoute, 'PUT /staff/:id/permissions must be registered');
  // ownerOnly is mounted with router.use before all staff routes.
  const ownerGateIndex = staffRoutes.stack.findIndex((layer) => layer.handle === ownerOnly);
  const permissionIndex = staffRoutes.stack.indexOf(permissionRoute);
  assert.ok(ownerGateIndex >= 0, 'staff router must keep ownerOnly middleware');
  assert.ok(ownerGateIndex < permissionIndex, 'ownerOnly must run before permission updates');
});

test('FCM security sync metadata is allowlisted without leaking business details', () => {
  const message = buildSystemPush('staff-1', {
    title: 'Permissions changed',
    body: 'Your shop owner just changed what you can access.',
    data: {
      type: 'security_alert',
      event: 'permissions_updated',
      accessVersion: 9,
      shopName: 'Private Shop',
      revenue: 50000,
    },
  });
  assert.deepEqual(message.data, {
    recipientId: 'staff-1',
    type: 'security_alert',
    event: 'permissions_updated',
    accessVersion: '9',
  });
  assert.equal(JSON.stringify(message).includes('Private Shop'), false);
  assert.equal(JSON.stringify(message).includes('50000'), false);
});

test('direct API requests using revoked staff permissions are rejected with 403', async () => {
  const staffUser = {
    _id: 'staff-1',
    name: 'Cashier',
    role: 'staff',
    permissions: [],
    shop: { _id: 'shop-1' },
  };

  let res = makeRes();
  await createSale({ user: staffUser, body: { items: [] }, headers: {} }, res);
  assert.equal(res.statusCode, 403);
  assert.equal(res.body.success, false);
  assert.equal(res.body.code, 'PERMISSION_DENIED');

  res = makeRes();
  await createExpense({ user: staffUser, body: {}, headers: {} }, res);
  assert.equal(res.statusCode, 403);
  assert.equal(res.body.success, false);
  assert.equal(res.body.code, 'PERMISSION_DENIED');

  res = makeRes();
  await createProduct({ user: staffUser, body: {}, headers: {} }, res);
  assert.equal(res.statusCode, 403);
  assert.equal(res.body.success, false);
  assert.equal(res.body.code, 'PERMISSION_DENIED');
});

test('staff without view_sales/view_products cannot read sales, stats, dashboard, or catalogue directly', async () => {
  const staffUser = {
    _id: 'staff-1',
    name: 'Cashier',
    role: 'staff',
    permissions: [],
    shop: { _id: 'shop-1' },
  };
  const baseReq = { user: staffUser, params: { id: 'sale-1' }, query: {} };

  const checks = [
    ['getSales', getSales, baseReq],
    ['getMySales', getMySales, baseReq],
    ['getSalesStats', getSalesStats, baseReq],
    ['getSaleById', getSaleById, baseReq],
    ['getStaffDashboard', getStaffDashboard, baseReq],
    ['getProducts', getProducts, baseReq],
    ['getProductCategories', getProductCategories, baseReq],
    ['getProductById', getProductById, baseReq],
  ];

  for (const [name, handler, req] of checks) {
    const res = makeRes();
    await handler(req, res);
    assert.equal(res.statusCode, 403, `${name} must reject a zero-permission staff read`);
    assert.equal(res.body.success, false, `${name} response success`);
    assert.equal(res.body.code, 'PERMISSION_DENIED', `${name} permission code`);
  }
});

test('owners and staff with the documented read permission still pass the gate', async () => {
  const shop = { _id: 'shop-1' };
  const staffWithReads = {
    _id: 'staff-1',
    role: 'staff',
    permissions: ['view_sales', 'view_products'],
    shop,
  };
  const owner = { _id: 'owner-1', role: 'owner', permissions: [], shop };

  assert.equal(hasPermission(owner, 'view_sales'), true);
  assert.equal(hasPermission(owner, 'view_products'), true);
  assert.equal(hasPermission(staffWithReads, 'view_sales'), true);
  assert.equal(hasPermission(staffWithReads, 'view_products'), true);
  assert.equal(hasPermission({ ...staffWithReads, permissions: [] }, 'view_sales'), false);

  const productQuery = (doc = null) => ({
    populate() { return this; },
    select() { return this; },
    sort() { return this; },
    limit() { return this; },
    skip() { return this; },
    then(resolve) { return Promise.resolve(doc ? [doc] : []).then(resolve); },
  });
  const saleQuery = () => ({
    populate() { return this; },
    skip() { return this; },
    limit() { return this; },
    sort() { return this; },
    then(resolve) { return Promise.resolve([]).then(resolve); },
  });

  mock.method(Product, 'find', () => productQuery());
  mock.method(Product, 'findOne', () => ({
    then(resolve) {
      return Promise.resolve({
        _id: 'p1',
        name: 'Bread',
        toObject: () => ({ _id: 'p1', name: 'Bread' }),
      }).then(resolve);
    },
  }));
  mock.method(Product, 'distinct', async () => ['Bakery']);
  mock.method(Sale, 'find', () => saleQuery());
  mock.method(Sale, 'countDocuments', async () => 0);
  mock.method(Sale, 'aggregate', async () => []);
  mock.method(Product, 'countDocuments', async () => 0);

  let res = makeRes();
  await getMySales({ user: staffWithReads, query: {} }, res);
  assert.equal(res.statusCode, 200);

  res = makeRes();
  await getSales({ user: owner, query: {} }, res);
  assert.equal(res.statusCode, 200);

  res = makeRes();
  await getProducts({ user: staffWithReads, query: {} }, res);
  assert.equal(res.statusCode, 200);

  res = makeRes();
  await getProductCategories({ user: staffWithReads, query: {} }, res);
  assert.equal(res.statusCode, 200);

  res = makeRes();
  await getProductById({ user: staffWithReads, params: { id: 'p1' } }, res);
  assert.equal(res.statusCode, 200);
});
