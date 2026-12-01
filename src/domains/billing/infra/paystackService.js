import { createHmac, timingSafeEqual } from 'node:crypto';
import PlatformConfig from '../../../models/PlatformConfig.js';
import { decrypt } from '../../../services/encryptionService.js';

export async function getConfig() {
  const { paystack } = await PlatformConfig.get();
  if (!paystack?.secretKey) throw new Error('Platform Paystack credentials are missing.');
  return { secretKey: decrypt(paystack.secretKey), enabled: paystack.enabled };
}

export async function paystackRequest(path, secretKey, payload) {
  const response = await fetch('https://api.paystack.co' + path, {
    method: payload ? 'POST' : 'GET',
    headers: { Authorization: 'Bearer ' + secretKey, 'Content-Type': 'application/json' },
    signal: AbortSignal.timeout(15000),
    ...(payload && { body: JSON.stringify(payload) }),
  });
  const body = await response.json().catch(() => null);
  if (!response.ok || body?.status !== true || !body.data) {
    throw Object.assign(new Error('Paystack request failed (HTTP ' + response.status + ').'), {
      stkNotSent: !!payload && [400, 401, 403, 422].includes(response.status) && body?.status === false && !body.data?.reference,
    });
  }
  return body.data;
}

export function verifyWebhookSignature(rawBody, signature, secretKey) {
  if (!rawBody || typeof signature !== 'string' || !/^[a-f0-9]{128}$/i.test(signature)) return false;
  return timingSafeEqual(createHmac('sha512', secretKey).update(rawBody).digest(), Buffer.from(signature, 'hex'));
}
