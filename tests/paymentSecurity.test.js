import { test } from 'node:test';
import assert from 'node:assert/strict';
import PlatformConfig from '../src/models/PlatformConfig.js';
import B2CTransaction from '../src/models/B2CTransaction.js';
import SubscriptionPayment from '../src/models/SubscriptionPayment.js';
import { initiateB2CPayout } from '../src/controllers/internal/b2cController.js';
import { getPaymentHistory, handleMpesaCallback } from '../src/controllers/subscriptionController.js';
import { encrypt } from '../src/services/encryptionService.js';

function response() {
  return { statusCode: 200, status(code) { this.statusCode = code; return this; },
    json(body) { this.body = body; return this; } };
}

test('Daraja subscription callback rejects an incorrect amount before recording success', async (t) => {
  const candidate = { _id: 'payment', providerRef: 'ref', amount: 500 };
  t.mock.method(SubscriptionPayment, 'findOne', async () => candidate);
  const review = t.mock.method(SubscriptionPayment, 'updateOne', async () => ({ modifiedCount: 1 }));
  const settle = t.mock.method(SubscriptionPayment, 'findOneAndUpdate', async () => { throw new Error('must not settle'); });
  const req = { params: {}, body: { Body: { stkCallback: {
    CheckoutRequestID: 'ref', ResultCode: 0,
    CallbackMetadata: { Item: [{ Name: 'Amount', Value: 100 }, { Name: 'MpesaReceiptNumber', Value: 'TEST000001' }] },
  } } } };
  const res = response();
  await handleMpesaCallback(req, res);
  assert.equal(res.statusCode, 200);
  assert.equal(settle.mock.callCount(), 0);
  assert.equal(review.mock.calls[0].arguments[1].$set.mpesaConfirmationMismatch, true);
});

test('B2C reserves before dispatch and blocks repeat dispatch after provider acknowledgement is lost', async (t) => {
  const env = { ENCRYPTION_KEY: 'test-encryption', MPESA_CALLBACK_SECRET: 'test-callback', MPESA_B2C_RESULT_URL: 'https://example.test/api/v1/mpesa/b2c-result' };
  for (const [key, value] of Object.entries(env)) {
    const old = process.env[key];
    process.env[key] = value;
    t.after(() => { if (old === undefined) delete process.env[key]; else process.env[key] = old; });
  }
  const credential = encrypt('test-credential');
  t.mock.method(PlatformConfig, 'get', async () => ({ mpesa: {
    enabled: true, shortcode: '123456', consumerKey: credential, consumerSecret: credential,
    initiatorName: 'test', securityCredential: credential, environment: 'sandbox',
  } }));
  t.mock.method(B2CTransaction, 'exists', async () => null);
  let reserved = false;
  const reserve = t.mock.method(B2CTransaction, 'findOneAndUpdate', async () => {
    if (reserved) throw Object.assign(new Error('duplicate'), { code: 11000 });
    reserved = true;
  });
  const fetch = t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(reserved, true);
    if (options.method === 'GET') return Response.json({ access_token: 'test' });
    assert.match(JSON.parse(options.body).ResultURL, /b2c-result\/test-callback\/12345678-1234-1234-1234-123456789abc$/);
    throw new Error('connection lost after send');
  });
  const req = { body: { reference: '123456789abcdef012345678', phoneNumber: '0712345678',
    amount: 100, attemptId: '12345678-1234-1234-1234-123456789abc' } };
  const first = response();
  await initiateB2CPayout(req, first);
  assert.equal(first.statusCode, 502);
  assert.equal(first.body.payoutNotStarted, undefined);
  assert.equal(reserve.mock.calls[0].arguments[0]._id, req.body.reference);

  const retry = response();
  await initiateB2CPayout(req, retry);
  assert.equal(retry.statusCode, 409);
  assert.equal(fetch.mock.calls.filter(call => call.arguments[1].method === 'POST').length, 1);
});

test('owner history excludes ordinary failures at the three-day cutoff before pagination', async (t) => {
  const now = Date.parse('2026-11-26T10:00:00Z');
  t.mock.method(Date, 'now', () => now);
  const query = {
    sort() { return this; },
    limit() { return this; },
    select() { return this; },
    async lean() { return []; },
  };
  const find = t.mock.method(SubscriptionPayment, 'find', () => query);
  const before = '6b06693e2a8e8023661cf203';
  const res = { json(body) { this.body = body; return this; } };
  await getPaymentHistory({ query: { before }, user: { shop: { _id: 'shop-test' } } }, res);
  const cutoff = new Date('2026-11-23T10:00:00Z');
  assert.deepEqual(find.mock.calls[0].arguments[0], {
    shop: 'shop-test',
    _id: { $lt: before },
    $nor: [{
      status: 'failed',
      duplicateOf: null,
      'paymentReviewEvents.0': { $exists: false },
      $or: [
        { updatedAt: { $lte: cutoff } },
        { updatedAt: null, createdAt: { $lte: cutoff } },
      ],
    }],
  });
  assert.deepEqual(res.body.data, { items: [], next: null });
});
