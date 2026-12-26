import Joi from 'joi';
import {
  DAILY_SUMMARY_SECTION_KEYS,
  NOTIFICATION_EVENT_KEYS,
  OPTIONAL_NOTIFICATION_EVENTS,
} from '../constants/notificationCatalogue.js';
import { isValidTimeZone } from '../utils/timezones.js';

const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/;
const OBJECT_ID = /^[a-f0-9]{24}$/i;

const timeZoneSchema = Joi.string().trim().max(64).custom((value, helpers) => (
  isValidTimeZone(value) ? value : helpers.message('"{{#label}}" must be a valid IANA timezone, e.g. Africa/Nairobi')
));

const eventPatchSchema = Joi.object({
  enabled: Joi.boolean().strict(),
  channels: Joi.object({
    inApp: Joi.boolean().strict(),
    push: Joi.boolean().strict(),
  }).unknown(false),
  recipients: Joi.object({
    includeOwners: Joi.boolean().strict(),
    userIds: Joi.array().items(Joi.string().pattern(OBJECT_ID).messages({
      'string.pattern.base': 'Recipient ids must be valid shop member ids.',
    })).max(50).unique(),
  }).unknown(false),
}).unknown(false);

const eventsSchema = Joi.object(
  Object.fromEntries(NOTIFICATION_EVENT_KEYS.map((key) => [key, eventPatchSchema])),
).unknown(false);

const sectionsSchema = Joi.object(
  Object.fromEntries(DAILY_SUMMARY_SECTION_KEYS.map((key) => [key, Joi.boolean().strict()])),
).unknown(false);

export const notificationSettingsUpdateSchema = Joi.object({
  events: eventsSchema,
  dailySummary: Joi.object({
    enabled: Joi.boolean().strict(),
    time: Joi.string().pattern(HHMM).messages({
      'string.pattern.base': 'Daily summary time must use 24-hour HH:MM, e.g. 20:00.',
    }),
    timezone: timeZoneSchema,
    sections: sectionsSchema,
  }).unknown(false),
  quietHours: Joi.object({
    enabled: Joi.boolean().strict(),
    start: Joi.string().pattern(HHMM).messages({
      'string.pattern.base': 'Quiet hours start must use 24-hour HH:MM.',
    }),
    end: Joi.string().pattern(HHMM).messages({
      'string.pattern.base': 'Quiet hours end must use 24-hour HH:MM.',
    }),
    timezone: timeZoneSchema,
  }).unknown(false),
  rules: Joi.object({
    lowStockThreshold: Joi.number().integer().min(0).max(1_000_000).strict().allow(null),
    refundAlertThreshold: Joi.number().min(0).max(1_000_000_000).strict().allow(null),
    offlinePendingAlertMinutes: Joi.number().integer().min(0).max(10_080).strict().allow(null),
  }).unknown(false),
}).unknown(false).min(1);

export const personalNotificationPreferencesSchema = Joi.object({
  mutedEventKeys: Joi.array()
    .items(Joi.string().valid(...OPTIONAL_NOTIFICATION_EVENTS).messages({
      'any.only': 'Only optional notification types can be muted. Security alerts cannot be disabled.',
    }))
    .max(50)
    .unique()
    .required(),
}).unknown(false);

export { HHMM as TIME_PATTERN };
