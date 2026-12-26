import Product from '../models/Product.js';
import { resolveSaleLine, SaleLineError } from './pricingEngine.js';
import { roundLineTotal, sumRoundedLineTotals } from '../utils/moneyRounding.js';

const cloneProduct = (product) => {
  const plain = typeof product?.toObject === 'function' ? product.toObject() : { ...product };
  if (Array.isArray(plain.variants)) {
    const variants = plain.variants.map((variant) => ({ ...variant }));
    variants.id = function findVariant(id) {
      return this.find((variant) => String(variant._id) === String(id)) ?? null;
    };
    plain.variants = variants;
  }
  return plain;
};

const findProducts = async (shop, ids) => {
  if (ids.length === 0) return [];
  const query = Product.find({ _id: { $in: ids }, shop });
  return query && typeof query.lean === 'function' ? await query.lean() : await query;
};

/**
 * Prices a set of sale/quotation lines with the same authoritative pricing
 * engine as checkout, without persisting any stock mutations. Used to detect
 * quotation/payment total drift before money or a sale is committed.
 */
export const previewSaleTotal = async ({ shop, items = [] }) => {
  const productIds = [...new Set(items.filter((item) => item.productId).map((item) => String(item.productId)))];
  const productDocs = await findProducts(shop, productIds);
  const productCache = new Map(productDocs.map((product) => [String(product._id), cloneProduct(product)]));

  const bundleComponentIds = [...new Set(
    [...productCache.values()]
      .filter((product) => (product.productType || 'standard') === 'bundle')
      .flatMap((product) => (product.bundleItems || []).map((item) => String(item.product))),
  )].filter((id) => !productCache.has(id));
  if (bundleComponentIds.length > 0) {
    const components = await findProducts(shop, bundleComponentIds);
    for (const component of components) productCache.set(String(component._id), cloneProduct(component));
  }

  const lines = [];
  for (const item of items) {
    if (!item.productId) {
      const subtotal = roundLineTotal(item.quantity, item.unitPrice);
      lines.push({ subtotal, productType: 'custom' });
      continue;
    }
    const product = productCache.get(String(item.productId));
    if (!product) {
      throw Object.assign(new Error(`Product with ID ${item.productId} not found in this shop`), { status: 400 });
    }
    try {
      const resolved = await resolveSaleLine(product, item, {
        shop,
        productCache,
        negativeStockAlerts: [],
        stockMovements: [],
      });
      lines.push(resolved);
    } catch (error) {
      if (error instanceof SaleLineError) {
        throw Object.assign(new Error(error.message), { status: error.status });
      }
      throw error;
    }
  }
  return { total: sumRoundedLineTotals(lines.map((line) => line.subtotal)), lines };
};
