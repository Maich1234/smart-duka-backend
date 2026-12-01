import { ensureLaunchPricing } from '../services/launchPricingService.js';
import { randomUUID } from 'node:crypto';
import SubscriptionPlan from '../models/SubscriptionPlan.js';
import Subscription from '../models/Subscription.js';
import SubscriptionPayment from '../models/SubscriptionPayment.js';
import PlatformConfig from '../models/PlatformConfig.js';
import { YEARLY_OFFER, LAUNCH_OFFER } from '../constants/subscriptionDefaults.js';
import {
  getBillableUserCount,
  pickPlanForStaffCount,
  monthlyTotalForPlan,
  quarterlyTotalForPlan,
  yearlyTotalForPlan,
  computePrice,
  resolvePromotion,
  deriveAccess,
  canTransact,
} from '../services/subscriptionPricingService.js';
import {
  getAccruedSeatTotal,
  describeSeatAdjustments,
} from '../services/seatBillingService.js';
import { getPaymentProvider, listPaymentProviders } from '../domains/billing/infra/payments/index.js';
import { getConfig as getPaystackConfig, verifyWebhookSignature } from '../domains/billing/infra/paystackService.js';
import { isPaystackProvider } from '../domains/billing/infra/payments/paystackProviders.js';
import { withMpesaCallbackSecret } from '../services/mpesaService.js';
import { logAudit } from '../services/auditLogService.js';
import { cleanupFailedSeatPayment } from '../domains/billing/application/seatCleanup.js';
import { applySuccessfulPayment } from '../domains/billing/application/applySuccessfulPayment.js';
import { recordPaymentOutcome } from '../domains/billing/application/recordPaymentOutcome.js';
import { findUnfinishedCheckout, isCheckoutReleased, reserveSubscriptionCheckout, subscriptionCheckoutCutoff } from '../domains/billing/application/reserveSubscriptionCheckout.js';
import { activateFreeSubscription } from '../domains/billing/application/activateFreeSubscription.js';
import { reconcilePayment } from '../domains/billing/application/reconcilePayment.js';
import { getSubscriptionCallbackUrl } from '../domains/billing/domain/urls.js';
import { MPESA_RECEIPT_PATTERN, MPESA_AMOUNT_PATTERN } from '../utils/mpesaReceipt.js';
import { KENYAN_PHONE_PATTERN } from '../validations/subscriptionValidation.js';

const shopIdOf = (req) => req.user.shop._id ?? req.user.shop;

// The provider can confirm money before activation commits. Keep the client
// waiting instead of displaying a finished receipt while access is still locked.
function paymentClientState(payment) {
  if (payment.duplicateOf) {
    return { status: 'success', duplicateOf: payment.duplicateOf, errorMessage: 'An extra payment was received and flagged for review.' };
  }
  if (isCheckoutReleased(payment)) {
    return { status: 'timeout', checkoutReleased: true, errorMessage: 'The payment provider has not confirmed this attempt. If you were charged, check its status before paying again.' };
  }
  if (payment.status === 'success' && payment.purpose !== 'seat_addition' && !payment.periodEnd) {
    return { status: 'pending', errorMessage: 'Payment confirmed. We are finishing your subscription activation.' };
  }
  return { status: payment.status, errorMessage: payment.errorMessage ?? null };
}

function paymentStartData(payment) {
  return {
    paymentId: payment._id,
    ...paymentClientState(payment),
    amount: payment.amount,
    currency: payment.currency,
    billingCycle: payment.billingCycle,
    receipt: payment.receipt ?? null,
    providerRef: payment.providerRef ?? null,
    initiationState: payment.initiationState ?? null,
    checkoutUrl: payment.status === 'pending' && !isCheckoutReleased(payment) ? payment.checkoutUrl ?? null : null,
    provider: payment.provider,
  };
}

async function getActivePlans() {
  await ensureLaunchPricing();
  return SubscriptionPlan.find({ active: true }).sort({ displayOrder: 1 }).lean();
}

/**
 * The trial length a shop would actually get for `plan` — the plan's own
 * default, unless the shop was agent-referred and the admin has set an
 * override (see PlatformConfig.referral.agent.trialDays). Shared by getPlans
 * (so the pricing screen shows what activateTrial will actually grant,
 * before the owner commits) and activateTrial itself.
 */
async function resolveTrialDays(shop, plan) {
  if (!plan) return 30;
  if (shop?.referredByType !== 'agent') return plan.trialDays;
  const platform = await PlatformConfig.get();
  return platform.referral?.agent?.trialDays ?? plan.trialDays;
}

/** Resolves a redeemable promotion by code, or throws a client-friendly error. */
/**
 * GET /subscriptions/plans — the entire pricing screen in one payload:
 * plans priced for this shop's head-count, the yearly offer, the earned
 * launch offer, and provider availability. Nothing here is hardcoded in
 * the app.
 */
