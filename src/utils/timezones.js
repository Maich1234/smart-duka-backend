/**
 * Timezone helpers shared by daily summaries, quiet hours and owner-configured
 * delivery times. Uses Intl (no new dependency) and computes offsets from the
 * actual formatted wall clock so DST transitions are handled correctly.
 */
export const DEFAULT_TIME_ZONE = 'Africa/Nairobi';

const COUNTRY_TIMEZONES = Object.freeze({
  KE: 'Africa/Nairobi',
  TZ: 'Africa/Dar_es_Salaam',
  UG: 'Africa/Kampala',
  RW: 'Africa/Kigali',
  BI: 'Africa/Bujumbura',
  SS: 'Africa/Juba',
  ET: 'Africa/Addis_Ababa',
  SO: 'Africa/Mogadishu',
  NG: 'Africa/Lagos',
  GH: 'Africa/Accra',
  ZA: 'Africa/Johannesburg',
  EG: 'Africa/Cairo',
  GB: 'Europe/London',
  US: 'America/New_York',
  IN: 'Asia/Kolkata',
  AE: 'Asia/Dubai',
});

const formatterCache = new Map();

const formatterFor = (timeZone) => {
  if (!formatterCache.has(timeZone)) {
    formatterCache.set(timeZone, new Intl.DateTimeFormat('en-GB', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hourCycle: 'h23',
    }));
  }
  return formatterCache.get(timeZone);
};

export const isValidTimeZone = (timeZone) => {
  if (typeof timeZone !== 'string' || !timeZone.trim() || timeZone.length > 64) return false;
  try {
    formatterFor(timeZone);
    return true;
  } catch {
    return false;
  }
};

export const countryTimeZone = (country) => {
  const code = typeof country === 'string' ? country.trim().toUpperCase() : '';
  const zone = COUNTRY_TIMEZONES[code];
  return zone && isValidTimeZone(zone) ? zone : DEFAULT_TIME_ZONE;
};

export const resolveShopTimeZone = (shop, settings) => {
  const configured = settings?.dailySummary?.timezone || settings?.quietHours?.timezone;
  if (configured && isValidTimeZone(configured)) return configured;
  return countryTimeZone(shop?.country);
};

/** Local wall-clock parts for an instant in a timezone. */
export const getZonedParts = (date, timeZone) => {
  const safeZone = isValidTimeZone(timeZone) ? timeZone : DEFAULT_TIME_ZONE;
  const parts = formatterFor(safeZone).formatToParts(date);
  const lookup = Object.fromEntries(parts.map((p) => [p.type, p.value]));
  return {
    year: Number(lookup.year),
    month: Number(lookup.month),
    day: Number(lookup.day),
    hour: Number(lookup.hour),
    minute: Number(lookup.minute),
    second: Number(lookup.second),
  };
};

const pad2 = (value) => String(value).padStart(2, '0');

export const formatDateParts = ({ year, month, day }) => `${year}-${pad2(month)}-${pad2(day)}`;

export const localDateString = (date, timeZone) => formatDateParts(getZonedParts(date, timeZone));

/** Shop-local today/yesterday date strings for a given instant. */
export const businessDatesFor = (date, timeZone) => {
  const today = localDateString(date, timeZone);
  return { today, yesterday: addCalendarDays(today, -1), timeZone: isValidTimeZone(timeZone) ? timeZone : DEFAULT_TIME_ZONE };
};

export const localMinutesOfDay = (date, timeZone) => {
  const { hour, minute } = getZonedParts(date, timeZone);
  return hour * 60 + minute;
};

export const isValidCalendarDate = (dateStr) => {
  if (typeof dateStr !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) return false;
  const parsed = new Date(`${dateStr}T00:00:00.000Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === dateStr;
};

export const addCalendarDays = (dateStr, days) => {
  const [year, month, day] = dateStr.split('-').map(Number);
  const next = new Date(Date.UTC(year, month - 1, day + days));
  return next.toISOString().slice(0, 10);
};

export const parseTimeToMinutes = (time) => {
  if (typeof time !== 'string') return null;
  const match = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(time);
  if (!match) return null;
  return Number(match[1]) * 60 + Number(match[2]);
};

/** Converts a local wall-clock date/time in `timeZone` to its UTC instant. */
export const zonedDateTimeToUtc = (dateStr, timeHHMM, timeZone) => {
  const safeZone = isValidTimeZone(timeZone) ? timeZone : DEFAULT_TIME_ZONE;
  const [year, month, day] = dateStr.split('-').map(Number);
  const minutes = parseTimeToMinutes(timeHHMM) ?? 0;
  const hour = Math.floor(minutes / 60);
  const minute = minutes % 60;
  const desiredUtcMs = Date.UTC(year, month - 1, day, hour, minute, 0, 0);
  let utcMs = desiredUtcMs;
  for (let i = 0; i < 3; i += 1) {
    const parts = getZonedParts(new Date(utcMs), safeZone);
    const asUtc = Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, parts.second, 0);
    const offsetMs = asUtc - utcMs;
    const nextUtcMs = desiredUtcMs - offsetMs;
    if (nextUtcMs === utcMs) break;
    utcMs = nextUtcMs;
  }
  return new Date(utcMs);
};

/** [start, end) UTC bounds of a shop-local calendar day. */
export const dayWindowFor = (dateStr, timeZone) => {
  const safeZone = isValidTimeZone(timeZone) ? timeZone : DEFAULT_TIME_ZONE;
  const nextDate = addCalendarDays(dateStr, 1);
  return {
    start: zonedDateTimeToUtc(dateStr, '00:00', safeZone),
    end: zonedDateTimeToUtc(nextDate, '00:00', safeZone),
  };
};

/**
 * Quiet-hours check using the configured local wall clock. Overnight ranges
 * (start > end) wrap across midnight; start === end is treated as no quiet
 * window (validation rejects saving it as enabled).
 */
export const isWithinQuietHours = (date, quietHours, timeZone) => {
  if (!quietHours?.enabled) return false;
  const start = parseTimeToMinutes(quietHours.start);
  const end = parseTimeToMinutes(quietHours.end);
  if (start == null || end == null || start === end) return false;
  const minutes = localMinutesOfDay(date, timeZone);
  if (start < end) return minutes >= start && minutes < end;
  return minutes >= start || minutes < end;
};

export const isLocalTimeDue = (date, scheduledHHMM, timeZone) => {
  const scheduled = parseTimeToMinutes(scheduledHHMM);
  if (scheduled == null) return false;
  return localMinutesOfDay(date, timeZone) >= scheduled;
};
