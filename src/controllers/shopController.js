import Shop from '../models/Shop.js';
import Subscription from '../models/Subscription.js';
import PlatformConfig from '../models/PlatformConfig.js';
import User from '../models/User.js';
import EmployeeReferralPayout from '../models/EmployeeReferralPayout.js';
import { resolvePaymentMethods } from '../constants/salePaymentMethods.js';
import { resolveCreditSettings } from '../constants/credit.js';
import { generateShopReferralCode, generateStaffReferralCode } from '../utils/referralCode.js';
import { PUBLIC_WEB_URL } from '../utils/publicWebUrl.js';
import { AI_CONSENT_VERSION, hasAiEnabled } from '../middlewares/requireAiEnabled.js';
import { logAudit } from '../services/auditLogService.js';
import { inspectShopConfig, SHOP_CONFIG_FIELDS } from '../constants/shopConfig.js';

// Deliberate staff-safe projection: only fields used for feature gating,
// receipts/quotations, currency/tax display and credited-sale configuration.
// Never include the owner, referrals, counters, consent metadata, contact email,
// location fields or other internal Shop paths here.
const STAFF_SHOP_CONFIG_FIELDS = [
  '_id',
  'name',
  'phone',
  'currency',
  'taxRate',
  'receiptThankYouNote',
  'logoUrl',
  'motto',
  'barcodeScanningEnabled',
  'paymentMethods',
  'creditSettings',
  'purchasingEnabled',
  'shiftManagementEnabled',
  'showStaffCommission',
  'purchaseCostAllocationMethod',
  'negativeStockAlertsEnabled',
];

const reportInvalidShopConfig = (shop, issues) => {
  if (!issues.length) return;
  // Aggregate field/reason only: never log stored values or shop contact data.
  console.warn('[shop-config] invalid legacy configuration', {
    shopId: String(shop?._id ?? ''),
    issues,
  });
};

/** The shape every owner shop-config response hands back. */
const ownerShopConfigPayload = (shop, values) => ({
  ...(typeof shop.toObject === 'function' ? shop.toObject() : shop),
  ...values,
  aiEnabled: hasAiEnabled(shop),
  // Shops predating owner-defined till buttons have no list stored; hand back
  // the defaults so the client renders Cash + M-PESA instead of nothing.
  paymentMethods: resolvePaymentMethods(shop),
  // Same reasoning: a shop created before credit existed has no subdocument,
  // and the till needs to know credit is off rather than read `undefined`.
  creditSettings: resolveCreditSettings(shop),
});

const staffShopConfigPayload = (shop, values) => {
  const payload = ownerShopConfigPayload(shop, values);
  return Object.fromEntries(
    STAFF_SHOP_CONFIG_FIELDS.map((field) => [field, payload[field]]),
  );
};

const shopConfigPayload = (shop, role) => {
  const { values, issues } = inspectShopConfig(shop);
  reportInvalidShopConfig(shop, issues);
  return role === 'staff'
    ? staffShopConfigPayload(shop, values)
    : ownerShopConfigPayload(shop, values);
};

// Read the raw stored configuration values before Mongoose casting can mask an
// invalid legacy type. The remaining fields are hydrated so ordinary schema
// defaults (branding, payment methods, etc.) keep their existing response shape.
const loadShopForConfig = async (shopId) => {
  const query = Shop.findById(shopId);
  if (query && typeof query.lean === 'function') {
    const raw = await query.lean();
    if (!raw) return null;
    const rawConfig = {};
    const rest = { ...raw };
    for (const field of SHOP_CONFIG_FIELDS) {
      if (Object.prototype.hasOwnProperty.call(raw, field)) rawConfig[field] = raw[field];
      delete rest[field];
    }
    const hydratedRest = Shop.hydrate(rest);
    return { ...hydratedRest.toObject(), ...rawConfig };
  }
  return query;
};

export const getShopConfig = async (req, res) => {
  const shop = await loadShopForConfig(req.user.shop._id);
  if (!shop) return res.status(404).json({ success: false, message: 'Shop not found' });
  res.json({ success: true, data: shopConfigPayload(shop, req.user?.role) });
};

