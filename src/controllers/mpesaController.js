import mongoose from 'mongoose';
import { enabledMethodKeys, MPESA_METHOD_KEY } from '../constants/salePaymentMethods.js';
import PaymentConfig from '../models/PaymentConfig.js';
import MpesaTransaction from '../models/MpesaTransaction.js';
import Sale from '../models/Sale.js';
import { initiateSTKPush, parseSTKCallback, parseReversalResult, parseB2CResult, normalizeKenyanPhone, withMpesaCallbackSecret } from '../services/mpesaService.js';
import { restoreSaleStock } from '../services/saleStockService.js';
import { logAudit } from '../services/auditLogService.js';
import B2CTransaction from '../models/B2CTransaction.js';
import { notifyCommissionPayoutResult } from '../services/adminNotifyService.js';
import User from '../models/User.js';
import { sendPushToUser } from '../utils/push.js';
import { notifyShopEvent, notifyThresholdRuleEvent } from '../services/notificationSettingsService.js';
import Quotation from '../models/Quotation.js';
import { canonicalizePosIntent, canonicalizeQuotationIntent, normalizePhoneForIntent, normalizeReferenceForIntent, sameMinorAmount, paymentIntentExpiry } from '../services/paymentIntentService.js';
import { previewSaleTotal } from '../services/salePreviewService.js';

export const notifyOwnersPaymentReceived = async (transaction) => {
  const amount = Number(transaction.amount).toLocaleString('en-KE', {
    minimumFractionDigits: 0,
    maximumFractionDigits: 2,
  });
  if (mongoose.connection.readyState === 1) {
    await notifyShopEvent({
      shopId: transaction.shop,
      eventKey: 'payment_received',
      title: 'M-Pesa payment received',
      body: `KES ${amount} received. Receipt ${transaction.mpesaReceiptNumber}.`,
      data: {
        type: 'payment_received',
        transactionId: String(transaction._id),
        receipt: transaction.mpesaReceiptNumber,
      },
      dedupeKey: `mpesa-payment:${transaction._id}`,
    });
    return;
  }
  const owners = await User.find({ shop: transaction.shop, role: 'owner', isActive: true });
  for (const owner of owners) {
    await sendPushToUser(owner, {
      title: 'M-Pesa payment received',
      body: `KES ${amount} received. Receipt ${transaction.mpesaReceiptNumber}.`,
      data: {
        type: 'payment_received',
        transactionId: String(transaction._id),
        receipt: transaction.mpesaReceiptNumber,
      },
      dedupeKey: `mpesa-payment:${transaction._id}`,
    });
  }
};

const notifyPaymentReceivedBestEffort = async (transaction) => {
  await notifyOwnersPaymentReceived(transaction)
    .catch((err) => console.error('[M-Pesa Callback] Owner payment notification failed:', err.message));
};

/** Validates that all required M-Pesa config fields are present and non-empty. */
function validateMpesaConfig(mpesa) {
  const missing = [];
  if (!mpesa?.enabled)       missing.push('M-Pesa is not enabled');
  if (!mpesa?.shortcode)     missing.push('Shortcode');
  if (!mpesa?.consumerKey)   missing.push('Consumer Key');
  if (!mpesa?.consumerSecret) missing.push('Consumer Secret');
  if (!mpesa?.passkey)       missing.push('Passkey');
  if (!mpesa?.environment)   missing.push('Environment');
  return missing;
}

