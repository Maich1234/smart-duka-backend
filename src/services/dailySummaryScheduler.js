import {
  addCalendarDays,
  isValidCalendarDate,
  localDateString,
  localMinutesOfDay,
  parseTimeToMinutes,
} from '../utils/timezones.js';

export const SUMMARY_CATCH_UP_WINDOW_DAYS = 7;

/**
 * Plans which business dates need a scheduled daily-summary run for a shop.
 *
 * - The business date is the shop-local calendar date.
 * - A date becomes due once the shop-local clock passes `scheduledTime`.
 * - `completedDates` contains dates already recorded as sent (not failed).
 * - Failed/pending dates stay in the plan so the next run retries the SAME
 *   business date (never silently shifting to a newer date).
 * - The lookback is bounded by SUMMARY_CATCH_UP_WINDOW_DAYS and, when known,
 *   by when scheduled summaries were enabled, so newly enabled shops don't get
 *   historical backlog spam.
 */
export function planDailySummaryDates({
  now,
  timeZone,
  scheduledTime,
  enabledAt = null,
  completedDates = new Set(),
  maxLookbackDays = SUMMARY_CATCH_UP_WINDOW_DAYS,
}) {
  const scheduled = parseTimeToMinutes(scheduledTime);
  if (scheduled == null) return { today: null, latestDue: null, dates: [] };
  const windowDays = Math.max(1, Math.min(Number(maxLookbackDays) || SUMMARY_CATCH_UP_WINDOW_DAYS, 31));
  const today = localDateString(now, timeZone);
  const nowMinutes = localMinutesOfDay(now, timeZone);
  // A date's scheduled moment is local wall-clock `scheduledTime` on that same
  // date. Today is due once the local clock reaches that time; otherwise the
  // most recent due date is yesterday.
  const latestDue = nowMinutes >= scheduled ? today : addCalendarDays(today, -1);

  const windowStart = addCalendarDays(today, -(windowDays - 1));
  let earliest = windowStart;
  if (enabledAt) {
    const enabledDate = localDateString(enabledAt instanceof Date ? enabledAt : new Date(enabledAt), timeZone);
    if (isValidCalendarDate(enabledDate) && enabledDate > earliest) earliest = enabledDate;
  } else {
    // Existing saved configs predating enabledAt: only the latest due date is
    // eligible (no historical backfill).
    earliest = latestDue;
  }

  const completed = completedDates instanceof Set ? completedDates : new Set(completedDates ?? []);
  const dates = [];
  for (let date = earliest; date <= latestDue; date = addCalendarDays(date, 1)) {
    if (!completed.has(date)) dates.push(date);
  }
  return { today, latestDue, dates: dates.slice(-windowDays) };
}

/** Whether a NotificationLog row blocks a new summary run for that business date. */
export function isSummaryLogCompleted(log) {
  if (!log) return false;
  // Legacy logs have no status field and are treated as already sent.
  return log.status !== 'failed' && log.status !== 'pending';
}