export const getPlans = async (req, res) => {
  try {
    const shopId = shopIdOf(req);
    const [plans, staffCount, subscription, platform] = await Promise.all([
      getActivePlans(),
      getBillableUserCount(shopId),
      Subscription.findOne({ shop: shopId }).lean(),
      PlatformConfig.findOne({ key: 'platform' }).lean(),
    ]);

    const recommended = pickPlanForStaffCount(plans, staffCount);
    const pricedPlans = plans.map((plan) => {
      const monthlyTotal = monthlyTotalForPlan(plan, staffCount);
      const quarterlyTotal = quarterlyTotalForPlan(plan, staffCount);
      const yearlyTotal = yearlyTotalForPlan(plan, staffCount);
      return {
        ...plan,
        pricing: {
          monthlyTotal,
          quarterlyTotal,
          yearlyTotal,
          quarterlySavings: Math.max(monthlyTotal * 3 - quarterlyTotal, 0),
          yearlySavings: Math.max(monthlyTotal * 12 - yearlyTotal, 0),
        },
        recommended: recommended != null && String(plan._id) === String(recommended._id),
      };
    });

    const trialDays = await resolveTrialDays(req.user.shop, recommended);

    return res.json({
      success: true,
      data: {
        plans: pricedPlans,
        staffCount,
        recommendedPlanSlug: recommended?.slug ?? null,
        currency: recommended?.currency ?? 'KES',
        trialDays,
        yearlyOffer: YEARLY_OFFER,
        launchOffer: {
          title: LAUNCH_OFFER.title,
          headline: LAUNCH_OFFER.headline(trialDays),
          note: LAUNCH_OFFER.note,
        },
        providers: listPaymentProviders().map((provider) => ({
          ...provider,
          available: provider.key !== 'mpesa' ? Boolean(platform?.paystack?.enabled && platform.paystack.secretKey && process.env.ENCRYPTION_KEY) : Boolean(platform?.mpesa?.enabled && platform.mpesa.shortcode && platform.mpesa.consumerKey
            && platform.mpesa.consumerSecret && platform.mpesa.passkey && process.env.ENCRYPTION_KEY
            && withMpesaCallbackSecret(getSubscriptionCallbackUrl())),
        })),
        hasSubscription: !!subscription,
      },
    });
  } catch (err) {
    console.error('[Subscriptions] getPlans error:', err);
    return res.status(500).json({ success: false, message: 'Failed to load subscription plans.' });
  }
};

/**
 * GET /subscriptions/preview — recomputes the price for a hypothetical
 * head-count / cycle / promo without touching the subscription.
 */
export const previewPricing = async (req, res) => {
  try {
    const shopId = shopIdOf(req);
    const { billingCycle, planSlug, promoCode } = req.query;
    const staffCount = req.query.staffCount ?? await getBillableUserCount(shopId);

    const plans = await getActivePlans();
    const plan = planSlug ? plans.find((p) => p.slug === planSlug) : null;
    if (planSlug && !plan) {
      return res.status(404).json({ success: false, message: `Unknown plan: ${planSlug}` });
    }
    const base = computePrice({ plans, plan, staffCount: Number(staffCount), billingCycle });
    const promotion = await resolvePromotion({ code: promoCode, shopId, billingCycle, baseAmount: base.amountDue });
    // So the preview matches what initiatePayment will actually charge —
    // otherwise a shop with banked referral credit sees a higher price here
    // than what they're charged a moment later.
    const subscription = await Subscription.findOne({ shop: shopId }).select('referralDiscountPercent');

    const price = computePrice({
      plans, plan, staffCount: Number(staffCount), billingCycle, promotion,
      referralCreditPercent: subscription?.referralDiscountPercent ?? 0,
    });
    return res.json({
      success: true,
      data: {
        planSlug: price.plan.slug,
        planName: price.plan.name,
        staffCount: price.staffCount,
        billingCycle: price.billingCycle,
        monthlyTotal: price.monthlyTotal,
        quarterlyTotal: price.quarterlyTotal,
        yearlyTotal: price.yearlyTotal,
        quarterlySavings: price.quarterlySavings,
        yearlySavings: price.yearlySavings,
        promoDiscount: price.promoDiscount,
        promotion: promotion ? { title: promotion.title, automatic: promotion.automatic } : null,
        referralDiscount: price.referralDiscount,
        additionalCharge: price.additionalCharge,
        amountDue: price.amountDue,
        currency: price.currency,
      },
    });
  } catch (err) {
    if (err.status) return res.status(err.status).json({ success: false, message: err.message });
    console.error('[Subscriptions] previewPricing error:', err);
    return res.status(500).json({ success: false, message: 'Failed to compute pricing.' });
  }
};

/** POST /subscriptions/promo/validate — checks a promo code for the UI. */
export const validatePromo = async (req, res) => {
  try {
    const promotion = await resolvePromotion({
      code: req.body.code, shopId: shopIdOf(req), billingCycle: req.body.billingCycle,
    });
    return res.json({
      success: true,
      data: {
        code: promotion.code,
        title: promotion.title,
        description: promotion.description,
        discountType: promotion.discountType,
        discountValue: promotion.discountValue,
      },
    });
  } catch (err) {
    if (err.status) return res.status(err.status).json({ success: false, message: err.message });
    console.error('[Subscriptions] validatePromo error:', err);
    return res.status(500).json({ success: false, message: 'Failed to validate promo code.' });
  }
};

/**
 * GET /subscriptions/me — the shop's subscription plus its derived access
 * state (trialing/active/grace/locked) and what a renewal would cost now.
 */
