import mongoose from 'mongoose';
import DailySummary from '../models/DailySummary.js';
import { generateDailySummary } from '../services/dailySummaryService.js';
import { parsePagination } from '../utils/pagination.js';
import {
  countryTimeZone,
  isValidCalendarDate,
  localDateString,
} from '../utils/timezones.js';
import { loadNotificationContext } from '../services/notificationContext.js';

export { isValidCalendarDate };

/**
 * GET /summaries/daily/:date — one day's business summary (owner only).
 * Today is the shop-local calendar day in its configured timezone. Today's
 * summary is recomputed for a live view; past days are served from the stored
 * snapshot and generated once on first request if the cron hadn't covered them.
 */
export const getDailySummary = async (req, res) => {
  const requested = req.params.date === 'today' ? null : req.params.date;
  if (requested !== null && !isValidCalendarDate(requested)) {
    return res.status(400).json({ success: false, message: 'Invalid date — use a real calendar date in YYYY-MM-DD form or "today".' });
  }

  const shopId = req.user.shop._id;
  // Even when there is no live DB (unit tests), keep the UTC default so the
  // future-date check still works without issuing unmocked queries.
  let timeZone = req.user.shop?.country ? countryTimeZone(req.user.shop.country) : 'UTC';
  if (mongoose.connection.readyState === 1) {
    const context = await loadNotificationContext(shopId);
    timeZone = context.settings.dailySummary.timezone;
  }
  const today = localDateString(new Date(), timeZone);
  const date = requested ?? today;

  if (!isValidCalendarDate(date)) {
    return res.status(400).json({ success: false, message: 'Invalid date — use a real calendar date in YYYY-MM-DD form or "today".' });
  }
  if (date > today) {
    return res.status(400).json({ success: false, message: 'Cannot summarize the future.' });
  }

  let summary;
  if (date === today) {
    summary = await generateDailySummary(shopId, date, { timeZone });
  } else {
    summary = await DailySummary.findOne({ shop: shopId, date });
    if (!summary) summary = await generateDailySummary(shopId, date, { timeZone });
  }

  res.json({ success: true, data: summary });
};

/** GET /summaries/daily — recent summaries, newest first (owner only). */
export const listDailySummaries = async (req, res) => {
  const { page, limit, skip } = parsePagination(req.query, { defaultLimit: 14, maxLimit: 60 });
  const filter = { shop: req.user.shop._id };

  const [summaries, total] = await Promise.all([
    DailySummary.find(filter)
      .sort({ date: -1 })
      .skip(skip)
      .limit(limit)
      .select('date totals byMethod refunds voids shifts insights generatedAt'),
    DailySummary.countDocuments(filter),
  ]);

  res.json({
    success: true,
    data: summaries,
    pagination: { page, limit, total, pages: Math.ceil(total / limit) },
  });
};
