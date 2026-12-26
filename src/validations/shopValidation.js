import Joi from 'joi';
import { VALID_COUNTRY_CODES, VALID_CURRENCY_CODES } from '../constants/presets.js';
import { METHOD_ICONS, METHOD_KEY_PATTERN } from '../constants/salePaymentMethods.js';
import { creditSettingsSchema } from './creditValidation.js';
import { PURCHASE_COST_ALLOCATION_METHODS } from '../constants/shopConfig.js';

// The till's buttons, sent as a complete ordered list (the manager UI edits
// the whole set at once, so a partial merge would make removal impossible).
const paymentMethodsSchema = Joi.array()
  .items(
    Joi.object({
      key: Joi.string().trim().lowercase().pattern(METHOD_KEY_PATTERN).required()
        .messages({ 'string.pattern.base': 'Payment method keys may only use lowercase letters, numbers and underscores.' }),
      label: Joi.string().trim().min(1).max(24).required(),
      icon: Joi.string().valid(...METHOD_ICONS).default('wallet'),
      enabled: Joi.boolean().default(true),
      order: Joi.number().integer().min(0).optional(),
    })
  )
  .min(1)
  .max(12)
  .custom((methods, helpers) => {
    const keys = methods.map((m) => m.key);
    if (new Set(keys).size !== keys.length) {
      return helpers.message('Each payment method must have a unique key.');
    }
    if (!methods.some((m) => m.enabled !== false)) {
      return helpers.message('Keep at least one payment method switched on — the till needs something to sell with.');
    }
    return methods;
  });

export const updateAiConsentSchema = Joi.object({
  aiEnabled: Joi.boolean().required(),
  aiConsentVersion: Joi.when('aiEnabled', {
    is: true,
    then: Joi.number().valid(1).required(),
    otherwise: Joi.forbidden(),
  }),
}).unknown(false);

export const updateShopConfigSchema = Joi.object({
  name: Joi.string().trim().min(1).optional(),
  address: Joi.string().allow('').optional(),
  county: Joi.string().trim().allow('').optional(),
  subCounty: Joi.string().trim().allow('').optional(),
  phone: Joi.string().allow('').optional(),
  email: Joi.string().email({ tlds: { allow: false } }).lowercase().trim().allow('').optional(),
  taxRate: Joi.number().min(0).optional(),
  country: Joi.string().valid(...VALID_COUNTRY_CODES).optional(),
  currency: Joi.string().valid(...VALID_CURRENCY_CODES).optional(),
  receiptThankYouNote: Joi.string().allow('').max(150).optional(),
  motto: Joi.string().allow('').max(200).optional(),
  accentColor: Joi.string().valid('#0F766E', '#2563EB', '#15803D', '#B7791F', '#7C3AED', '#BE3455').optional(),
  logoUrl: Joi.string().allow('').trim().optional(),
  shiftManagementEnabled: Joi.boolean().strict().optional(),
  showStaffCommission: Joi.boolean().strict().optional(),
  purchasingEnabled: Joi.boolean().strict().optional(),
  purchaseCostAllocationMethod: Joi.string().strict().valid(...PURCHASE_COST_ALLOCATION_METHODS).optional(),
  negativeStockAlertsEnabled: Joi.boolean().strict().optional(),
  barcodeScanningEnabled: Joi.boolean().optional(),
  quotationTemplate: Joi.string().valid('classic', 'modern', 'minimal').optional(),
  paymentMethods: paymentMethodsSchema.optional(),
  // Partial by design — the Settings screen writes one field at a time. The
  // controller merges rather than replaces, so sending { enabled: true } never
  // resets the limit or the collection period.
  creditSettings: creditSettingsSchema.optional(),
}).unknown(false);
