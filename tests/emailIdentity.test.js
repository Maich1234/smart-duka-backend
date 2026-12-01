import assert from 'node:assert/strict';
import { test } from 'node:test';
import { gmailMailbox, ownerEmailConflict } from '../src/utils/emailIdentity.js';

test('consumer Gmail dots and tags identify the same mailbox', () => {
  assert.equal(gmailMailbox('First.Last+web@GMAIL.com'), 'firstlast');
  const emailFilter = ownerEmailConflict('firstlast@gmail.com').$or[1].email;
  assert.ok(emailFilter.test('f.irst.last+shop@googlemail.com'));
  assert.ok(!emailFilter.test('firstlast2@gmail.com'));
});

test('custom domains keep their own plus and dot rules', () => {
  const email = 'first.last+store@company.example';
  assert.equal(gmailMailbox(email), null);
  assert.deepEqual(ownerEmailConflict(email), { email });
});
