import { isPaystackProvider } from '../infra/payments/paystackProviders.js';
import SubscriptionPayment from '../../../models/SubscriptionPayment.js';
import { getPaymentProvider } from '../infra/payments/index.js';
import { applySuccessfulPayment } from './applySuccessfulPayment.js';
import { cleanupFailedSeatPayment } from './seatCleanup.js';
import { recordPaymentOutcome } from './recordPaymentOutcome.js';

const DEFINITIVE_FAILURE_CODES = new Set(['1032', '1037', '1001', '1', '2001', '1025']);
const CANCELLED_CODES = new Set(['1032']);

/**
 * Re-verifies a payment directly against Safaricom's STK Push Query — the
 * safety net for whenever the async callback never arrives at all, or
 * arrived but activation didn't complete (the bug this whole reconciliation
 * path exists to recover from). Safe to call on any payment that hasn't
 * been fully activated yet, regardless of its current status: `pending`,
 * `timeout`, or a `success` whose activation silently failed.
 *
 * `receiptHint` (e.g. from a user-pasted M-Pesa SMS) is stored as the
 * receipt when Safaricom's status query itself can't supply one — unlike
 * the callback, the query response never includes the receipt number.
 */
export async function reconcilePayment(payment, { receiptHint, throwOnQueryError = false } = {}) {
  // Subscription payments mark completion via periodEnd; seat-addition
  // payments never set it (there's no period to extend), so they're
  // considered resolved once their status says success.
  const alreadyResolved = payment.purpose === 'seat_addition' ? payment.status === 'success' : !!payment.periodEnd;
  if (alreadyResolved || payment.duplicateOf) {
    return { payment, changed: false };
  }

  // A previous authenticated callback already confirmed the money. Repair
  // activation directly; provider downtime must not strand that confirmation.
  if (payment.status === 'success' && (!isPaystackProvider(payment.provider) || payment.providerConfirmedAt)) {
    await applySuccessfulPayment(payment);
    return { payment, changed: true };
  }
  if (!payment.providerRef || (payment.provider === 'mpesa' && payment.mpesaConfirmationMismatch)) {
    return { payment, changed: false };
  }

  const usesPaystack = isPaystackProvider(payment.provider);
  if (!usesPaystack && payment.provider !== 'mpesa') return { payment, changed: false };
  const provider = getPaymentProvider(payment.provider);
  if (!provider.queryStatus) {
    return { payment, changed: false };
  }

  let result;
  try {
    result = await provider.queryStatus({ checkoutRequestId: payment.providerRef });
  } catch (err) {
    if (throwOnQueryError) throw err;
    console.error('[Subscriptions] reconcilePayment query failed:', err.message);
    return { payment, changed: false, verificationUnavailable: true };
  }

  if (usesPaystack && result.success && (result.amountMinor !== Math.round(payment.amount * 100) || result.currency !== payment.currency
    || (payment.provider === 'card' && result.channel !== 'card') || (payment.provider === 'airtel' && result.channel !== 'mobile_money'))) {
    await SubscriptionPayment.updateOne({ _id: payment._id }, { $addToSet: { paymentReviewEvents: 'paystack.confirmation_mismatch' } });
    return { payment, changed: false };
  }
  const failed = usesPaystack ? ['failed', 'abandoned', 'reversed'].includes(result.resultCode) : DEFINITIVE_FAILURE_CODES.has(result.resultCode);
  if (result.success || failed) {
    const status = result.success ? 'success'
      : CANCELLED_CODES.has(result.resultCode) ? 'cancelled' : 'failed';
    const outcome = {
      status,
      resultCode: result.resultCode,
      errorMessage: result.success ? null : result.resultDesc ?? 'Payment did not complete.',
      ...(status === 'success' && {
        receipt: payment.receipt ?? result.receipt ?? receiptHint ?? null,
        transactionDate: payment.transactionDate ?? new Date(),
      }),
    };
    const recorded = await recordPaymentOutcome(payment._id, outcome, { rejectMpesaMismatch: payment.provider === 'mpesa' });
    if (!recorded.payment) return { payment, changed: false };
    const needsActivation = recorded.payment.status === 'success' && !recorded.payment.periodEnd;
    if (recorded.payment.status === 'success') {
      if (needsActivation) await applySuccessfulPayment(recorded.payment);
    } else if (recorded.changed) {
      await cleanupFailedSeatPayment(recorded.payment);
    }
    payment.set(recorded.payment.toObject());
    return { payment, changed: recorded.changed || needsActivation };
  }

  // Inconclusive (still processing on Safaricom's side, or the query itself
  // errored) — leave the payment exactly as it was; a later reconcile
  // attempt (cron or another manual recheck) will re-verify.
  return { payment, changed: false };
}
