import { z } from 'zod';

export const MonthSchema = z
  .string()
  .regex(/^\d{4}-(0[1-9]|1[0-2])$/, 'Expected YYYY-MM')
  // 9999-12 would end at year 10000, which Postgres timestamps can't parse.
  .refine((m) => m < '9999-12', 'Month out of range');

/** All month math is done in UTC so results are deterministic across servers. */
export function monthKey(d: Date): string {
  return `${String(d.getUTCFullYear()).padStart(4, '0')}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
}

export function currentMonth(now = new Date()): string {
  return monthKey(now);
}

/** [start, end) bounds of a YYYY-MM month in UTC. */
export function monthRange(month: string): { start: Date; end: Date } {
  const [y, m] = month.split('-').map(Number) as [number, number];
  return { start: new Date(Date.UTC(y, m - 1, 1)), end: new Date(Date.UTC(y, m, 1)) };
}

export function shiftMonth(month: string, delta: number): string {
  const [y, m] = month.split('-').map(Number) as [number, number];
  return monthKey(new Date(Date.UTC(y, m - 1 + delta, 1)));
}

/** Oldest-first list of `count` months ending at `endMonth`. */
export function lastMonths(endMonth: string, count: number): string[] {
  return Array.from({ length: count }, (_, i) => shiftMonth(endMonth, i - count + 1));
}

/** Add calendar months, clamping the day (Jan 31 + 1 -> Feb 28/29). */
export function addMonths(d: Date, n: number): Date {
  const target = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + n, 1, d.getUTCHours(), d.getUTCMinutes()));
  const lastDay = new Date(Date.UTC(target.getUTCFullYear(), target.getUTCMonth() + 1, 0)).getUTCDate();
  target.setUTCDate(Math.min(d.getUTCDate(), lastDay));
  return target;
}

/** Months since year 0; compare numerically ("10000-01" sorts before "9999-12" as a string). */
export function monthIndex(month: string): number {
  const [y, m] = month.split('-').map(Number) as [number, number];
  return y * 12 + m - 1;
}

/** Oldest-first inclusive list of months from `start` to `end` (empty when start > end). */
export function monthList(start: string, end: string): string[] {
  const count = monthIndex(end) - monthIndex(start) + 1;
  return Array.from({ length: Math.max(0, count) }, (_, i) => shiftMonth(start, i));
}

/** "Dec 2026" */
export function monthLabel(month: string): string {
  return monthRange(month).start.toLocaleString('en-US', { month: 'short', year: 'numeric', timeZone: 'UTC' });
}

export const PERIOD_KEYS = ['month', 'last_month', '3m', '6m', 'ytd'] as const;
export type PeriodKey = (typeof PERIOD_KEYS)[number];

export interface Period {
  key: string;
  label: string;
  startMonth: string;
  endMonth: string;
  months: string[];
}

/** UTC month window for a report period; `month` is the current calendar month. */
export function resolvePeriod(key: PeriodKey, now = new Date()): Period {
  const cur = currentMonth(now);
  const startMonth = {
    month: cur,
    last_month: shiftMonth(cur, -1),
    '3m': shiftMonth(cur, -2),
    '6m': shiftMonth(cur, -5),
    ytd: `${cur.slice(0, 4)}-01`,
  }[key];
  const endMonth = key === 'last_month' ? startMonth : cur;
  return { key, label: periodLabel(startMonth, endMonth), startMonth, endMonth, months: monthList(startMonth, endMonth) };
}

export const periodLabel = (start: string, end: string) =>
  start === end ? monthLabel(start) : `${monthLabel(start)} – ${monthLabel(end)}`;
