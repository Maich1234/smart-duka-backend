import { presentSale } from '../services/saleVisibility.js';
import Quotation from '../models/Quotation.js';
import Customer from '../models/Customer.js';
import Product from '../models/Product.js';
import { parsePagination, paginatedResult } from '../utils/pagination.js';
import { escapeRegex } from '../utils/escapeRegex.js';
import { signQuotationToken } from '../utils/quotationToken.js';
import { createSaleTransaction, SaleRejection } from '../services/saleCreationService.js';
import { canonicalizeQuotationIntent } from '../services/paymentIntentService.js';
import { CreditRejection, canMakeCreditSale } from '../services/creditService.js';
import { CREDIT_METHOD_KEY } from '../constants/credit.js';
import { notifyOwnersNegativeStock } from './saleController.js';
import { renderQuotationPdf } from '../services/quotationPdfService.js';
import { sendEmail } from '../utils/email.js';
import { PUBLIC_WEB_URL } from '../utils/publicWebUrl.js';
import { permissionDenied } from '../utils/permissionResponses.js';
import { roundLineTotal, sumRoundedLineTotals } from '../utils/moneyRounding.js';

/**
 * Drafting and managing quotations.
 *
 * `create_quotation` gates drafting/editing/declining/deleting/emailing — it
 * has no financial effect. `convert_quotation_to_sale` (checked by a later
 * task's convert endpoint, not here) is what actually moves stock/money, so
 * it also counts as "may see the list" here even though it can't create one.
 */

const canManageQuotations = (user) =>
  user.role === 'owner' || !!user.permissions?.includes('create_quotation');

const canViewQuotations = (user) =>
  canManageQuotations(user) || !!user.permissions?.includes('convert_quotation_to_sale');

const canConvertQuotation = (user) =>
  user.role === 'owner' || !!user.permissions?.includes('convert_quotation_to_sale');

/**
 * Resolves a catalog line's unit price/name exactly the way resolveSaleLine
 * (pricingEngine.js) will resolve it at conversion time, so a quotation can
 * never be drafted in a price state that resolves differently — or fails
 * outright — once it's converted to a sale.
 *
 *  - `variable`: honours a client-sent price, bounded by minPrice/maxPrice.
 *  - `service`: honours a client-sent price only when allowPriceOverride is on.
 *  - `configurable`: requires a known variant and prices from that variant's
 *    authoritative sellingPrice (ignores any client-sent price).
 *  - `standard`, `weighted`, `refillable`, `bundle`: catalog `sellingPrice`;
 *    a client-sent price is ignored.
 */
function resolveCatalogLine(product, item) {
  const productType = product.productType || 'standard';
  const quoteError = (message) => {
    const err = new Error(message);
    err.status = 400;
    return err;
  };

  if (item.variantId && productType !== 'configurable') {
    throw quoteError(`Variant selection only applies to configurable products (${product.name})`);
  }

  if (productType === 'configurable') {
    if (!item.variantId) {
      throw quoteError(`Select a variant for ${product.name}`);
    }
    const variant = (product.variants ?? []).find((v) => String(v._id) === String(item.variantId));
    if (!variant) {
      throw quoteError(`Variant not found for ${product.name}`);
    }
    if (variant.isActive === false) {
      throw quoteError(`Variant ${variant.name} for ${product.name} is not available`);
    }
    const unitPrice = Number(variant.sellingPrice);
    if (!Number.isFinite(unitPrice) || unitPrice < 0) {
      throw quoteError(`Variant ${variant.name} for ${product.name} does not have a valid price`);
    }
    return {
      unitPrice,
      variantId: variant._id,
      variantName: variant.name,
      name: `${product.name} (${variant.name})`,
    };
  }

  if (productType === 'variable') {
    const unitPrice = item.unitPrice ?? product.sellingPrice;
    if (!(unitPrice > 0)) {
      throw quoteError(`Price for ${product.name} must be greater than 0`);
    }
    if (product.minPrice != null && unitPrice < product.minPrice) {
      throw quoteError(`Price for ${product.name} cannot be below ${product.minPrice}`);
    }
    if (product.maxPrice != null && unitPrice > product.maxPrice) {
      throw quoteError(`Price for ${product.name} cannot exceed ${product.maxPrice}`);
    }
    return { unitPrice, name: product.name };
  }

  if (productType === 'service') {
    const unitPrice = (product.allowPriceOverride && item.unitPrice != null) ? item.unitPrice : product.sellingPrice;
    if (!(unitPrice > 0)) {
      throw quoteError(`Price for ${product.name} must be greater than 0`);
    }
    return { unitPrice, name: product.name };
  }

  return { unitPrice: product.sellingPrice, name: product.name };
}

