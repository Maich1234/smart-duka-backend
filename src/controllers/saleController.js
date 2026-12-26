import { presentSale } from '../services/saleVisibility.js';
import { randomUUID } from 'node:crypto';
import mongoose from 'mongoose';
import Sale from '../models/Sale.js';
import User from '../models/User.js';
import MpesaTransaction from '../models/MpesaTransaction.js';
import PaymentConfig from '../models/PaymentConfig.js';
import { signReceiptToken } from '../utils/receiptToken.js';
import { getCommissionSummary } from '../services/commissionService.js';
import { restoreSaleStock } from '../services/saleStockService.js';
import { initiateReversal, withMpesaCallbackSecret } from '../services/mpesaService.js';
import { logAudit } from '../services/auditLogService.js';
import { createSaleTransaction, SaleRejection } from '../services/saleCreationService.js';
import { parsePagination, paginatedResult } from '../utils/pagination.js';
import { escapeRegex } from '../utils/escapeRegex.js';
import { sendPushToUser } from '../utils/push.js';
import { notifyShopEvent, notifyThresholdRuleEvent } from '../services/notificationSettingsService.js';
import { methodLabel } from '../constants/salePaymentMethods.js';
import CreditTransaction from '../models/CreditTransaction.js';
import { CREDIT_METHOD_KEY, DEBT_TX_TYPES } from '../constants/credit.js';
import { CreditRejection, reverseDebt } from '../services/creditService.js';
import { confirmedPaymentMatch } from '../utils/paymentAccounting.js';
import { hasPermission, permissionDenied } from '../utils/permissionResponses.js';

/**
 * Alerts every owner of the shop that a sale just took one or more items
 * below zero stock. This is allowed — a shop can sell ahead of what's been
 * entered as purchased — but the owner needs to know so they can true up
 * inventory. Best-effort per owner, mirrors notifyOwnersShiftClosed in
 * shiftController.js.
 *
 * Exported for reuse by quotationController.js's convertQuotation, which
 * runs the same createSaleTransaction and needs the same alert.
 */
export const notifyOwnersNegativeStock = async (shop, staffName, items) => {
  const grouped = new Map();
  for (const item of items) {
    const key = `${item.productName}:${item.resultingQuantity}`;
    if (!grouped.has(key)) grouped.set(key, item);
  }
  const uniqueItems = [...grouped.values()];
  const title = uniqueItems.length === 1
    ? `⚠️ ${uniqueItems[0].productName} is now below zero stock`
    : `⚠️ ${uniqueItems.length} items went below zero stock`;
  const body = `${staffName} sold past available stock — ${uniqueItems
    .map((i) => `${i.productName}: ${i.resultingQuantity}`)
    .join(', ')}`;

  // Production: resolve recipients through shop notification settings (owners
  // plus any owner-selected staff with inventory permission). Unit tests run
  // without a database connection and keep the legacy owner-only path with
  // mocked models.
  if (mongoose.connection.readyState === 1) {
    await notifyShopEvent({
      shopId: String(shop?._id ?? shop),
      eventKey: 'negative_stock_alert',
      title,
      body,
      data: { type: 'negative_stock_alert' },
    });
    return;
  }

  const owners = await User.find({ shop, role: 'owner', isActive: { $ne: false } });
  for (const owner of owners) {
    await sendPushToUser(owner, {
      title,
      body,
      data: { type: 'negative_stock_alert' },
    }).catch((err) => console.error('[sale] owner negative-stock push failed:', err.message));
  }
};

