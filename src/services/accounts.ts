import { and, asc, eq, isNotNull, isNull, lt, or, sql, type AnyColumn, type SQL } from 'drizzle-orm';
import { z } from 'zod';
import { getDb } from '../db/client.js';
import { accountMovements, accounts, transactions, type Account, type AccountKind } from '../db/schema.js';
import { currentMonth, monthIndex } from '../lib/dates.js';
import { HttpError } from '../lib/http.js';
import { round2 } from '../lib/money.js';
import type { Tx } from './audit.js';

const HOUR = 3_600_000;

/** Client dates are wall-clock stored as UTC, so "now" for balances reaches up to 14h ahead of server UTC. */
export const liveCutoff = (now = new Date()): Date => new Date(now.getTime() + 14 * HOUR);

/** Phone-local calendar date (YYYY-MM-DD). */
export const AsOfSchema = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, 'Expected YYYY-MM-DD')
  .refine((s) => {
    const [y, m, d] = s.split('-').map(Number) as [number, number, number];
    const t = new Date(Date.UTC(y, m - 1, d));
    return y >= 1 && y < 9999 && t.getUTCMonth() === m - 1 && t.getUTCDate() === d;
  }, 'Invalid date');

/** Rows dated before the start of the day after `asOf` count; omitted asOf means the live cutoff. */
export function cutoffFor(asOf?: string | null, now = new Date()): Date {
  if (!asOf) return liveCutoff(now);
  const [y, m, d] = asOf.split('-').map(Number) as [number, number, number];
  return new Date(Date.UTC(y, m - 1, d + 1));
}

export const accountError = (status: number, code: string, message: string) =>
  new HttpError(status, message, { code });

export function pgCode(err: unknown): string | undefined {
  const e = err as { code?: string; cause?: { code?: string } } | null;
  return e?.code ?? e?.cause?.code;
}

const PAYMENT_BY_KIND: Record<AccountKind, 'card' | 'cash' | 'bank' | 'wallet' | 'other'> = {
  cash: 'cash',
  bank: 'bank',
  wallet: 'wallet',
  credit_card: 'card',
  other: 'other',
};
export const paymentMethodForKind = (kind: AccountKind) => PAYMENT_BY_KIND[kind];

/** The ledger's default account, created on first use for ledgers provisioned before accounts existed. */
export async function ensureDefaultAccount(tx: Tx, ledgerId: string, userId: string | null = null): Promise<Account> {
  const find = async () =>
    (await tx.select().from(accounts).where(and(eq(accounts.ledgerId, ledgerId), eq(accounts.isDefault, true))).limit(1))[0];
  const existing = await find();
  if (existing) return existing;
  await tx
    .insert(accounts)
    .values({ ledgerId, userId, name: 'Main account', kind: 'bank', isDefault: true })
    .onConflictDoNothing();
  const created = await find();
  if (!created) throw new HttpError(500, 'Could not create the default account');
  return created;
}

/** The account must belong to this ledger (archived accounts are accepted: offline rows must sync). */
export async function assertAccount(ledgerId: string, accountId: string, tx: Tx = getDb()): Promise<Account> {
  const [row] = await tx
    .select()
    .from(accounts)
    .where(and(eq(accounts.id, accountId), eq(accounts.ledgerId, ledgerId)))
    .limit(1);
  if (!row) throw accountError(400, 'ACCOUNT_NOT_FOUND', 'Unknown accountId');
  return row;
}

/** An explicit account, or the default account when none is given. */
export async function resolveAccount(
  tx: Tx,
  ledgerId: string,
  accountId: string | null | undefined,
  userId: string | null = null,
): Promise<Account> {
  return accountId ? assertAccount(ledgerId, accountId, tx) : ensureDefaultAccount(tx, ledgerId, userId);
}

interface FlowRow {
  accountId: string | null;
  month: string;
  delta: number;
}

