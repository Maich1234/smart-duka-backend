import mongoose from 'mongoose';
import Sale from '../models/Sale.js';
import Rating from '../models/Rating.js';
import Shift from '../models/Shift.js';
import DailySummary from '../models/DailySummary.js';
import { generateDailySummary } from '../services/dailySummaryService.js';
import { getInventoryOverview } from '../services/stockStateService.js';
import { confirmedPaymentMatch } from '../utils/paymentAccounting.js';
import { hasPermission, permissionDenied } from '../utils/permissionResponses.js';
import { businessDatesFor, countryTimeZone, dayWindowFor } from '../utils/timezones.js';
import { loadNotificationContext } from '../services/notificationContext.js';

/**
 * One authoritative shop business timezone for dashboard/summary figures.
 * Uses the shop's notification settings timezone when a live DB is available
 * (same source as summaryController/dailySummaryService), falling back to the
 * shop country mapping.
 */
const resolveBusinessTimeZone = async (shopId, shopDoc) => {
  let timeZone = shopDoc?.country ? countryTimeZone(shopDoc.country) : 'UTC';
  if (mongoose.connection.readyState === 1) {
    try {
      const context = await loadNotificationContext(shopId);
      timeZone = context.settings.dailySummary.timezone;
    } catch {
      // Keep country fallback; notification settings lookup is best-effort.
    }
  }
  return timeZone;
};

const SALE_COUNTED = { $nin: ['voided', 'refunded'] };

const salesTotalsPipeline = (match) => [
  { $match: match },
  { $group: {
      _id: null,
      total: { $sum: '$totalAmount' },
      cashTotal: { $sum: { $cond: [{ $eq: ['$paymentMethod', 'cash'] }, '$totalAmount', 0] } },
      mpesaTotal: { $sum: { $cond: [{ $eq: ['$paymentMethod', 'mpesa'] }, '$totalAmount', 0] } },
      transactionCount: { $sum: 1 },
    }
  },
];

export const getOwnerDashboard = async (req, res) => {
  const shopId = req.user.shop._id;
  const timeZone = await resolveBusinessTimeZone(shopId, req.user.shop);
  const now = new Date();
  const { today, yesterday } = businessDatesFor(now, timeZone);

  const [
    todaySummary,
    yesterdaySummary,
    inventoryOverview,
    recentTransactions,
    openShiftsCount,
    ratingAggResult,
  ] = await Promise.all([
    // Source of truth for "today's" revenue/profit/expenses/top product —
    // the same generateDailySummary the Summary screen uses, so the two
    // screens can never disagree on what "today" means or which sale
    // statuses count as revenue.
    generateDailySummary(shopId, today, { timeZone }),
    DailySummary.findOne({ shop: shopId, date: yesterday }).lean()
      .then((doc) => doc ?? generateDailySummary(shopId, yesterday, { timeZone })),
    getInventoryOverview(shopId),
    Sale.find({ shop: shopId })
      .select('invoiceNumber totalAmount paymentMethod mpesaVerificationStatus createdAt staff')
      .populate('staff', 'name')
      .sort({ createdAt: -1 })
      .limit(5),
    Shift.countDocuments({ shop: shopId, status: 'active' }),
    Rating.aggregate([
      { $match: { shop: shopId } },
      { $group: { _id: null, avgStars: { $avg: '$stars' }, totalRatings: { $sum: 1 } } },
    ]),
  ]);

  const topProduct = todaySummary.bestSellers[0]
    ? { name: todaySummary.bestSellers[0].name, quantity: todaySummary.bestSellers[0].quantity, revenue: todaySummary.bestSellers[0].revenue }
    : null;
  const ratingAgg = ratingAggResult[0];

  res.json({
    success: true,
    data: {
      todaySalesTotal: todaySummary.totals.revenue,
      cashSalesTotal: todaySummary.byMethod.cash?.total ?? 0,
      mpesaSalesTotal: todaySummary.byMethod.mpesa?.total ?? 0,
      transactionsToday: todaySummary.totals.transactions,
      yesterdaySalesTotal: yesterdaySummary.totals.revenue,
      todayProfit: todaySummary.totals.grossProfit,
      todayExpensesTotal: todaySummary.totals.expenses,
      topProduct,
      openShiftsCount,
      totalProducts: inventoryOverview.totalProducts,
      currentStockValue: inventoryOverview.stockAtCost,
      lowStockCount: inventoryOverview.lowStockCount,
      lowOnlyCount: inventoryOverview.lowOnlyCount,
      outOfStockCount: inventoryOverview.outOfStockCount,
      negativeStockCount: inventoryOverview.negativeStockCount,
      negativeStockItems: inventoryOverview.negativeStockItems.slice(0, 10),
      lowStockItems: inventoryOverview.lowStockItems.slice(0, 20),
      recentTransactions,
      ratingSummary: {
        avgStars: ratingAgg?.avgStars || 0,
        totalRatings: ratingAgg?.totalRatings || 0,
      },
    },
  });
};

export const getStaffDashboard = async (req, res) => {
  if (!hasPermission(req.user, 'view_sales')) return permissionDenied(res);
  const timeZone = await resolveBusinessTimeZone(req.user.shop._id, req.user.shop);
  const now = new Date();
  const { today: todayKey, yesterday: yesterdayKey } = businessDatesFor(now, timeZone);
  const today = dayWindowFor(todayKey, timeZone);
  const yesterday = dayWindowFor(yesterdayKey, timeZone);
  const baseMatch = { shop: req.user.shop._id, staff: req.user._id, status: SALE_COUNTED, ...confirmedPaymentMatch };

  const [todaySales, yesterdaySales, recentSales] = await Promise.all([
    Sale.aggregate(salesTotalsPipeline({ ...baseMatch, createdAt: { $gte: today.start, $lt: today.end } })),
    Sale.aggregate(salesTotalsPipeline({ ...baseMatch, createdAt: { $gte: yesterday.start, $lt: yesterday.end } })),
    Sale.find({ shop: req.user.shop._id, staff: req.user._id })
      .select('invoiceNumber totalAmount paymentMethod mpesaVerificationStatus createdAt')
      .sort({ createdAt: -1 })
      .limit(5),
  ]);

  const todayStats = todaySales[0] || { total: 0, cashTotal: 0, mpesaTotal: 0, transactionCount: 0 };

  res.json({
    success: true,
    data: {
      todaySalesTotal: todayStats.total,
      cashSalesTotal: todayStats.cashTotal,
      mpesaSalesTotal: todayStats.mpesaTotal,
      transactionsToday: todayStats.transactionCount,
      yesterdaySalesTotal: yesterdaySales[0]?.total ?? 0,
      recentSales,
    },
  });
};