export const createSale = async (req, res) => {
  if (!hasPermission(req.user, 'record_sale')) {
    return permissionDenied(res);
  }

  const { items, paymentMethod, mpesaTransactionId, mpesaPaymentIntentId, mpesaPaymentIntentFingerprint, mpesaReceiptNumber, customerId } = req.body;
  // The same key the idempotency middleware keyed this request on. Stamped
  // onto the ledger row under a unique index, so a retry can never book a
  // second debt even after the IdempotencyRecord has aged out of its 72h
  // window — a debt outliving its dedupe record is exactly the case that must
  // not double-charge a customer.
  const idempotencyKey = req.headers['x-idempotency-key'] ?? req.headers['idempotency-key'] ?? null;

  try {
    const { saleObj, creditResult, negativeStockAlerts, creditCustomerName } = await createSaleTransaction({
      user: req.user,
      items,
      paymentMethod,
      mpesaTransactionId,
      mpesaPaymentIntentId,
      mpesaPaymentIntentFingerprint,
      mpesaReceiptNumber,
      customerId,
      idempotencyKey,
    });

    if (negativeStockAlerts.length > 0 && req.user.shop?.negativeStockAlertsEnabled !== false) {
      // Awaited (not fire-and-forget): this backend runs on Vercel, which
      // kills async work started after the response goes out. Notification
      // delivery is best-effort and must never turn a committed sale into a 500.
      try {
        await notifyOwnersNegativeStock(req.user.shop._id, req.user.name, negativeStockAlerts);
      } catch (err) {
        console.error('[sale] negative-stock notification failed:', err.message);
      }
    }

    res.status(201).json({
      success: true,
      data: presentSale(saleObj, req.user),
      message: creditResult
        ? `Sale recorded on ${creditCustomerName}'s account.`
        : 'Sale recorded successfully',
    });
  } catch (error) {
    if (error instanceof SaleRejection) {
      return res.status(error.status).json({
        success: false,
        ...(error.code ? { code: error.code } : {}),
        message: error.message,
      });
    }
    // A credit refusal (over limit, blocked, overdue, ineligible product)
    // carries the code and the figures the till needs to explain itself.
    if (error instanceof CreditRejection) {
      return res.status(error.status).json({
        success: false,
        code: error.code,
        message: error.message,
        ...(error.details ? { details: error.details } : {}),
      });
    }
    throw error;
  }
};

/**
 * POST /sales/:id/void — owner (or staff with 'void_sale') marks a sale
 * voided and restores the stock it deducted. The sale stays in history with
 * a voided badge; every stats/report aggregate excludes it. Runs under the
 * idempotency middleware, so offline-queued retries replay the first result.
 *
 * Stock restore mirrors pricingEngine's deduction paths. It is best-effort
 * per line: products/variants deleted since the sale are skipped rather than
 * blocking the void (the correction of the money record matters most).
 */
export const voidSale = async (req, res) => {
  if (!hasPermission(req.user, 'void_sale')) {
    return permissionDenied(res);
  }

  const shop = req.user.shop._id;
  const session = await mongoose.startSession();
  let sale;
  let creditReversal;

  try {
    // A concurrent void (or another stock movement) may win after our read.
    // Retry transient conflicts with a fresh snapshot, then check the sale's
    // status again. Keep all writes inside the transaction and respond only
    // after commit, so a retry cannot restore stock or cancel debt twice.
    await session.withTransaction(async () => {
      sale = await Sale.findOne({ _id: req.params.id, shop }).session(session);
      creditReversal = null;
      if (!sale) throw new SaleRejection(404, 'Sale not found');
      if (sale.status !== 'completed') {
        throw new SaleRejection(400, sale.status === 'voided'
          ? 'This sale has already been voided.'
          : 'This sale has a refund in progress or completed — it can no longer be voided.');
      }

      // Cancel an unpaid credit debt atomically with its sale and stock.
      // A partly repaid debt needs its repayment reversed before voiding.
      if (sale.customer) {
        const debt = await CreditTransaction.findOne({
          sale: sale._id,
          shop,
          type: { $in: DEBT_TX_TYPES },
          status: 'outstanding',
        }).session(session);
        if (debt) {
          creditReversal = await reverseDebt({
            shop: req.user.shop,
            transaction: debt,
            user: req.user,
            session,
            reason: req.body?.reason
              ? `Sale voided: ${String(req.body.reason).slice(0, 260)}`
              : 'Sale voided',
          });
        }
      }

      await restoreSaleStock(sale, session);
      sale.status = 'voided';
      sale.voidedAt = new Date();
      sale.voidedBy = req.user._id;
      if (req.body?.reason) sale.voidReason = String(req.body.reason).slice(0, 300);
      await sale.save({ session });
    });

    await notifyThresholdRuleEvent({
      shopId: shop,
      ruleKey: 'refundAlertThreshold',
      amount: Number(sale.totalAmount ?? 0),
      eventKey: 'refund_void_alert',
      title: 'Sale voided',
      body: `${req.user.name ?? 'A team member'} voided sale ${sale.invoiceNumber ?? ''} (${Number(sale.totalAmount ?? 0).toFixed(0)}).`,
      data: { type: 'refund_void_alert', saleId: String(sale._id), action: 'void' },
      dedupeKey: `sale-correction:void:${sale._id}`,
    }).catch(() => {});

    return res.json({
      success: true,
      data: presentSale(sale, req.user),
      message: creditReversal
        ? 'Sale voided, stock restored, and the debt cancelled.'
        : 'Sale voided and stock restored.',
    });
  } catch (error) {
    if (error instanceof SaleRejection || error instanceof CreditRejection) {
      return res.status(error.status).json({
        success: false,
        ...(error.code ? { code: error.code } : {}),
        message: error.code === 'DEBT_PARTLY_REPAID'
          ? 'This credit sale has already been partly repaid, so it can\'t be voided. Reverse the repayment first, or refund the customer.'
          : error.message,
      });
    }
    throw error;
  } finally {
    await session.endSession();
  }
};