export const getMySubscription = async (req, res) => {
  try {
    const shopId = shopIdOf(req);
    const [subscription, platform] = await Promise.all([
      Subscription.findOne({ shop: shopId }).populate('plan').lean(),
      PlatformConfig.get(),
    ]);

    const access = deriveAccess(subscription, platform.gracePeriodDays);
    // The till (offline-first: a sale completes locally before the network
    // is ever touched, see PosScreen.tsx) has no other way to learn this
    // shop's real cutoff — read from the persisted cache, it's what stands
    // between "lock takes effect once online" and "lock never takes effect
    // while offline". Same math as requirePaidShop so the two can't drift.
    const { allowed: canSell } = canTransact(access);

    let renewal = null;
    if (subscription) {
      const plans = await getActivePlans();
      const staffCount = await getBillableUserCount(shopId);
      const livePlan = plans.find((p) => String(p._id) === String(subscription.plan?._id));
      const price = computePrice({
        plans,
        plan: livePlan ?? null,
        staffCount,
        billingCycle: subscription.billingCycle,
        referralCreditPercent: subscription.referralDiscountPercent ?? 0,
      });
      // Mid-period head-count changes are postpaid — their prorated cost
      // rides on this invoice instead of having been charged on the spot.
      const seatCharges = getAccruedSeatTotal(subscription);
      renewal = {
        planSlug: price.plan.slug,
        billingCycle: price.billingCycle,
        basePrice: price.amountDue,
        additionalCharge: price.additionalCharge,
        referralDiscount: price.referralDiscount,
        seatCharges,
        seatAdjustments: describeSeatAdjustments(subscription),
        amountDue: price.amountDue + seatCharges,
        staffCount: price.staffCount,
        currency: price.currency,
      };
    }

    return res.json({
      success: true,
      data: {
        subscription,
        access: { ...access, state: !canSell && access.expiresAt ? 'locked' : access.state, canTransact: canSell },
        gracePeriodDays: platform.gracePeriodDays,
        renewal,
      },
    });
  } catch (err) {
    console.error('[Subscriptions] getMySubscription error:', err);
    return res.status(500).json({ success: false, message: 'Failed to load subscription.' });
  }
};

/**
 * POST /subscriptions/trial — activates the free trial once per shop.
 * Idempotent: repeat calls return the existing subscription untouched.
 */
export const activateTrial = async (req, res) => {
  try {
    const shopId = shopIdOf(req);
    const { planSlug, billingCycle } = req.body;

    const existing = await Subscription.findOne({ shop: shopId }).populate('plan');
    if (existing) {
      return res.json({
        success: true,
        data: { subscription: existing, alreadyActivated: true },
        message: 'This shop already has a subscription.',
      });
    }

    const plans = await getActivePlans();
    const staffCount = await getBillableUserCount(shopId);
    const plan = planSlug
      ? plans.find((p) => p.slug === planSlug)
      : pickPlanForStaffCount(plans, staffCount);
    if (!plan) {
      return res.status(404).json({ success: false, message: planSlug ? `Unknown plan: ${planSlug}` : 'No subscription plans are configured.' });
    }

    // Agent-referred shops get an admin-configurable trial length instead of
    // the plan's default — set to 0 to require immediate payment. Every
    // other shop is unaffected. Same resolution getPlans already showed the
    // owner on the pricing screen, so this never surprises them.
    const trialDays = await resolveTrialDays(req.user.shop, plan);

    const now = new Date();
    const trialEnd = new Date(now.getTime() + trialDays * 24 * 60 * 60 * 1000);

    let subscription;
    try {
      subscription = await Subscription.create({
        shop: shopId,
        plan: plan._id,
        status: 'trialing',
        trialStart: now,
        trialEnd,
        billingCycle,
        staffCount,
        currency: plan.currency,
        activatedBy: req.user._id,
      });
    } catch (err) {
      // Unique-index race: a concurrent activation won — return theirs.
      if (err.code === 11000) {
        subscription = await Subscription.findOne({ shop: shopId }).populate('plan');
        return res.json({
          success: true,
          data: { subscription, alreadyActivated: true },
          message: 'This shop already has a subscription.',
        });
      }
      throw err;
    }

    logAudit({
      shopId,
      userId: req.user._id,
      action: 'subscription.trial.activated',
      entityType: 'Subscription',
      entityId: subscription._id,
      details: { planSlug: plan.slug, trialDays, staffCount },
      req,
    }).catch(() => {});

    subscription = await subscription.populate('plan');
    return res.status(201).json({
      success: true,
      data: { subscription, alreadyActivated: false, trialEnd },
      message: trialDays > 0
        ? `Your free ${trialDays}-day trial is active.`
        : 'Your trial period requires payment to activate — please subscribe to continue.',
    });
  } catch (err) {
    console.error('[Subscriptions] activateTrial error:', err);
    return res.status(500).json({ success: false, message: 'Failed to activate the trial.' });
  }
};

/**
 * POST /subscriptions/cancel — marks the subscription cancelled. Access
 * continues until whatever was already granted (trial or paid period) ends.
 */
export const cancelSubscription = async (req, res) => {
  try {
    const shopId = shopIdOf(req);
    const subscription = await Subscription.findOne({ shop: shopId });
    if (!subscription) {
      return res.status(404).json({ success: false, message: 'No subscription to cancel.' });
    }
    if (subscription.status === 'cancelled') {
      return res.json({ success: true, data: { subscription }, message: 'Subscription is already cancelled.' });
    }

    subscription.status = 'cancelled';
    subscription.cancelledAt = new Date();
    await subscription.save();

    logAudit({
      shopId,
      userId: req.user._id,
      action: 'subscription.cancelled',
      entityType: 'Subscription',
      entityId: subscription._id,
      req,
    }).catch(() => {});

    return res.json({
      success: true,
      data: { subscription },
      message: 'Subscription cancelled. You keep access until the end of your current period.',
    });
  } catch (err) {
    console.error('[Subscriptions] cancelSubscription error:', err);
    return res.status(500).json({ success: false, message: 'Failed to cancel the subscription.' });
  }
};

