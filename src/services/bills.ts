import { and, desc, eq, gt, gte, isNull, lt } from 'drizzle-orm';
import { getDb } from '../db/client.js';
import { categories, loans, transactions } from '../db/schema.js';
import { addMonths } from '../lib/dates.js';

export type RecurringInterval = 'weekly' | 'monthly' | 'yearly';
export type BillKind = 'subscription' | 'loanEmi';

/**
 * A recurring expense anchor: one positive recurring expense that is not a
 * loan payment. `interval` is null on legacy rows created before the interval
 * column existed; those behave as monthly (same as transaction creation).
 */
export interface RecurringExpenseRow {
  id: string;
  title: string;
  amount: number;
  /** Anchor transaction date; its UTC calendar day anchors the schedule. */
  date: Date;
  interval: RecurringInterval | null;
  accountId: string | null;
}

/** An active loan with a positive balance. The saved next due date is authoritative. */
export interface EmiRow {
  id: string;
  name: string;
  monthlyPayment: number;
  nextDueDate: Date | null;
}

export interface BillOccurrence {
  kind: BillKind;
  sourceId: string;
  title: string;
  amount: number;
  /** YYYY-MM-DD */
  dueDate: string;
  interval: RecurringInterval | null;
}

export interface UpcomingBills {
  fromDate: string;
  toDateExclusive: string;
  items: BillOccurrence[];
  /** Monthly-equivalent cost of every eligible subscription, rounded once. */
  monthlySubscriptionTotal: number;
  subscriptionCount: number;
}

export interface SubscriptionSuggestion {
  /** Opaque, stable while newer charges join the same series. */
  key: string;
  transactionId: string;
  title: string;
  amount: number;
  interval: RecurringInterval;
  lastChargeDate: string;
  matchCount: number;
}

/** A plain expense charge considered by subscription detection. */
export interface ExpenseHistoryRow {
  id: string;
  title: string;
  amount: number;
  date: Date;
  categoryId: string | null;
  categoryName: string | null;
  accountId: string | null;
}

const DAY_MS = 86_400_000;
/** Detection lookback and row cap from the plan. */
const LOOKBACK_DAYS = 1_120;
const MAX_HISTORY_ROWS = 5_000;
const MAX_SUGGESTIONS = 20;

const isoDate = (d: Date): string => d.toISOString().slice(0, 10);
const midnight = (day: string): Date => new Date(`${day}T00:00:00.000Z`);

/**
 * Occurrence dates of one schedule inside `[fromDate, fromDate + days)`,
 * strictly after the anchor day. Monthly/yearly steps are clamped calendar
 * months from the ORIGINAL anchor (Jan 31 -> Feb 28/29 -> Mar 31), and
 * Feb 29 yearly returns to Feb 29 in leap years.
 */
function occurrenceDays(anchorDay: string, interval: RecurringInterval, fromDate: string, days: number): string[] {
  const fromMs = midnight(fromDate).getTime();
  const endMs = fromMs + days * DAY_MS;
  const out: string[] = [];

  if (interval === 'weekly') {
    const anchorMs = midnight(anchorDay).getTime();
    const week = 7 * DAY_MS;
    const first = Math.max(1, Math.ceil((fromMs - anchorMs) / week));
    for (let ms = anchorMs + first * week; ms < endMs; ms += week) out.push(isoDate(new Date(ms)));
    return out;
  }

  // Occurrences sit at whole multiples of the step (1 or 12 months) from the anchor.
  const step = interval === 'monthly' ? 1 : 12;
  const anchor = midnight(anchorDay);
  const [fy, fm] = [Number(fromDate.slice(0, 4)), Number(fromDate.slice(5, 7))];
  const monthsBetween = (fy - anchor.getUTCFullYear()) * 12 + (fm - 1 - anchor.getUTCMonth());
  // The month jump lands on or one step before the first occurrence (clamping
  // can only pull a date earlier within its month).
  let n = Math.max(step, Math.ceil(monthsBetween / step) * step);
  let occ = addMonths(anchor, n);
  if (occ.getTime() < fromMs) {
    n += step;
    occ = addMonths(anchor, n);
  }
  while (occ.getTime() < endMs) {
    out.push(isoDate(occ));
    n += step;
    occ = addMonths(anchor, n);
  }
  return out;
}

const SUPPORTED_INTERVALS: ReadonlySet<string> = new Set(['weekly', 'monthly', 'yearly']);
/** The column is plain text in Postgres: only the three known cadences (and legacy null) are schedules. */
const isSupportedInterval = (interval: string | null): boolean => interval === null || SUPPORTED_INTERVALS.has(interval);