/** Builds the ResultURL Safaricom posts the reversal outcome to. */
function getReversalResultUrl() {
  if (process.env.MPESA_REVERSAL_RESULT_URL) return process.env.MPESA_REVERSAL_RESULT_URL;
  // Derive from the STK callback URL: .../mpesa/callback → .../mpesa/reversal-result
  const stkUrl = process.env.MPESA_CALLBACK_URL;
  if (stkUrl?.endsWith('/callback')) return stkUrl.replace(/\/callback$/, '/reversal-result');
  return null;
}

// A cancelled debt is not evidence of money received. Keep this check inside
// the cash transaction as well as before dispatching any provider reversal.
async function assertCreditRefundEligible(sale, shop, session = null) {
  const debt = sale.customer ? await CreditTransaction.findOne({
    sale: sale._id, shop, type: { $in: DEBT_TX_TYPES },
  }).session(session).lean() : null;
  if ((debt && (debt.status !== 'paid' || debt.outstanding > 0))
    || (sale.paymentMethod === CREDIT_METHOD_KEY && !debt)) {
    throw new SaleRejection(400,
      debt?.outstanding > 0
        ? 'This credit sale is not fully repaid. Reverse any recorded repayments before voiding it; there is no full payment to refund.'
        : 'This sale has no confirmed repayment to refund. Cancelling a debt does not record a payment. Review the account, or void the sale if only the goods are being returned.',
      'CREDIT_SALE_UNPAID');
  }
}

/**
 * POST /sales/:id/refund — returns the customer's money and restores stock.
 *
 * RBAC: owner always; staff need 'refund_own_sales' (own sales only) or
 * 'refund_all_sales' (any sale — implies 'view_all_sales', enforced at grant
 * time in staffController).
 *
 * Cash/card sales (and M-Pesa sales explicitly refunded with body.method
 * 'cash') settle immediately: money is handed over the counter, stock is
 * restored in the same transaction. M-Pesa sales go through Safaricom's
 * Transaction Reversal API: this endpoint initiates the reversal and sets
 * 'refund_pending'; handleReversalResult settles it when Safaricom answers.
 */