/**
 * Resolves the client's item list into priced lines + a subtotal.
 *
 * For a catalog line (has productId), the unit price comes from
 * resolveCatalogLine, never straight from the client — see its doc comment
 * for how each product type is handled. A custom line (no productId) has no
 * catalog price to fall back on, so its client-sent unitPrice is used as-is.
 * PD-05: each line is round2(quantity × unitPrice), and the document subtotal/
 * total is the sum of those rounded line totals.
 */
async function resolveQuotationItems(shop, items) {
  const productIds = [...new Set(items.filter((i) => i.productId).map((i) => String(i.productId)))];
  const products = productIds.length
    ? await Product.find({ _id: { $in: productIds }, shop }).lean()
    : [];
  const productMap = new Map(products.map((p) => [String(p._id), p]));

  const resolved = items.map((item) => {
    if (item.productId) {
      const product = productMap.get(String(item.productId));
      if (!product) {
        const err = new Error(`Product with ID ${item.productId} not found in this shop`);
        err.status = 400;
        throw err;
      }
      const resolvedLine = resolveCatalogLine(product, item);
      const { unitPrice } = resolvedLine;
      return {
        productId: product._id,
        ...(resolvedLine.variantId ? { variantId: resolvedLine.variantId, variantName: resolvedLine.variantName } : {}),
        name: resolvedLine.name,
        description: item.description || '',
        quantity: item.quantity,
        unitPrice,
        // PD-05 approved line rounding: round2(quantity × unitPrice).
        subtotal: roundLineTotal(item.quantity, unitPrice),
      };
    }
    return {
      name: item.name,
      description: item.description || '',
      quantity: item.quantity,
      unitPrice: item.unitPrice,
      subtotal: roundLineTotal(item.quantity, item.unitPrice),
    };
  });

  const subtotal = sumRoundedLineTotals(resolved.map((line) => line.subtotal));
  return { resolved, subtotal };
}

function present(quotation) {
  const obj = quotation.toObject ? quotation.toObject() : quotation;
  return { ...obj, publicToken: signQuotationToken(obj._id) };
}

/** Shapes a quotation + its shop into renderQuotationPdf's input — shared with publicController.js's getPublicQuotationPdf. */
export const toPdfData = (quotation, shop, shareToken = signQuotationToken(quotation._id)) => ({
  quoteNumber: quotation.quoteNumber,
  verifyUrl: `${PUBLIC_WEB_URL}/q/${shareToken}`,
  shopName: shop.name,
  shopPhone: shop.phone,
  shopAddress: shop.address,
  currency: shop.currency,
  customerSnapshot: quotation.customerSnapshot,
  items: quotation.items,
  subtotal: quotation.subtotal,
  taxRate: quotation.taxRate,
  taxAmount: quotation.taxAmount,
  total: quotation.total,
  notes: quotation.notes,
  validUntil: quotation.validUntil,
  createdAt: quotation.createdAt,
});

export const createQuotation = async (req, res) => {
  if (!canManageQuotations(req.user)) {
    return permissionDenied(res);
  }

  const shop = req.user.shop._id;
  const { customerId, items, notes, validUntil } = req.body;

  const customer = await Customer.findOne({ _id: customerId, shop }).lean();
  if (!customer) {
    return res.status(404).json({ success: false, message: 'Customer not found' });
  }

  let resolved;
  let subtotal;
  try {
    ({ resolved, subtotal } = await resolveQuotationItems(shop, items));
  } catch (err) {
    if (err.status) return res.status(err.status).json({ success: false, message: err.message });
    throw err;
  }

  // Quotations show a subtotal only, no tax line — consistent with the till,
  // which has never applied tax to a Sale, and with the "this is a
  // quotation, not a tax invoice" footer already on every PDF template.
  // taxRate/taxAmount stay on the model (read elsewhere, e.g. the public
  // quotation view) but are always written as 0.
  const total = subtotal;

  const quotation = await Quotation.create({
    shop,
    customer: customer._id,
    customerSnapshot: { name: customer.name, phone: customer.phone || '', email: customer.email || '' },
    items: resolved,
    subtotal,
    taxRate: 0,
    taxAmount: 0,
    total,
    notes: notes || '',
    validUntil,
    createdBy: req.user._id,
    createdByName: req.user.name,
  });

  res.status(201).json({ success: true, data: present(quotation) });
};

