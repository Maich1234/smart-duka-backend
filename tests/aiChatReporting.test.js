import { afterEach, mock, test } from 'node:test';
import assert from 'node:assert/strict';
import Conversation from '../src/models/Conversation.js';
import Message from '../src/models/Message.js';
import { reportChatMessage } from '../src/controllers/aiChatController.js';

const id = '0123456789abcdef01234567';
const messageId = '0123456789abcdef01234568';
const req = { params: { id, messageId }, user: { _id: 'owner', shop: { _id: 'shop' } } };

function response() {
  return {
    statusCode: 200,
    status(code) { this.statusCode = code; return this; },
    json(value) { this.body = value; return this; },
  };
}

afterEach(() => mock.restoreAll());

test('reporting a model answer records the first report and accepts a retry', async () => {
  const thread = mock.method(Conversation, 'exists', async () => ({ _id: id }));
  let report;
  const update = mock.method(Message, 'updateOne', async (_, { $set }) => {
    if (report) return { modifiedCount: 0 };
    report = $set;
    return { modifiedCount: 1 };
  });
  mock.method(Message, 'exists', async () => ({ _id: messageId }));
  const first = response();
  const retry = response();
  await reportChatMessage(req, first);
  await reportChatMessage(req, retry);

  assert.deepEqual(thread.mock.calls[0].arguments[0], { _id: id, shop: 'shop', owner: 'owner' });
  assert.deepEqual(update.mock.calls[0].arguments[0], {
    _id: messageId, conversation: id, shop: 'shop', kind: 'model_answer', reportedAt: { $exists: false },
  });
  assert.equal(report.reportReason, 'offensive_or_unsafe');
  assert.deepEqual(first.body, { success: true });
  assert.deepEqual(retry.body, { success: true });
});

test('reporting a message outside an owned conversation never writes a report', async () => {
  mock.method(Conversation, 'exists', async () => null);
  const update = mock.method(Message, 'updateOne', async () => ({ modifiedCount: 1 }));
  const res = response();
  await reportChatMessage(req, res);
  assert.equal(res.statusCode, 404);
  assert.equal(update.mock.callCount(), 0);
});
