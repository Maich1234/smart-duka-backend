import Subscription from '../models/Subscription.js';
import { deriveAccess, canTransact } from '../services/subscriptionPricingService.js';

/** Operational writes require a current paid period or active trial. */
export const requirePaidShop = async (req, res, next) => {
  try {
    const shopId = req.user.shop._id ?? req.user.shop;
    const subscription = await Subscription.findOne({ shop: shopId }).populate('plan').lean();
    const access = deriveAccess(subscription, 0);
    if (canTransact(access).allowed) {
      req.subscription = subscription;
      req.access = access;
      return next();
    }
    return res.status(403).json({
      success: false,
      code: 'SUBSCRIPTION_LOCKED',
      message: req.user.role === 'owner'
        ? 'Your shop needs an active subscription to record new transactions.'
        : 'Sales and other transactions are paused. Ask the shop owner to renew.',
    });
  } catch (err) {
    console.error('[requirePaidShop] error:', err.message);
    return res.status(503).json({
      success: false,
      code: 'SUBSCRIPTION_CHECK_UNAVAILABLE',
      message: 'Could not verify the subscription. Try again shortly.',
    });
  }
};