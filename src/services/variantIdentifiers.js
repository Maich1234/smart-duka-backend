/**
 * Preserves stored variant identifiers on partial/replacement updates.
 *
 * Product updates carry a full variants array, but older/partial clients (and
 * any payload that omits optional identifier keys) must not erase the stored
 * SKU/barcode of an existing variant. Matching is by stable variant `_id` only:
 * new variants are untouched and variants omitted from the payload are left to
 * the caller's removal semantics.
 */
export const VARIANT_IDENTIFIER_FIELDS = Object.freeze(['sku', 'barcode']);

export const preserveVariantIdentifiers = (incomingVariants, storedVariants = []) => {
  if (!Array.isArray(incomingVariants)) return incomingVariants;
  const byId = new Map();
  for (const variant of storedVariants ?? []) {
    if (variant?._id != null) byId.set(String(variant._id), variant);
  }
  return incomingVariants.map((variant) => {
    if (!variant || variant._id == null) return variant;
    const prior = byId.get(String(variant._id));
    if (!prior) return variant;
    const next = { ...variant };
    for (const field of VARIANT_IDENTIFIER_FIELDS) {
      if (next[field] === undefined && prior[field] !== undefined) {
        next[field] = prior[field];
      }
    }
    return next;
  });
};
