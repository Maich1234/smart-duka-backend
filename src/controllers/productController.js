import { lockCatalogue } from '../services/catalogueLock.js';
import { duplicateErrors, findDuplicateCandidates } from '../services/productDuplicates.js';
import mongoose from 'mongoose';
import { recordProductPriceChange } from '../services/productPriceHistoryService.js';
import Product from '../models/Product.js';
import { logAudit } from '../services/auditLogService.js';
import { getActiveShift } from '../services/shiftService.js';
import { parsePagination } from '../utils/pagination.js';
import { escapeRegex } from '../utils/escapeRegex.js';
import { sanitizeForStaff, showsCommissionTo, mergeVariantsForStaff } from '../services/productVisibility.js';
import { hasPermission, permissionDenied } from '../utils/permissionResponses.js';
import { getInventoryOverview } from '../services/stockStateService.js';
import { productTracksInventory } from '../utils/trackInventory.js';
import { preserveVariantIdentifiers } from '../services/variantIdentifiers.js';

const PRODUCT_TYPES = ['standard', 'variable', 'weighted', 'refillable', 'service', 'bundle', 'configurable'];

const isCompositeType = (productType) => productType === 'bundle' || productType === 'configurable';

const validateNewVariantCosts = (variants, { owner = false } = {}) => {
  if (!Array.isArray(variants)) return null;
  for (const variant of variants) {
    if (variant?._id) continue;
    const cost = Number(variant?.costPrice);
    const valid = Number.isFinite(cost) && (owner ? cost >= 0 : cost > 0);
    if (!valid) {
      return owner
        ? `Enter a valid cost price for new variant "${variant?.name || 'variant'}".`
        : `Add a cost price for new variant "${variant?.name || 'variant'}"; ask the shop owner to set it if you're unsure.`;
    }
  }
  return null;
};

/** Ensures every bundleItems[].product reference belongs to the same shop. */
const validateBundleItems = async (bundleItems, shop) => {
  if (!bundleItems?.length) return null;
  for (const item of bundleItems) {
    const quantity = Number(item?.quantity);
    if (!Number.isFinite(quantity) || quantity < 0.001) {
      return 'Bundle item quantities must be at least 0.001.';
    }
  }
  const ids = bundleItems.map((b) => String(b.product));
  if (new Set(ids).size !== ids.length) {
    return 'Each product can only be included once in a bundle.';
  }
  const count = await Product.countDocuments({ _id: { $in: ids }, shop });
  if (count !== new Set(ids).size) {
    return 'One or more bundle items are invalid or belong to a different shop';
  }
  return null;
};

/**
 * Ensures no enabled commission has a base price above the price it's measured
 * against. A floor above the selling price isn't a validation nicety — it means
 * the line can never clear the floor, so the owner would be configuring a
 * commission that silently always pays zero.
 *
 * Checks the product-level config and every variant override.
 */
const validateCommissions = ({ commission, sellingPrice, variants }) => {
  if (commission?.enabled && sellingPrice != null && commission.basePrice > sellingPrice) {
    return 'Commission base price cannot exceed the selling price';
  }
  for (const v of variants ?? []) {
    if (v.commission?.enabled && v.commission.basePrice > v.sellingPrice) {
      return `Commission base price for variant "${v.name}" cannot exceed its selling price`;
    }
  }
  return null;
};

/**
 * Distinct categories this shop has actually used, for the product form's
 * category picker — so a shop with "Beverages", "Snacks", "Toiletries" isn't
 * retyping them from scratch (and drifting into "beverage" / "Beverages "
 * duplicates) on every new product.
 */
export const getProductCategories = async (req, res) => {
  if (!hasPermission(req.user, 'view_products')) return permissionDenied(res);
  const categories = await Product.distinct('category', { shop: req.user.shop._id });
  res.json({
    success: true,
    data: categories.filter(Boolean).sort((a, b) => a.localeCompare(b)),
  });
};

