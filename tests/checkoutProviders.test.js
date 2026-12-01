import { test } from 'node:test';
import assert from 'node:assert/strict';
import { initiatePaymentSchema } from '../src/validations/subscriptionValidation.js';
import { getSubscriptionCallbackUrl } from '../src/domains/billing/domain/urls.js';
import mpesaProvider from '../src/domains/billing/infra/payments/mpesaProvider.js';
import { encrypt } from '../src/services/encryptionService.js';
import { sendSMS } from '../src/services/bongaSmsService.js';

test('Bonga submits the OTP with the configured sender and rejects API failures', async (t) => {
  const previousToken = process.env.BONGA_API_TOKEN;
  const previousSender = process.env.BONGA_SENDER_ID;
  process.env.BONGA_API_TOKEN = 'test-token';
  process.env.BONGA_SENDER_ID = 'test-sender';
  t.after(() => {
    if (previousToken === undefined) delete process.env.BONGA_API_TOKEN;
    else process.env.BONGA_API_TOKEN = previousToken;
    if (previousSender === undefined) delete process.env.BONGA_SENDER_ID;
    else process.env.BONGA_SENDER_ID = previousSender;
  });

  const fetch = t.mock.method(globalThis, 'fetch', async () =>
    Response.json({ success: true, data: { uuid: 'message-id', status: 'queued' } }));
  assert.deepEqual(await sendSMS('0712 345 678', 'Test OTP'), { messageId: 'message-id' });

  const [url, options] = fetch.mock.calls[0].arguments;
  assert.equal(url, 'https://api.bonga.pro/api/v1/messages');
  assert.equal(options.headers.Authorization, 'Bearer test-token');
  assert.deepEqual(JSON.parse(options.body), {
    sender_id: 'test-sender', phone: '+254712345678', message: 'Test OTP',
  });

  fetch.mock.mockImplementation(async () => Response.json({ success: false }, { status: 400 }));
  await assert.rejects(sendSMS('0712345678', 'Test OTP'), /HTTP 400/);
});

test('subscription checkout accepts Daraja, card and Airtel Money', () => {
  const input = { billingCycle: 'monthly', phoneNumber: '+254712345678' };
  assert.equal(initiatePaymentSchema.validate(input).value.provider, 'mpesa');
  assert.equal(initiatePaymentSchema.validate({ ...input, provider: 'mpesa' }).error, undefined);
  assert.ok(initiatePaymentSchema.validate({ ...input, provider: 'bank' }).error);
  assert.equal(initiatePaymentSchema.validate({ ...input, provider: 'card' }).error, undefined);
  assert.equal(initiatePaymentSchema.validate({ ...input, provider: 'airtel' }).error, undefined);
});

test('subscription callback URL must use HTTPS and a recognised callback path', (t) => {
  t.mock.method(process, 'emitWarning', () => {});
  const key = 'SUBSCRIPTION_MPESA_CALLBACK_URL';
  const previous = process.env[key];
  t.after(() => {
    if (previous === undefined) delete process.env[key];
    else process.env[key] = previous;
  });
  process.env[key] = 'https://example.test/api/v1/mpesa/callback';
  assert.equal(getSubscriptionCallbackUrl(), 'https://example.test/api/v1/subscriptions/mpesa/callback');
  process.env[key] = 'https://example.test/api/v1/subscriptions/mpesa/wrong';
  assert.equal(getSubscriptionCallbackUrl(), null);
  process.env[key] = 'http://example.test/api/v1/subscriptions/mpesa/callback';
  assert.equal(getSubscriptionCallbackUrl(), null);
});