/**
 * Nothing creates the next copy of a recurring transaction, so users who log
 * each month's charge with "recurring" ticked leave several anchors for one
 * bill. Anchors with the same normalized title, account, cadence and an amount
 * within 10% are one bill: keep only the latest so the agenda and total don't
 * double count it.
 */
function dedupeAnchors(rows: readonly RecurringExpenseRow[]): RecurringExpenseRow[] {
  const latestFirst = [...rows].sort((a, b) => b.date.getTime() - a.date.getTime() || a.id.localeCompare(b.id));
  const kept: RecurringExpenseRow[] = [];
  for (const r of latestFirst) {
    const duplicate = kept.some(
      (k) =>
        anchorSeriesKey(k) === anchorSeriesKey(r) && Math.abs(k.amount - r.amount) <= 0.1 * k.amount + 1e-9,
    );
    if (!duplicate) kept.push(r);
  }
  return kept;
}

/** Project upcoming bills from pre-loaded rows; no DB access, fully deterministic. */
export function projectUpcomingBills(
  recurring: readonly RecurringExpenseRow[],
  loanRows: readonly EmiRow[],
  fromDate: string,
  days: number,
): UpcomingBills {
  const fromMs = midnight(fromDate).getTime();
  const toDateExclusive = isoDate(new Date(fromMs + days * DAY_MS));
  const eligible = dedupeAnchors(recurring.filter((r) => r.amount > 0 && isSupportedInterval(r.interval)));
  const items: BillOccurrence[] = [];

  for (const r of eligible) {
    const interval = r.interval ?? 'monthly'; // legacy null interval = monthly
    for (const dueDate of occurrenceDays(isoDate(r.date), interval, fromDate, days)) {
      items.push({ kind: 'subscription', sourceId: r.id, title: r.title, amount: r.amount, dueDate, interval });
    }
  }

  for (const loan of loanRows) {
    if (!loan.nextDueDate || loan.monthlyPayment <= 0) continue; // no scheduled payment
    const dueDate = isoDate(loan.nextDueDate);
    if (dueDate >= fromDate && dueDate < toDateExclusive) {
      items.push({ kind: 'loanEmi', sourceId: loan.id, title: loan.name, amount: loan.monthlyPayment, dueDate, interval: null });
    }
  }

  items.sort((a, b) => a.dueDate.localeCompare(b.dueDate) || a.kind.localeCompare(b.kind) || a.sourceId.localeCompare(b.sourceId));

  // Monthly-equivalent total in minor units over a common denominator of 12,
  // rounded once at the end: weekly x 52/12, monthly x 1, yearly x 1/12.
  // BigInt keeps the sum exact near the money column's limits.
  const numerator = eligible.reduce((acc, r) => {
    const cents = BigInt(Math.round(r.amount * 100));
    if (r.interval === 'weekly') return acc + cents * 52n;
    if (r.interval === 'yearly') return acc + cents;
    return acc + cents * 12n; // monthly, incl. legacy null
  }, 0n);
  const totalCents = (numerator + 6n) / 12n; // round half up; numerator is never negative

  return {
    fromDate,
    toDateExclusive,
    items,
    monthlySubscriptionTotal: Number(totalCents) / 100,
    subscriptionCount: eligible.length,
  };
}

// ---------- Subscription detection (pure) ----------

const normalizeText = (s: string): string => s.normalize('NFKC').toLowerCase().replace(/\s+/g, ' ').trim();
const accountKey = (accountId: string | null): string => accountId ?? 'default';
const minorUnits = (amount: number): number => Math.round(amount * 100);
const anchorSeriesKey = (r: RecurringExpenseRow): string =>
  `${normalizeText(r.title)}|${accountKey(r.accountId)}|${r.interval ?? 'monthly'}`;

interface Cadence {
  name: RecurringInterval;
  /** Rank for the "shorter cadence" tie-break: weekly < monthly < yearly. */
  order: number;
  /** Expected next charge date after `d` for this cadence. */
  next: (d: Date) => Date;
  /** Allowed deviation between expected and actual, in whole days. */
  toleranceDays: number;
}

const CADENCES: Cadence[] = [
  { name: 'weekly', order: 0, next: (d) => new Date(d.getTime() + 7 * DAY_MS), toleranceDays: 2 },
  { name: 'monthly', order: 1, next: (d) => addMonths(d, 1), toleranceDays: 3 },
  { name: 'yearly', order: 2, next: (d) => addMonths(d, 12), toleranceDays: 14 },
];

/** Longest run of dates ending at the latest charge whose gaps match the cadence. */
function backwardRun(dates: Date[], cadence: Cadence): { count: number; gapErrorDays: number; first: Date } {
  let count = 1;
  let gapErrorDays = 0;
  for (let i = dates.length - 2; i >= 0; i--) {
    const a = dates[i]!;
    const b = dates[i + 1]!;
    const errorMs = Math.abs(b.getTime() - cadence.next(a).getTime());
    if (errorMs > cadence.toleranceDays * DAY_MS) break;
    gapErrorDays += errorMs / DAY_MS;
    count += 1;
  }
  return { count, gapErrorDays, first: dates[dates.length - count]! };
}

