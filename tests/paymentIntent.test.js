import assert from 'node:assert/strict';
import test, { mock } from 'node:test';
import Product from '../src/models/Product.js';
import { canonicalizePosIntent, canonicalizeQuotationIntent, sameMinorAmount } from '../src/services/paymentIntentService.js';

const product = (id, price) => ({
  _id: id,
  name: `Product ${id}`,
  productType: 'standard',
  sellingPrice: price,
  promotions: [],
  trackInventory: false,
});

test('server canonical POS fingerprint changes when product identity or quantity changes', async () => {
  mock.method(Product, 'find', async () => [product('p1', 500), product('p2', 500)]);
  const first = await canonicalizePosIntent({ shop: 'shop1', items: [{ productId: 'p1', quantity: 1 }] });
  const differentProduct = await canonicalizePosIntent({ shop: 'shop1', items: [{ productId: 'p2', quantity: 1 }] });
  const differentQuantity = await canonicalizePosIntent({ shop: 'shop1', items: [{ productId: 'p1', quantity: 2 }] });
  assert.notEqual(first.fingerprint, differentProduct.fingerprint);
  assert.notEqual(first.fingerprint, differentQuantity.fingerprint);
  assert.equal(first.amount, 500);
  assert.equal(differentQuantity.amount, 1000);
  mock.restoreAll();
});

test('quotation fingerprint changes when the persisted quotation version or items change', () => {
  const base = {
    _id: 'q1', customer: 'c1', updatedAt: '2026-01-01T00:00:00.000Z',
    items: [{ productId: 'p1', name: 'Product', description: '', quantity: 1, unitPrice: 500, subtotal: 500 }],
    subtotal: 500, taxRate: 0, taxAmount: 0, total: 500,
  };
  const first = canonicalizeQuotationIntent({ shop: 'shop1', quotation: base });
  const changed = canonicalizeQuotationIntent({ shop: 'shop1', quotation: { ...base, updatedAt: '2026-01-02T00:00:00.000Z', items: [{ ...base.items[0], quantity: 2 }], total: 1000, subtotal: 1000 } });
  assert.notEqual(first.fingerprint, changed.fingerprint);
  assert.equal(sameMinorAmount(first.amount, 500), true);
  assert.equal(sameMinorAmount(changed.amount, 1000), true);

  const variantA = canonicalizeQuotationIntent({
    shop: 'shop1',
    quotation: { ...base, items: [{ ...base.items[0], variantId: 'v1' }] },
  });
  const variantB = canonicalizeQuotationIntent({
    shop: 'shop1',
    quotation: { ...base, items: [{ ...base.items[0], variantId: 'v2' }] },
  });
  assert.notEqual(variantA.fingerprint, variantB.fingerprint);
});
