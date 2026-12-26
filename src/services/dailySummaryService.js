import mongoose from 'mongoose';
import Sale from '../models/Sale.js';
import Expense from '../models/Expense.js';
import Product from '../models/Product.js';
import Shift from '../models/Shift.js';
import MpesaTransaction from '../models/MpesaTransaction.js';
import AuditLog from '../models/AuditLog.js';
import DailySummary from '../models/DailySummary.js';
import Shop from '../models/Shop.js';
import Purchase from '../models/Purchase.js';
import { generateDailyInsights } from './intelligence/insightEngine.js';
import { summarizeInventory } from './stockStateService.js';
import { confirmedPaymentMatch } from '../utils/paymentAccounting.js';
import { countryTimeZone, isValidTimeZone, dayWindowFor } from '../utils/timezones.js';

const SLOW_MOVER_WINDOW_DAYS = 7;
const TRAILING_INSIGHT_DAYS = 7;

const REVENUE_STATUSES = ['completed', 'refund_pending'];

/**
 * Compiles (and upserts) the end-of-day business summary for a shop.
 * The business day is a shop-local calendar day in the shop's timezone (or
 * the explicit timezone passed by the caller), converted to UTC bounds.
 * Idempotent per (shop, date) — safe to re-run to refresh today's numbers.
 */