export const refundSale = async (req, res) => {
  const isOwner = req.user.role === 'owner';
  const canRefundAll = isOwner || req.user.permissions?.includes('refund_all_sales');
  const canRefundOwn = canRefundAll || req.user.permissions?.includes('refund_own_sales');
  if (!canRefundOwn) {
    return permissionDenied(res);
  }

  const shop = req.user.shop._id;
  const sale = await Sale.findOne({ _id: req.params.id, shop });
  if (!sale) {
    return res.status(404).json({ success: false, message: 'Sale not found' });
  }
  if (!canRefundAll && sale.staff.toString() !== req.user._id.toString()) {
    return permissionDenied(res, 'You can only refund your own sales.');
  }
  if (sale.status === 'voided') {
    return res.status(400).json({ success: false, message: 'This sale was voided — there is nothing to refund.' });
  }
  if (sale.status === 'refunded') {
    return res.status(400).json({ success: false, message: 'This sale has already been refunded.' });
  }
  if (sale.status === 'refund_pending') {
    return res.status(400).json({ success: false, message: 'A refund for this sale is still awaiting confirmation. Check it with support before refunding again.' });
  }

  try {
    await assertCreditRefundEligible(sale, shop);
  } catch (error) {
    if (error instanceof SaleRejection) return res.status(error.status).json({ success: false, code: error.code, message: error.message });
    throw error;
  }

  const reason = req.body?.reason ? String(req.body.reason).slice(0, 300) : undefined;
  const viaMpesa = sale.paymentMethod === 'mpesa' && req.body?.method !== 'cash';

  // ── M-Pesa reversal path ──────────────────────────────────────────────
  if (viaMpesa) {
    // The reversal API refunds by the original payment's receipt number.
    let receiptNumber = sale.mpesaReceiptNumber;
    if (!receiptNumber && sale.mpesaTransactionId) {
      const tx = await MpesaTransaction.findOne({ _id: sale.mpesaTransactionId, shop });
      receiptNumber = tx?.mpesaReceiptNumber;
    }
    if (!receiptNumber) {
      return res.status(400).json({
        success: false,
        message: 'This sale has no M-Pesa receipt number on record, so the payment cannot be reversed automatically. Refund the customer in cash instead.',
      });
    }

    const paymentConfig = await PaymentConfig.findOne({ shop });
    const mpesa = paymentConfig?.mpesa;
    if (!mpesa?.enabled || !mpesa?.consumerKey || !mpesa?.consumerSecret || !mpesa?.shortcode) {
      return res.status(400).json({ success: false, message: 'M-Pesa is not configured for this shop. Set it up in Profile → Payments.' });
    }
    if (!mpesa.initiatorName || !mpesa.securityCredential) {
      return res.status(400).json({
        success: false,
        message: 'M-Pesa refunds need the Initiator Name and Security Credential from the Daraja portal. Add them in Profile → Payments, or refund the customer in cash.',
      });
    }

    const resultUrlBase = getReversalResultUrl();
    const resultUrl = withMpesaCallbackSecret(resultUrlBase);
    const queueTimeoutUrl = resultUrlBase ? withMpesaCallbackSecret(`${resultUrlBase}-timeout`) : null;
    if (!resultUrl || !queueTimeoutUrl) {
      return res.status(503).json({ success: false, message: 'MPESA_REVERSAL_RESULT_URL or MPESA_CALLBACK_SECRET is not configured on the server. Contact the app administrator.' });
    }

    // Reserve before any provider call. A different user/key, a void or a
    // cash refund must compete for this same sale, not dispatch independently.
    const attemptId = randomUUID();
    const reserved = await Sale.findOneAndUpdate(
      { _id: sale._id, shop, status: 'completed' },
      { $set: { status: 'refund_pending', refund: {
        attemptId, amount: sale.totalAmount, method: 'mpesa', reason,
        requestedBy: req.user._id, requestedAt: new Date(),
      } } },
      { new: true },
    );
    if (!reserved) return res.status(400).json({ success: false, message: 'This sale changed or already has a refund in progress. Refresh its details before continuing.' });

    let reversal;
    try {
      reversal = await initiateReversal({
        config: mpesa,
        transactionId: receiptNumber,
        amount: sale.totalAmount,
        remarks: reason || `Refund ${sale.invoiceNumber}`,
        resultUrl: `${resultUrl}/${sale._id}/${attemptId}`,
        queueTimeoutUrl: `${queueTimeoutUrl}/${sale._id}/${attemptId}`,
      });
      if (!reversal?.originatorConversationId || !reversal?.conversationId) throw new Error('Provider did not return refund references.');
      // Preserve an early result callback and never overwrite a newer attempt.
      await Sale.updateOne(
        { _id: sale._id, 'refund.attemptId': attemptId, status: 'refund_pending' },
        { $set: {
          'refund.originatorConversationId': reversal.originatorConversationId,
          'refund.conversationId': reversal.conversationId,
        } },
      );
    } catch (err) {
      console.error('[M-Pesa Reversal] Initiation outcome uncertain:', err.message);
      // Network/metadata failure is not proof that no reversal was accepted.
      // Keep the reservation; never offer another payout based on elapsed time.
      return res.status(202).json({
        success: true, data: presentSale(reserved, req.user),
        message: 'The refund request is reserved but its outcome is not confirmed. Please check with support before refunding again.',
      });
    }
    const recorded = await Sale.findById(sale._id);

    logAudit({
      shopId: shop,
      userId: req.user._id,
      action: 'sale.refund.initiated',
      entityType: 'Sale',
      entityId: sale._id,
      details: { amount: sale.totalAmount, method: 'mpesa', receiptNumber, reason },
      req,
    }).catch(() => {});

    return res.json({
      success: true,
      data: presentSale(recorded ?? reserved, req.user),
      message: recorded?.status === 'refunded'
        ? 'M-Pesa refund confirmed and stock restored.'
        : recorded?.status === 'completed'
          ? 'M-Pesa did not complete this refund. Check the sale details.'
          : 'Refund request sent. Awaiting M-Pesa confirmation before restoring stock.',
    });
  }

  // ── Cash refund path (cash/card sales, or M-Pesa refunded over the counter) ──
  const session = await mongoose.startSession();
  let fresh;
  try {
    await session.withTransaction(async () => {
      fresh = await Sale.findOne({ _id: sale._id, shop }).session(session);
      if (!fresh || fresh.status !== 'completed') {
        throw new SaleRejection(400, 'This sale can no longer be refunded or has a refund awaiting confirmation.');
      }
      await assertCreditRefundEligible(fresh, shop, session);
      await restoreSaleStock(fresh, session);
      fresh.status = 'refunded';
      fresh.refund = {
        amount: fresh.totalAmount, method: 'cash', reason,
        requestedBy: req.user._id, requestedAt: new Date(), completedAt: new Date(),
      };
      await fresh.save({ session });
    });

    logAudit({
      shopId: shop,
      userId: req.user._id,
      action: 'sale.refund.completed',
      entityType: 'Sale',
      entityId: fresh._id,
      details: { amount: fresh.totalAmount, method: 'cash', reason },
      req,
    }).catch(() => {});

    await notifyThresholdRuleEvent({
      shopId: shop,
      ruleKey: 'refundAlertThreshold',
      amount: Number(fresh.totalAmount ?? fresh.refund?.amount ?? 0),
      eventKey: 'refund_void_alert',
      title: 'Sale refunded',
      body: `${req.user.name ?? 'A team member'} refunded sale ${fresh.invoiceNumber ?? ''} (${Number(fresh.totalAmount ?? 0).toFixed(0)}).`,
      data: { type: 'refund_void_alert', saleId: String(fresh._id), action: 'refund' },
      dedupeKey: `sale-correction:refund:${fresh._id}`,
    }).catch(() => {});

    return res.json({ success: true, data: presentSale(fresh, req.user), message: 'Sale refunded and stock restored.' });
  } catch (error) {
    if (error instanceof SaleRejection) return res.status(error.status).json({ success: false, ...(error.code ? { code: error.code } : {}), message: error.message });
    throw error;
  } finally {
    await session.endSession();
  }
};