export const getProducts = async (req, res) => {
  if (!hasPermission(req.user, 'view_products')) return permissionDenied(res);
  const { search, category, excludeTypes, includeTypes } = req.query;
  const { page, limit, skip } = parsePagination(req.query);
  const query = { shop: req.user.shop._id };

  if (search) {
    const pattern = { $regex: escapeRegex(search), $options: 'i' };
    query.$or = [
      { name: pattern },
      { description: pattern },
      { sku: pattern },
      { 'variants.sku': pattern },
      { barcode: pattern },
      { 'variants.barcode': pattern },
    ];
  }

  if (category) {
    query.category = { $regex: escapeRegex(category), $options: 'i' };
  }

  // Used by the Purchasing product picker to hide types that can't be
  // purchased directly (bundle/service — see purchaseStockService.js).
  if (excludeTypes) {
    query.productType = { $nin: String(excludeTypes).split(',').map((t) => t.trim()).filter(Boolean) };
  }
  if (includeTypes) {
    query.productType = { $in: String(includeTypes).split(',').map((t) => t.trim()).filter(Boolean) };
  }

  const [products, total] = await Promise.all([
    Product.find(query).skip(skip).limit(limit).sort({ createdAt: -1 }),
    Product.countDocuments(query),
  ]);

  const sanitizedProducts = products.map((product) => {
    const p = product.toObject();
    return req.user.role === 'staff' ? sanitizeForStaff(p, showsCommissionTo(req.user)) : p;
  });

  res.json({
    success: true,
    data: sanitizedProducts,
    pagination: {
      page,
      limit,
      total,
      pages: Math.ceil(total / limit),
    },
  });
};

const MAX_BARCODE_LENGTH = 128;
const INVALID_BARCODE_CHARS = /[\u0000-\u001f\u007f]/;

/** Exact barcode lookup for product entry: is this code already used in this shop? */
export const lookupProductByBarcode = async (req, res) => {
  const canLookup = hasPermission(req.user, 'view_products')
    || hasPermission(req.user, 'create_product')
    || hasPermission(req.user, 'edit_product');
  if (!canLookup) return permissionDenied(res);

  const barcode = typeof req.query.barcode === 'string' ? req.query.barcode.trim() : '';
  if (!barcode) {
    return res.status(400).json({ success: false, message: 'A barcode is required.' });
  }
  if (barcode.length > MAX_BARCODE_LENGTH || INVALID_BARCODE_CHARS.test(barcode)) {
    return res.status(400).json({ success: false, message: 'That barcode is not valid.' });
  }

  const filter = {
    shop: req.user.shop._id,
    $or: [{ barcode }, { 'variants.barcode': barcode }],
  };
  const excludeId = req.query.excludeId;
  if (typeof excludeId === 'string' && mongoose.Types.ObjectId.isValid(excludeId)) {
    filter._id = { $ne: excludeId };
  }

  const product = await Product.findOne(filter)
    .select('name productType barcode variants.name variants.barcode')
    .lean();
  if (!product) {
    return res.json({ success: true, data: null });
  }

  // Minimal disclosure: name/type only — never cost, commission or stock.
  const variant = product.barcode === barcode
    ? undefined
    : product.variants?.find((candidate) => candidate.barcode === barcode);
  res.json({
    success: true,
    data: {
      _id: product._id,
      name: product.name,
      productType: product.productType || 'standard',
      ...(variant ? { variantName: variant.name } : {}),
    },
  });
};

export const getProductById = async (req, res) => {
  if (!hasPermission(req.user, 'view_products')) return permissionDenied(res);
  const product = await Product.findOne({ _id: req.params.id, shop: req.user.shop._id });
  if (!product) {
    return res.status(404).json({ success: false, message: 'Product not found' });
  }

  const productObj = product.toObject();
  res.json({ success: true, data: req.user.role === 'staff' ? sanitizeForStaff(productObj, showsCommissionTo(req.user)) : productObj });
};

