import { test, mock, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import mongoose from 'mongoose';
import nodemailer from 'nodemailer';
import Quotation from '../src/models/Quotation.js';
import Customer from '../src/models/Customer.js';
import Product from '../src/models/Product.js';
import Sale from '../src/models/Sale.js';
import CreditTransaction from '../src/models/CreditTransaction.js';
import {
  createQuotation,
  getQuotations,
  getQuotationById,
  getQuotationPdf,
  toPdfData,
  sendQuotationEmail,
  updateQuotation,
  declineQuotation,
  deleteQuotation,
  convertQuotation,
} from '../src/controllers/quotationController.js';
import { createQuotationSchema } from '../src/validations/quotationValidation.js';
import quotationRouter from '../src/routes/v1/quotationRoutes.js';
import { requirePaidShop } from '../src/middlewares/requirePaidShop.js';
import idempotency from '../src/middlewares/idempotency.js';

// present() signs a JWT for every response, so any handler that reaches it
// needs a secret. Module scope, before any test — same reasoning as
// books.test.js's JWT_SECRET line.
process.env.RECEIPT_TOKEN_SECRET ||= 'test-secret';

/**
 * Quotation drafting/CRUD.
 *
 * `create_quotation` gates every write (draft/edit/decline/delete) — it has
 * no financial effect. The list and detail reads are also open to
 * `convert_quotation_to_sale` holders, who need to see what they're
 * converting even though they never drafted it themselves. Every query is
 * shop-scoped from the session, the same discipline as creditAuthorization.test.js.
 */

const SHOP_ID = '507f1f77bcf86cd799439011';
const CALLER_ID = '507f1f77bcf86cd799439012';
const CUSTOMER_ID = '507f1f77bcf86cd799439055';
const PRODUCT_ID = '507f1f77bcf86cd799439066';

function makeRes() {
  return {
    statusCode: 200,
    body: undefined,
    headers: {},
    status(code) { this.statusCode = code; return this; },
    json(body) { this.body = body; return this; },
    set(key, value) { this.headers[key] = value; return this; },
    send(body) { this.body = body; return this; },
  };
}

function makeReq({ role = 'staff', permissions = [], query = {}, body = {}, params = {}, shop = {}, headers = {} } = {}) {
  return {
    user: {
      _id: CALLER_ID,
      name: 'Amina',
      role,
      permissions,
      shop: { _id: SHOP_ID, taxRate: 0, ...shop },
    },
    query,
    body,
    params,
    headers,
  };
}

/** `Customer.findOne(...).lean()` — the only chain method the controller calls on it. */
function stubCustomerFindOne(doc, sink) {
  mock.method(Customer, 'findOne', (filter) => {
    sink?.push(filter);
    return { lean: async () => doc };
  });
}

/** `Product.find(...).lean()`. */
function stubProductFind(rows, sink) {
  mock.method(Product, 'find', (filter) => {
    sink?.push(filter);
    return { lean: async () => rows };
  });
}

/** `Quotation.findOne(...)` — called plain, with no `.lean()`, in the controller. */
function stubQuotationFindOne(doc, sink) {
  mock.method(Quotation, 'findOne', async (filter) => {
    sink?.push(filter);
    return doc;
  });
}

/** `Quotation.find(...).sort().skip().limit()` — awaited directly by paginatedResult(). */
function stubQuotationListFind(rows, sink) {
  mock.method(Quotation, 'find', (filter) => {
    sink?.push(filter);
    const chain = {
      sort() { return this; },
      skip() { return this; },
      limit() { return this; },
      then(resolve, reject) { return Promise.resolve(rows).then(resolve, reject); },
    };
    return chain;
  });
}

const stubCount = (n = 0) => mock.method(Quotation, 'countDocuments', async () => n);

/** A Quotation-document-like stub with `.set()`/`.save()`/`.deleteOne()`/a curated `.toObject()`. */
function quotationDoc(fields) {
  const doc = { ...fields };
  doc.set = (patch) => Object.assign(doc, patch);
  doc.save = async () => {};
  doc.deleteOne = async () => { doc.deleted = true; };
  doc.toObject = () => {
    const { set, save, deleteOne, toObject, ...plain } = doc;
    return plain;
  };
  return doc;
}

beforeEach(() => {
  mock.restoreAll();
});

// ── createQuotation ─────────────────────────────────────────────────────────

test('createQuotation: rejects a staff member without create_quotation, before any lookup', async () => {
  const filters = [];
  stubCustomerFindOne(null, filters);
  const res = makeRes();
  await createQuotation(makeReq({ permissions: ['record_sale'] }), res);

  assert.equal(res.statusCode, 403);
  assert.equal(filters.length, 0, 'the database must not be touched before the permission check');
});

test('createQuotation: computes subtotal/tax/total from items rather than trusting the client', async () => {
  stubCustomerFindOne({ _id: CUSTOMER_ID, name: 'Jane', phone: '0700000000', email: '' });
  stubProductFind([{ _id: PRODUCT_ID, name: 'Haircut', sellingPrice: 300 }]);
  let created;
  mock.method(Quotation, 'create', async (doc) => {
    created = doc;
    return { ...doc, _id: 'q1', quoteNumber: 'QUO-2609-00001', toObject() { return { ...doc, _id: 'q1', quoteNumber: 'QUO-2609-00001' }; } };
  });

  const req = makeReq({
    role: 'owner',
    body: {
      customerId: CUSTOMER_ID,
      items: [
        { productId: PRODUCT_ID, name: 'Haircut', quantity: 2, unitPrice: 300 },
        { name: 'Custom trim', quantity: 1, unitPrice: 150 },
      ],
      validUntil: '2026-12-01',
      total: 999999, // must be ignored
    },
  });
  const res = makeRes();
  await createQuotation(req, res);

  assert.equal(res.statusCode, 201);
  assert.equal(res.body.data.subtotal, 750);
  assert.notEqual(res.body.data.total, 999999);
  assert.equal(res.body.data.total, 750);
  assert.match(res.body.data.quoteNumber, /^QUO-\d{4}-\d{5}$/);
  assert.equal(typeof res.body.data.publicToken, 'string');
  // The catalog line's name/price come from the Product, never the client.
  assert.equal(created.items[0].name, 'Haircut');
  assert.equal(created.items[0].unitPrice, 300);
});

test('createQuotation: a customer outside this shop is not found', async () => {
  const filters = [];
  stubCustomerFindOne(null, filters);
  const res = makeRes();
  await createQuotation(makeReq({ role: 'owner', body: { customerId: CUSTOMER_ID, items: [{ name: 'X', quantity: 1, unitPrice: 1 }], validUntil: '2026-12-01' } }), res);

  assert.equal(res.statusCode, 404);
  assert.equal(String(filters[0].shop), SHOP_ID);
});

test('createQuotation: a productId outside this shop is refused with 400, not a 500', async () => {
  stubCustomerFindOne({ _id: CUSTOMER_ID, name: 'Jane' });
  stubProductFind([]); // nothing found for this shop
  const res = makeRes();
  await createQuotation(makeReq({ role: 'owner', body: { customerId: CUSTOMER_ID, items: [{ productId: PRODUCT_ID, quantity: 1 }], validUntil: '2026-12-01' } }), res);

  assert.equal(res.statusCode, 400);
  assert.match(res.body.message, /not found in this shop/);
});

// ── quotationValidation ──────────────────────────────────────────────────────

test('createQuotationSchema: an item needs a productId or a usable name, never neither', () => {
  const { error } = createQuotationSchema.validate({
    customerId: CUSTOMER_ID,
    items: [{ quantity: 1, unitPrice: 100 }],
    validUntil: '2026-12-01',
  });
  assert.ok(error);
});

test('createQuotationSchema: unitPrice is required for a custom line, optional for a catalog line', () => {
  assert.ok(createQuotationSchema.validate({
    customerId: CUSTOMER_ID, items: [{ name: 'Custom', quantity: 1 }], validUntil: '2026-12-01',
  }).error);
  assert.equal(createQuotationSchema.validate({
    customerId: CUSTOMER_ID, items: [{ productId: PRODUCT_ID, quantity: 1 }], validUntil: '2026-12-01',
  }).error, undefined);
});

test('createQuotationSchema: a client-sent total cannot smuggle through', () => {
  const { error } = createQuotationSchema.validate({
    customerId: CUSTOMER_ID,
    items: [{ productId: PRODUCT_ID, quantity: 1 }],
    validUntil: '2026-12-01',
    total: 999999,
  });
  assert.ok(error);
});

// ── getQuotations ────────────────────────────────────────────────────────────

test('getQuotations: refused without create_quotation or convert_quotation_to_sale, before any query', async () => {
  const filters = [];
  stubQuotationListFind([], filters);
  const res = makeRes();
  await getQuotations(makeReq({ permissions: ['record_sale'] }), res);

  assert.equal(res.statusCode, 403);
  assert.equal(filters.length, 0);
});

test('getQuotations: a convert_quotation_to_sale holder may list without create_quotation', async () => {
  const filters = [];
  stubQuotationListFind([], filters);
  stubCount(0);
  const res = makeRes();
  await getQuotations(makeReq({ permissions: ['convert_quotation_to_sale'] }), res);

  assert.equal(res.statusCode, 200);
  assert.equal(filters.length, 1);
});

test('getQuotations: scoped to this shop, and a status filter narrows the query', async () => {
  const filters = [];
  stubQuotationListFind([{ _id: 'q1', quoteNumber: 'QUO-2609-00001', toObject() { return this; } }], filters);
  stubCount(1);

  const res = makeRes();
  await getQuotations(makeReq({ role: 'owner', query: { status: 'draft' } }), res);

  assert.equal(res.statusCode, 200);
  assert.equal(String(filters[0].shop), SHOP_ID);
  assert.equal(filters[0].status, 'draft');
  assert.equal(res.body.pagination.total, 1);
});

test('getQuotations: a search term is escaped before it reaches a regex', async () => {
  const filters = [];
  stubQuotationListFind([], filters);
  stubCount(0);

  await getQuotations(makeReq({ role: 'owner', query: { search: 'a.*(b' } }), makeRes());

  assert.equal(filters[0].$or[0].quoteNumber.$regex, 'a\\.\\*\\(b');
});

// ── getQuotationById ─────────────────────────────────────────────────────────

test('getQuotationById: refused without create_quotation or convert_quotation_to_sale, before any lookup', async () => {
  const filters = [];
  stubQuotationFindOne(null, filters);
  const res = makeRes();
  await getQuotationById(makeReq({ permissions: [] }), res);

  assert.equal(res.statusCode, 403);
  assert.equal(filters.length, 0);
});

test('getQuotationById: another shop\'s quotation, or a nonexistent one, is simply not found', async () => {
  const filters = [];
  stubQuotationFindOne(null, filters);
  const res = makeRes();
  await getQuotationById(makeReq({ role: 'owner', params: { id: 'q1' } }), res);

  assert.equal(res.statusCode, 404);
  assert.equal(String(filters[0].shop), SHOP_ID);
});

test('getQuotationById: returns the quotation with a signed publicToken', async () => {
  stubQuotationFindOne(quotationDoc({ _id: 'q1', status: 'draft', total: 750 }));
  const res = makeRes();
  await getQuotationById(makeReq({ role: 'owner', params: { id: 'q1' } }), res);

  assert.equal(res.statusCode, 200);
  assert.equal(res.body.data.total, 750);
  assert.equal(typeof res.body.data.publicToken, 'string');
});

// ── getQuotationPdf ──────────────────────────────────────────────────────────

/** A quotation doc carrying every field renderQuotationPdf's input shape needs. */
function pdfQuotation(overrides = {}) {
  return quotationDoc({
    _id: 'q1',
    quoteNumber: 'QUO-2609-00001',
    customerSnapshot: { name: 'Jane Doe', phone: '0700000000', email: '' },
    items: [{ name: 'Haircut', description: '', quantity: 1, unitPrice: 500, subtotal: 500 }],
    subtotal: 500,
    taxRate: 0,
    taxAmount: 0,
    total: 500,
    notes: '',
    validUntil: new Date('2026-12-01'),
    createdAt: new Date('2026-09-16'),
    ...overrides,
  });
}

test('getQuotationPdf: rejected without create_quotation or convert_quotation_to_sale, before any lookup', async () => {
  const filters = [];
  stubQuotationFindOne(null, filters);
  const res = makeRes();
  await getQuotationPdf(makeReq({ permissions: [] }), res);

  assert.equal(res.statusCode, 403);
  assert.equal(filters.length, 0, 'the database must not be touched before the permission check');
});

test('getQuotationPdf: another shop\'s quotation, or a nonexistent one, is simply not found', async () => {
  const filters = [];
  stubQuotationFindOne(null, filters);
  const res = makeRes();
  await getQuotationPdf(makeReq({ role: 'owner', params: { id: 'q1' } }), res);

  assert.equal(res.statusCode, 404);
  assert.equal(String(filters[0].shop), SHOP_ID);
});

test('getQuotationPdf: streams a real PDF buffer with the correct headers', async () => {
  stubQuotationFindOne(pdfQuotation());
  const res = makeRes();
  await getQuotationPdf(makeReq({
    role: 'owner',
    params: { id: 'q1' },
    shop: { name: "Jane's Salon", phone: '0700000000', address: '5th Ave, Nairobi', currency: 'KES', quotationTemplate: 'modern' },
  }), res);

  assert.equal(res.statusCode, 200);
  assert.equal(res.headers['Content-Type'], 'application/pdf');
  assert.match(res.headers['Content-Disposition'], /QUO-2609-00001\.pdf/);
  assert.equal(Buffer.isBuffer(res.body), true);
  assert.equal(res.body.subarray(0, 5).toString(), '%PDF-');
});

test('toPdfData: includes shopAddress next to shopPhone', () => {
  const quotation = pdfQuotation();
  const data = toPdfData(quotation, { name: "Jane's Salon", phone: '0700000000', address: '5th Ave, Nairobi', currency: 'KES' });

  assert.equal(data.shopPhone, '0700000000');
  assert.equal(data.shopAddress, '5th Ave, Nairobi');
});

test('getQuotationPdf: defaults to the classic template when the shop predates quotationTemplate', async () => {
  stubQuotationFindOne(pdfQuotation());
  const res = makeRes();
  await getQuotationPdf(makeReq({
    role: 'owner',
    params: { id: 'q1' },
    shop: { name: "Jane's Salon", phone: '0700000000', currency: 'KES' }, // no quotationTemplate
  }), res);

  assert.equal(res.statusCode, 200);
  assert.equal(res.body.subarray(0, 5).toString(), '%PDF-');
});

// ── sendQuotationEmail ───────────────────────────────────────────────────────
//
// nodemailer.createTransport is mocked (not sendEmail itself): sendEmail is a
// named ESM export, and Node's module namespace objects are non-configurable,
// so mock.method can't monkey-patch it directly — the exact reason
// mpesaProvider/bankProvider are shaped as mockable objects elsewhere in this
// suite. Mocking one level down at the SMTP client lets the real sendEmail
// and the real renderQuotationPdf run, the same way convertQuotation's tests
// exercise the real createSaleTransaction instead of mocking it.

test('sendQuotationEmail: rejects a staff member without create_quotation, before any lookup', async () => {
  const filters = [];
  stubQuotationFindOne(null, filters);
  const res = makeRes();
  await sendQuotationEmail(makeReq({ permissions: [] }), res);

  assert.equal(res.statusCode, 403);
  assert.equal(filters.length, 0, 'the database must not be touched before the permission check');
});

test('sendQuotationEmail: another shop\'s quotation, or a nonexistent one, is simply not found', async () => {
  const filters = [];
  stubQuotationFindOne(null, filters);
  const res = makeRes();
  await sendQuotationEmail(makeReq({ role: 'owner', params: { id: 'q1' } }), res);

  assert.equal(res.statusCode, 404);
  assert.equal(String(filters[0].shop), SHOP_ID);
});

test('sendQuotationEmail: 400s when the customer has no email on file', async () => {
  stubQuotationFindOne(pdfQuotation({ customerSnapshot: { name: 'Jane Doe', phone: '0700000000', email: '' } }));
  const sendMail = mock.fn(async () => { throw new Error('must not be called — no email on file'); });
  mock.method(nodemailer, 'createTransport', () => ({ sendMail, close() {} }));

  const res = makeRes();
  await sendQuotationEmail(makeReq({ role: 'owner', params: { id: 'q1' } }), res);

  assert.equal(res.statusCode, 400);
  assert.equal(sendMail.mock.callCount(), 0, 'must never attempt to send when there is no address to send to');
});

test('sendQuotationEmail: sends the PDF-attached email to the customer', async () => {
  stubQuotationFindOne(pdfQuotation({ customerSnapshot: { name: 'Jane Doe', phone: '0700000000', email: 'jane@example.com' } }));
  const sendMail = mock.fn(async () => ({ messageId: '1' }));
  mock.method(nodemailer, 'createTransport', () => ({ sendMail, close() {} }));

  const res = makeRes();
  await sendQuotationEmail(makeReq({
    role: 'owner',
    params: { id: 'q1' },
    shop: { name: "Jane's Salon", phone: '0700000000', currency: 'KES', quotationTemplate: 'modern' },
  }), res);

  assert.equal(res.statusCode, 200);
  assert.equal(sendMail.mock.callCount(), 1);
  const mailOptions = sendMail.mock.calls[0].arguments[0];
  assert.equal(mailOptions.to, 'jane@example.com');
  assert.match(mailOptions.subject, /QUO-2609-00001/);
  assert.equal(mailOptions.attachments[0].filename, 'QUO-2609-00001.pdf');
  assert.ok(Buffer.isBuffer(mailOptions.attachments[0].content));
  assert.equal(mailOptions.attachments[0].content.subarray(0, 5).toString(), '%PDF-');
  assert.match(res.body.message, /jane@example\.com/);
});

test('sendQuotationEmail: escapes a free-text customer/shop name before it reaches the HTML email body', async () => {
  stubQuotationFindOne(pdfQuotation({ customerSnapshot: { name: '<script>alert(1)</script>', phone: '0700000000', email: 'jane@example.com' } }));
  const sendMail = mock.fn(async () => ({ messageId: '1' }));
  mock.method(nodemailer, 'createTransport', () => ({ sendMail, close() {} }));

  const res = makeRes();
  await sendQuotationEmail(makeReq({
    role: 'owner',
    params: { id: 'q1' },
    shop: { name: 'Jo & Sons <Salon>', phone: '0700000000', currency: 'KES' },
  }), res);

  assert.equal(res.statusCode, 200);
  const { html } = sendMail.mock.calls[0].arguments[0];
  assert.doesNotMatch(html, /<script>/);
  assert.match(html, /&lt;script&gt;/);
  assert.match(html, /Jo &amp; Sons &lt;Salon&gt;/);
});

test('sendQuotationEmail: a mail-server failure is reported as a retryable 502, not a 500', async () => {
  stubQuotationFindOne(pdfQuotation({ customerSnapshot: { name: 'Jane Doe', phone: '0700000000', email: 'jane@example.com' } }));
  mock.method(nodemailer, 'createTransport', () => ({
    sendMail: async () => { const err = new Error('mailbox rejected'); err.responseCode = 550; throw err; },
    close() {},
  }));

  const res = makeRes();
  await sendQuotationEmail(makeReq({
    role: 'owner',
    params: { id: 'q1' },
    shop: { name: "Jane's Salon", phone: '0700000000', currency: 'KES' },
  }), res);

  assert.equal(res.statusCode, 502);
  assert.equal(res.body.success, false);
});

// ── updateQuotation ──────────────────────────────────────────────────────────

test('updateQuotation: rejects a staff member without create_quotation, before any lookup', async () => {
  const filters = [];
  stubQuotationFindOne(null, filters);
  const res = makeRes();
  await updateQuotation(makeReq({ permissions: [] }), res);

  assert.equal(res.statusCode, 403);
  assert.equal(filters.length, 0);
});

test('updateQuotation: only a draft quotation may be edited', async () => {
  const filters = [];
  stubQuotationFindOne(null, filters); // findOne({..., status: 'draft'}) matched nothing
  const res = makeRes();
  await updateQuotation(makeReq({ role: 'owner', params: { id: 'q1' }, body: { customerId: CUSTOMER_ID, items: [{ name: 'X', quantity: 1, unitPrice: 1 }], validUntil: '2026-12-01' } }), res);

  assert.equal(res.statusCode, 400);
  assert.equal(String(filters[0].shop), SHOP_ID);
  assert.equal(filters[0].status, 'draft');
});

test('updateQuotation: a customer outside this shop is not found', async () => {
  stubQuotationFindOne(quotationDoc({ _id: 'q1', status: 'draft' }));
  const filters = [];
  stubCustomerFindOne(null, filters);
  const res = makeRes();
  await updateQuotation(makeReq({ role: 'owner', params: { id: 'q1' }, body: { customerId: CUSTOMER_ID, items: [{ name: 'X', quantity: 1, unitPrice: 1 }], validUntil: '2026-12-01' } }), res);

  assert.equal(res.statusCode, 404);
  assert.equal(String(filters[0].shop), SHOP_ID);
});

test('updateQuotation: recomputes subtotal/total from the new items, ignoring the shop\'s tax rate entirely', async () => {
  stubQuotationFindOne(quotationDoc({ _id: 'q1', status: 'draft' }));
  stubCustomerFindOne({ _id: CUSTOMER_ID, name: 'Jane' });
  stubProductFind([{ _id: PRODUCT_ID, name: 'Haircut', sellingPrice: 300 }]);

  const res = makeRes();
  await updateQuotation(makeReq({
    role: 'owner',
    shop: { taxRate: 10 },
    params: { id: 'q1' },
    body: {
      customerId: CUSTOMER_ID,
      items: [{ productId: PRODUCT_ID, quantity: 1 }],
      validUntil: '2026-12-01',
      total: 1, // must be ignored
    },
  }), res);

  assert.equal(res.statusCode, 200);
  assert.equal(res.body.data.subtotal, 300);
  // Quotations show a subtotal only — no tax line, even when the shop has a
  // configured taxRate — consistent with the till, which never applies tax
  // to a Sale either.
  assert.equal(res.body.data.taxAmount, 0);
  assert.equal(res.body.data.total, 300);
});

// ── declineQuotation ─────────────────────────────────────────────────────────

test('declineQuotation: rejects a staff member without create_quotation', async () => {
  const filters = [];
  mock.method(Quotation, 'findOneAndUpdate', async (filter) => { filters.push(filter); return null; });
  const res = makeRes();
  await declineQuotation(makeReq({ permissions: [] }), res);

  assert.equal(res.statusCode, 403);
  assert.equal(filters.length, 0);
});

test('declineQuotation: only a draft quotation may be declined', async () => {
  const filters = [];
  mock.method(Quotation, 'findOneAndUpdate', async (filter) => { filters.push(filter); return null; });
  const res = makeRes();
  await declineQuotation(makeReq({ role: 'owner', params: { id: 'q1' } }), res);

  assert.equal(res.statusCode, 400);
  assert.equal(String(filters[0].shop), SHOP_ID);
  assert.equal(filters[0].status, 'draft');
});

test('declineQuotation: transitions a draft to declined', async () => {
  mock.method(Quotation, 'findOneAndUpdate', async () => quotationDoc({ _id: 'q1', status: 'declined' }));
  const res = makeRes();
  await declineQuotation(makeReq({ role: 'owner', params: { id: 'q1' } }), res);

  assert.equal(res.statusCode, 200);
  assert.equal(res.body.data.status, 'declined');
});

// ── deleteQuotation ──────────────────────────────────────────────────────────

test('deleteQuotation: rejects a staff member without create_quotation, before any lookup', async () => {
  const filters = [];
  stubQuotationFindOne(null, filters);
  const res = makeRes();
  await deleteQuotation(makeReq({ permissions: [] }), res);

  assert.equal(res.statusCode, 403);
  assert.equal(filters.length, 0);
});

test('deleteQuotation: another shop\'s quotation, or a nonexistent one, is simply not found', async () => {
  const filters = [];
  stubQuotationFindOne(null, filters);
  const res = makeRes();
  await deleteQuotation(makeReq({ role: 'owner', params: { id: 'q1' } }), res);

  assert.equal(res.statusCode, 404);
  assert.equal(String(filters[0].shop), SHOP_ID);
});

test('deleteQuotation: refuses to delete a converted quotation', async () => {
  const doc = quotationDoc({ _id: 'q1', status: 'converted', convertedSale: 'sale1' });
  stubQuotationFindOne(doc);
  const res = makeRes();
  await deleteQuotation(makeReq({ role: 'owner', params: { id: 'q1' } }), res);

  assert.equal(res.statusCode, 400);
  assert.equal(doc.deleted, undefined, 'nothing may be deleted');
});

test('deleteQuotation: deletes a draft quotation', async () => {
  const doc = quotationDoc({ _id: 'q1', status: 'draft' });
  stubQuotationFindOne(doc);
  const res = makeRes();
  await deleteQuotation(makeReq({ role: 'owner', params: { id: 'q1' } }), res);

  assert.equal(res.statusCode, 200);
  assert.equal(doc.deleted, true);
});

// ── convertQuotation ─────────────────────────────────────────────────────────
//
// convertQuotation calls the real createSaleTransaction (Task 6) rather than
// a mock of it, the same way createSale.test.js exercises it end to end — so
// these tests stub mongoose.startSession / Product / Sale / Customer /
// CreditTransaction, not createSaleTransaction itself.

/** A draft quotation with one custom/service line, so createSaleTransaction's
 * product lookup never needs anything but an empty Product.find result. */
function draftQuotation(overrides = {}) {
  return {
    _id: 'q1',
    status: 'draft',
    customer: CUSTOMER_ID,
    items: [{ name: 'Haircut', quantity: 1, unitPrice: 500 }],
    ...overrides,
  };
}

/** `mongoose.startSession()` — a trivial passthrough, same as saleCreation.test.js.
 * `sink`, if given, collects each session object so a test can assert that a
 * later call (e.g. beforeCommit's Quotation.findOneAndUpdate) used the very
 * same session the transaction opened, not a separate one. */
function stubSession(sink) {
  mock.method(mongoose, 'startSession', async () => {
    const session = { withTransaction: async (fn) => fn(), endSession() {} };
    sink?.push(session);
    return session;
  });
}

/** `Product.find(...).session(session)` — the chain createSaleTransaction calls,
 * distinct from stubProductFind's `.lean()` chain used by resolveQuotationItems. */
function stubProductFindForSale(rows = []) {
  mock.method(Product, 'find', () => ({ session: async () => rows }));
}

/** `Customer.findOne(...).select(...).lean()` — createSaleTransaction attaches
 * the quotation's customer to the sale on every conversion, credit or not. */
function stubSaleCustomer(doc) {
  mock.method(Customer, 'findOne', () => ({ select: () => ({ lean: async () => doc }) }));
}

// requirePaidShop's own rejection behaviour (locked shop → 403 SUBSCRIPTION_LOCKED,
// staff grace window, lookup-failure fail-open) is exhaustively covered by
// subscriptionGating.test.js — re-testing it here would just duplicate that
// file. What's actually new is that *this route* — unlike every other
// quotation route, which is a no-financial-effect draft/CRUD operation —
// moves stock and money via the same createSaleTransaction the till uses, so
// it must be the one route in this router gated behind it, the same way
// saleRoutes.js gates POST /. Since this codebase has no supertest/HTTP layer
// to dispatch a real request through, the router's own middleware stack is
// inspected directly (Express exposes it on the Layer/Route it builds) —
// this is a wiring check, not a re-test of requirePaidShop's logic.
test('quotationRoutes: POST /:id/convert is gated by requirePaidShop, ahead of idempotency and the handler', () => {
  const convertLayer = quotationRouter.stack.find(
    (layer) => layer.route?.path === '/:id/convert' && layer.route.methods.post,
  );
  assert.ok(convertLayer, 'no POST /:id/convert route found on the quotation router');

  // Compared by function reference, not by name, so this can't be fooled by
  // an unrelated middleware that happens to share the name.
  const handles = convertLayer.route.stack.map((l) => l.handle);
  const requirePaidShopIndex = handles.indexOf(requirePaidShop);
  assert.notEqual(requirePaidShopIndex, -1, 'requirePaidShop is not mounted on the convert route');

  const idempotencyIndex = handles.indexOf(idempotency);
  const handlerIndex = handles.indexOf(convertQuotation);
  assert.ok(requirePaidShopIndex < idempotencyIndex, 'requirePaidShop must run before idempotency, same ordering as saleRoutes.js');
  assert.ok(requirePaidShopIndex < handlerIndex, 'requirePaidShop must run before the handler ever executes');
});

test('convertQuotation: rejects a staff member without convert_quotation_to_sale, before any lookup', async () => {
  const filters = [];
  stubQuotationFindOne(null, filters);
  const res = makeRes();
  await convertQuotation(makeReq({ permissions: ['create_quotation'], params: { id: 'q1' }, body: { paymentMethod: 'cash' } }), res);

  assert.equal(res.statusCode, 403);
  assert.equal(filters.length, 0, 'the database must not be touched before the permission check');
});

test('convertQuotation: a nonexistent or another shop\'s quotation is simply not found', async () => {
  const filters = [];
  stubQuotationFindOne(null, filters);
  const res = makeRes();
  await convertQuotation(makeReq({ role: 'owner', params: { id: 'q1' }, body: { paymentMethod: 'cash' } }), res);

  assert.equal(res.statusCode, 404);
  assert.equal(String(filters[0].shop), SHOP_ID);
});

test('convertQuotation: rejects converting an already-converted or declined quotation', async () => {
  stubQuotationFindOne(draftQuotation({ status: 'declined' }));
  const res = makeRes();
  await convertQuotation(makeReq({ role: 'owner', params: { id: 'q1' }, body: { paymentMethod: 'cash' } }), res);

  assert.equal(res.statusCode, 400);
  assert.match(res.body.message, /already declined/);
});

test('convertQuotation: still requires make_credit_sale to convert to a credit sale', async () => {
  stubQuotationFindOne(draftQuotation());
  mock.method(Sale, 'create', async () => { throw new Error('Sale.create must not be called before the credit-permission gate'); });
  const res = makeRes();
  await convertQuotation(makeReq({ permissions: ['convert_quotation_to_sale'], params: { id: 'q1' }, body: { paymentMethod: 'credit' } }), res);

  assert.equal(res.statusCode, 403);
  assert.equal(res.body.code, 'CREDIT_PERMISSION_DENIED');
});

test('convertQuotation: marks the quotation converted and links the new sale', async () => {
  const q = draftQuotation();
  stubQuotationFindOne(q);
  stubSession();
  stubProductFindForSale();
  stubSaleCustomer({ _id: CUSTOMER_ID, name: 'Jane' });
  let created;
  mock.method(Sale, 'create', async (docs) => {
    created = docs[0];
    return [{ ...created, _id: 'sale1', toObject: () => ({ ...created, _id: 'sale1' }) }];
  });
  let updateFilter;
  let updateDoc;
  mock.method(Quotation, 'findOneAndUpdate', async (filter, update) => {
    updateFilter = filter;
    updateDoc = update;
    return { ...q, status: 'converted', convertedSale: 'sale1' };
  });

  const res = makeRes();
  await convertQuotation(makeReq({ role: 'owner', params: { id: 'q1' }, body: { paymentMethod: 'cash' } }), res);

  assert.equal(res.statusCode, 201);
  assert.equal(created.paymentMethod, 'cash');
  assert.equal(created.totalAmount, 500);
  assert.equal(res.body.data._id, 'sale1');
  assert.equal(String(res.body.data.quotationId), 'q1');
  assert.equal(res.body.message, 'Quotation converted to a sale.');
  assert.equal(String(updateFilter._id), 'q1');
  assert.equal(updateFilter.status, 'draft');
  assert.equal(updateDoc.$set.status, 'converted');
  assert.equal(String(updateDoc.$set.convertedSale), 'sale1');
});

test('convertQuotation: a converted Sale\'s totalAmount always equals the quotation\'s own total, even when the shop has a tax rate configured', async () => {
  // Reproduces the original bug's exact setup: createQuotation used to add
  // shop.taxRate on top of the subtotal, while convertQuotation (via
  // createSaleTransaction) only ever sums plain item subtotals with no tax
  // — so a tax-inclusive quotation total never matched what conversion
  // actually charged. Drafting for real (rather than hand-building the
  // quotation doc) is what makes this catch a reintroduced tax computation:
  // a hardcoded `total` here would pass regardless of what createQuotation does.
  stubCustomerFindOne({ _id: CUSTOMER_ID, name: 'Jane' });
  let created;
  mock.method(Quotation, 'create', async (doc) => {
    created = doc;
    return { ...doc, _id: 'q1', quoteNumber: 'QUO-2609-00001', toObject() { return { ...doc, _id: 'q1' }; } };
  });
  const createRes = makeRes();
  await createQuotation(makeReq({
    role: 'owner',
    shop: { taxRate: 16 },
    body: {
      customerId: CUSTOMER_ID,
      items: [
        { name: 'Labour', quantity: 1, unitPrice: 500 },
        { name: 'Materials', quantity: 1, unitPrice: 250 },
      ],
      validUntil: '2026-12-01',
    },
  }), createRes);
  assert.equal(createRes.statusCode, 201);
  assert.equal(created.taxAmount, 0, 'sanity check: the drafted quotation must carry no tax');

  const draft = { _id: 'q1', status: 'draft', customer: CUSTOMER_ID, items: created.items, total: created.total };
  stubQuotationFindOne(draft);
  stubSession();
  stubProductFindForSale();
  stubSaleCustomer({ _id: CUSTOMER_ID, name: 'Jane' });
  let saleDoc;
  mock.method(Sale, 'create', async (docs) => {
    saleDoc = docs[0];
    return [{ ...saleDoc, _id: 'sale1', toObject: () => ({ ...saleDoc, _id: 'sale1' }) }];
  });
  mock.method(Quotation, 'findOneAndUpdate', async () => ({ ...draft, status: 'converted', convertedSale: 'sale1' }));

  const convertRes = makeRes();
  await convertQuotation(makeReq({ role: 'owner', params: { id: 'q1' }, body: { paymentMethod: 'cash' } }), convertRes);

  assert.equal(convertRes.statusCode, 201);
  assert.equal(
    saleDoc.totalAmount,
    draft.total,
    "the converted Sale's totalAmount must equal the quotation's own total — a tax-inclusive quotation total would silently mismatch here, since conversion only ever sums plain item subtotals",
  );
});

test('convertQuotation: converts to a credit sale when make_credit_sale is also granted', async () => {
  const q = draftQuotation();
  stubQuotationFindOne(q);
  stubSession();
  stubProductFindForSale();
  mock.method(Sale, 'create', async (docs) => [{ ...docs[0], _id: 'sale1', toObject: () => ({ ...docs[0], _id: 'sale1' }) }]);
  mock.method(Quotation, 'findOneAndUpdate', async () => ({ ...q, status: 'converted', convertedSale: 'sale1' }));
  mock.method(Customer, 'findOne', () => ({ select: () => ({ lean: async () => ({ _id: CUSTOMER_ID, name: 'Jane', isActive: true }) }) }));
  mock.method(Customer, 'findOneAndUpdate', async () => ({ _id: CUSTOMER_ID, name: 'Jane', credit: { outstanding: 500, limit: null } }));
  mock.method(CreditTransaction, 'create', async (docs) => [{ ...docs[0], _id: 'tx1' }]);
  mock.method(CreditTransaction, 'find', () => ({
    select() { return this; }, sort() { return this; }, session() { return this; }, lean: async () => [],
  }));
  mock.method(CreditTransaction, 'exists', () => ({ session: async () => null }));

  const req = makeReq({
    permissions: ['convert_quotation_to_sale', 'make_credit_sale'],
    shop: {
      paymentMethods: [{ key: 'cash', enabled: true }, { key: 'credit', enabled: true }],
      creditSettings: { enabled: true, defaultCreditLimit: 3000, defaultCollectionPeriodDays: 7, productPolicy: 'ALL_PRODUCTS', overduePolicy: 'BLOCK' },
    },
    params: { id: 'q1' },
    body: { paymentMethod: 'credit' },
  });
  const res = makeRes();
  await convertQuotation(req, res);

  assert.equal(res.statusCode, 201);
  assert.ok(res.body.data.credit, 'response must carry the credit summary, same as a till credit sale');
  assert.equal(res.body.message, "Sale recorded on Jane's account.");
});

test('convertQuotation: beforeCommit\'s atomic guard rejects a race the initial draft check missed, without a second Sale.create', async () => {
  // Quotation.findOne always answers 'draft' here — modelling a request that
  // read the quotation before a concurrent convert committed. The initial
  // status check alone would let this through; only the status-filtered
  // findOneAndUpdate inside beforeCommit — running on the transaction's own
  // session — stops a second Sale from being created.
  mock.method(Quotation, 'findOne', async () => draftQuotation());
  const sessions = [];
  stubSession(sessions);
  stubProductFindForSale();
  stubSaleCustomer({ _id: CUSTOMER_ID, name: 'Jane' });
  let saleCreateCalls = 0;
  mock.method(Sale, 'create', async (docs) => {
    saleCreateCalls += 1;
    return [{ ...docs[0], _id: 'sale-x', toObject: () => ({ ...docs[0], _id: 'sale-x' }) }];
  });
  let updateOptions;
  mock.method(Quotation, 'findOneAndUpdate', async (filter, update, options) => {
    updateOptions = options;
    return null; // another convert already won — the DB no longer matches status: 'draft'
  });

  const res = makeRes();
  await convertQuotation(makeReq({ role: 'owner', params: { id: 'q1' }, body: { paymentMethod: 'cash' } }), res);

  assert.equal(res.statusCode, 400);
  assert.match(res.body.message, /already converted/);
  assert.equal(saleCreateCalls, 1, 'the sale attempt happens inside the transaction, before beforeCommit aborts it');
  assert.equal(updateOptions.session, sessions[0], "beforeCommit's update must run on the transaction's own session, not a separate one");
});

test('convertQuotation: is idempotent — two sequential converts of the same quotation produce exactly one Sale', async () => {
  const q = draftQuotation({ _id: 'q2' });
  // Each call re-reads the current (mutated-in-place) status, the way a real
  // findOne would re-read the document — not a snapshot frozen at test setup.
  mock.method(Quotation, 'findOne', async () => ({ ...q }));
  stubSession();
  stubProductFindForSale();
  stubSaleCustomer({ _id: CUSTOMER_ID, name: 'Jane' });
  let saleCreateCalls = 0;
  mock.method(Sale, 'create', async (docs) => {
    saleCreateCalls += 1;
    return [{ ...docs[0], _id: `sale-${saleCreateCalls}`, toObject: () => ({ ...docs[0], _id: `sale-${saleCreateCalls}` }) }];
  });
  mock.method(Quotation, 'findOneAndUpdate', async (filter, update) => {
    if (q.status !== 'draft') return null; // the atomic guard: already converted
    q.status = 'converted';
    q.convertedSale = update.$set.convertedSale;
    return { ...q };
  });

  const makeConvertReq = () => makeReq({ role: 'owner', params: { id: 'q2' }, body: { paymentMethod: 'cash' } });
  const first = makeRes();
  await convertQuotation(makeConvertReq(), first);
  const second = makeRes();
  await convertQuotation(makeConvertReq(), second);

  assert.equal(first.statusCode, 201);
  assert.equal(second.statusCode, 400);
  assert.match(second.body.message, /already converted/);
  assert.equal(saleCreateCalls, 1, 'the duplicate request must not create a second Sale');
});

test('convertQuotation: blocks conversion when current pricing no longer matches the quotation total', async () => {
  const q = draftQuotation({
    total: 450,
    items: [{ name: 'Haircut', quantity: 1, unitPrice: 500 }],
  });
  stubQuotationFindOne(q);
  stubSession();
  stubProductFindForSale();
  stubSaleCustomer({ _id: CUSTOMER_ID, name: 'Jane' });
  let saleCreateCalls = 0;
  mock.method(Sale, 'create', async () => {
    saleCreateCalls += 1;
    throw new Error('Sale must not be created when the quotation total drifted');
  });

  const res = makeRes();
  await convertQuotation(makeReq({ role: 'owner', params: { id: 'q1' }, body: { paymentMethod: 'cash' } }), res);

  assert.equal(res.statusCode, 409);
  assert.equal(res.body.code, 'QUOTATION_TOTAL_CHANGED');
  assert.match(res.body.message, /no longer matches/i);
  assert.equal(saleCreateCalls, 0, 'no financial writes before the mismatch is rejected');
});

// ── Variant quotations ───────────────────────────────────────────────────────

const VARIANT_ID = '507f1f77bcf86cd799439067';
const VARIANT2_ID = '507f1f77bcf86cd799439068';

const configurableProduct = () => ({
  _id: PRODUCT_ID,
  name: 'Shirt',
  productType: 'configurable',
  sellingPrice: 0,
  costPrice: 0,
  variants: [
    { _id: VARIANT_ID, name: 'Large', sellingPrice: 450, costPrice: 300, quantity: 4, lowStockAlert: 2 },
    { _id: VARIANT2_ID, name: 'Small', sellingPrice: 400, costPrice: 280, quantity: 0, lowStockAlert: 2 },
  ],
});

const configurableSaleProduct = ({ price = 450 } = {}) => {
  const variants = [{
    _id: VARIANT_ID, name: 'Large', sellingPrice: price, costPrice: 300, quantity: 4, lowStockAlert: 2,
    commission: { enabled: false },
  }];
  variants.id = function findVariant(id) {
    return this.find((v) => String(v._id) === String(id)) ?? null;
  };
  return {
    _id: PRODUCT_ID,
    name: 'Shirt',
    productType: 'configurable',
    sellingPrice: 0,
    costPrice: 0,
    quantity: 0,
    trackInventory: false,
    promotions: [],
    variants,
    save: async () => {},
  };
};

const variantDraft = (overrides = {}) => draftQuotation({
  items: [{
    productId: PRODUCT_ID,
    variantId: VARIANT_ID,
    variantName: 'Large',
    name: 'Shirt (Large)',
    quantity: 1,
    unitPrice: 450,
    subtotal: 450,
  }],
  subtotal: 450,
  total: 450,
  ...overrides,
});

test('createQuotationSchema: variantId is accepted on catalog lines and forbidden on custom lines', () => {
  const catalog = createQuotationSchema.validate({
    customerId: CUSTOMER_ID,
    items: [{ productId: PRODUCT_ID, variantId: VARIANT_ID, quantity: 1 }],
    validUntil: '2026-12-01',
  });
  assert.equal(catalog.error, undefined);
  assert.equal(catalog.value.items[0].variantId, VARIANT_ID);

  const custom = createQuotationSchema.validate({
    customerId: CUSTOMER_ID,
    items: [{ name: 'Custom', variantId: VARIANT_ID, quantity: 1, unitPrice: 10 }],
    validUntil: '2026-12-01',
  });
  assert.ok(custom.error);
});

test('createQuotation: prices a configurable line from the authoritative selected variant', async () => {
  stubCustomerFindOne({ _id: CUSTOMER_ID, name: 'Jane' });
  stubProductFind([configurableProduct()]);
  let created;
  mock.method(Quotation, 'create', async (doc) => {
    created = doc;
    return { ...doc, _id: 'q1', quoteNumber: 'QUO-2609-00001', toObject() { return { ...doc, _id: 'q1', quoteNumber: 'QUO-2609-00001' }; } };
  });

  const res = makeRes();
  await createQuotation(makeReq({
    role: 'owner',
    body: {
      customerId: CUSTOMER_ID,
      items: [{ productId: PRODUCT_ID, variantId: VARIANT_ID, name: 'ignored', quantity: 2, unitPrice: 1 }],
      validUntil: '2026-12-01',
    },
  }), res);

  assert.equal(res.statusCode, 201, JSON.stringify(res.body));
  assert.equal(res.body.data.total, 900);
  assert.equal(created.items[0].name, 'Shirt (Large)');
  assert.equal(created.items[0].unitPrice, 450);
  assert.equal(created.items[0].subtotal, 900);
  assert.equal(String(created.items[0].variantId), VARIANT_ID);
  assert.equal(created.items[0].variantName, 'Large');
});

test('createQuotation: configurable line requires a known variant; variants are rejected on non-configurable products', async () => {
  stubCustomerFindOne({ _id: CUSTOMER_ID, name: 'Jane' });
  stubProductFind([configurableProduct()]);
  const missing = makeRes();
  await createQuotation(makeReq({
    role: 'owner',
    body: { customerId: CUSTOMER_ID, items: [{ productId: PRODUCT_ID, quantity: 1 }], validUntil: '2026-12-01' },
  }), missing);
  assert.equal(missing.statusCode, 400);
  assert.match(missing.body.message, /Select a variant for Shirt/i);

  const unknown = makeRes();
  await createQuotation(makeReq({
    role: 'owner',
    body: {
      customerId: CUSTOMER_ID,
      items: [{ productId: PRODUCT_ID, variantId: '507f1f77bcf86cd799439099', quantity: 1 }],
      validUntil: '2026-12-01',
    },
  }), unknown);
  assert.equal(unknown.statusCode, 400);
  assert.match(unknown.body.message, /Variant not found for Shirt/i);

  stubProductFind([{ _id: PRODUCT_ID, name: 'Haircut', productType: 'standard', sellingPrice: 300 }]);
  const wrongType = makeRes();
  await createQuotation(makeReq({
    role: 'owner',
    body: {
      customerId: CUSTOMER_ID,
      items: [{ productId: PRODUCT_ID, variantId: VARIANT_ID, quantity: 1 }],
      validUntil: '2026-12-01',
    },
  }), wrongType);
  assert.equal(wrongType.statusCode, 400);
  assert.match(wrongType.body.message, /only applies to configurable/i);
});

test('convertQuotation: configurable quote converts with the selected variant and authoritative variant price', async () => {
  const q = variantDraft();
  stubQuotationFindOne(q);
  stubSession();
  stubProductFindForSale([configurableSaleProduct({ price: 450 })]);
  stubSaleCustomer({ _id: CUSTOMER_ID, name: 'Jane' });
  let created;
  mock.method(Sale, 'create', async (docs) => {
    created = docs[0];
    return [{ ...created, _id: 'sale1', toObject: () => ({ ...created, _id: 'sale1' }) }];
  });
  mock.method(Quotation, 'findOneAndUpdate', async () => ({ ...q, status: 'converted', convertedSale: 'sale1' }));

  const res = makeRes();
  await convertQuotation(makeReq({ role: 'owner', params: { id: 'q1' }, body: { paymentMethod: 'cash' } }), res);

  assert.equal(res.statusCode, 201, JSON.stringify(res.body));
  assert.equal(created.totalAmount, 450);
  assert.equal(created.items[0].productType, 'configurable');
  assert.equal(String(created.items[0].variantId), VARIANT_ID);
  assert.equal(created.items[0].variantName, 'Large');
  assert.equal(created.items[0].unitPrice, 450);
});

test('PD-05: fractional weighted multi-line quotation rounds per line and converts/charges the same 0.76 total', async () => {
  const weightedProduct = {
    _id: PRODUCT_ID,
    name: 'Sugar',
    productType: 'weighted',
    unitOfMeasure: 'kg',
    sellingPrice: 1.15,
    costPrice: 0.5,
    quantity: 10,
    trackInventory: true,
    promotions: [],
    save: async () => {},
  };
  stubCustomerFindOne({ _id: CUSTOMER_ID, name: 'Jane' });
  stubProductFind([weightedProduct]);
  let created;
  mock.method(Quotation, 'create', async (doc) => {
    created = doc;
    return { ...doc, _id: 'q1', quoteNumber: 'QUO-2609-00001', toObject() { return { ...doc, _id: 'q1', quoteNumber: 'QUO-2609-00001' }; } };
  });
  const createRes = makeRes();
  await createQuotation(makeReq({
    role: 'owner',
    body: {
      customerId: CUSTOMER_ID,
      items: [
        { productId: PRODUCT_ID, quantity: 0.333 },
        { productId: PRODUCT_ID, quantity: 0.333 },
      ],
      validUntil: '2026-12-01',
    },
  }), createRes);
  assert.equal(createRes.statusCode, 201, JSON.stringify(createRes.body));
  assert.deepEqual(created.items.map((item) => item.subtotal), [0.38, 0.38]);
  assert.equal(created.subtotal, 0.76);
  assert.equal(created.total, 0.76);
  assert.equal(created.taxAmount, 0);

  const draft = {
    _id: 'q1', status: 'draft', customer: CUSTOMER_ID,
    items: created.items, subtotal: 0.76, taxRate: 0, taxAmount: 0, total: 0.76,
  };
  stubQuotationFindOne(draft);
  stubSession();
  mock.restoreAll();
  // Re-stub after restoreAll for the conversion path.
  stubQuotationFindOne(draft);
  stubSession();
  stubProductFindForSale([{ ...weightedProduct }]);
  stubSaleCustomer({ _id: CUSTOMER_ID, name: 'Jane' });
  let saleDoc;
  mock.method(Sale, 'create', async (docs) => {
    saleDoc = docs[0];
    return [{ ...saleDoc, _id: 'sale1', toObject: () => ({ ...saleDoc, _id: 'sale1' }) }];
  });
  mock.method(Quotation, 'findOneAndUpdate', async () => ({ ...draft, status: 'converted', convertedSale: 'sale1' }));

  const convertRes = makeRes();
  await convertQuotation(makeReq({ role: 'owner', params: { id: 'q1' }, body: { paymentMethod: 'cash' } }), convertRes);
  assert.equal(convertRes.statusCode, 201, JSON.stringify(convertRes.body));
  assert.deepEqual(saleDoc.items.map((item) => item.subtotal), [0.38, 0.38]);
  assert.equal(saleDoc.totalAmount, 0.76);
});

test('convertQuotation: changed variant price is blocked by QUOTATION_TOTAL_CHANGED; deleted variant fails safely', async () => {
  const q = variantDraft();
  stubQuotationFindOne(q);
  stubSession();
  stubProductFindForSale([configurableSaleProduct({ price: 500 })]);
  stubSaleCustomer({ _id: CUSTOMER_ID, name: 'Jane' });
  let saleCreateCalls = 0;
  mock.method(Sale, 'create', async () => {
    saleCreateCalls += 1;
    throw new Error('Sale must not be created on variant price drift');
  });
  const changedRes = makeRes();
  await convertQuotation(makeReq({ role: 'owner', params: { id: 'q1' }, body: { paymentMethod: 'cash' } }), changedRes);
  assert.equal(changedRes.statusCode, 409);
  assert.equal(changedRes.body.code, 'QUOTATION_TOTAL_CHANGED');
  assert.equal(saleCreateCalls, 0);

  mock.restoreAll();
  stubQuotationFindOne(q);
  stubSession();
  const removedProduct = configurableSaleProduct();
  removedProduct.variants = [];
  removedProduct.variants.id = () => null;
  stubProductFindForSale([removedProduct]);
  stubSaleCustomer({ _id: CUSTOMER_ID, name: 'Jane' });
  mock.method(Sale, 'create', async () => { saleCreateCalls += 1; });
  const removedRes = makeRes();
  await convertQuotation(makeReq({ role: 'owner', params: { id: 'q1' }, body: { paymentMethod: 'cash' } }), removedRes);
  assert.equal(removedRes.statusCode, 400);
  assert.match(removedRes.body.message, /Variant not found for Shirt/i);
  assert.equal(saleCreateCalls, 0);
});
