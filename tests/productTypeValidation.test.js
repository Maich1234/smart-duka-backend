import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  createProductSchema,
  updateProductSchema,
  updateStockSchema,
} from '../src/validations/productValidation.js';

const validCreate = {
  standard: { name: 'Bread', category: 'food', productType: 'standard', sellingPrice: 50, costPrice: 30 },
  variable: { name: 'Fish', category: 'food', productType: 'variable', sellingPrice: 200, costPrice: 150, minPrice: 100, maxPrice: 300 },
  weighted: { name: 'Sugar', category: 'food', productType: 'weighted', sellingPrice: 120, costPrice: 90, unitOfMeasure: 'kg' },
  refillable: { name: 'Oil', category: 'food', productType: 'refillable', sellingPrice: 300, costPrice: 200, unitOfMeasure: 'l' },
  service: { name: 'Haircut', category: 'services', productType: 'service', sellingPrice: 500, costPrice: 0 },
  bundle: { name: 'Combo', category: 'food', productType: 'bundle', sellingPrice: 250, costPrice: 0, bundleItems: [{ product: '64b000000000000000000001', quantity: 1 }] },
  configurable: {
    name: 'Shirt', category: 'clothes', productType: 'configurable', sellingPrice: 0, costPrice: 0,
    variants: [{ name: 'Small', sellingPrice: 500, costPrice: 300, quantity: 4, lowStockAlert: 2 }],
  },
};

test('product validation: all seven product types pass create validation with correct tracking defaults', () => {
  for (const [productType, payload] of Object.entries(validCreate)) {
    const { error, value } = createProductSchema.validate(payload);
    assert.equal(error, undefined, productType);
    assert.equal(value.productType, productType);
    if (productType === 'service' || productType === 'bundle' || productType === 'configurable') {
      assert.equal(value.trackInventory, false, `${productType} defaults to untracked`);
    } else {
      assert.equal(value.trackInventory, true, `${productType} defaults to tracked`);
    }
  }
});

test('product validation: explicit trackInventory true is preserved on services', () => {
  const { error, value } = createProductSchema.validate({ ...validCreate.service, trackInventory: true });
  assert.equal(error, undefined);
  assert.equal(value.trackInventory, true);
});

test('product validation: lowStockAlert 0 is preserved and malformed thresholds are rejected', () => {
  const zero = createProductSchema.validate({ ...validCreate.standard, lowStockAlert: 0 });
  assert.equal(zero.error, undefined);
  assert.equal(zero.value.lowStockAlert, 0);

  for (const bad of [-1, 1.5, 'abc']) {
    assert.ok(createProductSchema.validate({ ...validCreate.standard, lowStockAlert: bad }).error, `alert ${bad}`);
    assert.ok(updateProductSchema.validate({ lowStockAlert: bad }).error, `update alert ${bad}`);
  }
  const updatedZero = updateProductSchema.validate({ lowStockAlert: 0 });
  assert.equal(updatedZero.error, undefined);
  assert.equal(updatedZero.value.lowStockAlert, 0);
});

test('product validation: promotions reject zero, fractional and unbounded quantities and long labels', () => {
  const base = { ...validCreate.standard };
  for (const promo of [
    { buyQty: 0, freeQty: 1 },
    { buyQty: 2, freeQty: 0 },
    { buyQty: 1.5, freeQty: 1 },
    { buyQty: 2, freeQty: 1, label: 'x'.repeat(81) },
    { buyQty: 1001, freeQty: 1 },
  ]) {
    assert.ok(createProductSchema.validate({ ...base, promotions: [promo] }).error, JSON.stringify(promo));
    assert.ok(updateProductSchema.validate({ promotions: [promo] }).error, JSON.stringify(promo));
  }
  const valid = updateProductSchema.validate({ promotions: [{ label: '2+1', buyQty: 2, freeQty: 1, isActive: false }] });
  assert.equal(valid.error, undefined);
  assert.equal(valid.value.promotions[0].isActive, false);
});

test('product validation: bundle item quantities must be finite and at least 0.001', () => {
  for (const quantity of [0, -1, 0.0005, '', 'abc', null]) {
    const create = createProductSchema.validate({
      ...validCreate.bundle,
      bundleItems: [{ product: '64b000000000000000000001', quantity }],
    });
    assert.ok(create.error, `create must reject bundle quantity ${JSON.stringify(quantity)}`);

    const update = updateProductSchema.validate({
      bundleItems: [{ product: '64b000000000000000000001', quantity }],
    });
    assert.ok(update.error, `update must reject bundle quantity ${JSON.stringify(quantity)}`);
  }
  for (const quantity of [1, 2, 0.5, 0.001]) {
    const result = createProductSchema.validate({
      ...validCreate.bundle,
      bundleItems: [{ product: '64b000000000000000000001', quantity }],
    });
    assert.equal(result.error, undefined, `decimal/positive bundle quantity ${quantity} is allowed`);
    assert.equal(result.value.bundleItems[0].quantity, quantity);
  }
});

test('product validation: composite products forbid promotions on create', () => {
  for (const type of ['bundle', 'configurable']) {
    const { error } = createProductSchema.validate({
      ...validCreate[type],
      promotions: [{ buyQty: 2, freeQty: 1 }],
    });
    assert.ok(error, `${type} promotions must be rejected`);
  }
});

test('product validation: variants do not accept negative quantity on create but do on update', () => {
  const badCreate = createProductSchema.validate({
    ...validCreate.configurable,
    variants: [{ name: 'Small', sellingPrice: 500, quantity: -1 }],
  });
  assert.ok(badCreate.error, 'create variant negative quantity must be rejected');

  const update = updateProductSchema.validate({
    productType: 'configurable',
    variants: [{ _id: 'v1', name: 'Small', sellingPrice: 500, quantity: -3, lowStockAlert: 0 }],
  });
  assert.equal(update.error, undefined);
  assert.equal(update.value.variants[0].quantity, -3);
  assert.equal(update.value.variants[0].lowStockAlert, 0);
});

test('product validation: updates allow negative stock and zero-value base prices', () => {
  const update = updateProductSchema.validate({
    sellingPrice: 0,
    costPrice: 0,
    quantity: -4.5,
    trackInventory: false,
    variants: [],
    bundleItems: [],
    confirmRemoveVariants: true,
  });
  assert.equal(update.error, undefined);
  assert.equal(update.value.quantity, -4.5);
  assert.equal(update.value.sellingPrice, 0);
  assert.equal(update.value.costPrice, 0);
  assert.equal(update.value.confirmRemoveVariants, true);
});

test('stock validation: accepts negative quantities and optional variant id', () => {
  const parent = updateStockSchema.validate({ quantity: -2 });
  assert.equal(parent.error, undefined);
  assert.equal(parent.value.quantity, -2);

  const variant = updateStockSchema.validate({ quantity: 7, variantId: 'v1' });
  assert.equal(variant.error, undefined);
  assert.equal(variant.value.variantId, 'v1');

  assert.ok(updateStockSchema.validate({ quantity: 'abc' }).error);
});
