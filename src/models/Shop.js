import mongoose from 'mongoose';
import { DEFAULT_PAYMENT_METHODS, METHOD_KEY_PATTERN } from '../constants/salePaymentMethods.js';
import {
  CREDIT_OVERDUE_POLICIES,
  CREDIT_PRODUCT_POLICIES,
  DEFAULT_CREDIT_SETTINGS,
  MAX_COLLECTION_PERIOD_DAYS,
  MAX_CREDIT_LIMIT,
} from '../constants/credit.js';
import {
  PURCHASE_COST_ALLOCATION_METHODS,
  SHOP_CONFIG_DEFAULTS,
  SHOP_CONFIG_FIELDS,
} from '../constants/shopConfig.js';

// Defaults belong to newly created shops only. Existing documents missing a
// configuration path stay missing on disk and are resolved at read time, so an
// unrelated save cannot silently persist a default over legacy data.
const defaultForNewShop = (value) => function shopConfigDefaultForNewDocument() {
  return this.isNew ? value : undefined;
};

// Customer credit ("deni"), owner-controlled. Read it through
// resolveCreditSettings(), never straight off the document — lean() reads skip
// schema defaults, and every shop predating this feature has no subdocument.
const creditSettingsSchema = new mongoose.Schema({
  // Off by default: extending credit is a business decision, not something a
  // shop should discover it has been doing. Switching it off later blocks new
  // credit sales and nothing else — existing debts, their due dates and their
  // repayment history stay exactly as they are, and repayments keep working,
  // because a shop that stops selling on credit still has to collect.
  enabled: { type: Boolean, default: DEFAULT_CREDIT_SETTINGS.enabled },
  // What a customer may owe when they have no limit of their own. 0 means
  // every customer needs an explicit limit before they can take credit.
  defaultCreditLimit: {
    type: Number,
    default: DEFAULT_CREDIT_SETTINGS.defaultCreditLimit,
    min: 0,
    max: MAX_CREDIT_LIMIT,
  },
  // Days until a new credit sale falls due. 0 = same day. Snapshotted onto
  // every debt as an actual dueAt, so changing this never moves an existing one.
  defaultCollectionPeriodDays: {
    type: Number,
    default: DEFAULT_CREDIT_SETTINGS.defaultCollectionPeriodDays,
    min: 0,
    max: MAX_COLLECTION_PERIOD_DAYS,
  },
  // SELECTED_PRODUCTS restricts credit to products flagged creditEligible.
  productPolicy: {
    type: String,
    enum: CREDIT_PRODUCT_POLICIES,
    default: DEFAULT_CREDIT_SETTINGS.productPolicy,
  },
  // What happens when the customer already has a debt past its due date.
  overduePolicy: {
    type: String,
    enum: CREDIT_OVERDUE_POLICIES,
    default: DEFAULT_CREDIT_SETTINGS.overduePolicy,
  },
}, { _id: false });

// One button on the till. `key` is what lands on Sale.paymentMethod; `label`
// is what the cashier and the receipt see, and the owner may rename it freely
// (renaming never rewrites history — sales snapshot the label they were made
// under). Disabling instead of deleting keeps old sales readable.
const shopPaymentMethodSchema = new mongoose.Schema({
  key: {
    type: String,
    required: true,
    trim: true,
    lowercase: true,
    match: METHOD_KEY_PATTERN,
  },
  label: { type: String, required: true, trim: true, maxlength: 24 },
  icon: { type: String, trim: true, default: 'wallet' },
  enabled: { type: Boolean, default: true },
  order: { type: Number, default: 0 },
}, { _id: false });