/** Sends an STK Push to the customer's phone and creates a pending transaction record. */
export const initiatePayment = async (req, res) => {
  try {
    const shopId = req.user.shop._id ?? req.user.shop;
    const { phoneNumber, amount, accountReference, paymentIntent } = req.body;
    // The payment modal sends Idempotency-Key; the shared axios layer sends
    // X-Idempotency-Key on every mutation. Accept either so a retry through
    // either path never fires a second STK push at the customer.
    const idempotencyKey = req.headers['idempotency-key'] ?? req.headers['x-idempotency-key'];

    if (typeof idempotencyKey !== 'string' || !idempotencyKey.trim()) {
      return res.status(400).json({ success: false, code: 'IDEMPOTENCY_KEY_REQUIRED', message: 'A unique payment request key is required. Refresh checkout and try again.' });
    }

    let canonicalIntent;
    try {
      if (paymentIntent.type === 'pos') {
        canonicalIntent = await canonicalizePosIntent({ shop: shopId, items: paymentIntent.items });
      } else {
        const quotation = await Quotation.findOne({ _id: paymentIntent.quotationId, shop: shopId, status: 'draft' });
        if (!quotation) return res.status(400).json({ success: false, code: 'PAYMENT_INTENT_QUOTATION_INVALID', message: 'The quotation is no longer available for payment.' });
        const preview = await previewSaleTotal({
          shop: shopId,
          items: quotation.items.map((item) => ({
            productId: item.productId || undefined,
            ...(item.variantId ? { variantId: item.variantId } : {}),
            name: item.name,
            quantity: item.quantity,
            unitPrice: item.unitPrice,
          })),
        });
        if (!sameMinorAmount(preview.total, quotation.total)) {
          return res.status(400).json({
            success: false,
            code: 'QUOTATION_TOTAL_CHANGED',
            message: 'This quotation total no longer matches current prices or promotions. Update the quotation before taking payment.',
          });
        }
        canonicalIntent = canonicalizeQuotationIntent({ shop: shopId, quotation });
      }
    } catch (error) {
      return res.status(400).json({ success: false, code: 'PAYMENT_INTENT_INVALID', message: error.message });
    }
    if (!sameMinorAmount(canonicalIntent.amount, amount)) {
      return res.status(400).json({ success: false, code: 'PAYMENT_AMOUNT_MISMATCH', message: 'The payment amount does not match the intended sale.' });
    }
    if (req.body.paymentIntentFingerprint && req.body.paymentIntentFingerprint !== canonicalIntent.fingerprint) {
      return res.status(400).json({ success: false, code: 'PAYMENT_INTENT_FINGERPRINT_MISMATCH', message: 'The supplied payment intent fingerprint is not valid for this basket.' });
    }

    // ── 1. Idempotency check — return cached result only for an identical intent ──
    if (idempotencyKey) {
      const existing = await MpesaTransaction.findOne({ shop: shopId, idempotencyKey });
      if (existing) {
        const sameIntent = existing.requestedBy?.toString() === req.user._id.toString()
          && sameMinorAmount(existing.amount, amount)
          && normalizePhoneForIntent(existing.phoneNumber) === normalizePhoneForIntent(phoneNumber)
          && normalizeReferenceForIntent(existing.accountReference) === normalizeReferenceForIntent(accountReference)
          && existing.paymentIntentId === idempotencyKey
          && existing.paymentIntentFingerprint === canonicalIntent.fingerprint;
        if (!sameIntent) {
          return res.status(409).json({ success: false, code: 'IDEMPOTENCY_PARAMETER_MISMATCH', message: 'This payment request key is already bound to different payment details.' });
        }
        if (existing.status === 'initiating') {
          return res.status(202).json({ success: true, idempotent: true, data: { transactionId: existing._id, status: 'initiating' }, message: 'Payment request is being processed. Do not send another request.' });
        }
        if (existing.status === 'pending') {
          return res.status(200).json({
            success: true,
            idempotent: true,
            data: {
              transactionId: existing._id,
              checkoutRequestId: existing.checkoutRequestId,
              status: 'pending',
            },
            message: 'Payment request already sent. Keep waiting for customer PIN.',
          });
        }
        return res.status(200).json({
          success: true,
          idempotent: true,
          data: {
            transactionId: existing._id,
            checkoutRequestId: existing.checkoutRequestId,
            status: existing.status,
            mpesaReceiptNumber: existing.mpesaReceiptNumber ?? null,
            errorMessage: existing.errorMessage ?? null,
          },
          message: `Duplicate request — transaction already ${existing.status}.`,
        });
      }
    }

    // Recovering an existing request above must remain possible after removal.
    // A fresh request, however, must respect the owner's enabled till methods.
    if (!enabledMethodKeys(req.user.shop).includes(MPESA_METHOD_KEY)) {
      return res.status(400).json({
        success: false,
        code: 'PAYMENT_METHOD_UNAVAILABLE',
        message: 'M-Pesa is no longer enabled in this shop\'s payment methods. Refresh the till and choose an available method.',
      });
    }

    // ── 2. Load and validate M-Pesa configuration ──────────────────────────
    const paymentConfig = await PaymentConfig.findOne({ shop: shopId });
    const mpesaConfig = paymentConfig?.mpesa;
    if (!mpesaConfig) {
      return res.status(400).json({
        success: false,
        message: 'M-Pesa is not configured for this shop. Go to Profile → Payments to connect your M-Pesa Business account.',
      });
    }

    const missingFields = validateMpesaConfig(mpesaConfig);
    if (missingFields.length > 0) {
      return res.status(400).json({
        success: false,
        message: `Incomplete M-Pesa setup. Missing: ${missingFields.join(', ')}. Please update your M-Pesa configuration in Profile → Payments.`,
      });
    }

    const CALLBACK_URL = withMpesaCallbackSecret(process.env.MPESA_CALLBACK_URL);
    if (!CALLBACK_URL) {
      return res.status(503).json({
        success: false,
        code: 'MPESA_CALLBACK_UNAVAILABLE',
        message: 'MPESA_CALLBACK_URL or MPESA_CALLBACK_SECRET is not configured on the server. Contact the app administrator.',
      });
    }

    // Reserve the idempotency key atomically BEFORE contacting Safaricom.
    // Never resend for the same key, even when provider acknowledgement is uncertain.
    let transaction;
    try {
      transaction = await MpesaTransaction.create({
        shop: shopId,
        phoneNumber: normalizeKenyanPhone(phoneNumber),
        amount,
        accountReference: accountReference || 'DuQana',
        requestedBy: req.user._id,
        idempotencyKey,
        status: 'initiating',
        paymentIntentId: idempotencyKey,
        paymentIntentFingerprint: canonicalIntent.fingerprint,
        paymentIntentVersion: canonicalIntent.version,
        paymentIntentExpiresAt: paymentIntentExpiry(),
      });
    } catch (err) {
      if (err.code !== 11000) throw err;
      const existing = await MpesaTransaction.findOne({ shop: shopId, idempotencyKey });
      if (!existing) throw err;
      return res.status(202).json({
        success: true, idempotent: true,
        data: { transactionId: existing._id, checkoutRequestId: existing.checkoutRequestId ?? null, status: existing.status },
        message: 'A payment attempt with this key already exists. Check its status rather than sending another prompt.',
      });
    }

    let stkResult;
    try {
      stkResult = await initiateSTKPush({
        config: mpesaConfig,
        phoneNumber,
        amount,
        accountReference: accountReference || 'DuQana',
        transactionDesc: 'Sale Payment',
        callbackUrl: `${CALLBACK_URL}/${transaction._id}`,
      });
    } catch (err) {
      // Network failures can occur AFTER Safaricom has accepted a request.
      // An uncertain outcome must never automatically trigger another STK.
      await MpesaTransaction.updateOne({ _id: transaction._id, status: 'initiating' }, {
        $set: { status: 'timeout', errorMessage: 'Payment initiation was not confirmed. Check M-Pesa before making another payment.' },
      });
      const message = parseMpesaError(err, mpesaConfig.environment);
      return res.status(503).json({
        success: false, code: 'MPESA_INITIATION_UNCONFIRMED', transactionId: transaction._id,
        message: message + ' The result is uncertain; check the transaction before starting a new payment.',
      });
    }

    // Conditional update prevents overwriting a callback that arrived quickly.
    await MpesaTransaction.updateOne({ _id: transaction._id, status: 'initiating' }, {
      $set: { status: 'pending', checkoutRequestId: stkResult.checkoutRequestId, merchantRequestId: stkResult.merchantRequestId },
    });

    logAudit({
      shopId,
      userId: req.user._id,
      action: 'mpesa.stk_push.initiated',
      entityType: 'MpesaTransaction',
      entityId: transaction._id,
      details: { phoneNumber: normalizeKenyanPhone(phoneNumber), amount, idempotencyKey },
      req,
    }).catch(() => {});

    return res.status(201).json({
      success: true,
      data: {
        transactionId: transaction._id,
        checkoutRequestId: stkResult.checkoutRequestId,
        status: 'pending',
      },
      message: 'Payment request sent. Waiting for customer to enter PIN.',
    });
  } catch (err) {
    console.error('[M-Pesa Initiate] Unexpected error:', err);
    return res.status(500).json({
      success: false,
      message: 'An unexpected error occurred while initiating the payment. Please try again.',
    });
  }
};