export const generateDailySummary = async (shopId, dateStr, options = {}) => {
  const shop = new mongoose.Types.ObjectId(String(shopId));
  const shopInfo = await Shop.findById(shop)
    .select('negativeStockAlertsEnabled country')
    .lean();
  const timeZone = isValidTimeZone(options.timeZone)
    ? options.timeZone
    : countryTimeZone(shopInfo?.country);
  const { start, end } = dayWindowFor(dateStr, timeZone);
  const dayMatch = { shop, createdAt: { $gte: start, $lt: end }, ...confirmedPaymentMatch };

  const [
    methodAgg,
    itemAgg,
    refundAgg,
    voidAgg,
    staffAgg,
    expenseAgg,
    shiftsClosed,
    shiftsOpen,
    productDocs,
    adjustmentAgg,
    mpesaAgg,
    soldRecently,
    trailingSummaries,
    customLineAgg,
    purchaseAgg,
  ] = await Promise.all([
    // Revenue + transaction counts per payment method
    Sale.aggregate([
      { $match: { ...dayMatch, status: { $in: REVENUE_STATUSES } } },
      { $group: { _id: '$paymentMethod', count: { $sum: 1 }, total: { $sum: '$totalAmount' } } },
    ]),
    // Per-product quantities/revenue/discount + cost of goods.
    //
    // Cost comes from items[].costTotal — the cost snapshotted when the sale was
    // rung up. Only lines predating that field (costTotal null) fall back to the
    // product's *current* costPrice, which purchasing rewrites on every landed-
    // cost allocation and which therefore makes a past day's profit drift.
    Sale.aggregate([
      { $match: { ...dayMatch, status: { $in: REVENUE_STATUSES } } },
      { $unwind: '$items' },
      // A custom/service line has no catalogue product to report against —
      // without this, every such line in the day collapses into one
      // misleading `_id: null` row that would surface as a "best seller".
      { $match: { 'items.productId': { $ne: null } } },
      {
        $group: {
          _id: '$items.productId',
          name: { $last: '$items.productName' },
          quantity: { $sum: '$items.quantity' },
          revenue: { $sum: '$items.subtotal' },
          discounts: { $sum: { $ifNull: ['$items.discountAmount', 0] } },
          snapshotCost: { $sum: { $ifNull: ['$items.costTotal', 0] } },
          // Quantity still needing the fallback, so the lookup is applied to
          // exactly those units rather than to the whole group.
          unsnapshottedQuantity: {
            $sum: {
              $cond: [{ $eq: [{ $ifNull: ['$items.costTotal', null] }, null] }, '$items.quantity', 0],
            },
          },
        },
      },
      { $lookup: { from: 'products', localField: '_id', foreignField: '_id', as: 'product' } },
      {
        $addFields: {
          estCost: {
            $add: [
              '$snapshotCost',
              {
                $multiply: [
                  '$unsnapshottedQuantity',
                  { $ifNull: [{ $arrayElemAt: ['$product.costPrice', 0] }, 0] },
                ],
              },
            ],
          },
        },
      },
      { $project: { product: 0, snapshotCost: 0, unsnapshottedQuantity: 0 } },
      { $sort: { quantity: -1 } },
    ]),
    Sale.aggregate([
      { $match: { ...dayMatch, status: 'refunded' } },
      { $group: { _id: null, count: { $sum: 1 }, total: { $sum: { $ifNull: ['$refund.amount', '$totalAmount'] } } } },
    ]),
    Sale.aggregate([
      { $match: { ...dayMatch, status: 'voided' } },
      { $group: { _id: null, count: { $sum: 1 }, total: { $sum: '$totalAmount' } } },
    ]),
    Sale.aggregate([
      { $match: { ...dayMatch, status: { $in: REVENUE_STATUSES } } },
      { $group: { _id: '$staff', salesCount: { $sum: 1 }, revenue: { $sum: '$totalAmount' } } },
      { $lookup: { from: 'users', localField: '_id', foreignField: '_id', as: 'user' } },
      { $project: { salesCount: 1, revenue: 1, name: { $arrayElemAt: ['$user.name', 0] } } },
      { $sort: { revenue: -1 } },
    ]),
    Expense.aggregate([
      { $match: { shop, date: { $gte: start, $lt: end } } },
      { $group: { _id: null, total: { $sum: '$amount' } } },
    ]),
    Shift.find({ shop, status: 'closed', endedAt: { $gte: start, $lt: end } }).select('summary').lean(),
    Shift.countDocuments({ shop, status: 'active', startedAt: { $lt: end } }),
    // Shared stock-state definitions are used by dashboard, inventory stats and
    // reports so configurable/bundle/untracked products classify identically.
    Product.find({ shop }).lean(),
    AuditLog.countDocuments({ shopId: shop, action: 'inventory.stock_adjusted', createdAt: { $gte: start, $lt: end } }),
    MpesaTransaction.aggregate([
      { $match: { shop, status: 'success', createdAt: { $gte: start, $lt: end } } },
      { $group: { _id: null, total: { $sum: '$amount' } } },
    ]),
    // Products that sold at all in the trailing window — everything else with
    // stock on hand is a slow mover.
    Sale.aggregate([
      { $match: { shop, createdAt: { $gte: new Date(end.getTime() - SLOW_MOVER_WINDOW_DAYS * 86400000), $lt: end }, status: { $in: REVENUE_STATUSES } } },
      { $unwind: '$items' },
      // A custom/service line's `null` productId would otherwise become the
      // string "null" below and crash the ObjectId cast a few lines down.
      { $match: { 'items.productId': { $ne: null } } },
      { $group: { _id: '$items.productId' } },
    ]),
    // Most-recent-first, excluding today — feeds the trailing-average
    // comparisons in insightEngine.generateDailyInsights.
    DailySummary.find({ shop, date: { $lt: dateStr } })
      .sort({ date: -1 })
      .limit(TRAILING_INSIGHT_DAYS)
      .lean(),
    // itemAgg above deliberately excludes custom/service lines (no
    // productId) so they can't collapse into a misleading "best seller" —
    // but that also excludes their revenue from grossProfit below, while
    // `revenue` (from methodAgg, a whole-sale total) still includes it. A
    // custom line has no known cost, so its entire subtotal is profit — same
    // treatment as books/profitLossService.js, which never excludes these
    // lines from its own revenue/cogs sums in the first place.
    Sale.aggregate([
      { $match: { ...dayMatch, status: { $in: REVENUE_STATUSES } } },
      { $unwind: '$items' },
      { $match: { 'items.productId': null } },
      { $group: { _id: null, total: { $sum: '$items.subtotal' } } },
    ]),
    // Purchasing activity recorded for the business day (cancelled excluded).
    Purchase.aggregate([
      { $match: { shop, createdAt: { $gte: start, $lt: end }, status: { $ne: 'cancelled' } } },
      { $group: { _id: null, count: { $sum: 1 }, total: { $sum: '$grandTotal' } } },
    ]),
  ]);
  const shopAlertConfig = shopInfo;

  const byMethod = { cash: { count: 0, total: 0 }, mpesa: { count: 0, total: 0 }, card: { count: 0, total: 0 } };
  let revenue = 0;
  let transactions = 0;
  for (const m of methodAgg) {
    if (byMethod[m._id]) byMethod[m._id] = { count: m.count, total: m.total };
    revenue += m.total;
    transactions += m.count;
  }

  const discounts = itemAgg.reduce((sum, i) => sum + (i.discounts || 0), 0);
  const customLineRevenue = customLineAgg[0]?.total ?? 0;
  // Custom lines contribute their full revenue (0 known cost), on top of
  // itemAgg's per-product figure which excludes them entirely.
  const grossProfit = itemAgg.reduce((sum, i) => sum + (i.revenue - i.estCost), 0) + customLineRevenue;

  const bestSellers = itemAgg.slice(0, 5).map((i) => ({
    productId: i._id,
    name: i.name,
    quantity: i.quantity,
    revenue: i.revenue,
  }));

  const overview = summarizeInventory(productDocs);
  const soldIds = new Set(soldRecently.map((s) => String(s._id)));
  const slowMovers = overview.items
    .filter((item) => item.tracked && item.productType !== 'bundle'
      && item.quantity > 0 && !soldIds.has(String(item._id)))
    .sort((a, b) => b.quantity - a.quantity)
    .slice(0, 5)
    .map((item) => ({
      productId: item._id,
      name: item.name,
      quantity: item.quantity,
      stock: item.quantity,
    }));

  const shiftDiscrepancy = shiftsClosed.reduce((sum, s) => sum + (s.summary?.cashDiscrepancy ?? 0), 0);

  const refunds = { count: refundAgg[0]?.count ?? 0, total: refundAgg[0]?.total ?? 0 };
  const voids = { count: voidAgg[0]?.count ?? 0, total: voidAgg[0]?.total ?? 0 };
  const mpesaConfirmed = mpesaAgg[0]?.total ?? 0;

  const doc = {
    shop,
    date: dateStr,
    totals: {
      revenue,
      transactions,
      discounts,
      grossProfit: Math.round(grossProfit * 100) / 100,
      expenses: expenseAgg[0]?.total ?? 0,
    },
    byMethod,
    refunds,
    voids,
    shifts: {
      count: shiftsClosed.length,
      totalDiscrepancy: Math.round(shiftDiscrepancy * 100) / 100,
      unclosed: shiftsOpen,
    },
    inventory: {
      lowStockCount: overview.lowStockCount,
      lowOnlyCount: overview.lowOnlyCount,
      outOfStockCount: overview.outOfStockCount,
      negativeStockCount: overview.negativeStockCount,
      negativeStockItems: overview.negativeStockItems.map((item) => ({
        productId: item._id,
        name: item.name,
        quantity: item.quantity,
        status: item.status,
      })),
      negativeStockAlertsEnabled: shopAlertConfig?.negativeStockAlertsEnabled !== false,
      adjustments: adjustmentAgg,
      stockValue: overview.stockAtCost,
    },
    bestSellers,
    slowMovers,
    staffPerformance: staffAgg.map((s) => ({ staffId: s._id, name: s.name, salesCount: s.salesCount, revenue: s.revenue })),
    mpesaReconciliation: {
      salesTotal: byMethod.mpesa.total,
      confirmedTotal: mpesaConfirmed,
      delta: Math.round((byMethod.mpesa.total - mpesaConfirmed) * 100) / 100,
    },
    purchasing: {
      count: purchaseAgg?.[0]?.count ?? 0,
      totalAmount: Math.round((purchaseAgg?.[0]?.total ?? 0) * 100) / 100,
    },
    timezone: timeZone,
    generatedAt: new Date(),
  };
  doc.insights = generateDailyInsights(doc, trailingSummaries);

  // .lean() — every other tool/report in this file's callers deals in plain
  // aggregation objects; a live Mongoose document here was the odd one out,
  // and both AI chat tools that read this function (get_daily_summary,
  // get_business_snapshot) pass it straight into a Gemini function response
  // and then into Message.parts (Mixed) for persistence — plain data only.
  const upsert = () => DailySummary.findOneAndUpdate(
    { shop, date: dateStr },
    { $set: doc },
    { new: true, upsert: true, setDefaultsOnInsert: true }
  ).lean();

  try {
    return await upsert();
  } catch (err) {
    // Two first-time readers/cron runs can race the unique (shop, date) upsert:
    // the loser gets E11000 even though the winner's document is now there.
    // Retry once as a plain update; a second failure is a real error.
    if (err?.code !== 11000) throw err;
    return DailySummary.findOneAndUpdate(
      { shop, date: dateStr },
      { $set: doc },
      { new: true }
    ).lean();
  }
};
