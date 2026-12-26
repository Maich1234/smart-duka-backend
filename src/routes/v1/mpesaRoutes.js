import { requirePaidShop } from '../../middlewares/requirePaidShop.js';
import express from 'express';
import rateLimit from 'express-rate-limit';
import { createRateLimitStore } from '../../utils/rateLimitStore.js';
import { protect, staffOrOwner, ownerOnly } from '../../middlewares/auth.js';
import validate from '../../middlewares/validate.js';
import { verifyMpesaCallbackToken } from '../../middlewares/verifyMpesaCallback.js';
import {
  initiatePayment,
  getTransactionStatus,
  handleCallback,
  handleReversalResult,
  handleReversalTimeout,
  handleB2CResult,
  handleB2CTimeout,
  verifyByReceipt,
} from '../../controllers/mpesaController.js';
import {
  getPaymentTransactions,
  getPaymentTransactionById,
} from '../../controllers/paymentTransactionController.js';
import { initiateSTKPushSchema, verifyReceiptSchema, transactionQuerySchema } from '../../validations/mpesaValidation.js';

const router = express.Router();

// Safaricom sends the callback here — must be publicly accessible (no JWT
// auth), but the route includes a shared secret (see
// verifyMpesaCallbackToken) since Daraja has no callback-signing mechanism.
router.post('/callback/:token/:transactionId', verifyMpesaCallbackToken, handleCallback);
router.post('/callback/:token', verifyMpesaCallbackToken, handleCallback);

// Transaction Reversal (refund) result + queue-timeout callbacks — same secret gate.
router.post('/reversal-result/:token/:saleId/:attemptId', verifyMpesaCallbackToken, handleReversalResult);
router.post('/reversal-result/:token', verifyMpesaCallbackToken, handleReversalResult);
router.post('/reversal-result-timeout/:token/:saleId/:attemptId', verifyMpesaCallbackToken, handleReversalTimeout);
router.post('/reversal-result-timeout/:token', verifyMpesaCallbackToken, handleReversalTimeout);

// B2C payout (e.g. agent commissions) result + queue-timeout callbacks — same secret gate.
router.post('/b2c-result/:token/:attemptId?', verifyMpesaCallbackToken, handleB2CResult);
router.post('/b2c-result-timeout/:token/:attemptId?', verifyMpesaCallbackToken, handleB2CTimeout);

const checkoutLimit = (prefix, limit, keyGenerator) => rateLimit({
  windowMs: 60_000,
  limit,
  keyGenerator,
  store: createRateLimitStore(prefix),
  standardHeaders: true,
  legacyHeaders: false,
  message: { success: false, message: 'Too many payment prompts. Please wait before sending another.' },
});

const perCashier = checkoutLimit('mpesa-prompt-cashier', 20, req => String(req.user._id));
const perShop = checkoutLimit('mpesa-prompt-shop', 60, req => String(req.user.shop._id ?? req.user.shop));
router.post('/initiate', protect, staffOrOwner, (req, res, next) => {
  if (req.user.role !== 'owner' && !req.user.permissions?.includes('record_sale')) {
    return res.status(403).json({ success: false, code: 'PERMISSION_DENIED', message: 'Recording sales permission is required to send a payment prompt.' });
  }
  next();
}, requirePaidShop, perCashier, perShop, validate(initiateSTKPushSchema), initiatePayment);

// Poll transaction status (staff can poll their own, owners can poll any)
router.get('/status/:transactionId', protect, staffOrOwner, getTransactionStatus);

// Verify a payment by the M-Pesa receipt number shown on the customer's phone
router.post('/verify-receipt', protect, staffOrOwner, validate(verifyReceiptSchema), verifyByReceipt);

// Transaction history — owner only
router.get('/transactions', protect, ownerOnly, validate(transactionQuerySchema, 'query'), getPaymentTransactions);
router.get('/transactions/:id', protect, ownerOnly, getPaymentTransactionById);

export default router;
