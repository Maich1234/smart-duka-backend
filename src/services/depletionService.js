import mongoose from 'mongoose';
import Sale from '../models/Sale.js';
import Product from '../models/Product.js';
import { productTracksInventory } from '../utils/trackInventory.js';

const DEFAULT_WINDOW_DAYS = 30;
const STOCKOUT_SOON_DAYS = 7;

const numberOrZero = (value) => (Number.isFinite(Number(value)) ? Number(value) : 0);

/**
 * Computes per sellable-unit sales velocity and predicted stockout date for a
 * shop. Uses the same stock ownership rules as the shared stock-state service:
 * configurable products are tracked per variant, bundles own no stock
 * (components are tracked through their own product rows), and untracked
 * products are excluded.
 */
export const getDepletionAnalytics = async (shopId, { windowDays = DEFAULT_WINDOW_DAYS } = {}) => {
  const since = new Date(Date.now() - windowDays * 24 * 60 * 60 * 1000);
  const shopObjectId = new mongoose.Types.ObjectId(shopId);

  const [salesFacet] = await Sale.aggregate([
    { $match: { shop: shopObjectId, status: { $nin: ['voided', 'refunded'] }, createdAt: { $gte: since } } },
    {
      $facet: {
        // Sales with a movement snapshot are authoritative for consumption:
        // they already include bundle component deductions and variant ids.
        movements: [
          { $match: { 'stockMovements.0': { $exists: true } } },
          { $unwind: '$stockMovements' },
          {
            $group: {
              _id: {
                productId: '$stockMovements.product',
                variantId: { $ifNull: ['$stockMovements.variant', null] },
              },
              unitsSold: { $sum: '$stockMovements.quantity' },
            },
          },
        ],
        // Legacy sales predate stockMovements; fall back to their line items.
        legacyItems: [
          { $match: { 'stockMovements.0': { $exists: false } } },
          { $unwind: '$items' },
          { $match: { 'items.productId': { $ne: null } } },
          {
            $group: {
              _id: {
                productId: '$items.productId',
                variantId: { $ifNull: ['$items.variantId', null] },
              },
              unitsSold: { $sum: '$items.quantity' },
            },
          },
        ],
        // Raw legacy lines let us explicitly report records that cannot be
        // safely attributed (legacy bundles whose historical recipe was never
        // snapshotted, or products deleted since).
        legacyLines: [
          { $match: { 'stockMovements.0': { $exists: false } } },
          { $unwind: '$items' },
          { $match: { 'items.productId': { $ne: null } } },
          {
            $project: {
              _id: 0,
              productId: '$items.productId',
              productName: '$items.productName',
              productType: '$items.productType',
              quantity: '$items.quantity',
            },
          },
        ],
      },
    },
  ]);

  const soldByKey = new Map();
  const addConsumptionRows = (rows = []) => {
    for (const row of rows) {
      const productId = String(row?._id?.productId ?? '');
      if (!productId) continue;
      const variantId = row?._id?.variantId != null ? String(row._id.variantId) : '';
      const key = `${productId}:${variantId}`;
      soldByKey.set(key, (soldByKey.get(key) ?? 0) + numberOrZero(row?.unitsSold));
    }
  };
  addConsumptionRows(salesFacet?.movements);
  addConsumptionRows(salesFacet?.legacyItems);

  const unitsSoldFor = (productId, variantId = null) => {
    const key = `${String(productId)}:${variantId != null ? String(variantId) : ''}`;
    return soldByKey.get(key) ?? 0;
  };

  const products = await Product.find({ shop: shopId }).lean();
  const productsById = new Map(products.map((product) => [String(product._id), product]));

  // Explicitly report legacy lines we cannot attribute safely. We do NOT
  // reconstruct bundle components from the current bundle recipe because that
  // recipe may have changed since the historical sale.
  const unreconstructableBundles = new Map();
  const unreconstructableMissingProducts = new Map();
  for (const line of salesFacet?.legacyLines ?? []) {
    if (!line?.productId) continue;
    const productId = String(line.productId);
    const current = productsById.get(productId);
    const historicalType = line.productType || current?.productType || 'standard';
    const quantity = numberOrZero(line.quantity);
    if (historicalType === 'bundle' || current?.productType === 'bundle') {
      const entry = unreconstructableBundles.get(productId) ?? {
        productId,
        productName: line.productName || current?.name || 'Unknown bundle',
        quantity: 0,
        lineCount: 0,
      };
      entry.quantity = numberOrZero(entry.quantity + quantity);
      entry.lineCount += 1;
      unreconstructableBundles.set(productId, entry);
    } else if (!current) {
      const key = `${productId}:${line.productName || ''}`;
      const entry = unreconstructableMissingProducts.get(key) ?? {
        productId,
        productName: line.productName || 'Deleted product',
        quantity: 0,
        lineCount: 0,
      };
      entry.quantity = numberOrZero(entry.quantity + quantity);
      entry.lineCount += 1;
      unreconstructableMissingProducts.set(key, entry);
    }
  }

  const items = [];
  for (const product of products) {
    const productType = product.productType || 'standard';
    if (productType === 'bundle') continue;
    if (productType === 'configurable') {
      const variants = Array.isArray(product.variants) ? product.variants : [];
      for (const variant of variants) {
        const unitsSold = unitsSoldFor(product._id, variant._id);
        const avgDailyVelocity = unitsSold / windowDays;
        const quantity = numberOrZero(variant.quantity);
        const daysUntilStockout = avgDailyVelocity > 0 ? quantity / avgDailyVelocity : null;
        items.push({
          productId: product._id,
          variantId: variant._id,
          name: `${product.name} (${variant.name})`,
          category: product.category,
          quantity,
          lowStockAlert: variant.lowStockAlert ?? 5,
          unitsSold,
          avgDailyVelocity,
          daysUntilStockout,
        });
      }
      continue;
    }
    if (!productTracksInventory(product)) continue;
    const unitsSold = unitsSoldFor(product._id);
    const avgDailyVelocity = unitsSold / windowDays;
    const quantity = numberOrZero(product.quantity);
    const daysUntilStockout = avgDailyVelocity > 0 ? quantity / avgDailyVelocity : null;
    items.push({
      productId: product._id,
      name: product.name,
      category: product.category,
      quantity,
      lowStockAlert: product.lowStockAlert ?? 5,
      unitsSold,
      avgDailyVelocity,
      daysUntilStockout,
    });
  }

  const positiveVelocities = items.map((i) => i.avgDailyVelocity).filter((v) => v > 0).sort((a, b) => a - b);
  const percentileOf = (v) => {
    if (positiveVelocities.length === 0) return 0;
    let countBelow = 0;
    for (const x of positiveVelocities) {
      if (x < v) countBelow++;
    }
    return countBelow / positiveVelocities.length;
  };

  const classified = items.map((i) => {
    let movement = 'dead';
    if (i.avgDailyVelocity > 0) {
      const pct = percentileOf(i.avgDailyVelocity);
      movement = pct >= 0.66 ? 'fast' : pct >= 0.33 ? 'medium' : 'slow';
    }
    return { ...i, movement };
  });

  const fastMovers = classified.filter((i) => i.movement === 'fast').sort((a, b) => b.avgDailyVelocity - a.avgDailyVelocity).slice(0, 10);
  const slowMovers = classified.filter((i) => i.movement === 'slow' || i.movement === 'dead').sort((a, b) => a.avgDailyVelocity - b.avgDailyVelocity).slice(0, 10);
  const stockoutSoon = classified
    .filter((i) => i.daysUntilStockout != null && i.daysUntilStockout <= STOCKOUT_SOON_DAYS)
    .sort((a, b) => a.daysUntilStockout - b.daysUntilStockout);

  return {
    windowDays,
    items: classified,
    fastMovers,
    slowMovers,
    stockoutSoon,
    legacyReconstruction: {
      unreconstructableBundles: [...unreconstructableBundles.values()],
      unreconstructableMissingProducts: [...unreconstructableMissingProducts.values()],
    },
  };
};
