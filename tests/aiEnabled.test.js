import { test } from 'node:test';
import assert from 'node:assert/strict';
import { AI_CONSENT_VERSION, hasAiEnabled, requireAiEnabled } from '../src/middlewares/requireAiEnabled.js';

import { updateAiConsentSchema, updateShopConfigSchema } from '../src/validations/shopValidation.js';

test('hasAiEnabled is true when the shop has opted in', () => {
  assert.ok(hasAiEnabled({ aiEnabled: true, aiConsentVersion: AI_CONSENT_VERSION }));
});

test('hasAiEnabled is false when the shop has opted out', () => {
  assert.ok(!hasAiEnabled({ aiEnabled: false, aiConsentVersion: AI_CONSENT_VERSION }));
});

test('hasAiEnabled is false for a shop with no flag set, or no shop at all', () => {
  assert.ok(!hasAiEnabled({}));
  assert.ok(!hasAiEnabled(undefined));
  assert.ok(!hasAiEnabled(null));
});

test('legacy enabled flags do not authorize Gemini requests', () => {
  assert.equal(hasAiEnabled({ aiEnabled: true }), false);
  assert.equal(hasAiEnabled({ aiEnabled: true, aiConsentVersion: 0 }), false);
  let status;
  let passed = false;
  const res = { status(code) { status = code; return this; }, json() {} };
  requireAiEnabled({ user: { shop: { aiEnabled: true } } }, res, () => { passed = true; });
  assert.equal(status, 403);
  assert.equal(passed, false);
});

test('shop settings require the current disclosure version only when enabling AI', () => {
  const validates = (body) => !updateAiConsentSchema.validate(body).error;
  assert.equal(validates({ aiEnabled: true }), false);
  assert.equal(validates({ aiEnabled: true, aiConsentVersion: 0 }), false);
  assert.equal(validates({ aiEnabled: true, aiConsentVersion: AI_CONSENT_VERSION }), true);
  assert.equal(validates({ aiEnabled: false }), true);
  assert.equal(validates({ aiConsentVersion: AI_CONSENT_VERSION }), false);
  assert.equal(updateShopConfigSchema.validate({ name: 'Sample shop' }).error, undefined);
});