test('production subscription STK uses the live endpoints and Daraja-sized description', async (t) => {
  const key = 'ENCRYPTION_KEY';
  const previous = process.env[key];
  process.env[key] = 'synthetic-regression-test-key';
  t.after(() => {
    if (previous === undefined) delete process.env[key];
    else process.env[key] = previous;
  });

  const config = {
    environment: 'production',
    shortcode: '123456',
    consumerKey: encrypt('test-key'),
    consumerSecret: encrypt('test-secret'),
    passkey: encrypt('test-passkey'),
  };
  const input = {
    config, phoneNumber: '+254712345678', amount: 500,
    callbackUrl: 'https://example.test/api/v1/subscriptions/mpesa/callback/test',
  };

  let oauth = Response.json({ access_token: 'test-token' });
  let result = Response.json({ ResponseCode: 0, CheckoutRequestID: 'checkout', MerchantRequestID: 'merchant' });
  const fetch = t.mock.method(globalThis, 'fetch', async (url) =>
    url.includes('/oauth/') ? oauth.clone() : result.clone());

  assert.equal((await mpesaProvider.charge(input)).providerRef, 'checkout');
  const [[oauthUrl], [stkUrl, options]] = fetch.mock.calls.map(call => call.arguments);
  assert.equal(oauthUrl, 'https://api.safaricom.co.ke/oauth/v1/generate?grant_type=client_credentials');
  assert.equal(stkUrl, 'https://api.safaricom.co.ke/mpesa/stkpush/v1/processrequest');
  const body = JSON.parse(options.body);
  assert.equal(body.TransactionDesc, 'Subscription');
  assert.equal(body.AccountReference, 'DUQANA');
  assert.equal(body.CallBackURL, input.callbackUrl);
  assert.equal(Buffer.from(body.Password, 'base64').toString(), '123456test-passkey' + body.Timestamp);

  result = Response.json({ errorCode: '400.test', errorMessage: 'Test rejection' }, { status: 400 });
  await assert.rejects(mpesaProvider.charge(input), { stkNotSent: true });
  result = new Response('Bad Gateway', { status: 502 });
  await assert.rejects(mpesaProvider.charge(input), { stkNotSent: false });

  const callsBefore = fetch.mock.callCount();
  oauth = new Response(null, { status: 401 });
  await assert.rejects(mpesaProvider.charge(input), { stkNotSent: true });
  assert.equal(fetch.mock.callCount(), callsBefore + 1);
});

import { cardProvider, airtelProvider } from '../src/domains/billing/infra/payments/paystackProviders.js';
import { verifyWebhookSignature } from '../src/domains/billing/infra/paystackService.js';
import { createHmac } from 'node:crypto';

test('card checkout is card-only and Airtel uses the direct Airtel Kenya channel', async (t) => {
  const config = { secretKey: 'fixture-secret' };
  const input = { amount: 290, currency: 'KES', email: 'owner@example.test', phoneNumber: '+254712345678', reference: 'DKN-test', config };
  const mockFetch = t.mock.method(globalThis, 'fetch', async (url) => Response.json({
    status: true,
    data: url.endsWith('/charge')
      ? { reference: input.reference, status: 'pay_offline' }
      : { reference: input.reference, authorization_url: 'https://checkout.paystack.com/fixture' },
  }));
  assert.equal((await cardProvider.charge(input)).checkoutUrl, 'https://checkout.paystack.com/fixture');
  assert.equal((await airtelProvider.charge(input)).providerRef, input.reference);
  const [[cardUrl, cardOptions], [airtelUrl, airtelOptions]] = mockFetch.mock.calls.map(call => call.arguments);
  assert.equal(cardUrl, 'https://api.paystack.co/transaction/initialize');
  assert.deepEqual(JSON.parse(cardOptions.body).channels, ['card']);
  assert.equal(JSON.parse(cardOptions.body).amount, 29000);
  assert.equal(airtelUrl, 'https://api.paystack.co/charge');
  assert.deepEqual(JSON.parse(airtelOptions.body).mobile_money, { phone: '+254712345678', provider: 'atl' });
});

test('the Paystack webhook checks the original body before reconciliation', () => {
  const payload = Buffer.from('{"event":"charge.success"}');
  const key = 'fixture-key';
  const signature = createHmac('sha512', key).update(payload).digest('hex');
  assert.ok(verifyWebhookSignature(payload, signature, key));
  assert.equal(verifyWebhookSignature(Buffer.from('{}'), signature, key), false);
  assert.equal(verifyWebhookSignature(payload, 'bad signature', key), false);
});