/** Authoritative inventory statistics using the shared stock-state definitions. */
export const getInventoryStats = async (req, res) => {
  if (!hasPermission(req.user, 'view_products')) return permissionDenied(res);
  const overview = await getInventoryOverview(req.user.shop._id);
  const data = {
    totalProducts: overview.totalProducts,
    trackedProducts: overview.trackedProducts,
    lowStockCount: overview.lowStockCount,
    lowOnlyCount: overview.lowOnlyCount,
    outOfStockCount: overview.outOfStockCount,
    negativeStockCount: overview.negativeStockCount,
  };
  // Cost-based valuation and margin are owner-only financial data, matching
  // product DTOs (sanitizeForStaff strips costPrice/commission) and the
  // ownerOnly business overview/price-health/report surfaces. Staff keep the
  // stock-state counts they legitimately need for inventory display.
  if (req.user.role === 'owner') {
    Object.assign(data, {
      stockValue: overview.stockAtCost,
      potentialSalesValue: overview.potentialSalesValue,
      potentialMargin: overview.potentialMargin,
    });
  }
  res.json({ success: true, data });
};

export const createProduct = async (req, res) => {
  if (!hasPermission(req.user, 'create_product')) {
    return permissionDenied(res);
  }

  delete req.body.confirmRemoveVariants;
  const productType = req.body.productType || 'standard';
  if (!PRODUCT_TYPES.includes(productType)) {
    return res.status(400).json({ success: false, message: 'Unsupported product type.' });
  }
  if (req.body.trackInventory === undefined) {
    req.body.trackInventory = !['service', 'bundle', 'configurable'].includes(productType);
  }
  if (isCompositeType(productType) && Array.isArray(req.body.promotions) && req.body.promotions.length > 0) {
    return res.status(400).json({ success: false, message: 'Promotions are not supported on bundle or configurable products.' });
  }
  const variantCostError = validateNewVariantCosts(req.body.variants, { owner: req.user.role === 'owner' });
  if (variantCostError) {
    return res.status(400).json({ success: false, code: 'VARIANT_COST_REQUIRED', message: variantCostError });
  }

  // Commission is what the shop pays the seller, so only the owner sets it —
  // `create_product` is permission to maintain the catalogue, not to decide
  // one's own pay. Without this a staff member could create a product with
  // basePrice 0 and a 100% share and bank its entire selling price.
  //
  // Product cost is left alone for new records; variant costs are validated
  // above so a blank/zero staff variant cost can never be persisted silently.
  if (req.user.role !== 'owner') {
    delete req.body.commission;
    // Whether the shop will lend on a product is the owner's exposure, not a
    // catalogue detail — the same reasoning as commission above. Without this
    // a staff member with create_product could mark anything credit-eligible
    // under a SELECTED_PRODUCTS policy and sell it on the shop's money.
    delete req.body.creditEligible;
    if (Array.isArray(req.body.variants)) {
      req.body.variants = req.body.variants.map(({ commission, ...rest }) => rest);
    }
  }

  const bundleError = await validateBundleItems(req.body.bundleItems, req.user.shop._id);
  if (bundleError) {
    return res.status(400).json({ success: false, message: bundleError });
  }

  const commissionError = validateCommissions(req.body);
  if (commissionError) {
    return res.status(400).json({ success: false, message: commissionError });
  }

  // The {shop, barcode} index is deliberately non-unique (Mongo partial-index
  // filters can't exclude both "missing" and "" at once), so this is the only
  // place a duplicate is ever caught — otherwise two products silently share
  // a barcode and a scan resolves to whichever one the query happens to hit.
  if (req.body.barcode?.trim()) {
    const existing = await Product.findOne({ shop: req.user.shop._id, barcode: req.body.barcode.trim() });
    if (existing) {
      return res.status(409).json({ success: false, message: `This barcode is already used by "${existing.name}".` });
    }
  }

  const session = await mongoose.startSession();
  let product;
  try {
    await session.withTransaction(async () => {
      await lockCatalogue(req.user.shop._id, session);
      const conflicts = duplicateErrors([req.body], await findDuplicateCandidates(req.body, req.user.shop._id, session));
      if (conflicts.length) throw Object.assign(new Error(conflicts[0]), { status: 409 });
      const bundleError = await validateBundleItems(req.body.bundleItems, req.user.shop._id);
      if (bundleError) throw Object.assign(new Error(bundleError), { status: 400 });
      [product] = await Product.create([{ ...req.body, shop: req.user.shop._id }], { session });
      await recordProductPriceChange({ after: product, actor: req.user, source: 'created', session });
    });
  } finally { await session.endSession(); }
  const data = product.toObject();
  res.status(201).json({ success: true, data: req.user.role === 'staff' ? sanitizeForStaff(data, showsCommissionTo(req.user)) : data });
};

