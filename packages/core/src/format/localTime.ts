/**
 * A stored time as the person's own clock shows it, to the minute: `2026-12-24 19:36`. What is
 * stored is the time in Greenwich to the millisecond, which reads as another hour and, in the
 * evening, as another day. The year comes first so that a column of them is in order.
 *
 * Only for what a person reads. `--json` keeps the stored form, because programs compare it.
 */
export function localTime(at: string): string {
  const date = new Date(at);
  if (Number.isNaN(date.getTime())) return at;
  const two = (value: number) => String(value).padStart(2, '0');
  const day = `${date.getFullYear()}-${two(date.getMonth() + 1)}-${two(date.getDate())}`;
  return `${day} ${two(date.getHours())}:${two(date.getMinutes())}`;
}
