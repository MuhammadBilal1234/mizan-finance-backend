import { and, asc, eq, inArray, min } from 'drizzle-orm';
import { getDb } from '../db/client.js';
import { accounts, assetValuations, loans, netWorthSnapshots, transactions } from '../db/schema.js';
import { currentMonth, lastMonths, monthIndex, monthKey, monthList } from '../lib/dates.js';
import { round2 } from '../lib/money.js';
import { netWorthSeries } from './valuations.js';

export type NetWorthRange = '6m' | '1y' | 'all';

export interface NetWorthHistoryPoint {
  month: string;
  assetsTotal: number;
  liabilitiesTotal: number;
  netWorth: number;
  source: 'recorded' | 'estimated';
}

export interface NetWorthHistory {
  range: NetWorthRange;
  points: NetWorthHistoryPoint[];
}

const ALL_MONTHS_CAP = 120;

const compareMonths = (a: string, b: string) => monthIndex(a) - monthIndex(b);

/** Oldest month the ledger has data in, so a new user's trend does not start with fake zero months. */
async function earliestDataMonth(ledgerId: string, cur: string): Promise<string | null> {
  const db = getDb();
  const [snapshot, valuation, loan, account, tx] = await Promise.all([
    db.select({ m: min(netWorthSnapshots.month) }).from(netWorthSnapshots).where(eq(netWorthSnapshots.ledgerId, ledgerId)),
    db.select({ m: min(assetValuations.month) }).from(assetValuations).where(eq(assetValuations.ledgerId, ledgerId)),
    db.select({ d: min(loans.startDate) }).from(loans).where(eq(loans.ledgerId, ledgerId)),
    db.select({ d: min(accounts.createdAt) }).from(accounts).where(eq(accounts.ledgerId, ledgerId)),
    db.select({ d: min(transactions.date) }).from(transactions).where(eq(transactions.ledgerId, ledgerId)),
  ]);
  const months = [
    snapshot[0]?.m,
    valuation[0]?.m,
    loan[0]?.d && monthKey(loan[0].d),
    account[0]?.d && monthKey(account[0].d),
    tx[0]?.d && monthKey(tx[0].d),
  ].filter((m): m is string => !!m && m <= cur);
  return months.length ? months.reduce((a, b) => (monthIndex(b) < monthIndex(a) ? b : a)) : null;
}

/** Oldest-first window months for the range, trimmed to the ledger's first data month (always keeps the running month). */
function windowMonths(range: NetWorthRange, earliest: string | null, cur: string): string[] {
  if (range === 'all') {
    const start = earliest && monthIndex(earliest) < monthIndex(cur) ? earliest : cur;
    return monthList(start, cur).slice(-ALL_MONTHS_CAP);
  }
  const first = earliest ? monthIndex(earliest) : monthIndex(cur);
  return lastMonths(cur, range === '6m' ? 6 : 12).filter((m) => monthIndex(m) >= first || m === cur);
}

/**
 * Frozen month-end net worth history. Past months are stored once as 'estimated'; the running month is
 * recomputed from live data on every read and stored as 'recorded' until the month closes.
 */
export async function getNetWorthHistory(
  ledgerId: string,
  range: NetWorthRange,
  now = new Date(),
): Promise<NetWorthHistory> {
  const db = getDb();
  const cur = currentMonth(now);
  const months = windowMonths(range, await earliestDataMonth(ledgerId, cur), cur);
  const where = () => and(eq(netWorthSnapshots.ledgerId, ledgerId), inArray(netWorthSnapshots.month, months));

  const stored = await db.select().from(netWorthSnapshots).where(where());
  const seen = new Set(stored.map((r) => r.month));
  const missing = months.filter((m) => m !== cur && !seen.has(m));
  const computed = new Map((await netWorthSeries(ledgerId, [...missing, cur].sort(compareMonths), now)).map((p) => [p.month, p]));

  if (missing.length > 0) {
    await db
      .insert(netWorthSnapshots)
      .values(
        missing.map((month) => {
          const p = computed.get(month)!;
          return {
            ledgerId,
            month,
            assetsTotal: p.totalAssets,
            liabilitiesTotal: p.totalLiabilities,
            netWorth: p.netWorth,
            source: 'estimated' as const,
          };
        }),
      )
      .onConflictDoNothing();
  }

  const live = computed.get(cur)!;
  const set = {
    assetsTotal: live.totalAssets,
    liabilitiesTotal: live.totalLiabilities,
    netWorth: live.netWorth,
    source: 'recorded' as const,
    updatedAt: now,
  };
  await db
    .insert(netWorthSnapshots)
    .values({ ledgerId, month: cur, ...set })
    .onConflictDoUpdate({ target: [netWorthSnapshots.ledgerId, netWorthSnapshots.month], set });

  const rows = await db.select().from(netWorthSnapshots).where(where()).orderBy(asc(netWorthSnapshots.month));
  return {
    range,
    points: rows.map((r) => ({
      month: r.month,
      assetsTotal: round2(r.assetsTotal),
      liabilitiesTotal: round2(r.liabilitiesTotal),
      netWorth: round2(r.netWorth),
      source: r.source,
    })),
  };
}
