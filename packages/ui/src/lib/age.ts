const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
/** Longer ago than this, a day is easier to place than a number of days. */
const DAYS = 14;

/** How long ago something was, as short as the end of a row wants it: 14m, 3h, 5d, 12 Mar. */
export function ageOf(at: string, now: number): string {
  const past = now - Date.parse(at);
  if (past < MINUTE) return 'now';
  if (past < HOUR) return `${Math.floor(past / MINUTE)}m`;
  if (past < DAY) return `${Math.floor(past / HOUR)}h`;
  if (past < DAYS * DAY) return `${Math.floor(past / DAY)}d`;
  return dateOf(at, now);
}

/** A day in few letters, with its year when that is another one: 12 Mar, Nov 2025. */
export function dateOf(at: string, now: number): string {
  const isThisYear = new Date(at).getFullYear() === new Date(now).getFullYear();
  return new Intl.DateTimeFormat(
    'en-GB',
    isThisYear ? { day: 'numeric', month: 'short' } : { month: 'short', year: 'numeric' },
  ).format(new Date(at));
}
