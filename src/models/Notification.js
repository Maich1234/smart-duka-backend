import mongoose from 'mongoose';

// One persisted record per recipient per push — written by utils/push.js
// regardless of whether the Firebase send itself succeeds, so the in-app
// inbox has content even when a device never had push permission granted.
const notificationSchema = new mongoose.Schema({
  user: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
  shop: { type: mongoose.Schema.Types.ObjectId, ref: 'Shop', required: true },
  title: { type: String, required: true, trim: true },
  body: { type: String, required: true, trim: true },
  data: { type: Map, of: String, default: undefined },
  // Mirrors data.type at write time (e.g. 'depletion_alert', 'shift_closed',
  // 'campaign') — kept as its own field so listing/filtering doesn't need to
  // reach into the Map.
  type: { type: String, default: 'general' },
  category: { type: String, default: 'system' },
  // False for push-only notifications (owner disabled the in-app channel for
  // that event). Hidden rows never appear in inbox lists/unread counts.
  inAppVisible: { type: Boolean, default: true },
  // Delivery outcome is tracked independently from persistence: an inbox row
  // exists regardless of whether push succeeded, was skipped or had no tokens.
  deliveryStatus: {
    type: String,
    enum: ['pending', 'sent', 'failed', 'skipped', 'no_tokens', 'not_configured'],
    default: 'pending',
  },
  deliveryError: { type: String, default: null, maxlength: 240 },
  deliveryAttempts: { type: Number, default: 0 },
  deliveryUpdatedAt: { type: Date, default: null },
  dedupeKey: { type: String, default: undefined },
  read: { type: Boolean, default: false },
  readAt: { type: Date, default: null },
}, { timestamps: true });

notificationSchema.index({ user: 1, createdAt: -1 });
notificationSchema.index({ user: 1, read: 1 });
notificationSchema.index({ user: 1, shop: 1, category: 1, createdAt: -1 });
notificationSchema.index({ shop: 1, category: 1, createdAt: -1 });
// Category inbox queries filter by event type ($in) inside user+shop; this
// index serves that predicate + createdAt sort.
notificationSchema.index({ user: 1, shop: 1, type: 1, createdAt: -1 });
// Delivery retry/maintenance scan for failed/skipped/queued push attempts.
notificationSchema.index({ deliveryStatus: 1, deliveryAttempts: 1, createdAt: 1 });
notificationSchema.index({ user: 1, dedupeKey: 1 }, { unique: true, sparse: true });

export default mongoose.model('Notification', notificationSchema);
