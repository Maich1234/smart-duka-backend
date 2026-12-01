import { afterEach, mock, test } from 'node:test';
import assert from 'node:assert/strict';
import MpesaTransaction from '../src/models/MpesaTransaction.js';
import { getPaymentTransactions } from '../src/controllers/paymentTransactionController.js';

const shop = '0123456789abcdef01234568';
function response() {
  return {
    statusCode: 200,
    status(code) { this.statusCode = code; return this; },
    json(body) { this.body = body; return this; },
  };
}

afterEach(() => mock.restoreAll());

test('payment search treats punctuation literally for rows and pagination', async () => {
  const chain = {
    populate() { return this; },
    sort() { return this; },
    skip() { return this; },
    limit() { return []; },
  };
  const find = mock.method(MpesaTransaction, 'find', () => chain);
  const count = mock.method(MpesaTransaction, 'countDocuments', async () => 0);
  mock.method(MpesaTransaction, 'aggregate', async () => []);
  const res = response();

  await getPaymentTransactions({ user: { shop }, query: { search: '  Receipt (A.1  ' } }, res);

  assert.equal(res.statusCode, 200);
  const filter = find.mock.calls[0].arguments[0];
  assert.equal(filter.shop, shop);
  for (const field of ['phoneNumber', 'mpesaReceiptNumber', 'accountReference']) {
    const pattern = filter.$or.find((clause) => clause[field])[field].$regex;
    assert.equal(new RegExp(pattern).test('Receipt (A.1'), true);
    assert.equal(new RegExp(pattern).test('Receipt (AX1'), false);
  }
  assert.equal(count.mock.calls[0].arguments[0], filter);
});

test('malformed or overly long payment searches never reach the database', async () => {
  const find = mock.method(MpesaTransaction, 'find', () => assert.fail('unexpected search'));
  for (const search of [['first', 'second'], 'a'.repeat(101)]) {
    const res = response();
    await getPaymentTransactions({ user: { shop }, query: { search } }, res);
    assert.equal(res.statusCode, 400);
  }
  assert.equal(find.mock.callCount(), 0);
});