const monthOf = (col: AnyColumn) => sql<string>`to_char(${col} at time zone 'UTC', 'YYYY-MM')`;
const total = (expr: SQL) => sql<number>`coalesce(sum(${expr}), 0)`.mapWith(Number);

/**
 * Signed money flows per (account, UTC month) for rows dated before `cutoff`, as three separate grouped
 * queries (transactions, movements in, movements out). They are never joined, so nothing fans out.
 * `only` restricts to one account; the default account also owns transactions whose account_id is NULL.
 * A movement's NULL side (adjustments have one) belongs to no account, so those are left out.
 */
async function loadFlows(
  db: Tx,
  ledgerId: string,
  cutoff: Date,
  only?: { id: string; isDefault: boolean },
): Promise<FlowRow[]> {
  const txMonth = monthOf(transactions.date);
  const inMonth = monthOf(accountMovements.date);
  const queries = [
    db
      .select({
        accountId: transactions.accountId,
        month: txMonth,
        delta: total(sql`case when ${transactions.type} = 'income' then ${transactions.amount} else -${transactions.amount} end`),
      })
      .from(transactions)
      .where(
        and(
          eq(transactions.ledgerId, ledgerId),
          eq(transactions.affectsBalance, true),
          lt(transactions.date, cutoff),
          only
            ? only.isDefault
              ? or(eq(transactions.accountId, only.id), isNull(transactions.accountId))
              : eq(transactions.accountId, only.id)
            : undefined,
        ),
      )
      .groupBy(transactions.accountId, txMonth),
    db
      .select({ accountId: accountMovements.toAccountId, month: inMonth, delta: total(sql`${accountMovements.amount}`) })
      .from(accountMovements)
      .where(
        and(
          eq(accountMovements.ledgerId, ledgerId),
          lt(accountMovements.date, cutoff),
          only ? eq(accountMovements.toAccountId, only.id) : isNotNull(accountMovements.toAccountId),
        ),
      )
      .groupBy(accountMovements.toAccountId, inMonth),
    db
      .select({ accountId: accountMovements.fromAccountId, month: inMonth, delta: total(sql`-${accountMovements.amount}`) })
      .from(accountMovements)
      .where(
        and(
          eq(accountMovements.ledgerId, ledgerId),
          lt(accountMovements.date, cutoff),
          only ? eq(accountMovements.fromAccountId, only.id) : isNotNull(accountMovements.fromAccountId),
        ),
      )
      .groupBy(accountMovements.fromAccountId, inMonth),
  ] as const;
  // One-account reads run inside a transaction (a single connection), so they go one at a time.
  if (only) return [...(await queries[0]), ...(await queries[1]), ...(await queries[2])];
  return (await Promise.all(queries)).flat();
}

const loadAccountRows = (db: Tx, ledgerId: string) =>
  db
    .select()
    .from(accounts)
    .where(eq(accounts.ledgerId, ledgerId))
    .orderBy(sql`${accounts.isDefault} desc`, asc(accounts.createdAt), asc(accounts.id));

export interface AccountView {
  row: Account;
  balance: number;
}

/** All of a ledger's accounts (default first) with balances at the cutoff. */
export async function accountsWithBalances(
  db: Tx,
  ledgerId: string,
  cutoff: Date,
  userId: string | null = null,
): Promise<AccountView[]> {
  let [rows, flows] = await Promise.all([loadAccountRows(db, ledgerId), loadFlows(db, ledgerId, cutoff)]);
  if (!rows.some((r) => r.isDefault)) {
    await ensureDefaultAccount(db, ledgerId, userId);
    rows = await loadAccountRows(db, ledgerId);
  }
  const defaultId = rows.find((r) => r.isDefault)!.id;
  const sums = new Map<string, number>();
  for (const f of flows) {
    const id = f.accountId ?? defaultId;
    sums.set(id, (sums.get(id) ?? 0) + f.delta);
  }
  return rows.map((row) => ({ row, balance: round2((row.openingBalance ?? 0) + (sums.get(row.id) ?? 0)) }));
}