export const updateShopConfig = async (req, res) => {
  const { name, address, county, subCounty, phone, email, taxRate, country, currency, receiptThankYouNote, logoUrl, motto, accentColor, shiftManagementEnabled, showStaffCommission, purchasingEnabled, purchaseCostAllocationMethod, negativeStockAlertsEnabled, barcodeScanningEnabled, quotationTemplate, paymentMethods, creditSettings } = req.body;
  const shop = await Shop.findById(req.user.shop._id);
  if (!shop) return res.status(404).json({ success: false, message: 'Shop not found' });

  if (name !== undefined) shop.name = name;
  if (address !== undefined) shop.address = address;
  if (county !== undefined) shop.county = county;
  if (subCounty !== undefined) shop.subCounty = subCounty;
  if (phone !== undefined) shop.phone = phone;
  if (email !== undefined) shop.email = email;
  if (taxRate !== undefined) shop.taxRate = taxRate;
  if (country !== undefined) shop.country = country;
  if (currency !== undefined) shop.currency = currency;
  if (receiptThankYouNote !== undefined) shop.receiptThankYouNote = receiptThankYouNote;
  if (logoUrl !== undefined) shop.logoUrl = logoUrl;
  if (motto !== undefined) shop.motto = motto;
  if (accentColor !== undefined) shop.accentColor = accentColor;
  if (shiftManagementEnabled !== undefined) shop.shiftManagementEnabled = shiftManagementEnabled;
  if (showStaffCommission !== undefined) shop.showStaffCommission = showStaffCommission;
  if (purchasingEnabled !== undefined) shop.purchasingEnabled = purchasingEnabled;
  if (purchaseCostAllocationMethod !== undefined) shop.purchaseCostAllocationMethod = purchaseCostAllocationMethod;
  if (negativeStockAlertsEnabled !== undefined) shop.negativeStockAlertsEnabled = negativeStockAlertsEnabled;
  if (barcodeScanningEnabled !== undefined) shop.barcodeScanningEnabled = barcodeScanningEnabled;
  if (quotationTemplate !== undefined) shop.quotationTemplate = quotationTemplate;
  // Sent whole, stored whole — array position is the till's button order.
  if (paymentMethods !== undefined) {
    shop.paymentMethods = paymentMethods.map((m, i) => ({ ...m, order: i }));
  }
  // Merged, not replaced: the Settings screen writes one switch at a time
  // (useShopConfigToggle's pattern), so a PUT carrying only { enabled: true }
  // must not reset the limit, the collection period or either policy.
  //
  // Switching `enabled` off is not a deletion: existing debts, their due
  // dates, the ledger and every repayment stay exactly as they are, and the
  // repayment endpoint keeps working. All it stops is new credit sales.
  if (creditSettings !== undefined) {
    shop.creditSettings = { ...resolveCreditSettings(shop), ...creditSettings };
  }

  await shop.save();

  if (creditSettings !== undefined) {
    await logAudit({
      shopId: shop._id,
      userId: req.user._id,
      action: 'credit.settings.updated',
      entityType: 'Shop',
      entityId: shop._id,
      details: { changed: creditSettings, resulting: resolveCreditSettings(shop) },
      req,
    });
  }

  const persistedShop = await loadShopForConfig(req.user.shop._id);
  res.json({ success: true, data: shopConfigPayload(persistedShop ?? shop, req.user?.role) });
};

export const updateAiConsent = async (req, res) => {
  const { aiEnabled, aiConsentVersion } = req.body;
  if (aiEnabled && aiConsentVersion !== AI_CONSENT_VERSION) {
    return res.status(400).json({ success: false, message: 'Review and accept the current AI data disclosure first.' });
  }
  const shop = await Shop.findByIdAndUpdate(
    req.user.shop._id,
    aiEnabled
      ? { $set: { aiEnabled: true, aiConsentVersion, aiConsentAt: new Date() } }
      : { $set: { aiEnabled: false }, $unset: { aiConsentVersion: 1, aiConsentAt: 1 } },
    { new: true },
  );
  if (!shop) return res.status(404).json({ success: false, message: 'Shop not found' });
  return res.json({ success: true, data: shopConfigPayload(shop) });
};

const webUrl = () => PUBLIC_WEB_URL;

/**
 * GET /shop/referrals — this shop's own shareable code, its currently banked
 * discount, and who it has referred so far. No financial or contact details
 * of a referred shop are exposed, only name + conversion status — an owner
 * can see *that* they referred someone, not what that shop is doing.
 */
