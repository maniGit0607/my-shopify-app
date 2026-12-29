/**
 * Timezone helpers using built-in Intl.DateTimeFormat (Cloudflare Workers compatible)
 */

/**
 * Format an ISO timestamp into YYYY-MM-DD and hour (0-23) in the given IANA timezone.
 * Falls back to UTC if the timezone is invalid.
 */
export function extractDateAndHourInTimezone(
  isoTimestamp: string,
  timeZone: string = 'UTC'
): { date: string; hour: number } {
  const d = new Date(isoTimestamp);
  if (Number.isNaN(d.getTime())) {
    return { date: isoTimestamp.split('T')[0], hour: 0 };
  }

  try {
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      hourCycle: 'h23',
    }).formatToParts(d);

    const get = (type: string) => parts.find((p) => p.type === type)?.value || '00';
    const year = get('year');
    const month = get('month');
    const day = get('day');
    const rawHour = parseInt(get('hour'), 10);
    const hour = Number.isNaN(rawHour) ? 0 : rawHour % 24;

    return { date: `${year}-${month}-${day}`, hour };
  } catch {
    return {
      date: d.toISOString().split('T')[0],
      hour: d.getUTCHours(),
    };
  }
}

/**
 * Get current year, 0-indexed month, and day-of-month in the given IANA timezone.
 */
export function getTodayPartsInTimezone(timeZone: string = 'UTC'): {
  year: number;
  month: number; // 0-11
  day: number;
} {
  const now = new Date();
  try {
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).formatToParts(now);

    const get = (type: string) => parseInt(parts.find((p) => p.type === type)?.value || '0', 10);
    return {
      year: get('year'),
      month: get('month') - 1,
      day: get('day'),
    };
  } catch {
    return {
      year: now.getUTCFullYear(),
      month: now.getUTCMonth(),
      day: now.getUTCDate(),
    };
  }
}