export const getSales = async (req, res) => {
  if (!hasPermission(req.user, 'view_sales')) return permissionDenied(res);
  const { startDate, endDate, staffId, status, paymentMethod, search } = req.query;
  const { page, limit, skip } = parsePagination(req.query);
  const query = { shop: req.user.shop._id };

  if (req.user.role === 'owner') {
    if (staffId) query.staff = staffId;
  } else if (req.user.permissions?.includes('view_all_sales')) {
    if (staffId) query.staff = staffId;
  } else {
    query.staff = req.user._id;
  }

  if (startDate || endDate) {
    query.createdAt = {};
    if (startDate) query.createdAt.$gte = new Date(startDate);
    if (endDate) {
      // The client sends the selected calendar day (typically local
      // midnight) — treat it as inclusive of that whole day, not an exact
      // instant, otherwise every sale made after midnight on the end date
      // (i.e. virtually all of them) gets excluded.
      const endOfDay = new Date(endDate);
      endOfDay.setDate(endOfDay.getDate() + 1);
      query.createdAt.$lt = endOfDay;
    }
  }
  if (paymentMethod) query.paymentMethod = paymentMethod;
  if (status) query.status = status;

  if (search) {
    // Server-side search across invoice number and cashier name so results
    // span the whole dataset, not just the pages a client happens to have
    // loaded. Needs a $lookup because staff is a ref.
    const rx = new RegExp(escapeRegex(search), 'i');
    if (query.staff) query.staff = new mongoose.Types.ObjectId(String(query.staff));
    const [result] = await Sale.aggregate([
      { $match: query },
      { $lookup: { from: 'users', localField: 'staff', foreignField: '_id', as: 'staff' } },
      { $unwind: { path: '$staff', preserveNullAndEmptyArrays: true } },
      { $match: { $or: [{ invoiceNumber: rx }, { 'staff.name': rx }] } },
      // Mirror populate('staff', 'name email') — never ship the full user doc.
      { $addFields: { staff: { _id: '$staff._id', name: '$staff.name', email: '$staff.email' } } },
      { $sort: { createdAt: -1 } },
      {
        $facet: {
          data: [{ $skip: skip }, { $limit: limit }],
          total: [{ $count: 'count' }],
        },
      },
    ]);
    const total = result?.total?.[0]?.count ?? 0;
    return res.json({
      success: true,
      data: (result?.data ?? []).map(sale => presentSale(sale, req.user)),
      pagination: { page, limit, total, pages: Math.ceil(total / limit) },
    });
  }

  const result = await paginatedResult(
    { page, limit, skip },
    (s, l) => Sale.find(query).populate('staff', 'name email').skip(s).limit(l).sort({ createdAt: -1 }),
    () => Sale.countDocuments(query),
  );

  res.json({ success: true, ...result, data: result.data.map(sale => presentSale(sale, req.user)) });
};

