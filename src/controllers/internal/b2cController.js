import { randomUUID } from 'node:crypto';
import { KENYAN_PHONE_PATTERN } from '../../validations/subscriptionValidation.js';
import PlatformConfig from '../../models/PlatformConfig.js';
import B2CTransaction from '../../models/B2CTransaction.js';
import { initiateB2CPayment, normalizeKenyanPhone, withMpesaCallbackSecret } from '../../services/mpesaService.js';

/** Validates that all fields B2C needs on the platform config are present. */
function missingB2CFields(mpesa) {
  const missing = [];
  if (!mpesa?.enabled) missing.push('M-Pesa is not enabled');
  if (!mpesa?.shortcode) missing.push('Shortcode');
  if (!mpesa?.consumerKey) missing.push('Consumer Key');
  if (!mpesa?.consumerSecret) missing.push('Consumer Secret');
  if (!mpesa?.initiatorName) missing.push('Initiator Name');
  if (!mpesa?.securityCredential) missing.push('Security Credential');
  return missing;
}

function getB2CResultUrl() {
  if (process.env.MPESA_B2C_RESULT_URL) return process.env.MPESA_B2C_RESULT_URL;
  // Derive from the STK callback URL: .../mpesa/callback → .../mpesa/b2c-result
  const stkUrl = process.env.MPESA_CALLBACK_URL;
  if (stkUrl?.endsWith('/callback')) return stkUrl.replace(/\/callback$/, '/b2c-result');
  return null;
}

/**
 * POST /internal/b2c/payout — service-to-service only (dukana-admin-backend).
 * Initiates a B2C payment from the platform's own Daraja account. The final
 * outcome arrives later via Safaricom's ResultURL/QueueTimeOutURL, which push
 * it onward to dukana-admin-backend (see adminNotifyService.js) — this
 * endpoint only returns the initiation acknowledgement.
 */
export const initiateB2CPayout = async (req, res) => {
  const { reference, phoneNumber, amount, remarks, occasion, attemptId = randomUUID() } = req.body;
  const normalizedPhone = typeof phoneNumber === 'string' ? normalizeKenyanPhone(phoneNumber.trim()).replace(/^0/, '254') : '';
  const rejectBeforeDispatch = (status, message) => res.status(status).json({ success: false, payoutNotStarted: true, message });

  if (typeof reference !== 'string' || !/^[a-f\d]{24}$/i.test(reference) ||
      typeof attemptId !== 'string' || !/^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i.test(attemptId) ||
      !KENYAN_PHONE_PATTERN.test(`+${normalizedPhone}`) ||
      !Number.isFinite(amount) || amount <= 0 || !Number.isSafeInteger(Math.ceil(amount))) {
    return rejectBeforeDispatch(400, 'A valid commission reference, payout attempt, phone number and amount are required.');
  }

  // Older attempts used unrelated document IDs. Keep honoring their outcomes.
  const active = await B2CTransaction.exists({ reference, status: { $in: ['pending', 'completed'] } });
  if (active) {
    return res.status(409).json({ success: false, message: 'A payout for this reference is already in progress or completed.' });
  }

  const platform = await PlatformConfig.get();
  const missing = missingB2CFields(platform.mpesa);
  if (missing.length > 0) {
    return rejectBeforeDispatch(503, `M-Pesa B2C is not fully configured: ${missing.join(', ')}`);
  }

  const resultUrlBase = getB2CResultUrl();
  const resultUrl = withMpesaCallbackSecret(resultUrlBase);
  const queueTimeoutUrl = resultUrlBase ? withMpesaCallbackSecret(`${resultUrlBase}-timeout`) : null;
  if (!resultUrl || !queueTimeoutUrl) {
    return rejectBeforeDispatch(503, 'MPESA_B2C_RESULT_URL or MPESA_CALLBACK_SECRET is not configured on the server.');
  }

  // The commission ID is the database reservation key. MongoDB's built-in
  // unique _id index arbitrates concurrent dispatches even with autoIndex off.
  const reserved = {
    reference,
    attemptId,
    conversationId: `reserved:${reference}:${attemptId}`,
    phoneNumber: normalizedPhone,
    amount,
    status: 'pending',
    reconciledAt: null,
  };
  try {
    await B2CTransaction.findOneAndUpdate(
      { _id: reference, status: 'failed', attemptId: { $ne: attemptId } },
      {
        $set: reserved,
        $unset: { originatorConversationId: 1, resultCode: 1, resultDesc: 1, mpesaReceiptNumber: 1, transactionCompletedAt: 1 },
      },
      { upsert: true, new: true, runValidators: true },
    );
  } catch (err) {
    if (err.code !== 11000) throw err;
    return res.status(409).json({ success: false, message: 'A payout for this reference is already in progress or completed.' });
  }

  try {
    const payout = await initiateB2CPayment({
      config: platform.mpesa,
      phoneNumber: normalizedPhone,
      amount,
      remarks,
      occasion,
      resultUrl: `${resultUrl}/${attemptId}`,
      queueTimeoutUrl: `${queueTimeoutUrl}/${attemptId}`,
    });
    if (!payout.conversationId) throw new Error('Missing payout acknowledgement');
    await B2CTransaction.updateOne(
      { _id: reference, attemptId, status: 'pending' },
      { $set: { conversationId: payout.conversationId, originatorConversationId: payout.originatorConversationId } },
    );
    return res.json({
      success: true,
      data: { conversationId: payout.conversationId, originatorConversationId: payout.originatorConversationId },
    });
  } catch (err) {
    if (err.payoutNotStarted === true) {
      const result = await B2CTransaction.updateOne(
        { _id: reference, attemptId, status: 'pending', conversationId: reserved.conversationId },
        { $set: { status: 'failed', resultDesc: err.message } },
      );
      if (result.modifiedCount) return rejectBeforeDispatch(503, err.message);
    }
    // Once reserved, an error is not evidence that the payout did not happen.
    return res.status(502).json({ success: false, message: 'Payout confirmation is pending. Reconcile this attempt before retrying.' });
  }
};