export const getQuotations = async (req, res) => {
  if (!canViewQuotations(req.user)) {
    return permissionDenied(res);
  }

  const shop = req.user.shop._id;
  const { status, search } = req.query;
  const { page, limit, skip } = parsePagination(req.query);

  const query = { shop };
  if (status) query.status = status;
  if (search) {
    const rx = { $regex: escapeRegex(search), $options: 'i' };
    query.$or = [{ quoteNumber: rx }, { 'customerSnapshot.name': rx }];
  }

  const result = await paginatedResult(
    { page, limit, skip },
    (s, l) => Quotation.find(query).sort({ createdAt: -1 }).skip(s).limit(l),
    () => Quotation.countDocuments(query),
  );

  res.json({ success: true, data: result.data.map(present), pagination: result.pagination });
};

export const getQuotationById = async (req, res) => {
  if (!canViewQuotations(req.user)) {
    return permissionDenied(res);
  }

  const shop = req.user.shop._id;
  const quotation = await Quotation.findOne({ _id: req.params.id, shop });
  if (!quotation) return res.status(404).json({ success: false, message: 'Quotation not found' });
  res.json({ success: true, data: present(quotation) });
};

/**
 * GET /quotations/:id/pdf — the same data getQuotationById returns, rendered
 * as a downloadable PDF instead of JSON. Gated by canViewQuotations like
 * getQuotationById, since it exposes the identical quotation.
 */
export const getQuotationPdf = async (req, res) => {
  if (!canViewQuotations(req.user)) {
    return permissionDenied(res);
  }

  const quotation = await Quotation.findOne({ _id: req.params.id, shop: req.user.shop._id });
  if (!quotation) return res.status(404).json({ success: false, message: 'Quotation not found' });

  const buffer = await renderQuotationPdf(
    toPdfData(quotation, req.user.shop),
    req.user.shop.quotationTemplate || 'classic',
  );
  res.set('Content-Type', 'application/pdf');
  res.set('Content-Disposition', `inline; filename="${quotation.quoteNumber}.pdf"`);
  res.send(buffer);
};

// customerSnapshot.name and shop.name are free text set by a customer or shop
// owner, not developer-controlled copy — escaped before landing in an HTML
// email body. Mirrors publicController.js's own escapeHtml for the same reason.
const escapeHtml = (value) =>
  String(value).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

const buildQuotationEmail = (quotation, shop, publicLink) => {
  const subject = `Quotation ${quotation.quoteNumber} from ${shop.name}`;
  const validUntil = new Date(quotation.validUntil).toLocaleDateString('en-KE', { year: 'numeric', month: 'long', day: 'numeric' });
  const total = `${shop.currency || 'KES'} ${quotation.total.toLocaleString()}`;
  const html = `
    <p>Hi ${escapeHtml(quotation.customerSnapshot.name)},</p>
    <p>${escapeHtml(shop.name)} has sent you a quotation for <strong>${total}</strong>.
    The itemized breakdown is attached as a PDF, and you can also view it online:
    <a href="${publicLink}">${publicLink}</a></p>
    <p>This quotation is valid until ${validUntil}.</p>
    <p>Thank you for considering ${escapeHtml(shop.name)}.</p>
  `;
  return { subject, html };
};

/**
 * POST /quotations/:id/send-email — emails the customer the same PDF
 * getQuotationPdf streams, plus a link to the public view. Gated by
 * canManageQuotations like every other quotation write: sending has no
 * financial effect, same reasoning as create/edit/decline/delete.
 */