/** Polls the current status of a pending M-Pesa transaction. */
export const getTransactionStatus = async (req, res) => {
  try {
    const shopId = req.user.shop._id ?? req.user.shop;
    const { transactionId } = req.params;

    const transaction = await MpesaTransaction.findOne({ _id: transactionId, shop: shopId });
    if (!transaction) {
      return res.status(404).json({ success: false, message: 'Transaction not found' });
    }

    if (transaction.status === 'pending' || transaction.status === 'initiating') {
      const ageMs = Date.now() - new Date(transaction.createdAt).getTime();
      // Age alone does not prove a failed payment. Keep it unresolved until a provider result arrives.
      if (ageMs > 2 * 60 * 1000) {
        return res.json({ success: true, data: { transactionId: transaction._id, status: transaction.status, amount: transaction.amount, phoneNumber: transaction.phoneNumber, errorMessage: 'Confirmation is delayed. Check M-Pesa before retrying.' } });
      }
    }

    return res.json({
      success: true,
      data: {
        transactionId: transaction._id,
        status: transaction.status,
        mpesaReceiptNumber: transaction.mpesaReceiptNumber ?? null,
        phoneNumber: transaction.phoneNumber,
        amount: transaction.amount,
        errorMessage: transaction.errorMessage ?? null,
      },
    });
  } catch (err) {
    console.error('[M-Pesa Status] Error:', err);
    return res.status(500).json({ success: false, message: 'Failed to fetch transaction status.' });
  }
};