/**
 * POST /subscriptions/pay — charges the owner via the chosen provider
 * (M-Pesa STK Push today). The amount is always computed server-side.
 */
export const initiatePayment = async (req, res) => {
  try {
    const shopId = shopIdOf(req);
    const { phoneNumber, billingCycle, planSlug, promoCode, provider: providerKey, expectedAmount } = req.body;
    const rawKey = req.headers['idempotency-key'] ?? req.headers['x-idempotency-key'];
    if (rawKey != null && (typeof rawKey !== 'string' || !rawKey.trim() || rawKey.length > 128)) {
      return res.status(400).json({ success: false, message: 'Payment request key must be between 1 and 128 characters.' });
    }
    // A compound sparse index still indexes a missing key when shop exists.
    // Every attempt needs a value; callers supplying a key retain replay safety.
    const idempotencyKey = rawKey?.trim() ?? `auto:${randomUUID()}`;

    // ── 1. Idempotency: a retry must never fire a second STK push ──────────
    if (idempotencyKey) {
      const existing = await SubscriptionPayment.findOne({ shop: shopId, idempotencyKey });
      if (existing) {
        return res.json({
          success: true,
          idempotent: true,
          data: paymentStartData(existing),
          message: paymentClientState(existing).status === 'pending'
            ? 'This payment is being processed. Check its status before starting another.'
            : `Duplicate request — payment already ${paymentClientState(existing).status}.`,
        });
      }
    }

    const unfinished = await findUnfinishedCheckout(shopId);
    if (unfinished) return res.json({
      success: true, idempotent: true, data: paymentStartData(unfinished),
      message: 'Please finish checking your existing payment before starting another.',
    });

    // ── 2. Resolve subscription, plan, and server-side price ───────────────
    let subscription = await Subscription.findOne({ shop: shopId });
    const plans = await getActivePlans();
    const staffCount = await getBillableUserCount(shopId);
    let plan = planSlug
      ? plans.find((p) => p.slug === planSlug)
      : plans.find((p) => subscription && String(p._id) === String(subscription.plan))
        ?? pickPlanForStaffCount(plans, staffCount);
    if (!plan) {
      return res.status(404).json({ success: false, message: planSlug ? `Unknown plan: ${planSlug}` : 'No subscription plans are configured.' });
    }

    let promotion = null;
    try {
      const base = computePrice({ plans, plan, staffCount, billingCycle });
      promotion = await resolvePromotion({ code: promoCode, shopId, billingCycle, baseAmount: base.amountDue });
    } catch (err) {
      return res.status(err.status ?? 400).json({ success: false, message: err.message });
    }

    const price = computePrice({
      plans, plan, staffCount, billingCycle, promotion,
      referralCreditPercent: subscription?.referralDiscountPercent ?? 0,
    });
    plan = price.plan;
    // Accrued mid-period seat changes settle on this invoice. Added after the
    // promotion so a discount code applies to the plan price, not to seats
    // already consumed.
    const seatCharges = getAccruedSeatTotal(subscription);
    const amountDue = price.amountDue + seatCharges;
    if (expectedAmount != null && Math.round(expectedAmount * 100) !== Math.round(amountDue * 100)) {
      return res.status(400).json({ success: false, message: 'Your subscription price changed. Refresh pricing and review the new total before paying.' });
    }

    // A shop that skipped the trial can still pay (or activate for free):
    // create its subscription shell now regardless of amountDue; the
    // successful payment flips it to active either way.
    if (!subscription) {
      try {
        subscription = await Subscription.create({
          shop: shopId,
          plan: plan._id,
          status: 'trialing',
          billingCycle,
          staffCount,
          currency: price.currency,
          activatedBy: req.user._id,
        });
      } catch (err) {
        if (err.code !== 11000) throw err;
        subscription = await Subscription.findOne({ shop: shopId });
      }
    }

    // A promo/referral discount fully covering the invoice: nothing to
    // charge, so no payment provider is ever involved. amountDue is entirely
    // server-computed above (plan price, promo, referral credit, seat
    // charges) — nothing here is trusted from the client.
    if (amountDue <= 0) {
      try {
        const { payment, created } = await activateFreeSubscription({
          shopId, subscription, plan, billingCycle, staffCount, price, promotion,
          requestedBy: req.user._id, idempotencyKey, req,
          seatAdjustmentIds: subscription.seatAdjustments.map(a => a._id),
        checkoutPeriodKey: subscription.currentPeriodEnd?.toISOString() ?? 'initial',
        });
        return res.status(created ? 201 : 200).json({
          success: true,
          idempotent: !created,
          data: paymentStartData(payment),
          message: paymentClientState(payment).status === 'success'
            ? 'Your subscription is active.'
            : 'Please finish checking your existing payment before starting another.',
        });
      } catch (err) {
        // Idempotency-race recovery, same pattern as the charged path below.
        if (err.code === 11000 && idempotencyKey) {
          const existing = await SubscriptionPayment.findOne({ shop: shopId, idempotencyKey });
          if (existing) {
            return res.json({
              success: true,
              idempotent: true,
              data: { paymentId: existing._id, ...paymentClientState(existing), amount: existing.amount },
              message: paymentClientState(existing).status === 'success' ? 'Already activated.' : `Duplicate request — payment already ${paymentClientState(existing).status}.`,
            });
          }
        }
        if (err.code === 'PROMOTION_UNAVAILABLE') {
          return res.status(400).json({ success: false, message: err.message });
        }
        console.error('[Subscriptions] activateFreeSubscription error:', err);
        return res.status(500).json({ success: false, message: 'Could not activate the subscription. Please try again.' });
      }
    }

    // Validate configuration before reserving an attempt; these reads do not
    // contact a payment network.
    const provider = getPaymentProvider(providerKey);
    if (!provider.available) return res.status(400).json({ success: false, message: 'This payment method is not available yet.' });
    const viaMpesa = provider.key === 'mpesa';
    const callback = viaMpesa ? withMpesaCallbackSecret(getSubscriptionCallbackUrl()) : null;
    if (viaMpesa && !callback) return res.status(503).json({ success: false, message: 'M-Pesa callbacks are not configured. Please contact support.' });
    if (provider.key !== 'card' && !KENYAN_PHONE_PATTERN.test(phoneNumber ?? '')) return res.status(400).json({ success: false, message: 'Enter a valid Kenyan phone number.' });
    if (!viaMpesa && !req.user.email) return res.status(400).json({ success: false, message: 'Add an email to your account to use this payment method.' });
    const callbackUrl = callback ? new URL(callback) : null;
    const reservedRef = viaMpesa ? undefined : 'DKN-' + randomUUID();
    let config;
    try {
      config = await provider.getConfig();
      if (!viaMpesa && !config.enabled) throw new Error('Paystack checkout is disabled.');
    } catch (err) {
      console.error('[Subscriptions] provider configuration unavailable:', err.message);
      return res.status(503).json({ success: false, message: 'This payment method is temporarily unavailable. Please contact support.' });
    }

    // Reserve the unique intent BEFORE touching the provider. The database
    // winner alone dispatches; concurrent callers replay this same attempt.
    let payment;
    try {
      const reservation = await reserveSubscriptionCheckout({
        shop: shopId,
        subscription: subscription._id,
        plan: plan._id,
        billingCycle,
        staffCount,
        amount: amountDue,
        seatAdjustmentIds: subscription.seatAdjustments.map(a => a._id),
        checkoutPeriodKey: subscription.currentPeriodEnd?.toISOString() ?? 'initial',
        currency: price.currency,
        provider: provider.key,
        providerRef: reservedRef,
        phoneNumber,
        status: 'pending',
        initiationState: 'starting',
        promotion: promotion?._id ?? null,
        promoCode: promotion?.code ?? null,
        promoDiscount: price.promoDiscount,
        referralDiscount: price.referralDiscount,
        additionalCharge: price.additionalCharge,
        requestedBy: req.user._id,
        idempotencyKey,
      });
      payment = reservation.payment;
      if (!reservation.created) return res.json({
        success: true, idempotent: true, data: paymentStartData(payment),
        message: 'Please finish checking your existing payment before starting another.',
      });
    } catch (err) {
      if (err.code !== 11000) throw err;
      const existing = await SubscriptionPayment.findOne({ shop: shopId, idempotencyKey });
      if (!existing) throw err;
      return res.json({ success: true, idempotent: true, data: paymentStartData(existing), message: 'This payment is already being processed. Check its status before starting another.' });
    }

    if (callbackUrl) callbackUrl.pathname = `${callbackUrl.pathname.replace(/\/+$/, '')}/${payment._id}`;
    let charge;
    try {
      charge = await provider.charge({
        phoneNumber,
        amount: amountDue,
        currency: price.currency,
        email: req.user.email,
        reference: reservedRef,
        config,
        callbackUrl: callbackUrl?.toString(),
      });
      if (!charge?.providerRef) throw new Error('Provider did not return a payment reference.');
    } catch (err) {
      const notSent = err.stkNotSent === true;
      console.error('[Subscriptions] payment initiation failed:', { notSent, error: err.message });
      const errorMessage = notSent
        ? 'The payment provider couldn’t start this payment. Try again or choose another method.'
        : 'We could not confirm the payment request. Check this payment before starting another.';
      // A network error is not proof that the provider did nothing. Keep the
      // intent and return its ID; never automatically repeat the dispatch.
      try {
        await SubscriptionPayment.updateOne(
          { _id: payment._id, status: 'pending' },
          { $set: notSent ? { status: 'failed', errorMessage } : { initiationState: 'uncertain', errorMessage } },
        );
        payment = await SubscriptionPayment.findById(payment._id) ?? payment;
      } catch (storageError) {
        console.error('[Subscriptions] could not refresh reserved payment:', storageError.message);
      }
      return res.status(paymentClientState(payment).status === 'pending' ? 202 : 200).json({ success: true, data: paymentStartData(payment), message: payment.status === 'failed' ? errorMessage : 'Check this payment’s recorded status before starting another request.' });
    }
    // Do not save a stale pending status over an early successful callback.
    try {
      const updated = await SubscriptionPayment.findOneAndUpdate(
        { _id: payment._id, $or: [{ providerRef: null }, { providerRef: charge.providerRef }] },
        { $set: {
          providerRef: charge.providerRef,
          merchantRequestId: charge.merchantRequestId,
          checkoutUrl: charge.checkoutUrl,
          phoneNumber: charge.phoneNumber ?? phoneNumber,
          initiationState: 'submitted',
        } },
        { new: true },
      );
      if (!updated) throw new Error('Provider returned a conflicting payment reference.');
      payment = updated;
    } catch (storageError) {
      console.error('[Subscriptions] could not finish reserved payment:', storageError.message);
      // The provider may already have accepted the request. Preserve its
      // durable attempt ID in the response even if this metadata write fails.
      return res.status(202).json({
        success: true,
        data: paymentStartData(payment),
        message: 'Your payment request is recorded. Check its status before starting another.',
      });
    }

    logAudit({
      shopId,
      userId: req.user._id,
      action: 'subscription.payment.initiated',
      entityType: 'SubscriptionPayment',
      entityId: payment._id,
      details: {
        amount: amountDue, seatCharges, billingCycle, planSlug: plan.slug, provider: provider.key,
        promoCode: promotion?.code, referralDiscount: price.referralDiscount || undefined,
      },
      req,
    }).catch(() => {});

    return res.status(201).json({
      success: true,
      data: { ...paymentStartData(payment), planSlug: plan.slug },
      message: paymentClientState(payment).status === 'success'
        ? 'Payment confirmed — your subscription is active.'
        : 'Payment started.',
    });
  } catch (err) {
    console.error('[Subscriptions] initiatePayment error:', err);
    return res.status(500).json({ success: false, message: 'An unexpected error occurred while starting the payment.' });
  }
};

