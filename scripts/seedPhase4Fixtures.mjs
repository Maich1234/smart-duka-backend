import 'dotenv/config';
import mongoose from 'mongoose';
import connectDB from '../src/config/db.js';
import User from '../src/models/User.js';
import Shop from '../src/models/Shop.js';
import Product from '../src/models/Product.js';
import Customer from '../src/models/Customer.js';
import Supplier from '../src/models/Supplier.js';
import Expense from '../src/models/Expense.js';
import Sale from '../src/models/Sale.js';
import Notification from '../src/models/Notification.js';
import { DEFAULT_STAFF_PERMISSIONS } from '../src/constants/permissions.js';
import { assertPhase4Environment } from './validatePhase4Env.mjs';

const ids = {
  shopA: '640000000000000000000001', ownerA: '640000000000000000000011', staffA: '640000000000000000000012',
  productA: '640000000000000000000021', customerA: '640000000000000000000031', supplierA: '640000000000000000000041',
  expenseA: '640000000000000000000051', saleA: '640000000000000000000061', notificationA: '640000000000000000000071',
  shopB: '640000000000000000000002', ownerB: '640000000000000000000013', productB: '640000000000000000000022',
};

const objectId = (value) => new mongoose.Types.ObjectId(value);
const fixtureDate = new Date('2026-01-15T08:00:00.000Z');

const upsert = async (Model, id, fields) => Model.findOneAndUpdate(
  { _id: objectId(id) },
  { $set: fields, $setOnInsert: { _id: objectId(id) } },
  { upsert: true, new: true, setDefaultsOnInsert: true },
);

const ensureUser = async ({ id, name, email, shop, role, permissions }) => {
  let user = await User.findById(objectId(id));
  if (!user) user = new User({ _id: objectId(id) });
  user.name = name;
  user.email = email;
  user.password = process.env.PHASE4_TEST_PASSWORD;
  user.role = role;
  user.shop = objectId(shop);
  user.isActive = true;
  user.isEmailVerified = true;
  user.permissions = permissions;
  await user.save();
  return user;
};

const seed = async () => {
  assertPhase4Environment();
  await connectDB();

  await ensureUser({
    id: ids.ownerA, name: 'DUQANA_PHASE4_OWNER_A', email: 'phase4-owner-a@example.test', shop: ids.shopA,
    role: 'owner', permissions: [],
  });
  await upsert(Shop, ids.shopA, {
    name: 'DUQANA_PHASE4_SHOP_A', owner: objectId(ids.ownerA), address: 'Phase 4 Test Address',
    phone: '+254700000001', email: 'shop-a@example.test', currency: 'KES', taxRate: 0,
    receiptThankYouNote: 'Phase 4 test receipt', isActive: true,
  });
  await ensureUser({
    id: ids.staffA, name: 'DUQANA_PHASE4_STAFF_A', email: 'phase4-staff-a@example.test', shop: ids.shopA,
    role: 'staff', permissions: DEFAULT_STAFF_PERMISSIONS,
  });
  await upsert(Product, ids.productA, {
    shop: objectId(ids.shopA), name: 'PH4-PRODUCT-001', category: 'phase4', sku: 'PH4-PRODUCT-001',
    sellingPrice: 100, costPrice: 60, quantity: 25, lowStockAlert: 5, productType: 'standard', trackInventory: true,
  });
  await upsert(Customer, ids.customerA, {
    shop: objectId(ids.shopA), name: 'PH4-CUSTOMER-001', phone: '+254700000002', email: 'customer-a@example.test',
    notes: 'Phase 4 fixture customer', isActive: true,
  });
  await upsert(Supplier, ids.supplierA, {
    shop: objectId(ids.shopA), name: 'PH4-SUPPLIER-001', phone: '+254700000003', email: 'supplier-a@example.test',
    location: 'Phase 4 Test Market', isActive: true,
  });
  await upsert(Expense, ids.expenseA, {
    shop: objectId(ids.shopA), category: 'supplies', amount: 250, description: 'PH4-EXPENSE-001',
    paymentMethod: 'cash', date: fixtureDate, recordedBy: objectId(ids.ownerA),
  });
  await upsert(Sale, ids.saleA, {
    shop: objectId(ids.shopA), invoiceNumber: 'PH4-INV-001',
    items: [{ productId: objectId(ids.productA), productName: 'PH4-PRODUCT-001', quantity: 1, unitPrice: 100, subtotal: 100, unitCost: 60, costTotal: 60 }],
    totalAmount: 100, totalCommission: 0, paymentMethod: 'cash', paymentMethodLabel: 'Cash',
    staff: objectId(ids.staffA), status: 'completed', createdAt: fixtureDate, updatedAt: fixtureDate,
  });
  await upsert(Notification, ids.notificationA, {
    user: objectId(ids.ownerA), shop: objectId(ids.shopA), title: 'PH4-NOTIFICATION-001',
    body: 'Phase 4 notification fixture', type: 'general', dedupeKey: 'PH4-NOTIFICATION-001', read: false,
  });

  await ensureUser({
    id: ids.ownerB, name: 'DUQANA_PHASE4_OWNER_B', email: 'phase4-owner-b@example.test', shop: ids.shopB,
    role: 'owner', permissions: [],
  });
  await upsert(Shop, ids.shopB, {
    name: 'DUQANA_PHASE4_SHOP_B', owner: objectId(ids.ownerB), address: 'Phase 4 Isolation Address',
    phone: '+254700000004', email: 'shop-b@example.test', currency: 'KES', taxRate: 0, isActive: true,
  });
  await upsert(Product, ids.productB, {
    shop: objectId(ids.shopB), name: 'PH4-PRODUCT-002', category: 'phase4', sku: 'PH4-PRODUCT-002',
    sellingPrice: 200, costPrice: 120, quantity: 10, lowStockAlert: 2, productType: 'standard', trackInventory: true,
  });

  console.log('Phase 4 fixtures seeded for DUQANA_PHASE4_SHOP_A and DUQANA_PHASE4_SHOP_B.');
};

try {
  await seed();
} finally {
  await mongoose.disconnect();
}
