/**
 * Day/week keys for the points program, in Brasília time (UTC−3; Brazil has
 * had no DST since 2019). Computed from server timestamps only.
 */
const OFFSET_MS = -3 * 60 * 60 * 1000;

/** Shifts a UTC instant so its UTC fields read as Brasília wall-clock time. */
const local = (d: Date) => new Date(d.getTime() + OFFSET_MS);

const pad = (n: number) => String(n).padStart(2, '0');

/** YYYY-MM-DD in Brasília. */
export function dayKey(d: Date): string {
  const l = local(d);
  return `${l.getUTCFullYear()}-${pad(l.getUTCMonth() + 1)}-${pad(l.getUTCDate())}`;
}

/** ISO-8601 week (Monday start) in Brasília, e.g. 2026-W53. */
export function weekKey(d: Date): string {
  const l = local(d);
  const date = new Date(Date.UTC(l.getUTCFullYear(), l.getUTCMonth(), l.getUTCDate()));
  const weekday = date.getUTCDay() || 7; // Mon=1..Sun=7
  date.setUTCDate(date.getUTCDate() + 4 - weekday); // Thursday of this week
  const yearStart = new Date(Date.UTC(date.getUTCFullYear(), 0, 1));
  const week = Math.ceil(((date.getTime() - yearStart.getTime()) / 86_400_000 + 1) / 7);
  return `${date.getUTCFullYear()}-W${pad(week)}`;
}

/** Adds whole days to a YYYY-MM-DD key (calendar arithmetic, no timezone). */
export function addDays(key: string, days: number): string {
  const [y, m, d] = key.split('-').map(Number);
  const date = new Date(Date.UTC(y, m - 1, d + days));
  return `${date.getUTCFullYear()}-${pad(date.getUTCMonth() + 1)}-${pad(date.getUTCDate())}`;
}