export const updateProduct = async (req, res) => {
  if (!hasPermission(req.user, 'edit_product')) {
    return permissionDenied(res);
  }

  const product = await Product.findOne({ _id: req.params.id, shop: req.user.shop._id });
  if (!product) {
    return res.status(404).json({ success: false, message: 'Product not found' });
  }

  const typeChanged = req.body.productType !== undefined && req.body.productType !== product.productType;
  const effectiveType = req.body.productType ?? product.productType ?? 'standard';
  const unsetFields = [];
  const canEditStock = req.user.role === 'owner' || req.user.permissions?.includes('edit_product_stock');
  const existingVariantCount = Array.isArray(product.variants) ? product.variants.length : 0;
  const removesExistingVariants = typeChanged && effectiveType !== 'configurable' && existingVariantCount > 0;
  if (removesExistingVariants) {
    if (!canEditStock) {
      return permissionDenied(res, 'You do not have permission to remove variant stock data.');
    }
    if (req.body.confirmRemoveVariants !== true) {
      return res.status(400).json({
        success: false,
        code: 'VARIANT_REMOVAL_CONFIRMATION_REQUIRED',
        message: 'Switching this product away from variants removes its variants and variant stock history. Confirm the change to continue.',
      });
    }
  }
  delete req.body.confirmRemoveVariants;

  if (typeChanged) {
    if (effectiveType !== 'configurable') req.body.variants = [];
    if (effectiveType !== 'bundle') req.body.bundleItems = [];
    if (effectiveType !== 'variable') {
      unsetFields.push('minPrice', 'maxPrice');
      delete req.body.minPrice;
      delete req.body.maxPrice;
    }
    if (effectiveType !== 'service') {
      unsetFields.push('allowPriceOverride');
      delete req.body.allowPriceOverride;
    }
    if (isCompositeType(effectiveType)) {
      req.body.promotions = [];
      req.body.trackInventory = false;
    } else if (effectiveType === 'service') {
      if (req.body.trackInventory === undefined) req.body.trackInventory = false;
    } else if (req.body.trackInventory === undefined) {
      req.body.trackInventory = true;
    }
  }

  if (isCompositeType(effectiveType)) {
    if (Array.isArray(req.body.promotions) && req.body.promotions.length > 0) {
      return res.status(400).json({ success: false, message: 'Promotions are not supported on bundle or configurable products.' });
    }
    if (req.body.promotions === undefined) req.body.promotions = [];
    if (req.body.trackInventory === undefined) req.body.trackInventory = false;
  }
  if (req.body.minPrice !== undefined && effectiveType !== 'variable') {
    return res.status(400).json({ success: false, message: 'Minimum price only applies to variable-price products.' });
  }
  if (req.body.maxPrice !== undefined && effectiveType !== 'variable') {
    return res.status(400).json({ success: false, message: 'Maximum price only applies to variable-price products.' });
  }
  if (req.body.allowPriceOverride !== undefined && effectiveType !== 'service') {
    return res.status(400).json({ success: false, message: 'Price override only applies to service products.' });
  }
  const effectiveMinPrice = req.body.minPrice !== undefined ? req.body.minPrice : product.minPrice;
  const effectiveMaxPrice = req.body.maxPrice !== undefined ? req.body.maxPrice : product.maxPrice;
  const priceRangeTouched = req.body.minPrice !== undefined || req.body.maxPrice !== undefined;
  if (effectiveType === 'variable' && priceRangeTouched && effectiveMinPrice != null && effectiveMaxPrice != null) {
    const min = Number(effectiveMinPrice);
    const max = Number(effectiveMaxPrice);
    if (!Number.isFinite(min) || !Number.isFinite(max) || min < 0 || max < 0 || max < min) {
      return res.status(400).json({ success: false, message: 'Maximum price must be greater than or equal to minimum price.' });
    }
  }

  if (!canEditStock) {
    const changesQuantity = req.body.quantity !== undefined && req.body.quantity !== product.quantity;
    const changesVariantStock = req.body.variants?.some(variant => {
      const prior = variant._id ? product.variants.id(variant._id) : null;
      return variant.quantity !== undefined && variant.quantity !== (prior?.quantity ?? 0);
    });
    if (changesQuantity || changesVariantStock) return permissionDenied(res, 'You do not have permission to change stock quantities.');
    delete req.body.quantity;
  }
  if (req.body.variants) {
    req.body.variants = req.body.variants.map(variant => ({
      ...variant,
      quantity: variant.quantity ?? (variant._id ? product.variants.id(variant._id)?.quantity : 0) ?? 0,
    }));
    const storedVariants = typeof product.toObject === 'function'
      ? product.toObject().variants
      : product.variants;
    req.body.variants = preserveVariantIdentifiers(req.body.variants, storedVariants);
  }

  // Staff never receive `costPrice` or `commission` — productVisibility.js
  // strips both before a product leaves the server. Whatever a staff client
  // sends back for them is therefore an artefact of a blank form, not an
  // intent, and this is a partial update (findByIdAndUpdate below overwrites
  // exactly the keys present): applying it would zero the shop's cost price
  // and silently switch commission off.
  //
  // This is enforcement, not just tidying — it is what makes `edit_product`
  // safe to grant. Clients hide the fields too, but the server is the one
  // guarantee that a stale or hostile client cannot erase margin data.
  if (req.user.role !== 'owner') {
    delete req.body.costPrice;
    delete req.body.commission;
    // Owner-only, same as commission — see createProduct. Dropped rather than
    // rejected because this is a partial update from a form that may carry the
    // field unchanged; the stored value simply stands.
    delete req.body.creditEligible;
    if (effectiveType === 'configurable') {
      req.body.variants = mergeVariantsForStaff(req.body.variants, product.toObject().variants);
      if (req.body.variants === undefined) delete req.body.variants;
    } else if (!typeChanged) {
      delete req.body.variants;
    }
    const variantCostError = validateNewVariantCosts(req.body.variants, { owner: false });
    if (variantCostError) {
      return res.status(400).json({ success: false, code: 'VARIANT_COST_REQUIRED', message: variantCostError });
    }
  } else {
    const variantCostError = validateNewVariantCosts(req.body.variants, { owner: true });
    if (variantCostError) {
      return res.status(400).json({ success: false, code: 'VARIANT_COST_REQUIRED', message: variantCostError });
    }
  }

  const nextSellingPrice = req.body.sellingPrice ?? product.sellingPrice;
  if (effectiveType !== 'configurable' && !(Number(nextSellingPrice) > 0)) {
    return res.status(400).json({ success: false, message: 'Selling price must be greater than 0.' });
  }
  if (req.body.costPrice !== undefined && !['service', 'configurable', 'bundle'].includes(effectiveType) && !(Number(req.body.costPrice) > 0)) {
    return res.status(400).json({ success: false, message: 'Cost price must be greater than 0 for this product type.' });
  }
  const effectiveVariants = req.body.variants ?? product.variants;
  if (effectiveType === 'configurable' && (!Array.isArray(effectiveVariants) || effectiveVariants.length === 0)) {
    return res.status(400).json({ success: false, message: 'A configurable product needs at least one variant.' });
  }
  const effectiveBundleItems = req.body.bundleItems ?? product.bundleItems;
  if (effectiveType === 'bundle' && (!Array.isArray(effectiveBundleItems) || effectiveBundleItems.length === 0)) {
    return res.status(400).json({ success: false, message: 'A bundle needs at least one included product.' });
  }

  const bundleError = await validateBundleItems(req.body.bundleItems, req.user.shop._id);
  if (bundleError) {
    return res.status(400).json({ success: false, message: bundleError });
  }

  // Updates are partial: a request may change `commission` without resending
  // `sellingPrice` (or vice versa). Validate the merged result, or a floor
  // could be slipped above a price that simply wasn't in this payload.
  const commissionError = validateCommissions({
    commission: req.body.commission ?? product.commission,
    sellingPrice: req.body.sellingPrice ?? product.sellingPrice,
    variants: req.body.variants,
  });
  if (commissionError) {
    return res.status(400).json({ success: false, message: commissionError });
  }

  if (req.body.barcode?.trim()) {
    const existing = await Product.findOne({
      shop: req.user.shop._id,
      barcode: req.body.barcode.trim(),
      _id: { $ne: product._id },
    });
    if (existing) {
      return res.status(409).json({ success: false, message: `This barcode is already used by "${existing.name}".` });
    }
  }

  const guard = { _id: product._id, shop: req.user.shop._id, updatedAt: product.updatedAt };
  if (req.body.quantity !== undefined) guard.quantity = product.quantity;
  if (req.body.variants) {
    // Replacing an array must not put back quantities a concurrent sale used.
    guard.$expr = { $eq: [
      { $map: { input: { $ifNull: ['$variants', []] }, as: 'variant', in: { id: '$$variant._id', quantity: '$$variant.quantity' } } },
      { $literal: product.variants.map(variant => ({ id: variant._id, quantity: variant.quantity })) },
    ] };
  }
  const session = await mongoose.startSession();
  let updatedProduct;
  try {
    await session.withTransaction(async () => {
      await lockCatalogue(req.user.shop._id, session);
      const mergedCandidate = { ...product.toObject(), ...req.body };
      for (const field of unsetFields) delete mergedCandidate[field];
      const conflicts = duplicateErrors([mergedCandidate], await findDuplicateCandidates(mergedCandidate, req.user.shop._id, session, product._id));
      if (conflicts.length) throw Object.assign(new Error(conflicts[0]), { status: 409 });
      const updateDoc = {
        $set: req.body,
        ...(unsetFields.length ? { $unset: Object.fromEntries(unsetFields.map((field) => [field, 1])) } : {}),
      };
      updatedProduct = await Product.findOneAndUpdate(guard, updateDoc, { new: true, runValidators: true, session });
      if (updatedProduct) await recordProductPriceChange({ before: product, after: updatedProduct, actor: req.user, source: 'product_edit', session });
    });
  } finally { await session.endSession(); }
  if (!updatedProduct) return res.status(409).json({ success: false, code: 'PRODUCT_CHANGED', message: 'This product changed while you were editing. Refresh its details and try again.' });
  const data = updatedProduct.toObject();
  res.json({ success: true, data: req.user.role === 'staff' ? sanitizeForStaff(data, showsCommissionTo(req.user)) : data });
};

