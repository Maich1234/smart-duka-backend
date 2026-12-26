import { test, mock, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import Product from '../src/models/Product.js';
import {
  round2,
  roundLineTotal,
  sumRoundedLineTotals,
  toMinorUnits,
} from '../src/utils/moneyRounding.js';
import { resolveSaleLine } from '../src/services/pricingEngine.js';
import { previewSaleTotal } from '../src/services/salePreviewService.js';
import {
  canonicalizePosIntent,
  canonicalizeQuotationIntent,
  fingerprintResolvedSale,
  sameMinorAmount,
} from '../src/services/paymentIntentService.js';

afterEach(() => mock.restoreAll());

const weightedProduct = (over = {}) => ({
  _id: 'w1',
  name: 'Sugar',
  productType: 'weighted',
  unitOfMeasure: 'kg',
  sellingPrice: 1.15,
  costPrice: 0.5,
  quantity: 10,
  trackInventory: true,
  promotions: [],
  save: async () => {},
  ...over,
});

const productQueryReturning = (rows) => ({
  lean: async () => rows,
  session: async () => rows,
  then(resolve, reject) { return Promise.resolve(rows).then(resolve, reject); },
});

test('PD-05 rounding contract: decimal half-up to cents and safe float normalization', () => {
  assert.equal(round2(1.005), 1.01);
  assert.equal(round2(2.675), 2.68);
  assert.equal(round2(0.38295), 0.38);
  assert.equal(round2(-0.005), -0.01);
  assert.equal(Object.is(round2(-0.0001), 0), true);
  assert.equal(round2(NaN), 0);
  assert.equal(round2(Infinity), 0);

  assert.equal(roundLineTotal(0.333, 1.15), 0.38);
  assert.equal(roundLineTotal(2, 1.005), 2.01);
  assert.equal(roundLineTotal(1, 10), 10);
  assert.equal(sumRoundedLineTotals([0.38, 0.38]), 0.76);
  assert.equal(sumRoundedLineTotals([0.1, 0.2]), 0.3);
  assert.equal(toMinorUnits(0.765), 77);
  assert.equal(toMinorUnits(0.76), 76);
});

test('PD-05 pricing: fractional weighted lines round per line; document total sums rounded lines', async () => {
  const product = weightedProduct();
  const ctx = () => ({ shop: 'shop1', session: null, productCache: new Map(), negativeStockAlerts: [] });
  const line1 = await resolveSaleLine(product, { quantity: 0.333 }, ctx());
  const line2 = await resolveSaleLine(product, { quantity: 0.333 }, ctx());
  assert.equal(line1.subtotal, 0.38);
  assert.equal(line2.subtotal, 0.38);
  assert.equal(line1.discountAmount, 0);
  assert.equal(line1.subtotal + line2.subtotal, 0.76);

  // Promotion rounding uses the same rounded gross/payable line totals.
  const promoProduct = weightedProduct({
    sellingPrice: 1.15,
    promotions: [{ label: '2+1', buyQty: 2, freeQty: 1, isActive: true }],
  });
  const promoLine = await resolveSaleLine(promoProduct, { quantity: 3.5 }, ctx());
  assert.equal(promoLine.subtotal, 2.88); // round2(2.5 * 1.15 = 2.875)
  assert.equal(promoLine.discountAmount, 1.15); // round2(3.5*1.15=4.025) - 2.88
});

test('PD-05 preview/M-Pesa: preview total and POS fingerprint use the same rounded lines and total', async () => {
  const product = weightedProduct();
  mock.method(Product, 'find', () => productQueryReturning([product]));

  const preview = await previewSaleTotal({
    shop: 'shop1',
    items: [
      { productId: 'w1', quantity: 0.333 },
      { productId: 'w1', quantity: 0.333 },
    ],
  });
  assert.equal(preview.lines[0].subtotal, 0.38);
  assert.equal(preview.lines[1].subtotal, 0.38);
  assert.equal(preview.total, 0.76);
  assert.equal(sameMinorAmount(preview.total, 0.76), true);

  // canonicalizePosIntent must produce the same rounded amount and fingerprint
  // as the resolved sale lines persisted by createSaleTransaction.
  mock.restoreAll();
  mock.method(Product, 'find', () => productQueryReturning([weightedProduct()]));
  const intent = await canonicalizePosIntent({
    shop: 'shop1',
    items: [
      { productId: 'w1', quantity: 0.333 },
      { productId: 'w1', quantity: 0.333 },
    ],
  });
  assert.equal(intent.amount, 0.76);
  assert.deepEqual(preview.lines.map((line) => line.subtotal), [0.38, 0.38]);

  const saleItems = preview.lines.map((line) => ({
    productId: 'w1',
    variantId: line.variantId,
    quantity: line.quantity,
    unitPrice: line.unitPrice,
    subtotal: line.subtotal,
    discountAmount: line.discountAmount || 0,
    appliedPromotionLabel: line.appliedPromotionLabel || null,
    productType: line.productType,
  }));
  const resolvedFingerprint = fingerprintResolvedSale({
    shop: 'shop1',
    saleItems,
    totalAmount: 0.76,
  });
  assert.equal(resolvedFingerprint, intent.fingerprint);

  // M-Pesa quotation initiation compares preview total against the stored
  // quote, whose fingerprint uses the same rounded lines and document total.
  const quotation = {
    _id: 'q1',
    customer: 'c1',
    updatedAt: '2026-01-01T00:00:00.000Z',
    items: [
      { productId: 'w1', name: 'Sugar', description: '', quantity: 0.333, unitPrice: 1.15, subtotal: 0.38 },
      { productId: 'w1', name: 'Sugar', description: '', quantity: 0.333, unitPrice: 1.15, subtotal: 0.38 },
    ],
    subtotal: 0.76,
    taxRate: 0,
    taxAmount: 0,
    total: 0.76,
  };
  const quoteIntent = canonicalizeQuotationIntent({ shop: 'shop1', quotation });
  assert.equal(quoteIntent.amount, 0.76);
  assert.equal(sameMinorAmount(preview.total, quoteIntent.amount), true);
});
