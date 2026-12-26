import crypto from 'node:crypto';
import Product from '../models/Product.js';
import { resolveSaleLine, SaleLineError } from './pricingEngine.js';
import { sumRoundedLineTotals, toMinorUnits } from '../utils/moneyRounding.js';

const moneyMinor = (value) => toMinorUnits(value);

const digest = (representation) => crypto
  .createHash('sha256')
  .update(JSON.stringify(representation))
  .digest('hex');

/** Builds the canonical, server-priced POS intent representation. */
export const canonicalizePosIntent = async ({ shop, items }) => {
  if (!Array.isArray(items) || items.length < 1) {
    throw new Error('A payment intent needs at least one sale item.');
  }

  const ids = [...new Set(items.map((item) => String(item.productId)))];
  const products = await Product.find({ _id: { $in: ids }, shop });
  const productCache = new Map(products.map((product) => [String(product._id), product]));
  const lines = [];

  for (const item of items) {
    const product = productCache.get(String(item.productId));
    if (!product) throw new Error(`Product with ID ${item.productId} not found in this shop`);
    try {
      const resolved = await resolveSaleLine(product, item, {
        shop,
        productCache,
        negativeStockAlerts: [],
        stockMovements: [],
      });
      lines.push({
        productId: String(product._id),
        variantId: resolved.variantId ? String(resolved.variantId) : null,
        quantity: resolved.quantity,
        unitPrice: resolved.unitPrice,
        subtotal: resolved.subtotal,
        discountAmount: resolved.discountAmount || 0,
        appliedPromotionLabel: resolved.appliedPromotionLabel || null,
        productType: resolved.productType,
      });
    } catch (error) {
      if (error instanceof SaleLineError) throw new Error(error.message);
      throw error;
    }
  }

  const total = sumRoundedLineTotals(lines.map((line) => line.subtotal));
  const representation = {
    version: 'pos-v1',
    shop: String(shop),
    lines,
    totalMinor: moneyMinor(total),
  };
  return { fingerprint: digest(representation), version: representation.version, amount: total };
};

/** Hashes the already-resolved Sale lines produced inside the sale transaction. */
export const fingerprintResolvedSale = ({ shop, saleItems, totalAmount }) => {
  const representation = {
    version: 'pos-v1',
    shop: String(shop),
    lines: saleItems.map((item) => ({
      productId: item.productId ? String(item.productId) : null,
      variantId: item.variantId ? String(item.variantId) : null,
      quantity: item.quantity,
      unitPrice: item.unitPrice,
      subtotal: item.subtotal,
      discountAmount: item.discountAmount || 0,
      appliedPromotionLabel: item.appliedPromotionLabel || null,
      productType: item.productType || null,
    })),
    totalMinor: moneyMinor(totalAmount),
  };
  return digest(representation);
};

/** Builds a canonical hash from the persisted quotation, never from client lines. */
export const canonicalizeQuotationIntent = ({ shop, quotation }) => {
  const representation = {
    version: 'quotation-v1',
    shop: String(shop),
    quotationId: String(quotation._id),
    quotationUpdatedAt: new Date(quotation.updatedAt).toISOString(),
    customerId: String(quotation.customer),
    items: quotation.items.map((item) => ({
      productId: item.productId ? String(item.productId) : null,
      ...(item.variantId ? { variantId: String(item.variantId) } : {}),
      name: item.name,
      description: item.description || '',
      quantity: item.quantity,
      unitPrice: item.unitPrice,
      subtotal: item.subtotal,
    })),
    subtotalMinor: moneyMinor(quotation.subtotal),
    taxRate: quotation.taxRate || 0,
    taxAmountMinor: moneyMinor(quotation.taxAmount || 0),
    totalMinor: moneyMinor(quotation.total),
  };
  return { fingerprint: digest(representation), version: representation.version, amount: quotation.total };
};

export const normalizePhoneForIntent = (phone) => String(phone || '').replace(/\s+/g, '');
export const normalizeReferenceForIntent = (reference) => String(reference || 'DuQana').trim();
export const sameMinorAmount = (a, b) => moneyMinor(a) === moneyMinor(b);
export const paymentIntentExpiry = () => new Date(Date.now() + (Number(process.env.MPESA_INTENT_TTL_MS) || 15 * 60 * 1000));