/** Net money flow of one account at the cutoff (inside a transaction after the row is locked). */
export async function accountFlow(db: Tx, ledgerId: string, row: Account, cutoff: Date): Promise<number> {
  const flows = await loadFlows(db, ledgerId, cutoff, { id: row.id, isDefault: row.isDefault });
  return round2(flows.reduce((s, f) => s + f.delta, 0));
}

export async function accountBalance(db: Tx, ledgerId: string, row: Account, cutoff: Date): Promise<number> {
  return round2((row.openingBalance ?? 0) + (await accountFlow(db, ledgerId, row, cutoff)));
}

export const accountJson = ({ row, balance }: AccountView) => ({
  id: row.id,
  name: row.name,
  kind: row.kind,
  openingBalance: row.openingBalance,
  needsBalance: row.openingBalance === null,
  isDefault: row.isDefault,
  balance,
  archivedAt: row.archivedAt,
  createdAt: row.createdAt,
  updatedAt: row.updatedAt,
});

/** Totals over active, confirmed accounts; liabilities (negative balances) are positive. */
export function accountTotals(views: AccountView[]) {
  let assets = 0;
  let liabilities = 0;
  for (const { row, balance } of views) {
    if (row.archivedAt || row.openingBalance === null) continue;
    if (balance > 0) assets += balance;
    else liabilities -= balance;
  }
  return { assets: round2(assets), liabilities: round2(liabilities), net: round2(assets - liabilities) };
}

/** Live account figures for net worth (all confirmed accounts) and the overview summary (active accounts). */
export async function liveAccountFigures(ledgerId: string, now = new Date()) {
  const views = await accountsWithBalances(getDb(), ledgerId, liveCutoff(now));
  let assets = 0;
  let liabilities = 0;
  for (const { row, balance } of views) {
    if (row.openingBalance === null) continue;
    if (balance > 0) assets += balance;
    else liabilities -= balance;
  }
  const active = views.filter((v) => !v.row.archivedAt);
  return {
    assets: round2(assets),
    liabilities: round2(liabilities),
    summary: {
      count: active.length,
      net: accountTotals(views).net,
      needsBalance: active.some((v) => v.row.openingBalance === null),
    },
  };
}

/**
 * Month-end assets and liabilities from confirmed accounts for an oldest-first month list. Past months count
 * rows before month end; the current and future months use the live cutoff. Also returns the assets that
 * accounts were converted from, which the valuation series must skip so history isn't counted twice.
 */
export async function accountSeries(ledgerId: string, months: string[], now = new Date()) {
  const db = getDb();
  const [rows, flows] = await Promise.all([loadAccountRows(db, ledgerId), loadFlows(db, ledgerId, liveCutoff(now))]);
  const defaultId = rows.find((r) => r.isDefault)?.id;
  const byAccount = new Map<string, { month: number; delta: number }[]>();
  for (const f of flows) {
    const id = f.accountId ?? defaultId;
    if (!id) continue;
    byAccount.set(id, [...(byAccount.get(id) ?? []), { month: monthIndex(f.month), delta: f.delta }]);
  }
  const curIdx = monthIndex(currentMonth(now));
  const points = months.map((month) => {
    const idx = monthIndex(month);
    let assets = 0;
    let liabilities = 0;
    for (const row of rows) {
      if (row.openingBalance === null) continue;
      const flow = (byAccount.get(row.id) ?? []).reduce((s, b) => (idx >= curIdx || b.month <= idx ? s + b.delta : s), 0);
      const balance = round2(row.openingBalance + flow);
      if (balance > 0) assets += balance;
      else liabilities -= balance;
    }
    return { assets: round2(assets), liabilities: round2(liabilities) };
  });
  const sourceAssetIds = new Set(rows.flatMap((r) => (r.sourceAssetId ? [r.sourceAssetId] : [])));
  return { points, sourceAssetIds };
}
