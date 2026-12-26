import mongoose from 'mongoose';

/**
 * Per-shop notification configuration. One document per shop, created lazily
 * the first time the owner saves settings. Legacy shops with no document keep
 * receiving the default behaviour resolved at read time — no migration needed.
 */
const eventPreferenceSchema = new mongoose.Schema({
  enabled: { type: Boolean, default: true },
  channels: {
    inApp: { type: Boolean, default: true },
    push: { type: Boolean, default: true },
  },
  recipients: {
    includeOwners: { type: Boolean, default: true },
    userIds: [{ type: mongoose.Schema.Types.ObjectId, ref: 'User' }],
  },
}, { _id: false });

const notificationSettingsSchema = new mongoose.Schema({
  shop: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Shop',
    required: true,
    unique: true,
    index: true,
  },
  // Keyed by catalogue event key. Mixed because keys are dynamic but strictly
  // validated by the service/Joi layer before every write.
  events: { type: mongoose.Schema.Types.Mixed, default: {} },
  dailySummary: {
    // Opt-in: undefined/false = no scheduled summaries. Never derived from
    // shiftManagementEnabled (unrelated feature).
    enabled: { type: Boolean },
    // When scheduled summaries were turned on; used to avoid backfilling old
    // business dates into a newly enabled shop.
    enabledAt: { type: Date, default: null },
    time: { type: String, default: '21:30' },
    timezone: { type: String },
    sections: { type: mongoose.Schema.Types.Mixed, default: {} },
  },
  quietHours: {
    enabled: { type: Boolean, default: false },
    start: { type: String, default: '22:00' },
    end: { type: String, default: '07:00' },
    timezone: { type: String },
  },
  rules: {
    lowStockThreshold: { type: Number, default: null, min: 0 },
    refundAlertThreshold: { type: Number, default: null, min: 0 },
    offlinePendingAlertMinutes: { type: Number, default: null, min: 0 },
  },
  updatedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
}, { timestamps: true });

export default mongoose.model('NotificationSettings', notificationSettingsSchema);
