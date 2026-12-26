import assert from 'node:assert/strict';
import test from 'node:test';
import { isConfirmedPayment } from '../src/utils/paymentAccounting.js';

test('explicitly unverified M-Pesa receipts are not treated as confirmed money', () => {
  assert.equal(isConfirmedPayment({ paymentMethod: 'mpesa', mpesaVerificationStatus: 'unverified' }), false);
  assert.equal(isConfirmedPayment({ paymentMethod: 'mpesa', mpesaVerificationStatus: 'verified' }), true);
  assert.equal(isConfirmedPayment({ paymentMethod: 'mpesa' }), false);
  assert.equal(isConfirmedPayment({ paymentMethod: 'mpesa', mpesaTransactionId: 'tx-1' }), false);
  assert.equal(isConfirmedPayment({ paymentMethod: 'cash', mpesaVerificationStatus: 'unverified' }), true);
});

test('unknown and legacy M-Pesa status remain excluded, while non-M-Pesa remains eligible', () => {
  assert.equal(isConfirmedPayment({ paymentMethod: 'mpesa' }), false);
  assert.equal(isConfirmedPayment({ paymentMethod: 'mpesa', mpesaVerificationStatus: 'unknown' }), false);
  assert.equal(isConfirmedPayment({ paymentMethod: 'cash' }), true);
});
