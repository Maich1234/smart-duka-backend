import Product from '../models/Product.js';
import { productTracksInventory } from '../utils/trackInventory.js';

/**
 * Shared stock-state definitions used by product inventory stats, dashboard,
 * daily summaries, business overview and depletion analytics.
 *
 * Rules applied consistently:
 * - `bundle`: owns no stock of its own; components are counted as separate products.
 * - `configurable`: availability lives on variants (regardless of parent
 *   `trackInventory`); any negative variant makes the product oversold; the
 *   product is out of stock only when every variant is at/below zero; any
 *   variant at/below its own lowStockAlert flags the product as low.
 * - untracked non-configurable products (`trackInventory === false`, e.g.
 *   default services) are excluded from stock counts and valuation.
 * - single-stock products use parent `quantity` and `lowStockAlert`.
 */

const DEFAULT_LOW_STOCK_ALERT = 5;
const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const roundQuantity = (n) => Math.round((Number(n) || 0) * 1000) / 1000;
const numberOrZero = (value) => (Number.isFinite(Number(value)) ? Number(value) : 0);
const alertThreshold = (value) => (
  Number.isFinite(Number(value)) && Number(value) >= 0
    ? Number(value)
    : DEFAULT_LOW_STOCK_ALERT
);

export const stockStatusForQuantity = (quantity, lowStockAlert) => {
  const qty = numberOrZero(quantity);
  if (qty < 0) return 'negative';
  if (qty === 0) return 'out_of_stock';
  return qty <= alertThreshold(lowStockAlert) ? 'low' : 'healthy';
};

export const classifyProductStock = (product) => {
  const productType = product?.productType || 'standard';
  const base = {
    _id: product?._id,
    name: product?.name ?? '',
    productType,
    lowStockAlert: alertThreshold(product?.lowStockAlert),
  };

  if (productType === 'bundle') {
    return { ...base, status: 'not_tracked', tracked: false, quantity: 0, variants: [] };
  }

  if (productType === 'configurable') {
    const variants = Array.isArray(product?.variants) ? product.variants : [];
    if (variants.length === 0) {
      return { ...base, status: 'not_tracked', tracked: false, quantity: 0, variants: [] };
    }
    const variantStates = variants.map((variant) => {
      const quantity = numberOrZero(variant.quantity);
      const lowStockAlert = alertThreshold(variant.lowStockAlert);
      return {
        _id: variant._id,
        name: variant.name ?? '',
        quantity,
        lowStockAlert,
        status: stockStatusForQuantity(quantity, lowStockAlert),
      };
    });
    const quantity = roundQuantity(variantStates.reduce((sum, v) => sum + v.quantity, 0));
    let status = 'healthy';
    if (variantStates.some((v) => v.status === 'negative')) {
      status = 'negative';
    } else if (variantStates.every((v) => v.status === 'out_of_stock') || quantity <= 0) {
      status = 'out_of_stock';
    } else if (variantStates.some((v) => v.status === 'low' || v.status === 'out_of_stock')) {
      status = 'low';
    }
    return {
      ...base,
      status,
      tracked: true,
      quantity,
      variants: variantStates,
    };
  }

  if (!productTracksInventory(product)) {
    return {
      ...base,
      status: 'not_tracked',
      tracked: false,
      quantity: numberOrZero(product?.quantity),
      variants: [],
    };
  }

  const quantity = numberOrZero(product?.quantity);
  return {
    ...base,
    status: stockStatusForQuantity(quantity, product?.lowStockAlert),
    tracked: true,
    quantity,
    variants: [],
  };
};

const unitValueAt = (quantity, price) => numberOrZero(quantity) * numberOrZero(price);

const productStockValues = (product, stock) => {
  if (!stock.tracked || stock.status === 'not_tracked') {
    return { cost: 0, potential: 0 };
  }
  if ((product?.productType || 'standard') === 'configurable') {
    const variants = Array.isArray(product?.variants) ? product.variants : [];
    return {
      cost: variants.reduce((sum, v) => sum + unitValueAt(v.quantity, v.costPrice), 0),
      potential: variants.reduce((sum, v) => sum + unitValueAt(v.quantity, v.sellingPrice), 0),
    };
  }
  return {
    cost: unitValueAt(product?.quantity, product?.costPrice),
    potential: unitValueAt(product?.quantity, product?.sellingPrice),
  };
};

const SEVERITY_ORDER = { negative: 0, out_of_stock: 1, low: 2, healthy: 3, not_tracked: 4 };

export const summarizeInventory = (products = []) => {
  const items = products.map((product) => {
    const stock = classifyProductStock(product);
    const values = productStockValues(product, stock);
    return { ...stock, ...values };
  });

  const lowStockItems = items
    .filter((item) => item.status === 'low' || item.status === 'out_of_stock' || item.status === 'negative')
    .sort((a, b) => (
      SEVERITY_ORDER[a.status] - SEVERITY_ORDER[b.status]
      || a.quantity - b.quantity
      || String(a.name).localeCompare(String(b.name))
    ));
  const negativeStockItems = items.filter((item) => item.status === 'negative');
  const outOfStockItems = items.filter((item) => item.status === 'out_of_stock');

  const stockAtCost = round2(items.reduce((sum, item) => sum + item.cost, 0));
  const potentialSalesValue = round2(items.reduce((sum, item) => sum + item.potential, 0));

  return {
    totalProducts: items.length,
    trackedProducts: items.filter((item) => item.tracked).length,
    // "Low stock" in existing cards/insights means "needs restocking":
    // low + out_of_stock + oversold. Separate counts are returned so newer
    // UI can distinguish oversold/out-of-stock from merely low.
    lowStockCount: lowStockItems.length,
    lowOnlyCount: items.filter((item) => item.status === 'low').length,
    outOfStockCount: outOfStockItems.length,
    negativeStockCount: negativeStockItems.length,
    lowStockItems,
    negativeStockItems,
    stockAtCost,
    potentialSalesValue,
    potentialMargin: round2(potentialSalesValue - stockAtCost),
    items,
  };
};

export const getInventoryOverview = async (shopId) => {
  const query = Product.find({ shop: shopId });
  const products = query && typeof query.lean === 'function' ? await query.lean() : await query;
  return summarizeInventory(products);
};