export const getPaymentHistory = async (req, res) => {
  const before = req.query.before;
  if (before !== undefined && (typeof before !== 'string' || !/^[a-f\d]{24}$/i.test(before))) {
    return res.status(400).json({ success: false, message: 'Invalid payment history cursor.' });
  }
  const failedBefore = new Date(Date.now() - 3 * 24 * 60 * 60 * 1000);
  const payments = await SubscriptionPayment.find({
    shop: shopIdOf(req),
    ...(before && { _id: { $lt: before } }),
    $nor: [{
      status: 'failed',
      duplicateOf: null,
      'paymentReviewEvents.0': { $exists: false },
      $or: [
        { updatedAt: { $lte: failedBefore } },
        { updatedAt: null, createdAt: { $lte: failedBefore } },
      ],
    }],
  }).sort({ _id: -1 }).limit(21)
    .select('amount currency provider purpose status receipt providerRef createdAt periodEnd duplicateOf errorMessage paymentReviewEvents').lean();
  const items = payments.slice(0, 20).map(payment => ({
    paymentId: payment._id,
    provider: payment.provider,
    purpose: payment.purpose,
    amount: payment.amount,
    currency: payment.currency,
    reference: payment.receipt ?? payment.providerRef ?? payment._id,
    createdAt: payment.createdAt,
    status: payment.duplicateOf || payment.paymentReviewEvents?.length ? 'review' : paymentClientState(payment).status,
  }));
  return res.json({ success: true, data: { items, next: payments.length > 20 ? items.at(-1).paymentId : null } });
};