const shopSchema = new mongoose.Schema({
  // Internal serialization point for staff changes and subscription activation.
  staffBillingRevision: { type: Number, default: 0, select: false },
  name: {
    type: String,
    required: true,
    trim: true,
  },
  owner: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'User',
    required: true,
  },
  address: {
    type: String,
    default: '',
  },
  phone: {
    type: String,
    default: '',
  },
  email: {
    type: String,
    default: '',
  },
  taxRate: {
    type: Number,
    default: 0,
  },
  country: {
    type: String,
    default: 'KE',
    trim: true,
    uppercase: true,
  },
  // Denormalized display names (not refs) from the Location collection —
  // matches how `address` already works, and keeps push-campaign area
  // targeting a plain string match instead of a join.
  county: {
    type: String,
    default: '',
    trim: true,
  },
  subCounty: {
    type: String,
    default: '',
    trim: true,
  },
  currency: {
    type: String,
    default: 'KES',
    trim: true,
    uppercase: true,
  },
  receiptThankYouNote: {
    type: String,
    default: '',
    trim: true,
    maxlength: 150,
  },
  logoUrl: {
    type: String,
    default: '',
    trim: true,
  },
  motto: {
    type: String,
    default: '',
    trim: true,
    maxlength: 200,
  },
  accentColor: {
    type: String,
    enum: ['#0F766E', '#2563EB', '#15803D', '#B7791F', '#7C3AED', '#BE3455'],
    default: '#0F766E',
  },
  // Owner-controlled feature flags. Defaults apply only to new shops; legacy
  // missing values are resolved by constants/shopConfig.js on read.
  purchasingEnabled: {
    type: Boolean,
    enum: [true, false],
    default: defaultForNewShop(SHOP_CONFIG_DEFAULTS.purchasingEnabled),
  },
  shiftManagementEnabled: {
    type: Boolean,
    enum: [true, false],
    default: defaultForNewShop(SHOP_CONFIG_DEFAULTS.shiftManagementEnabled),
  },
  showStaffCommission: {
    type: Boolean,
    enum: [true, false],
    default: defaultForNewShop(SHOP_CONFIG_DEFAULTS.showStaffCommission),
  },
  purchaseCostAllocationMethod: {
    type: String,
    enum: PURCHASE_COST_ALLOCATION_METHODS,
    default: defaultForNewShop(SHOP_CONFIG_DEFAULTS.purchaseCostAllocationMethod),
  },
  negativeStockAlertsEnabled: {
    type: Boolean,
    enum: [true, false],
    default: defaultForNewShop(SHOP_CONFIG_DEFAULTS.negativeStockAlertsEnabled),
  },
  // Monotonic quote-number counter for this shop, bumped atomically by
  // Quotation's pre-save hook via $inc. Same per-shop pattern as invoiceSeq
  // below — see quoteNumberService.js for why.
  quoteNumberSeq: {
    type: Number,
    default: 0,
    min: 0,
  },
  // Which layout a quotation is rendered/printed with, owner-chosen.
  quotationTemplate: {
    type: String,
    enum: ['classic', 'modern', 'minimal'],
    default: 'classic',
  },
  isActive: {
    type: Boolean,
    default: true,
  },
  aiEnabled: { type: Boolean, default: false },
  aiConsentVersion: Number,
  aiConsentAt: Date,
  // Owner-controlled kill switch for the till's camera barcode scanner.
  // Defaults on (unlike the other flags above) — scanning has to work with
  // zero setup, so this only exists for an owner who wants to turn it off.
  barcodeScanningEnabled: {
    type: Boolean,
    default: true,
  },
  // The till's payment buttons, owner-managed. Empty/missing means "never
  // touched the setting" and resolves to DEFAULT_PAYMENT_METHODS — read it
  // through resolvePaymentMethods(), never straight off the document, because
  // lean() reads skip schema defaults.
  paymentMethods: {
    type: [shopPaymentMethodSchema],
    default: () => DEFAULT_PAYMENT_METHODS.map((m, i) => ({ ...m, order: i })),
  },
  // Optional code entered at THIS shop's own signup — either an onboarding
  // agent's code (dukana-admin-backend's onboarding flow matches it against
  // an Agent) or another shop's own `myReferralCode` (see below). Captured
  // verbatim, uppercased for case-insensitive matching; this repo never
  // validates it against an Agent, only against other shops (see register.js).
  referredByCode: {
    type: String,
    default: '',
    trim: true,
    uppercase: true,
    maxlength: 40,
  },
  // Which kind of code referredByCode actually resolved to — drives which of
  // the *ById fields below is populated and which reward path
  // rewardReferrerIfFirstConversion takes. Null if referredByCode was empty
  // or a typo that matched nothing.
  referredByType: {
    type: String,
    enum: ['shop', 'staff', 'agent', null],
    default: null,
  },
  // Populated only when referredByType === 'shop' — the link the
  // shop-owner referral-discount reward is paid against.
  referredByShopId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Shop',
    default: null,
  },
  // Populated only when referredByType === 'staff' — the referring
  // employee's User._id, the link the employee cash-bonus ledger
  // (EmployeeReferralPayout) is created against.
  referredByStaffId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'User',
    default: null,
  },
  // Populated only when referredByType === 'agent'. No `ref`: Agent lives in
  // dukana-admin-backend's own database, unreachable from this connection —
  // same reasoning CommissionRecord.js uses for its own cross-DB id fields.
  referredByAgentId: {
    type: mongoose.Schema.Types.ObjectId,
    default: null,
  },
  // This shop's own shareable code — generated once at registration, unique.
  // Someone who signs up with it becomes `referredByShopId` for this shop.
  myReferralCode: {
    type: String,
    unique: true,
    sparse: true,
    trim: true,
    uppercase: true,
    maxlength: 16,
  },
  // Set once, the first time this shop's referral discount is actually
  // granted to whoever referred it (see applySuccessfulPayment) — prevents a
  // cancel/resubscribe cycle from double-rewarding the referrer, and stops a
  // later re-enable of the feature from retroactively rewarding an old
  // conversion that happened while it was off.
  referralRewardGranted: {
    type: Boolean,
    default: false,
  },
  // Monotonic invoice counter for this shop, bumped atomically by Sale's
  // pre-save hook via $inc.
  //
  // Replaces the old `countDocuments({ shop })` scheme, which was wrong twice
  // over: the count was per-shop but the unique index on Sale.invoiceNumber was
  // collection-wide, so two shops' first sale of a month both produced
  // INV-YYMM-00001 and the second one failed outright; and the read raced with
  // itself, so two concurrent sales in one shop saw the same count.
  //
  // Seeded for existing shops by scripts/fixInvoiceNumbering.mjs.
  invoiceSeq: {
    type: Number,
    default: 0,
    min: 0,
  },
  // Customer credit configuration. See creditSettingsSchema above.
  creditSettings: {
    type: creditSettingsSchema,
    default: () => ({ ...DEFAULT_CREDIT_SETTINGS }),
  },
}, { timestamps: true });

// Only explicitly changed configuration paths may be written on an existing
// shop. Unmodified legacy paths (valid, missing, or invalid) are left exactly
// as stored instead of being rewritten with cast/default values.
shopSchema.pre('save', function preserveLegacyShopConfig() {
  if (this.isNew) return;
  for (const field of SHOP_CONFIG_FIELDS) {
    if (!this.isModified(field)) this.$ignore(field);
  }
});

export default mongoose.model('Shop', shopSchema);
