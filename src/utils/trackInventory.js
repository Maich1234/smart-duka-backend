/**
 * Canonical stock-tracking interpretation across backend services and mobile
 * offline mirrors: Product.trackInventory defaults to true in the schema, so
 * only an explicit `false` disables stock tracking. Legacy records missing the
 * field keep the default-true behaviour without requiring a data backfill.
 */
export const isTrackInventoryEnabled = (value) => value !== false;

export const productTracksInventory = (product) => isTrackInventoryEnabled(product?.trackInventory);