export const sendQuotationEmail = async (req, res) => {
  if (!canManageQuotations(req.user)) {
    return permissionDenied(res);
  }

  const quotation = await Quotation.findOne({ _id: req.params.id, shop: req.user.shop._id });
  if (!quotation) return res.status(404).json({ success: false, message: 'Quotation not found' });
  if (!quotation.customerSnapshot.email) {
    return res.status(400).json({ success: false, message: 'This customer has no email on file. Add one before sending.' });
  }

  const shop = req.user.shop;
  const publicLink = `${PUBLIC_WEB_URL}/q/${signQuotationToken(quotation._id)}`;
  const { subject, html } = buildQuotationEmail(quotation, shop, publicLink);
  const pdfBuffer = await renderQuotationPdf(toPdfData(quotation, shop), shop.quotationTemplate || 'classic');

  // Mirrors subscriptionController.js's resendRenewalLink: a mail-server hiccup
  // is reported to the caller as a retryable failure, not a 500.
  try {
    await sendEmail(
      quotation.customerSnapshot.email,
      subject,
      html,
      null,
      undefined,
      [{ filename: `${quotation.quoteNumber}.pdf`, content: pdfBuffer }],
    );
  } catch (err) {
    console.error('[Quotations] sendQuotationEmail failed for', quotation.customerSnapshot.email, '-', err.message);
    return res.status(502).json({ success: false, message: 'Could not send the quotation right now — please try again shortly.' });
  }

  res.json({ success: true, message: `Emailed to ${quotation.customerSnapshot.email}` });
};

export const updateQuotation = async (req, res) => {
  if (!canManageQuotations(req.user)) {
    return permissionDenied(res);
  }

  const shop = req.user.shop._id;
  const { customerId, items, notes, validUntil } = req.body;

  const quotation = await Quotation.findOne({ _id: req.params.id, shop, status: 'draft' });
  if (!quotation) {
    return res.status(400).json({ success: false, message: 'Only a draft quotation can be edited.' });
  }

  const customer = await Customer.findOne({ _id: customerId, shop }).lean();
  if (!customer) return res.status(404).json({ success: false, message: 'Customer not found' });

  let resolved;
  let subtotal;
  try {
    ({ resolved, subtotal } = await resolveQuotationItems(shop, items));
  } catch (err) {
    if (err.status) return res.status(err.status).json({ success: false, message: err.message });
    throw err;
  }

  // See createQuotation's comment: quotations never carry tax.
  quotation.set({
    customer: customer._id,
    customerSnapshot: { name: customer.name, phone: customer.phone || '', email: customer.email || '' },
    items: resolved,
    subtotal,
    taxRate: 0,
    taxAmount: 0,
    total: subtotal,
    notes: notes || '',
    validUntil,
  });
  await quotation.save();

  res.json({ success: true, data: present(quotation) });
};

export const declineQuotation = async (req, res) => {
  if (!canManageQuotations(req.user)) {
    return permissionDenied(res);
  }
  const quotation = await Quotation.findOneAndUpdate(
    { _id: req.params.id, shop: req.user.shop._id, status: 'draft' },
    { $set: { status: 'declined' } },
    { new: true },
  );
  if (!quotation) {
    return res.status(400).json({ success: false, message: 'Only a draft quotation can be declined.' });
  }
  res.json({ success: true, data: present(quotation) });
};

export const deleteQuotation = async (req, res) => {
  if (!canManageQuotations(req.user)) {
    return permissionDenied(res);
  }
  const quotation = await Quotation.findOne({ _id: req.params.id, shop: req.user.shop._id });
  if (!quotation) return res.status(404).json({ success: false, message: 'Quotation not found' });
  if (quotation.status === 'converted') {
    return res.status(400).json({ success: false, message: 'A converted quotation cannot be deleted — see its linked sale instead.' });
  }
  await quotation.deleteOne();
  res.json({ success: true, message: 'Quotation deleted' });
};