export const getSaleById = async (req, res) => {
  if (!hasPermission(req.user, 'view_sales')) return permissionDenied(res);
  const sale = await Sale.findOne({ _id: req.params.id, shop: req.user.shop._id }).populate('staff', 'name email');
  if (!sale) return res.status(404).json({ success: false, message: 'Sale not found' });
  if (req.user.role === 'staff' && !req.user.permissions?.includes('view_all_sales') && String(sale.staff?._id ?? sale.staff) !== String(req.user._id)) {
    return permissionDenied(res, 'Access denied');
  }
  const saleObj = sale.toObject();
  saleObj.receiptToken = signReceiptToken(sale._id);
  res.json({ success: true, data: presentSale(saleObj, req.user) });
};

export const getSalesStats = async (req, res) => {
  if (!hasPermission(req.user, 'view_sales')) return permissionDenied(res);
  const shop = req.user.shop._id;
  const now = new Date();
  const startOfMonth = new Date(now.getFullYear(), now.getMonth(), 1);
  const startOfLastMonth = new Date(now.getFullYear(), now.getMonth() - 1, 1);
  const endOfLastMonth = new Date(now.getFullYear(), now.getMonth(), 0, 23, 59, 59, 999);

  // Voided/refunded sales are corrections — they must not count as revenue.
  // ('refund_pending' still counts: the money is in hand until Safaricom
  // confirms the reversal.)
  const baseQuery = req.user.role === 'owner' || req.user.permissions?.includes('view_all_sales')
    ? { shop, status: { $nin: ['voided', 'refunded'] }, ...confirmedPaymentMatch }
    : { shop, staff: req.user._id, status: { $nin: ['voided', 'refunded'] }, ...confirmedPaymentMatch };

  const [thisMonth, lastMonth, methodTotals] = await Promise.all([
    Sale.aggregate([
      { $match: { ...baseQuery, createdAt: { $gte: startOfMonth } } },
      {
        $group: {
          _id: null,
          total: { $sum: '$totalAmount' },
          cashTotal: { $sum: { $cond: [{ $eq: ['$paymentMethod', 'cash'] }, '$totalAmount', 0] } },
          mpesaTotal: { $sum: { $cond: [{ $eq: ['$paymentMethod', 'mpesa'] }, '$totalAmount', 0] } },
          cardTotal: { $sum: { $cond: [{ $eq: ['$paymentMethod', 'card'] }, '$totalAmount', 0] } },
          cashCount: { $sum: { $cond: [{ $eq: ['$paymentMethod', 'cash'] }, 1, 0] } },
          mpesaCount: { $sum: { $cond: [{ $eq: ['$paymentMethod', 'mpesa'] }, 1, 0] } },
          cardCount: { $sum: { $cond: [{ $eq: ['$paymentMethod', 'card'] }, 1, 0] } },
          transactionCount: { $sum: 1 },
        },
      },
    ]),
    Sale.aggregate([
      { $match: { ...baseQuery, createdAt: { $gte: startOfLastMonth, $lte: endOfLastMonth } } },
      { $group: { _id: null, total: { $sum: '$totalAmount' } } },
    ]),
    // Per-method breakdown that isn't limited to cash/mpesa/card — a shop
    // selling on Airtel Money needs to see that money somewhere.
    Sale.aggregate([
      { $match: { ...baseQuery, createdAt: { $gte: startOfMonth } } },
      {
        $group: {
          _id: '$paymentMethod',
          total: { $sum: '$totalAmount' },
          count: { $sum: 1 },
          label: { $last: '$paymentMethodLabel' },
        },
      },
      { $sort: { total: -1 } },
    ]),
  ]);

  const cur = thisMonth[0] || { total: 0, cashTotal: 0, mpesaTotal: 0, cardTotal: 0, cashCount: 0, mpesaCount: 0, cardCount: 0, transactionCount: 0 };
  const lastTotal = lastMonth[0]?.total || 0;
  const percentageChange = lastTotal > 0
    ? Math.round(((cur.total - lastTotal) / lastTotal) * 1000) / 10
    : cur.total > 0 ? 100 : 0;

  res.json({
    success: true,
    data: {
      totalSales: cur.total,
      cashTotal: cur.cashTotal,
      mpesaTotal: cur.mpesaTotal,
      cardTotal: cur.cardTotal,
      cashCount: cur.cashCount,
      mpesaCount: cur.mpesaCount,
      cardCount: cur.cardCount,
      transactionCount: cur.transactionCount,
      avgSale: cur.transactionCount > 0 ? cur.total / cur.transactionCount : 0,
      percentageChange,
      // Every method the shop actually took money on this month. The three
      // *Total fields above stay for older clients.
      byMethod: methodTotals.map((m) => ({
        method: m._id,
        label: m.label || methodLabel(req.user.shop, m._id),
        total: m.total,
        count: m.count,
      })),
    },
  });
};