/** GET /subscriptions/checkout — owner recovery across browsers and sessions. */
export const getUnfinishedCheckout = async (req, res) => {
  try {
    const shop = shopIdOf(req);
    const [payment, olderPayment] = await Promise.all([
      findUnfinishedCheckout(shop),
      SubscriptionPayment.findOne({
        shop,
        purpose: { $ne: 'seat_addition' },
        $or: [
          { status: { $in: ['pending', 'timeout'] }, createdAt: { $lte: subscriptionCheckoutCutoff() } },
          { duplicateOf: { $ne: null }, amount: { $gt: 0 } },
        ],
      }).sort({ createdAt: -1 }),
    ]);
    return res.json({
      success: true,
      data: {
        checkout: payment ? paymentStartData(payment) : null,
        olderPayment: olderPayment ? {
          paymentId: olderPayment._id,
          reference: olderPayment.receipt || olderPayment._id,
          ...paymentClientState(olderPayment),
        } : null,
      },
    });
  } catch (err) {
    console.error('[Subscriptions] checkout recovery failed:', err.message);
    return res.status(503).json({ success: false, message: 'Could not check your previous payment. Please try again.' });
  }
};

/** GET /subscriptions/pay/:paymentId — polls a pending charge. */
export const getPaymentStatus = async (req, res) => {
  try {
    const shopId = shopIdOf(req);
    const payment = await SubscriptionPayment.findOne({ _id: req.params.paymentId, shop: shopId });
    if (!payment) {
      return res.status(404).json({ success: false, message: 'Payment not found' });
    }

    // Reading a payment must not turn a slow provider response into a
    // persisted failure. A client can stop polling without expiring payment.

    return res.json({
      success: true,
      data: {
        paymentId: payment._id,
        ...paymentClientState(payment),
        checkoutUrl: payment.status === 'pending' && !isCheckoutReleased(payment) ? payment.checkoutUrl ?? null : null,
        provider: payment.provider,
        checkoutUrl: payment.status === 'pending' && !isCheckoutReleased(payment) ? payment.checkoutUrl ?? null : null,
        amount: payment.amount,
        additionalCharge: payment.additionalCharge ?? 0,
        currency: payment.currency,
        receipt: payment.receipt ?? null,
        periodEnd: payment.periodEnd ?? null,
      },
    });
  } catch (err) {
    console.error('[Subscriptions] getPaymentStatus error:', err);
    return res.status(500).json({ success: false, message: 'Failed to fetch payment status.' });
  }
};