/**
 * Safaricom STK Push callback endpoint — publicly accessible, no JWT auth.
 * Validates, updates the transaction record, and prevents duplicate processing.
 */
export const handleCallback = async (req, res) => {
  const accepted = () => res.status(200).json({ ResultCode: 0, ResultDesc: 'Accepted' });
  const transactionId = req.params?.transactionId;
  if (transactionId && !mongoose.isValidObjectId(transactionId)) return accepted();
  if (!req.body?.Body?.stkCallback) return accepted();
  try {
    const parsed = parseSTKCallback(req.body);
    if (typeof parsed.checkoutRequestId !== 'string' || !parsed.checkoutRequestId || !/^\d+$/.test(parsed.resultCode)) {
      return accepted();
    }

    const transaction = await MpesaTransaction.findOne(
      transactionId ? { _id: transactionId } : { checkoutRequestId: parsed.checkoutRequestId },
    );
    if (!transaction) {
      console.warn('[M-Pesa Callback] No transaction matched');
      return accepted();
    }
    if (transaction.status === 'success') {
      await notifyPaymentReceivedBestEffort(transaction);
      return accepted();
    }
    if (!['pending', 'initiating', 'timeout'].includes(transaction.status)) return accepted();
    const providerIds = { checkoutRequestId: parsed.checkoutRequestId };
    if (typeof parsed.merchantRequestId === 'string' && parsed.merchantRequestId) {
      providerIds.merchantRequestId = parsed.merchantRequestId;
    }
    if (Object.entries(providerIds).some(([key, value]) => transaction[key] && transaction[key] !== value)) {
      console.warn('[M-Pesa Callback] Provider identifiers did not match');
      return accepted();
    }

    // Never accept a success that does not reconcile with the requested amount
    // or lacks a provider receipt. A mismatch remains unresolved for investigation.
    const receipt = typeof parsed.mpesaReceiptNumber === 'string' ? parsed.mpesaReceiptNumber.trim().toUpperCase() : '';
    if (parsed.success && (
      !receipt ||
      !Number.isFinite(Number(parsed.amount)) ||
      !sameMinorAmount(parsed.amount, transaction.amount)
    )) {
      console.warn('[M-Pesa Callback] Success amount or receipt mismatch');
      return accepted();
    }

    const nextStatus = parsed.success ? 'success'
      : String(parsed.resultCode) === '1032' ? 'cancelled'
      : ['1037', '1001'].includes(String(parsed.resultCode)) ? 'timeout' : 'failed';
    const updated = await MpesaTransaction.findOneAndUpdate(
      {
        _id: transaction._id,
        status: { $in: ['pending', 'initiating', 'timeout'] },
        $and: Object.entries(providerIds).map(([key, value]) => ({ [key]: { $in: [null, value] } })),
      },
      { $set: {
        ...providerIds,
        status: nextStatus,
        callbackPayload: req.body,
        callbackReceivedAt: new Date(),
        resultCode: String(parsed.resultCode),
        ...(parsed.success
          ? { mpesaReceiptNumber: receipt, transactionDate: new Date(), errorMessage: null }
          : { errorMessage: parsed.resultDesc }),
      } },
      { new: true },
    );
    if (!updated) return accepted();
    if (updated.status === 'success') {
      await reconcileUnverifiedReceiptSale(updated);
      await notifyPaymentReceivedBestEffort(updated);
    }

    logAudit({
      shopId: updated.shop,
      action: `mpesa.callback.${updated.status}`,
      entityType: 'MpesaTransaction',
      entityId: transaction._id,
      details: { resultCode: parsed.resultCode, mpesaReceiptNumber: parsed.mpesaReceiptNumber },
    }).catch(() => {});
    return accepted();
  } catch (err) {
    console.error('[M-Pesa Callback] Processing error:', err.message);
    return res.status(503).json({ ResultCode: 1, ResultDesc: 'Processing incomplete. Please retry.' });
  }
};