/** Best cadence for a series: most matches, then smallest gap error, then shorter cadence. */
function bestCadence(dates: Date[]): { cadence: Cadence; count: number; first: Date } | null {
  let best: { cadence: Cadence; count: number; gapErrorDays: number; first: Date } | null = null;
  for (const cadence of CADENCES) {
    const run = backwardRun(dates, cadence);
    if (run.count < 2) continue;
    const better =
      !best ||
      run.count > best.count ||
      (run.count === best.count &&
        (run.gapErrorDays < best.gapErrorDays ||
          (run.gapErrorDays === best.gapErrorDays && cadence.order < best.cadence.order)));
    if (better) best = { cadence, ...run };
  }
  return best && { cadence: best.cadence, count: best.count, first: best.first };
}

/** True when the next expected charge is already past the cadence tolerance. */
function isStale(latest: Date, cadence: Cadence, asOf: string): boolean {
  return midnight(asOf).getTime() > cadence.next(latest).getTime() + cadence.toleranceDays * DAY_MS;
}

const byDateThenId = (a: ExpenseHistoryRow, b: ExpenseHistoryRow): number =>
  a.date.getTime() - b.date.getTime() || a.id.localeCompare(b.id);

/** Distinct charge dates (UTC civil days), oldest first, as UTC midnights. */
function distinctDays(rows: ExpenseHistoryRow[]): Date[] {
  const days = [...new Set(rows.map((r) => isoDate(r.date)))].sort();
  return days.map(midnight);
}

/**
 * Keys stay stable as new charges join a series: title keys leave out the
 * amount (it may drift within 10%), category keys use the category id (names
 * can repeat) plus the exact amount that defines the series.
 */
function buildSuggestion(
  key: string,
  seriesTitle: string,
  latest: ExpenseHistoryRow,
  cadence: Cadence,
  count: number,
): SubscriptionSuggestion {
  return {
    key: `${key}:${cadence.name}`,
    transactionId: latest.id,
    title: seriesTitle,
    amount: latest.amount,
    interval: cadence.name,
    lastChargeDate: isoDate(latest.date),
    matchCount: count,
  };
}

/**
 * Detects likely subscriptions from plain charges. Pure: same rows in, same
 * suggestions out. Title matches win; category-only matches back them up and
 * are dropped when a title match already uses the same charges.
 */
export function detectSubscriptionSuggestions(
  charges: readonly ExpenseHistoryRow[],
  recurring: readonly RecurringExpenseRow[],
  asOf: string,
): SubscriptionSuggestion[] {
  const anchors = recurring.filter((r) => isSupportedInterval(r.interval));
  const anchorIds = new Set(anchors.map((r) => r.id));
  /** An anchor covers a series only when its cadence and amount match it too. */
  const coveredByAnchor = (titleKey: string, interval: RecurringInterval, amount: number): boolean =>
    anchors.some(
      (r) =>
        `${normalizeText(r.title)}|${accountKey(r.accountId)}` === titleKey &&
        (r.interval ?? 'monthly') === interval &&
        Math.abs(r.amount - amount) <= 0.1 * amount + 1e-9,
    );
  const inRun = (rows: ExpenseHistoryRow[], first: Date) => rows.filter((r) => midnight(isoDate(r.date)) >= first);

  // --- Title matches: normalized title + account ---
  const titleGroups = new Map<string, ExpenseHistoryRow[]>();
  for (const c of charges) {
    const key = `${normalizeText(c.title)}|${accountKey(c.accountId)}`;
    const group = titleGroups.get(key);
    if (group) group.push(c);
    else titleGroups.set(key, [c]);
  }

  const suggestions: SubscriptionSuggestion[] = [];
  const claimedChargeIds = new Set<string>();

  for (const [key, group] of titleGroups) {
    const sorted = [...group].sort(byDateThenId);
    const latest = sorted[sorted.length - 1]!;
    // Only charges within 10% of the latest belong to the series; an unrelated
    // older amount under the same title doesn't hide it.
    const tolerance = 0.1 * latest.amount + 1e-9;
    const rows = sorted.filter((r) => Math.abs(r.amount - latest.amount) <= tolerance);
    const days = distinctDays(rows);
    if (days.length < 2) continue;

    const best = bestCadence(days);
    if (!best) continue;
    if (isStale(days[days.length - 1]!, best.cadence, asOf)) continue;
    const run = inRun(rows, best.first);
    // Suppressed when a recurring anchor already covers this run.
    if (run.some((r) => anchorIds.has(r.id)) || coveredByAnchor(key, best.cadence.name, latest.amount)) continue;

    suggestions.push(buildSuggestion(`title:${key}`, latest.title, latest, best.cadence, best.count));
    for (const r of run) claimedChargeIds.add(r.id);
  }

  // --- Category-only fallback: same category, account and exact amount ---
  const categoryGroups = new Map<string, ExpenseHistoryRow[]>();
  for (const c of charges) {
    if (!c.categoryId) continue;
    const key = `${c.categoryId}|${accountKey(c.accountId)}|${minorUnits(c.amount)}`;
    const group = categoryGroups.get(key);
    if (group) group.push(c);
    else categoryGroups.set(key, [c]);
  }

  for (const group of categoryGroups.values()) {
    const rows = [...group].sort(byDateThenId);
    const latest = rows[rows.length - 1]!;
    const days = distinctDays(rows);
    if (days.length < 3) continue;

    const best = bestCadence(days);
    if (!best || best.count < 3) continue; // the matched run itself needs three dates
    if (isStale(days[days.length - 1]!, best.cadence, asOf)) continue;
    const run = inRun(rows, best.first);
    if (run.some((r) => anchorIds.has(r.id))) continue; // covered by a recurring anchor
    if (run.some((r) => claimedChargeIds.has(r.id))) continue; // a title match uses these charges

    const seriesTitle = latest.categoryName?.trim() || latest.categoryId!;
    const key = `category:${latest.categoryId}|${accountKey(latest.accountId)}|${minorUnits(latest.amount)}`;
    suggestions.push(buildSuggestion(key, seriesTitle, latest, best.cadence, best.count));
  }

  suggestions.sort((a, b) => b.lastChargeDate.localeCompare(a.lastChargeDate) || a.key.localeCompare(b.key));
  return suggestions.slice(0, MAX_SUGGESTIONS);
}