/**
 * POST /subscriptions/mpesa/callback — Safaricom webhook, public (no JWT).
 * Records authenticated provider results without downgrading confirmed success,
 * then on success extends the subscription: the paid period starts when the
 * trial ends ("your subscription only starts after your trial ends"), or
 * stacks on the current paid period, or starts now — whichever is latest.
 *
 * The response is sent only once processing is fully complete (not before).
 * A payment's DB status must never say "success" while the subscription
 * itself hasn't actually been activated yet — on serverless hosting,
 * "respond first, keep working after" risks the function being frozen
 * mid-activation, leaving a payment permanently marked successful with the
 * subscription never actually unlocked. Safaricom's callback timeout budget
 * comfortably covers the single DB round trip this now takes before replying.
 */
export const handleMpesaCallback = async (req, res) => {
  try {
    const provider = getPaymentProvider('mpesa');
    const parsed = provider.parseCallback(req.body);

    let status;
    if (parsed.success) {
      status = 'success';
    } else if (parsed.resultCode === '1032') {
      status = 'cancelled';
    } else if (parsed.resultCode === '1037' || parsed.resultCode === '1001') {
      status = 'timeout';
    } else {
      status = 'failed';
    }

    if (typeof parsed.providerRef !== 'string' || !parsed.providerRef.trim()) {
      return res.status(200).json({ ResultCode: 0, ResultDesc: 'Accepted' });
    }
    let candidate;
    if (req.params.paymentId) {
      if (!/^[a-f\d]{24}$/i.test(req.params.paymentId)) return res.status(200).json({ ResultCode: 0, ResultDesc: 'Accepted' });
      candidate = await SubscriptionPayment.findOne({
        _id: req.params.paymentId,
        provider: 'mpesa',
        $or: [
          { providerRef: parsed.providerRef },
          { providerRef: null, initiationState: { $in: ['starting', 'uncertain'] } },
        ],
      });
    } else {
      candidate = await SubscriptionPayment.findOne({ provider: 'mpesa', providerRef: parsed.providerRef });
    }
    if (!candidate) {
      console.info('[Subscriptions Callback] No matching payment', { hasPaymentId: Boolean(req.params.paymentId) });
      return res.status(200).json({ ResultCode: 0, ResultDesc: 'Accepted' });
    }
    if (parsed.success) {
      const wrongAmount = parsed.amount != null && Number(parsed.amount) !== Math.ceil(candidate.amount);
      if (wrongAmount && candidate.providerRef === parsed.providerRef) {
        await SubscriptionPayment.updateOne(
          { _id: candidate._id, provider: 'mpesa', providerRef: parsed.providerRef, status: { $ne: 'success' } },
          { $set: { mpesaConfirmationMismatch: true }, $addToSet: { paymentReviewEvents: 'mpesa.amount_mismatch' } },
        );
      }
      if (wrongAmount || parsed.amount == null || typeof parsed.receipt !== 'string' || !parsed.receipt.trim()) {
        console.error('[Subscriptions Callback] Payment amount or receipt requires reconciliation:', String(candidate._id));
        return res.status(200).json({ ResultCode: 0, ResultDesc: 'Accepted' });
      }
    }
    const { payment, changed } = await recordPaymentOutcome(candidate._id, {
      status,
      providerRef: parsed.providerRef,
      initiationState: 'submitted',
      resultCode: parsed.resultCode,
      errorMessage: parsed.success ? null : parsed.resultDesc,
      receipt: parsed.receipt,
      ...(parsed.success && { transactionDate: new Date(), mpesaConfirmationMismatch: false }),
      callbackPayload: req.body,
      callbackReceivedAt: new Date(),
    });
    if (!payment) return res.status(200).json({ ResultCode: 0, ResultDesc: 'Accepted' });
    if (payment.status === 'success') {
      // Includes late confirmations and retries after an activation failure.
      if (!payment.periodEnd) await applySuccessfulPayment(payment);
    } else if (changed) {
      await cleanupFailedSeatPayment(payment);
    }
    if (!changed) return res.status(200).json({ ResultCode: 0, ResultDesc: 'Accepted' });

    logAudit({
      shopId: payment.shop,
      action: `subscription.payment.${status}`,
      entityType: 'SubscriptionPayment',
      entityId: payment._id,
      details: { resultCode: parsed.resultCode, receipt: parsed.receipt, amount: payment.amount },
    }).catch(() => {});

    return res.status(200).json({ ResultCode: 0, ResultDesc: 'Accepted' });
  } catch (err) {
    console.error('[Subscriptions Callback] Processing error:', err.message);
    // Do not acknowledge an activation we failed to finish. Re-delivery is
    // safe: the confirmed result and atomic activation marker are retained.
    return res.status(503).json({ ResultCode: 1, ResultDesc: 'Processing incomplete. Please retry.' });
  }
};

