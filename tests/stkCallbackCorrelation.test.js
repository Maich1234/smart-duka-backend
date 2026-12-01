import { afterEach, mock, test } from 'node:test';
import assert from 'node:assert/strict';
import MpesaTransaction from '../src/models/MpesaTransaction.js';
import AuditLog from '../src/models/AuditLog.js';
import Notification from '../src/models/Notification.js';
import User from '../src/models/User.js';
import { handleCallback } from '../src/controllers/mpesaController.js';

const transactionId = '0123456789abcdef01234567';
const shop = '0123456789abcdef01234568';
const request = (params = { transactionId }) => ({
  params,
  body: { Body: { stkCallback: {
    CheckoutRequestID: 'test-checkout',
    MerchantRequestID: 'test-merchant',
    ResultCode: 0,
    ResultDesc: 'Confirmed',
    CallbackMetadata: { Item: [{ Name: 'Amount', Value: 500 }, { Name: 'MpesaReceiptNumber', Value: ' testcode ' }] },
  } } },
});

function response() {
  return {
    status(code) { this.statusCode = code; return this; },
    json(body) { this.body = body; return this; },
  };
}
afterEach(() => mock.restoreAll());

test('settles a timed-out initiation without a saved provider identifier', async () => {
  const find = mock.method(MpesaTransaction, 'findOne', async () => ({ _id: transactionId, shop, status: 'timeout', amount: 500 }));
  let committed = false;
  const update = mock.method(MpesaTransaction, 'findOneAndUpdate', async () => {
    committed = true;
    return { _id: transactionId, shop, amount: 500, mpesaReceiptNumber: 'TESTCODE', status: 'success' };
  });
  mock.method(User, 'find', async () => [{ _id: 'owner-a', shop }]);
  mock.method(Notification, 'exists', async () => null);
  const notification = mock.method(Notification, 'create', async (record) => record);
  mock.method(AuditLog, 'create', async () => {});
  const res = response();
  res.json = (body) => { assert.equal(committed, true); res.body = body; };
  await handleCallback(request(), res);
  assert.deepEqual(find.mock.calls[0].arguments[0], { _id: transactionId });
  const [filter, patch] = update.mock.calls[0].arguments;
  assert.deepEqual(filter.$and[0].checkoutRequestId.$in, [null, 'test-checkout']);
  assert.equal(patch.$set.checkoutRequestId, 'test-checkout');
  assert.equal(patch.$set.mpesaReceiptNumber, 'TESTCODE');
  assert.equal(notification.mock.calls[0].arguments[0].title, 'M-Pesa payment received');
  assert.equal(notification.mock.calls[0].arguments[0].body, 'KES 500 received. Receipt TESTCODE.');
  assert.equal(notification.mock.calls[0].arguments[0].type, 'payment_received');
  assert.equal(notification.mock.calls[0].arguments[0].dedupeKey, `mpesa-payment:${transactionId}`);
  assert.equal(res.statusCode, 200);
});

test('repeated successful callbacks reuse the notification dedupe key', async () => {
  mock.method(MpesaTransaction, 'findOne', async () => ({
    _id: transactionId, shop, amount: 500, mpesaReceiptNumber: 'TESTCODE', status: 'success',
  }));
  mock.method(User, 'find', async () => [{ _id: 'owner-a', shop }]);
  mock.method(Notification, 'exists', async () => ({ _id: 'existing-notification' }));
  const notification = mock.method(Notification, 'create', async (record) => record);
  const res = response();
  await handleCallback(request(), res);
  assert.equal(notification.mock.callCount(), 0);
  assert.equal(res.statusCode, 200);
});

test('keeps legacy lookup and leaves mismatched provider identifiers unresolved', async () => {
  const find = mock.method(MpesaTransaction, 'findOne', async () => ({
    _id: transactionId, shop, amount: 500, status: 'pending', merchantRequestId: 'different-merchant',
  }));
  const update = mock.method(MpesaTransaction, 'findOneAndUpdate', async () => {});
  await handleCallback(request({}), response());
  assert.deepEqual(find.mock.calls[0].arguments[0], { checkoutRequestId: 'test-checkout' });
  assert.equal(update.mock.callCount(), 0);
});

test('a temporary database error produces a retryable response', async () => {
  mock.method(MpesaTransaction, 'findOne', async () => { throw new Error('temporary database error'); });
  const res = response();
  await handleCallback(request(), res);
  assert.equal(res.statusCode, 503);
});