// New callbacks carry the sale and reserved attempt; old callbacks retain
// provider-reference lookup. Never query on an absent/undefined reference.
function reversalLookup(req, parsed) {
  if (req.params.attemptId) {
    if (!mongoose.isValidObjectId(req.params.saleId)) return null;
    return { _id: req.params.saleId, 'refund.attemptId': req.params.attemptId };
  }
  if (typeof parsed.originatorConversationId === 'string' && parsed.originatorConversationId) return { 'refund.originatorConversationId': parsed.originatorConversationId };
  if (typeof parsed.conversationId === 'string' && parsed.conversationId) return { 'refund.conversationId': parsed.conversationId };
  return null;
}

function reversalMatches(sale, parsed) {
  if (!parsed.originatorConversationId && !parsed.conversationId) return false;
  return ['originatorConversationId', 'conversationId'].every(key =>
    !sale.refund?.[key] || !parsed[key] || sale.refund[key] === parsed[key]);
}

/** Correlate and settle the reserved reversal atomically. */
export const handleReversalResult = async (req, res) => {
  res.status(200).json({ ResultCode: 0, ResultDesc: 'Accepted' });
  try {
    const parsed = parseReversalResult(req.body);
    if (!/^\d+$/.test(parsed.resultCode)) return;
    const lookup = reversalLookup(req, parsed);
    if (!lookup) return;
    const session = await mongoose.startSession();
    let settled;
    try {
      await session.withTransaction(async () => {
        settled = null;
        const sale = await Sale.findOne({ ...lookup, status: 'refund_pending' }).session(session);
        if (!sale || !reversalMatches(sale, parsed)) return;
        // A supplied amount must match the amount actually sent to Daraja.
        if (parsed.success && parsed.amount != null && !sameMinorAmount(parsed.amount, sale.refund.amount)) return;
        if (parsed.success) {
          await restoreSaleStock(sale, session);
          sale.status = 'refunded';
          sale.refund.completedAt = new Date();
          sale.refund.reversalTransactionId = parsed.transactionId;
          sale.refund.failureReason = undefined;
        } else {
          sale.status = 'completed';
          sale.refund.failureReason = parsed.resultDesc || 'The M-Pesa reversal was rejected.';
        }
        if (parsed.originatorConversationId) sale.refund.originatorConversationId = parsed.originatorConversationId;
        if (parsed.conversationId) sale.refund.conversationId = parsed.conversationId;
        sale.refund.resultCode = parsed.resultCode;
        sale.refund.resultDesc = parsed.resultDesc;
        await sale.save({ session });
        settled = sale;
      });
    } finally { await session.endSession(); }
    if (!settled) return;
    logAudit({
      shopId: settled.shop,
      action: parsed.success ? 'sale.refund.completed' : 'sale.refund.failed',
      entityType: 'Sale', entityId: settled._id,
      details: { resultCode: parsed.resultCode, resultDesc: parsed.resultDesc, reversalTransactionId: parsed.transactionId },
    }).catch(() => {});
    if (parsed.success) {
      await notifyThresholdRuleEvent({
        shopId: settled.shop,
        ruleKey: 'refundAlertThreshold',
        amount: Number(settled.refund?.amount ?? settled.totalAmount ?? 0),
        eventKey: 'refund_void_alert',
        title: 'M-Pesa refund completed',
        body: `Sale ${settled.invoiceNumber ?? ''} was refunded via M-Pesa reversal (${Number(settled.refund?.amount ?? settled.totalAmount ?? 0).toFixed(0)}).`,
        data: { type: 'refund_void_alert', saleId: String(settled._id), action: 'refund', method: 'mpesa' },
        dedupeKey: `sale-correction:mpesa-refund:${settled._id}`,
      }).catch(() => {});
    }
  } catch (err) {
    console.error('[M-Pesa Reversal] Processing error:', err.message);
  }
};