export const handlePaystackWebhook = async (req, res) => {
  try {
    const { secretKey } = await getPaystackConfig();
    if (!verifyWebhookSignature(req.rawBody, req.headers['x-paystack-signature'], secretKey)) {
      return res.status(401).json({ message: 'Invalid signature' });
    }
    const event = req.body?.event;
    const reference = event === 'charge.success' ? req.body?.data?.reference
      : req.body?.data?.transaction?.reference ?? req.body?.data?.transaction_reference;
    if (typeof reference === 'string' && reference && (event === 'charge.success' || /^(refund|charge\.dispute)\./.test(event ?? ''))) {
      const payment = await SubscriptionPayment.findOne({ provider: { $in: ['bank', 'card', 'airtel'] }, providerRef: reference });
      if (payment && isPaystackProvider(payment.provider)) {
        if (event === 'charge.success') await reconcilePayment(payment, { throwOnQueryError: true });
        else await SubscriptionPayment.updateOne({ _id: payment._id }, { $addToSet: { paymentReviewEvents: event } });
      }
    }
    return res.json({ received: true });
  } catch (err) {
    console.error('[Paystack] Webhook reconciliation failed:', err.message);
    return res.status(503).json({ received: false });
  }
};

/** POST /subscriptions/pay/:paymentId/recheck — on-demand reconciliation. */
export const recheckPayment = async (req, res) => {
  try {
    const shopId = shopIdOf(req);
    const payment = await SubscriptionPayment.findOne({ _id: req.params.paymentId, shop: shopId });
    if (!payment) {
      return res.status(404).json({ success: false, message: 'Payment not found' });
    }

    await reconcilePayment(payment);

    return res.json({
      success: true,
      data: {
        paymentId: payment._id,
        ...paymentClientState(payment),
        provider: payment.provider,
        amount: payment.amount,
        additionalCharge: payment.additionalCharge ?? 0,
        currency: payment.currency,
        receipt: payment.receipt ?? null,
        periodEnd: payment.periodEnd ?? null,
      },
    });
  } catch (err) {
    console.error('[Subscriptions] recheckPayment error:', err);
    return res.status(500).json({ success: false, message: 'Failed to recheck the payment.' });
  }
};

/**
 * POST /subscriptions/reconcile — recovery path for "I paid but I'm still
 * locked out", triggered by the owner pasting their M-Pesa confirmation SMS.
 * Never trusts the pasted text on its own: it only ever re-verifies a
 * payment WE already initiated against Safaricom directly (via
 * reconcilePayment) — the pasted receipt is used to pick the right payment
 * and to record the receipt number (which the status-query API can't
 * supply), never as standalone proof.
 */
export const reconcileByMessage = async (req, res) => {
  try {
    const shopId = shopIdOf(req);
    const message = req.body.message ?? '';

    const receiptMatch = message.match(MPESA_RECEIPT_PATTERN);
    if (!receiptMatch) {
      return res.status(400).json({
        success: false,
        message: "Couldn't find an M-Pesa confirmation code in that message. Paste the full SMS from Safaricom.",
      });
    }
    const receipt = receiptMatch[1].toUpperCase();
    const amountMatch = message.match(MPESA_AMOUNT_PATTERN);
    const pastedAmount = amountMatch ? Number(amountMatch[1].replace(/,/g, '')) : null;

    const since = new Date(Date.now() - 48 * 60 * 60 * 1000);
    // An exact receipt match (callback already recorded it, just didn't
    // activate) beats guessing from recency.
    const candidate = await SubscriptionPayment.findOne({ shop: shopId, provider: 'mpesa', receipt })
      ?? await SubscriptionPayment.findOne({
        shop: shopId,
        provider: 'mpesa',
        createdAt: { $gte: since },
        $or: [{ periodEnd: { $exists: false } }, { periodEnd: null }],
      }).sort({ createdAt: -1 });

    if (!candidate) {
      return res.status(404).json({
        success: false,
        message: "We couldn't find a matching payment attempt from the last 48 hours. Start a new payment, or contact support with this M-Pesa code.",
      });
    }

    if (candidate.receipt && candidate.receipt !== receipt) {
      return res.status(409).json({
        success: false,
        message: `This code doesn't match our most recent payment attempt (receipt ${candidate.receipt}). Contact support with both codes if you believe this is wrong.`,
      });
    }
    if (pastedAmount != null && Math.abs(pastedAmount - candidate.amount) > 1) {
      return res.status(409).json({
        success: false,
        message: `That receipt is for Ksh ${pastedAmount}, but the pending payment was for Ksh ${candidate.amount}. Contact support if this looks wrong.`,
      });
    }

    await reconcilePayment(candidate, { receiptHint: receipt });

    return res.json({
      success: true,
      data: {
        paymentId: candidate._id,
        ...paymentClientState(candidate),
        provider: candidate.provider,
        amount: candidate.amount,
        currency: candidate.currency,
        receipt: candidate.receipt ?? null,
        periodEnd: candidate.periodEnd ?? null,
      },
      message: candidate.periodEnd
        ? 'Payment verified — your subscription is active.'
        : 'We checked with M-Pesa but this payment isn’t confirmed yet. Try again in a minute.',
    });
  } catch (err) {
    console.error('[Subscriptions] reconcileByMessage error:', err);
    return res.status(500).json({ success: false, message: 'Failed to reconcile the payment.' });
  }
};