export const getMySales = async (req, res) => {
  if (!hasPermission(req.user, 'view_sales')) return permissionDenied(res);
  const { page, limit, skip } = parsePagination(req.query);
  const query = { staff: req.user._id, shop: req.user.shop._id };
  const result = await paginatedResult(
    { page, limit, skip },
    (s, l) => Sale.find(query).skip(s).limit(l).sort({ createdAt: -1 }),
    () => Sale.countDocuments(query),
  );
  res.json({ success: true, ...result, data: result.data.map(sale => presentSale(sale, req.user)) });
};

export const getMyCommission = async (req, res) => {
  // Owners always have visibility into their own numbers; staff only see
  // this once the shop owner has opted in via showStaffCommission.
  if (req.user.role === 'staff' && !req.user.shop?.showStaffCommission) {
    return res.status(403).json({
      success: false,
      message: 'Your shop owner has not enabled commission visibility yet.',
    });
  }

  const { startDate, endDate } = req.query;
  const summary = await getCommissionSummary(req.user.shop._id, req.user._id, { startDate, endDate });
  // `eligible` drives whether the client shows the commission surface at all.
  // Only staff ever earn commission (owners take the margin directly), so an
  // owner hitting this endpoint correctly reports as not on commission.
  // Historical earnings still show for someone switched off after earning —
  // the money was earned, so it stays visible.
  res.json({
    success: true,
    data: { ...summary, eligible: req.user.commissionEligible === true },
  });
};