/** A queue timeout is not proof of a definitive payout outcome. */
export const handleReversalTimeout = async (req, res) => {
  res.status(200).json({ ResultCode: 0, ResultDesc: 'Accepted' });
  try {
    const parsed = {
      originatorConversationId: req.body?.Result?.OriginatorConversationID ?? req.body?.OriginatorConversationID,
      conversationId: req.body?.Result?.ConversationID ?? req.body?.ConversationID,
    };
    const lookup = reversalLookup(req, parsed);
    if (!lookup) return;
    const sale = await Sale.findOne({ ...lookup, status: 'refund_pending' });
    if (!sale || !reversalMatches(sale, parsed)) return;
    const guard = sale.refund.attemptId
      ? { 'refund.attemptId': sale.refund.attemptId }
      : { 'refund.originatorConversationId': sale.refund.originatorConversationId, 'refund.conversationId': sale.refund.conversationId };
    await Sale.updateOne({ _id: sale._id, status: 'refund_pending', ...guard }, { $set: {
      'refund.failureReason': 'M-Pesa has not confirmed this refund. Check with support before refunding again.',
    } });
  } catch (err) {
    console.error('[M-Pesa Reversal Timeout] Processing error:', err.message);
  }
};

/** Store the provider outcome before acknowledging it, including early results. */
export const handleB2CResult = async (req, res) => {
  try {
    const parsed = parseB2CResult(req.body);
    const { attemptId } = req.params ?? {};
    if (!parsed.conversationId || !/^\d+$/.test(parsed.resultCode)) {
      return res.status(200).json({ ResultCode: 0, ResultDesc: 'Accepted' });
    }
    const lookup = attemptId
      ? { attemptId, $or: [{ conversationId: parsed.conversationId }, { conversationId: /^reserved:/ }] }
      : { conversationId: parsed.conversationId };
    const transaction = await B2CTransaction.findOne(lookup);
    if (!transaction || transaction.status !== 'pending' ||
        (transaction.originatorConversationId && transaction.originatorConversationId !== parsed.originatorConversationId)) {
      return res.status(200).json({ ResultCode: 0, ResultDesc: 'Accepted' });
    }
    if (parsed.success && (!parsed.mpesaReceiptNumber ||
        (parsed.transactionAmount != null && !sameMinorAmount(parsed.transactionAmount, transaction.amount)))) {
      console.error('[M-Pesa B2C] Result needs reconciliation:', String(transaction._id));
      return res.status(200).json({ ResultCode: 0, ResultDesc: 'Accepted' });
    }

    const settled = await B2CTransaction.findOneAndUpdate(
      { _id: transaction._id, attemptId: transaction.attemptId ?? null, status: 'pending', ...lookup },
      { $set: {
        status: parsed.success ? 'completed' : 'failed',
        conversationId: parsed.conversationId,
        originatorConversationId: parsed.originatorConversationId,
        resultCode: parsed.resultCode,
        resultDesc: parsed.resultDesc,
        ...(parsed.success && { mpesaReceiptNumber: parsed.mpesaReceiptNumber, transactionCompletedAt: new Date() }),
      } },
      { new: true },
    );
    if (settled) {
      const delivered = await notifyCommissionPayoutResult({
        reference: settled.reference,
        attemptId: settled.attemptId,
        conversationId: settled.conversationId,
        status: settled.status,
        mpesaReceiptNumber: settled.mpesaReceiptNumber,
        resultDesc: settled.resultDesc,
      });
      if (delivered) {
        await B2CTransaction.updateOne(
          { _id: settled._id, attemptId: settled.attemptId ?? null, status: settled.status },
          { $set: { reconciledAt: new Date() } },
        );
      }
    }
    return res.status(200).json({ ResultCode: 0, ResultDesc: 'Accepted' });
  } catch (err) {
    console.error('[M-Pesa B2C] Processing error:', err.message);
    return res.status(503).json({ ResultCode: 1, ResultDesc: 'Processing incomplete. Please retry.' });
  }
};

