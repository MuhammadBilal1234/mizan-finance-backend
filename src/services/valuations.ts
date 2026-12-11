import { and, eq, isNull } from 'drizzle-orm';
import { getDb } from '../db/client.js';
import { assetsInvestments, assetValuations, loanPayments, loans, type Asset, type Loan } from '../db/schema.js';
import { notFound } from '../lib/http.js';
import { currentMonth, monthIndex, monthKey, monthRange } from '../lib/dates.js';
import { round2 } from '../lib/money.js';
import { accountSeries } from './accounts.js';
import { recordAudit, type Tx } from './audit.js';

/** Records the asset's current state as this UTC month's valuation (latest write in the month wins). */
export async function upsertValuation(
  tx: Tx,
  a: Pick<Asset, 'id' | 'ledgerId' | 'currentValue' | 'quantity' | 'costBasis'>,
  now = new Date(),
): Promise<void> {
  const set = { value: a.currentValue, quantity: a.quantity, costBasis: a.costBasis, recordedAt: now };
  await tx
    .insert(assetValuations)
    .values({ ledgerId: a.ledgerId, assetId: a.id, month: monthKey(now), ...set })
    .onConflictDoUpdate({ target: [assetValuations.assetId, assetValuations.month], set });
}

/**
 * Per-month total of each asset's latest valuation with month <= M. Before an asset's first valuation its
 * first recorded value is assumed (history only starts when tracking began), so months before tracking don't
 * show a fake drop to zero.
 */
export function carryForwardTotals(
  valuations: { assetId: string; month: string; value: number }[],
  months: string[],
): number[] {
  const sorted = [...valuations].sort((a, b) => monthIndex(a.month) - monthIndex(b.month));
  const latest = new Map<string, number>();
  for (const v of sorted) if (!latest.has(v.assetId)) latest.set(v.assetId, v.value);
  let i = 0;
  return months.map((m) => {
    while (i < sorted.length && monthIndex(sorted[i]!.month) <= monthIndex(m)) {
      latest.set(sorted[i]!.assetId, sorted[i]!.value);
      i++;
    }
    return round2([...latest.values()].reduce((s, v) => s + v, 0));
  });
}

/**
 * Outstanding loan balance at the end of `month`, rebuilt from today's balance plus principal repaid since.
 * The current and future months use the live balance (paid-off = 0) so they always match live liabilities;
 * only strictly past months are reconstructed.
 */
export function loanBalanceAt(
  loan: Pick<Loan, 'id' | 'principalAmount' | 'remainingBalance' | 'startDate' | 'status'>,
  payments: { loanId: string; principalPaid: number; paymentDate: Date }[],
  month: string,
  now = new Date(),
): number {
  const current = loan.status === 'active' ? loan.remainingBalance : 0;
  if (monthIndex(month) >= monthIndex(currentMonth(now))) return current;
  if (monthIndex(month) < monthIndex(monthKey(loan.startDate))) return 0;
  const end = monthRange(month).end;
  const repaidAfter = payments
    .filter((p) => p.loanId === loan.id && p.paymentDate >= end)
    .reduce((s, p) => s + p.principalPaid, 0);
  // Clamp to principal (rounding drift), unless a statement correction put the balance above it.
  const cap = current > loan.principalAmount ? Infinity : loan.principalAmount;
  return Math.min(cap, round2(current + repaidAfter));
}

export interface NetWorthPoint {
  month: string;
  totalAssets: number;
  totalLiabilities: number;
  liquidAssets: number;
  netWorth: number;
}

/** Month-end net worth for an oldest-first month list, from asset valuations and reconstructed loan balances. */
export async function netWorthSeries(ledgerId: string, months: string[], now = new Date()): Promise<NetWorthPoint[]> {
  if (months.length === 0) return [];
  const db = getDb();
  const [vals, allLoans, pays, accounts] = await Promise.all([
    db
      .select({ assetId: assetValuations.assetId, month: assetValuations.month, value: assetValuations.value, assetClass: assetsInvestments.assetClass })
      .from(assetValuations)
      .innerJoin(assetsInvestments, eq(assetsInvestments.id, assetValuations.assetId))
      .where(eq(assetValuations.ledgerId, ledgerId)), // unbounded: a window before an asset's first valuation still needs it
    db.select().from(loans).where(eq(loans.ledgerId, ledgerId)),
    db
      .select({ loanId: loanPayments.loanId, principalPaid: loanPayments.principalPaid, paymentDate: loanPayments.paymentDate })
      .from(loanPayments)
      .where(eq(loanPayments.ledgerId, ledgerId)),
    accountSeries(ledgerId, months, now),
  ]);
  // Assets converted into an account are carried by the account, so their own history is skipped.
  const own = vals.filter((v) => !accounts.sourceAssetIds.has(v.assetId));
  const assets = carryForwardTotals(own, months);
  const liquid = carryForwardTotals(own.filter((v) => v.assetClass === 'cash'), months);
  return months.map((month, i) => {
    const acct = accounts.points[i]!;
    const totalAssets = round2(assets[i]! + acct.assets);
    const loanLiabilities = round2(allLoans.reduce((s, l) => s + loanBalanceAt(l, pays, month, now), 0));
    const totalLiabilities = round2(loanLiabilities + acct.liabilities);
    return {
      month,
      totalAssets,
      totalLiabilities,
      liquidAssets: round2(liquid[i]! + acct.assets),
      netWorth: round2(totalAssets - totalLiabilities),
    };
  });
}

/**
 * Soft-dispose an active asset: keeps its valuation history for reports and the net-worth trend.
 * Returns the asset as it was before disposal.
 */
export async function disposeAsset(tx: Tx, ledgerId: string, userId: string, id: string): Promise<Asset> {
  const active = and(eq(assetsInvestments.id, id), eq(assetsInvestments.ledgerId, ledgerId), isNull(assetsInvestments.disposedAt));
  const now = new Date();
  const [before] = await tx.select().from(assetsInvestments).where(active).for('update');
  if (!before) throw notFound('Asset');
  const [row] = await tx
    .update(assetsInvestments)
    .set({ disposedAt: now, currentValue: 0, lastValuedAt: now })
    .where(active)
    .returning();
  await upsertValuation(tx, { ...row!, quantity: 0, costBasis: 0 }, now);
  await recordAudit(tx, {
    ledgerId,
    actorUserId: userId,
    action: 'asset.delete',
    entityType: 'asset',
    entityId: id,
    summary: `Deleted asset ${before.name}`,
    changes: { name: before.name, currentValue: before.currentValue },
  });
  return before;
}