export const deleteProduct = async (req, res) => {
  if (!hasPermission(req.user, 'delete_product')) {
    return permissionDenied(res);
  }

  const product = await Product.findOne({ _id: req.params.id, shop: req.user.shop._id });
  if (!product) {
    return res.status(404).json({ success: false, message: 'Product not found' });
  }

  const Sale = await import('../models/Sale.js').then(m => m.default);
  const hasSales = await Sale.findOne({ 'items.productId': product._id, shop: req.user.shop._id });
  if (hasSales) {
    return res.status(400).json({ success: false, message: 'Cannot delete product with existing sales history' });
  }

  const session = await mongoose.startSession();
  try {
    await session.withTransaction(async () => {
      await lockCatalogue(req.user.shop._id, session);
      if (await Product.exists({ shop: req.user.shop._id, 'bundleItems.product': product._id }).session(session)) throw Object.assign(new Error('Remove this product from its bundles before deleting it.'), { status: 409 });
      await Product.deleteOne({ _id: product._id, shop: req.user.shop._id }, { session });
    });
  } finally { await session.endSession(); }
  res.json({ success: true, message: 'Product deleted successfully' });
};

export const updateStock = async (req, res) => {
  const { quantity, variantId } = req.body;
  const product = await Product.findOne({ _id: req.params.id, shop: req.user.shop._id });
  if (!product) {
    return res.status(404).json({ success: false, message: 'Product not found' });
  }

  if (!hasPermission(req.user, 'edit_product_stock')) {
    return permissionDenied(res);
  }

  const productType = product.productType || 'standard';
  if (productType === 'bundle') {
    return res.status(400).json({ success: false, message: 'Bundle products do not have their own stock. Adjust a component product instead.' });
  }
  if (productType !== 'configurable' && !productTracksInventory(product)) {
    return res.status(400).json({ success: false, message: `${product.name} does not track inventory.` });
  }
  let updated;
  let previousQuantity;
  let variantName;
  if (productType === 'configurable') {
    if (!variantId) {
      return res.status(400).json({ success: false, message: 'Choose a variant to adjust its stock.' });
    }
    const variant = product.variants.id(variantId);
    if (!variant) return res.status(404).json({ success: false, message: 'Variant not found' });
    previousQuantity = variant.quantity;
    variantName = variant.name;
    updated = await Product.findOneAndUpdate(
      { _id: product._id, shop: req.user.shop._id, 'variants._id': variant._id, 'variants.quantity': previousQuantity },
      { $set: { 'variants.$.quantity': quantity } },
      { new: true, runValidators: true },
    );
  } else {
    if (variantId) {
      return res.status(400).json({ success: false, message: 'Only configurable products have variants.' });
    }
    previousQuantity = product.quantity;
    updated = await Product.findOneAndUpdate(
      { _id: product._id, shop: req.user.shop._id, quantity: previousQuantity },
      { $set: { quantity } }, { new: true, runValidators: true },
    );
  }
  if (!updated) return res.status(409).json({ success: false, code: 'STOCK_CHANGED', message: 'Stock changed while you were saving. Refresh the product and enter your counted quantity again.' });

  // Manual stock corrections are a shrinkage signal — record who moved what,
  // and under which shift, so shift/daily reports can surface adjustments.
  const activeShift = req.user.shop?.shiftManagementEnabled
    ? await getActiveShift(req.user._id)
    : null;
  await logAudit({
    shopId: req.user.shop._id,
    userId: req.user._id,
    action: 'inventory.stock_adjusted',
    entityType: 'Product',
    entityId: product._id,
    details: {
      productName: product.name,
      ...(variantName ? { variantName, variantId: String(variantId) } : {}),
      from: previousQuantity,
      to: quantity,
      delta: quantity - previousQuantity,
      ...(activeShift ? { shiftId: String(activeShift._id) } : {}),
    },
    req,
  });

  const data = updated.toObject();
  res.json({ success: true, data: req.user.role === 'staff' ? sanitizeForStaff(data, showsCommissionTo(req.user)) : data });
};