/** A queue timeout leaves the payout unresolved until a definitive result. */
export const handleB2CTimeout = async (req, res) => {
  try {
    const originatorId = req.body?.Result?.OriginatorConversationID ?? req.body?.OriginatorConversationID;
    const { attemptId } = req.params ?? {};
    if (attemptId || (typeof originatorId === 'string' && originatorId)) {
      await B2CTransaction.updateOne(
        { ...(attemptId ? { attemptId } : { originatorConversationId: originatorId }), status: 'pending' },
        { $set: { resultDesc: 'Safaricom queue timed out. Reconcile this payout before retrying.' } },
      );
    }
    return res.status(200).json({ ResultCode: 0, ResultDesc: 'Accepted' });
  } catch (err) {
    console.error('[M-Pesa B2C Timeout] Processing error:', err.message);
    return res.status(503).json({ ResultCode: 1, ResultDesc: 'Processing incomplete. Please retry.' });
  }
};

export const verifyByReceipt = async (req, res) => {
  try {
    const shopId = req.user.shop._id ?? req.user.shop;
    const { receiptNumber } = req.body;

    const transaction = await MpesaTransaction.findOne({
      shop: shopId,
      mpesaReceiptNumber: receiptNumber.trim().toUpperCase(),
    }).populate('requestedBy', 'name email');

    if (!transaction) {
      return res.status(404).json({
        success: false,
        message: `No transaction found with M-Pesa receipt ${receiptNumber}. The payment may not have been processed by this shop.`,
      });
    }

    if (transaction.status === 'success') await reconcileUnverifiedReceiptSale(transaction);

    return res.json({
      success: true,
      data: {
        transactionId: transaction._id,
        status: transaction.status,
        mpesaReceiptNumber: transaction.mpesaReceiptNumber,
        phoneNumber: transaction.phoneNumber,
        amount: transaction.amount,
        accountReference: transaction.accountReference,
        saleId: transaction.saleId ?? null,
        transactionDate: transaction.transactionDate ?? null,
        createdAt: transaction.createdAt,
        requestedBy: transaction.requestedBy,
      },
      message: transaction.status === 'success'
        ? 'Payment verified successfully.'
        : `Transaction found but status is "${transaction.status}".`,
    });
  } catch (err) {
    console.error('[M-Pesa Verify] Error:', err);
    return res.status(500).json({ success: false, message: 'Failed to verify transaction.' });
  }
};

/**
 * Links a receipt-only sale once the authoritative M-Pesa transaction reaches
 * success. This covers the race where the offline sale syncs before the
 * provider callback, and makes the later correction visible to reporting and
 * receipts without trusting the original offline entry.
 */