/**
 * POST /quotations/:id/convert — turns a draft quotation into a real Sale via
 * the shared createSaleTransaction (see saleCreationService.js), then flips
 * the quotation to 'converted' inside that same Mongo transaction.
 *
 * convert_quotation_to_sale is deliberately never a backdoor around the
 * shop's credit policy: converting to a credit sale independently requires
 * make_credit_sale, exactly like a till credit sale would.
 */
export const convertQuotation = async (req, res) => {
  if (!canConvertQuotation(req.user)) {
    return permissionDenied(res);
  }

  const shop = req.user.shop._id;
  const { paymentMethod, mpesaTransactionId, mpesaPaymentIntentId, mpesaPaymentIntentFingerprint, mpesaReceiptNumber } = req.body;
  const idempotencyKey = req.headers['x-idempotency-key'] ?? req.headers['idempotency-key'] ?? null;

  const quotation = await Quotation.findOne({ _id: req.params.id, shop });
  if (!quotation) {
    return res.status(404).json({ success: false, message: 'Quotation not found' });
  }
  if (quotation.status !== 'draft') {
    return res.status(400).json({ success: false, message: `This quotation is already ${quotation.status} and cannot be converted.` });
  }

  // Converting to a credit sale must pass through the exact same permission
  // gate a till credit sale does — convert_quotation_to_sale alone is never
  // enough. createSaleTransaction itself also calls canMakeCreditSale
  // internally, but checking it here too gives a clean 403 with a message
  // specific to conversion rather than a generic SaleRejection.
  if (paymentMethod === CREDIT_METHOD_KEY && !canMakeCreditSale(req.user)) {
    return res.status(403).json({
      success: false,
      code: 'CREDIT_PERMISSION_DENIED',
      message: "You don't have permission to sell on credit.",
    });
  }

  const items = quotation.items.map((i) => ({
    productId: i.productId || undefined,
    ...(i.variantId ? { variantId: i.variantId } : {}),
    name: i.name,
    quantity: i.quantity,
    unitPrice: i.unitPrice,
  }));

  try {
    const { saleObj, creditResult, negativeStockAlerts, creditCustomerName } = await createSaleTransaction({
      user: req.user,
      items,
      paymentMethod,
      mpesaTransactionId,
      mpesaPaymentIntentId,
      mpesaPaymentIntentFingerprint,
      paymentIntentExpectedFingerprint: mpesaTransactionId || mpesaPaymentIntentId
        ? canonicalizeQuotationIntent({ shop, quotation }).fingerprint
        : undefined,
      expectedQuotationTotal: quotation.total,
      mpesaReceiptNumber,
      customerId: String(quotation.customer),
      idempotencyKey,
      // Runs inside the same Mongo transaction as the Sale write. The
      // status: 'draft' filter is the idempotency guard: a retried request
      // (offline queue replay, double-tap) finds the quotation already
      // 'converted' and this update matches nothing, aborting the whole
      // transaction — including the Sale that was about to be created —
      // before a second Sale can ever be committed.
      beforeCommit: async (session, sale) => {
        const updated = await Quotation.findOneAndUpdate(
          { _id: quotation._id, status: 'draft' },
          { $set: { status: 'converted', convertedSale: sale._id } },
          { session },
        );
        if (!updated) {
          throw new SaleRejection(400, 'This quotation was already converted.');
        }
      },
    });

    if (negativeStockAlerts.length > 0 && req.user.shop?.negativeStockAlertsEnabled !== false) {
      try {
        await notifyOwnersNegativeStock(shop, req.user.name, negativeStockAlerts);
      } catch (err) {
        console.error('[quotation] negative-stock notification failed:', err.message);
      }
    }

    res.status(201).json({
      success: true,
      data: { ...presentSale(saleObj, req.user), quotationId: quotation._id },
      message: creditResult
        ? `Sale recorded on ${creditCustomerName}'s account.`
        : 'Quotation converted to a sale.',
    });
  } catch (error) {
    if (error instanceof SaleRejection) {
      return res.status(error.status).json({
        success: false,
        ...(error.code ? { code: error.code } : {}),
        message: error.message,
      });
    }
    if (error instanceof CreditRejection) {
      return res.status(error.status).json({
        success: false,
        code: error.code,
        message: error.message,
        ...(error.details ? { details: error.details } : {}),
      });
    }
    throw error;
  }
};