// ---------- Loaders (DB) ----------

function recurringAnchorWhere(ledgerId: string) {
  return and(
    eq(transactions.ledgerId, ledgerId),
    eq(transactions.type, 'expense'),
    eq(transactions.isRecurring, true),
    isNull(transactions.loanPaymentId),
    gt(transactions.amount, 0),
  );
}

export async function loadUpcomingBills(ledgerId: string, fromDate: string, days: number): Promise<UpcomingBills> {
  const db = getDb();
  const [recurring, loanRows] = await Promise.all([
    db
      .select({
        id: transactions.id,
        title: transactions.title,
        amount: transactions.amount,
        date: transactions.date,
        interval: transactions.recurringInterval,
        accountId: transactions.accountId,
      })
      .from(transactions)
      .where(recurringAnchorWhere(ledgerId)),
    db
      .select({ id: loans.id, name: loans.name, monthlyPayment: loans.monthlyPayment, nextDueDate: loans.nextDueDate })
      .from(loans)
      .where(and(eq(loans.ledgerId, ledgerId), eq(loans.status, 'active'), gt(loans.remainingBalance, 0))),
  ]);
  return projectUpcomingBills(recurring, loanRows, fromDate, days);
}

export async function loadSubscriptionSuggestions(ledgerId: string, asOf: string): Promise<SubscriptionSuggestion[]> {
  const db = getDb();
  const start = new Date(midnight(asOf).getTime() - LOOKBACK_DAYS * DAY_MS);
  const endOfAsOfDay = new Date(midnight(asOf).getTime() + DAY_MS);
  const [charges, recurring] = await Promise.all([
    db
      .select({
        id: transactions.id,
        title: transactions.title,
        amount: transactions.amount,
        date: transactions.date,
        categoryId: transactions.categoryId,
        categoryName: categories.name,
        accountId: transactions.accountId,
      })
      .from(transactions)
      .leftJoin(categories, eq(categories.id, transactions.categoryId))
      .where(
        and(
          eq(transactions.ledgerId, ledgerId),
          eq(transactions.type, 'expense'),
          gt(transactions.amount, 0),
          isNull(transactions.loanPaymentId),
          gte(transactions.date, start),
          lt(transactions.date, endOfAsOfDay),
        ),
      )
      .orderBy(desc(transactions.date), desc(transactions.createdAt), desc(transactions.id))
      .limit(MAX_HISTORY_ROWS),
    db
      .select({
        id: transactions.id,
        title: transactions.title,
        amount: transactions.amount,
        date: transactions.date,
        interval: transactions.recurringInterval,
        accountId: transactions.accountId,
      })
      .from(transactions)
      .where(recurringAnchorWhere(ledgerId)),
  ]);
  return detectSubscriptionSuggestions(charges, recurring, asOf);
}