async function reconcileUnverifiedReceiptSale(transaction) {
  if (transaction.status !== 'success' || !transaction.mpesaReceiptNumber || !transaction.paymentIntentId) return null;

  const session = await mongoose.startSession();
  try {
    let linkedSale = null;
    await session.withTransaction(async () => {
      const freshTransaction = await MpesaTransaction.findOne({
        _id: transaction._id,
        shop: transaction.shop,
        status: 'success',
        paymentIntentId: transaction.paymentIntentId,
        paymentIntentFingerprint: transaction.paymentIntentFingerprint,
        paymentIntentExpiresAt: { $gt: new Date() },
        saleId: null,
      }).session(session);
      if (!freshTransaction) return;

      linkedSale = await Sale.findOne({
        shop: transaction.shop,
        paymentIntentId: transaction.paymentIntentId,
        paymentIntentFingerprint: transaction.paymentIntentFingerprint,
        mpesaReceiptNumber: transaction.mpesaReceiptNumber,
        mpesaVerificationStatus: 'unverified',
        mpesaTransactionId: null,
        totalAmount: transaction.amount,
        status: { $nin: ['voided', 'refunded'] },
      }).session(session);
      if (!linkedSale) return;

      const claimed = await MpesaTransaction.findOneAndUpdate(
        {
          _id: freshTransaction._id,
          shop: transaction.shop,
          status: 'success',
          paymentIntentId: transaction.paymentIntentId,
          paymentIntentFingerprint: transaction.paymentIntentFingerprint,
          paymentIntentExpiresAt: { $gt: new Date() },
          saleId: null,
        },
        { $set: { saleId: linkedSale._id } },
        { session, new: true },
      );
      if (!claimed) throw new Error('M-Pesa transaction was claimed concurrently.');

      const updatedSale = await Sale.findOneAndUpdate(
        {
          _id: linkedSale._id,
          shop: transaction.shop,
          paymentIntentId: transaction.paymentIntentId,
          mpesaVerificationStatus: 'unverified',
          mpesaTransactionId: null,
        },
        { $set: { mpesaVerificationStatus: 'verified', mpesaTransactionId: freshTransaction._id } },
        { session, new: true },
      );
      if (!updatedSale) throw new Error('Sale was claimed concurrently.');
      linkedSale = updatedSale;
    });
    return linkedSale;
  } finally {
    await session.endSession();
  }
}

// ─── Internal helpers ─────────────────────────────────────────────────────────

function parseMpesaError(err, environment) {
  const raw = err.message ?? '';

  const jsonMatch = raw.match(/\{.*\}/s);
  if (jsonMatch) {
    try {
      const parsed = JSON.parse(jsonMatch[0]);
      const sfError = parsed.errorMessage || parsed.ResponseDescription || parsed.errorDescription;
      if (sfError) {
        return buildUserMessage(sfError, raw, environment);
      }
    } catch {
      // JSON parse failed — fall through to generic handling
    }
  }

  if (/oauth/i.test(raw) || /401|400/.test(raw)) {
    return 'M-Pesa credentials are invalid. Please update your Consumer Key and Consumer Secret in Profile → Payments.';
  }
  if (/ECONNREFUSED|ENOTFOUND|ETIMEDOUT|network/i.test(raw)) {
    return 'Could not reach the M-Pesa API. Check your internet connection and try again.';
  }
  if (/passkey|password/i.test(raw)) {
    return 'M-Pesa Passkey is invalid. Please update it in Profile → Payments.';
  }
  if (/shortcode/i.test(raw)) {
    return 'Invalid M-Pesa Shortcode. Please verify it in Profile → Payments.';
  }

  return `M-Pesa request failed: ${raw}`;
}

function buildUserMessage(sfError, raw, environment) {
  const e = sfError.toLowerCase();
  if (e.includes('authentication') || e.includes('invalid key') || e.includes('consumer')) {
    return `M-Pesa credentials rejected by Safaricom: "${sfError}". Update your Consumer Key and Consumer Secret in Profile → Payments.`;
  }
  if (e.includes('shortcode') || e.includes('business')) {
    return `Safaricom rejected the Shortcode: "${sfError}". Verify your Shortcode in Profile → Payments.`;
  }
  if (e.includes('insufficient') || e.includes('balance')) {
    return `M-Pesa: "${sfError}". The customer may have insufficient balance.`;
  }
  if (environment === 'sandbox' && (e.includes('test') || e.includes('sandbox'))) {
    return `Sandbox M-Pesa: "${sfError}". Use a Safaricom test phone number for sandbox testing.`;
  }
  return `Safaricom error: "${sfError}"`;
}