export const getShopReferrals = async (req, res) => {
  const shopId = req.user.shop._id;
  const [shop, subscription, platform, referredShops] = await Promise.all([
    Shop.findById(shopId).select('myReferralCode'),
    Subscription.findOne({ shop: shopId }).select('referralDiscountPercent'),
    PlatformConfig.get(),
    Shop.find({ referredByShopId: shopId }).select('name createdAt referralRewardGranted').sort({ createdAt: -1 }).lean(),
  ]);
  if (!shop) return res.status(404).json({ success: false, message: 'Shop not found' });

  // Self-healing backfill: shops that registered before myReferralCode
  // existed (or any other gap) otherwise show `undefined` here forever —
  // there's no migration script, so the first read just fixes it.
  let code = shop.myReferralCode;
  if (!code) {
    code = await generateShopReferralCode();
    shop.myReferralCode = code;
    await shop.save();
  }

  const audience = platform.referral?.shopOwner;
  res.json({
    success: true,
    data: {
      code,
      shareUrl: `${webUrl()}/register?ref=${code}`,
      enabled: audience?.enabled ?? false,
      perReferralPercent: audience?.percentPerReferral ?? 0,
      discountPercentBanked: subscription?.referralDiscountPercent ?? 0,
      referrals: referredShops.map((s) => ({
        shopName: s.name,
        status: s.referralRewardGranted ? 'converted' : 'pending',
        joinedAt: s.createdAt,
      })),
    },
  });
};

/**
 * GET /shop/referrals/me — a staff member's own shareable referral code and
 * cash-bonus ledger. Separate from getShopReferrals above: that endpoint is
 * the shop's own (owner-facing) code and subscription-credit balance; this
 * one is per-staff-member and pays real money, tracked in
 * EmployeeReferralPayout and settled manually by a platform admin.
 */
export const getMyReferralData = async (req, res) => {
  if (req.user.role !== 'staff') {
    return res.status(403).json({ success: false, message: 'Not available for this account.' });
  }

  let code = req.user.myReferralCode;
  if (!code) {
    code = await generateStaffReferralCode();
    // Race-safe: if two requests land here at once, the loser's write hits
    // the unique index and is discarded — the winner's code is what sticks,
    // and both responses still return a valid code either way.
    const updated = await User.findOneAndUpdate(
      { _id: req.user._id, myReferralCode: { $exists: false } },
      { myReferralCode: code },
      { new: true },
    ).catch((err) => {
      if (err.code === 11000) return null;
      throw err;
    });
    if (!updated) {
      code = (await User.findById(req.user._id).select('myReferralCode')).myReferralCode;
    }
  }

  const [platform, payouts] = await Promise.all([
    PlatformConfig.get(),
    EmployeeReferralPayout.find({ staffId: req.user._id })
      .populate('referredShopId', 'name')
      .sort({ createdAt: -1 })
      .lean(),
  ]);

  const audience = platform.referral?.employee;
  res.json({
    success: true,
    data: {
      code,
      shareUrl: `${webUrl()}/register?ref=${code}`,
      enabled: audience?.enabled ?? false,
      cashAmount: audience?.cashAmount ?? 0,
      payouts: payouts.map((p) => ({
        shopName: p.referredShopId?.name ?? 'Referred shop',
        amount: p.amount,
        status: p.status,
        joinedAt: p.createdAt,
      })),
      totalPending: payouts.filter((p) => p.status === 'pending').reduce((sum, p) => sum + p.amount, 0),
      totalPaid: payouts.filter((p) => p.status === 'paid').reduce((sum, p) => sum + p.amount, 0),
    },
  });
};

export const uploadShopLogo = async (req, res) => {
  if (!req.file) return res.status(400).json({ success: false, message: 'No file uploaded' });

  const shop = await Shop.findById(req.user.shop._id);
  if (!shop) return res.status(404).json({ success: false, message: 'Shop not found' });

  // Loaded here rather than at module scope: this controller sits on the route
  // barrel, so a static import made every cold start — login included — pay
  // ~44ms to evaluate the Cloudinary SDK for the one endpoint that uses it.
  const { default: cloudinary } = await import('../config/cloudinary.js');

  const result = await new Promise((resolve, reject) => {
    const stream = cloudinary.uploader.upload_stream(
      {
        resource_type: 'image',
        folder: 'shop-logos',
        public_id: `shop_${shop._id}`,
        overwrite: true,
        allowed_formats: ['png', 'jpg', 'jpeg', 'webp'],
        transformation: [{ width: 384, height: 384, crop: 'limit' }],
      },
      (error, result) => (error ? reject(error) : resolve(result))
    );
    stream.end(req.file.buffer);
  });

  shop.logoUrl = result.secure_url;
  await shop.save();

  res.json({ success: true, data: { logoUrl: shop.logoUrl } });
};
