import { and, desc, eq } from 'drizzle-orm';
import ExcelJS from 'exceljs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { getDb } from '../../src/db/client.js';
import { assetValuations, auditEvents } from '../../src/db/schema.js';
import { EXPORT_LIMITS } from '../../src/services/analytics.js';
import { currentMonth, shiftMonth } from '../../src/lib/dates.js';
import { seedDemo } from '../fixtures/demo.js';
import { setupDb, teardownDb, userClient } from '../helpers.js';

beforeAll(setupDb);
afterAll(teardownDb);

const month = currentMonth();
const XLSX = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';

const binary = (res: unknown, cb: (err: Error | null, body: Buffer) => void) => {
  const chunks: Buffer[] = [];
  const stream = res as NodeJS.ReadableStream;
  stream.on('data', (c: Buffer) => chunks.push(c));
  stream.on('end', () => cb(null, Buffer.concat(chunks)));
};

const xlsx = async (res: { body: unknown }) => {
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(res.body as never);
  return wb;
};

const exportAuditCount = async (ledgerId: string) =>
  (
    await getDb()
      .select()
      .from(auditEvents)
      .where(and(eq(auditEvents.ledgerId, ledgerId), eq(auditEvents.action, 'ledger.exported')))
  ).length;

const valuationsOf = (assetId: string) =>
  getDb().select().from(assetValuations).where(eq(assetValuations.assetId, assetId));

const lastAudit = async (ledgerId: string) =>
  (
    await getDb()
      .select()
      .from(auditEvents)
      .where(and(eq(auditEvents.ledgerId, ledgerId), eq(auditEvents.action, 'ledger.exported')))
      .orderBy(desc(auditEvents.id))
      .limit(1)
  )[0];

describe('asset valuations & soft-dispose', () => {
  const u = userClient('valuer');

  it('writes valuations on create/patch/dispose and hides disposed assets', async () => {
    const a = await u.post('/api/v1/assets', { name: 'Gold', assetClass: 'gold', quantity: 1, costBasis: 900, currentValue: 1000 });
    expect(a.status).toBe(201);
    expect(await valuationsOf(a.body.id)).toMatchObject([{ month, value: 1000, quantity: 1, costBasis: 900 }]);

    await u.patch(`/api/v1/assets/${a.body.id}`, { currentValue: 1200 });
    const afterPatch = await valuationsOf(a.body.id);
    expect(afterPatch).toHaveLength(1);
    expect(afterPatch[0]!.value).toBe(1200);

    const keep = await u.post('/api/v1/assets', { name: 'Cash', assetClass: 'cash', costBasis: 500, currentValue: 500 });
    expect((await u.get('/api/v1/me')).body.counts.assets).toBe(2);

    expect((await u.delete(`/api/v1/assets/${a.body.id}`)).status).toBe(204);
    expect(await valuationsOf(a.body.id)).toMatchObject([{ month, value: 0, quantity: 0, costBasis: 0 }]);
    const list = await u.get('/api/v1/assets');
    expect(list.body.items.map((i: { id: string }) => i.id)).toEqual([keep.body.id]);
    expect(list.body.totalValue).toBe(500);
    expect((await u.get(`/api/v1/assets/${a.body.id}`)).status).toBe(404);
    expect((await u.patch(`/api/v1/assets/${a.body.id}`, { currentValue: 5 })).status).toBe(404);
    expect((await u.delete(`/api/v1/assets/${a.body.id}`)).status).toBe(404);
    expect((await u.get('/api/v1/me')).body.counts.assets).toBe(1);

    const o = (await u.get('/api/v1/analytics/overview')).body;
    expect(o.totalAssets).toBe(500);
    expect(o.netWorthTrend.at(-1).netWorth).toBe(o.netWorth);
  });

  it('builds netWorthTrend from historical valuations', async () => {
    const a = await u.post('/api/v1/assets', { name: 'ETF', assetClass: 'etf', costBasis: 100, currentValue: 300 });
    const me = await u.get('/api/v1/me');
    await getDb()
      .insert(assetValuations)
      .values({ ledgerId: me.body.personalLedgerId, assetId: a.body.id, month: shiftMonth(month, -2), value: 120, quantity: 1, costBasis: 100 });
    const trend = (await u.get('/api/v1/analytics/overview')).body.netWorthTrend as { month: string; netWorth: number }[];
    const at = (m: string) => trend.find((p) => p.month === m)!.netWorth;
    // ETF was 120 two months ago (and is assumed 120 before that); cash (first valued this month) is assumed
    // at its first value back in time; the gold disposed this month only ever has its final 0 row.
    expect(at(shiftMonth(month, -3))).toBe(620);
    expect(at(shiftMonth(month, -2))).toBe(620);
    expect(at(shiftMonth(month, -1))).toBe(620);
    expect(at(month)).toBe(800);

    // A window ending before an asset's first valuation must not report it as worth nothing.
    const { netWorth } = (await u.get('/api/v1/analytics/snapshot?period=last_month')).body;
    expect(netWorth.totalAssets).toBe(620);
    expect(netWorth.startOfPeriod).toBe(620);
  });
});

describe('snapshot & export', () => {
  const owner = userClient('export-owner', { email: 'owner@example.com', fullName: 'Owner' });
  const viewer = userClient('export-viewer', { email: 'viewer@example.com', fullName: 'Viewer' });
  const outsider = userClient('export-outsider', { email: 'out@example.com' });
  let ledgerId = '';

  beforeAll(async () => {
    const profile = (await owner.get('/api/v1/me')).body;
    ledgerId = profile.personalLedgerId;
    await seedDemo(ledgerId, profile.id);
    await owner.post('/api/v1/transactions', { type: 'expense', amount: 12.5, title: '=HYPERLINK("http://evil")', note: '+cmd' });
  });

  it('GET /analytics/snapshot for every period', async () => {
    const expected: Record<string, number> = { month: 1, last_month: 1, '3m': 3, '6m': 6, ytd: Number(month.slice(5)) };
    for (const [period, count] of Object.entries(expected)) {
      const res = await owner.get(`/api/v1/analytics/snapshot?period=${period}`);
      expect(res.status).toBe(200);
      const s = res.body;
      expect(s.period.key).toBe(period);
      expect(s.period.months).toHaveLength(count);
      expect(s.cashflow.monthly).toHaveLength(count);
      expect(s.ledger).toMatchObject({ id: ledgerId, currency: 'USD' });
      expect(s.netWorth.delta).toBeCloseTo(s.netWorth.current - s.netWorth.startOfPeriod, 2);
      expect(s.topCategories.length).toBeLessThanOrEqual(9);
      expect(s.topTransactions.length).toBeLessThanOrEqual(15);
      expect(s.portfolio.topHoldings.length).toBeLessThanOrEqual(10);
    }
    const s = (await owner.get('/api/v1/analytics/snapshot')).body;
    expect(s.period.key).toBe('month');
    const o = (await owner.get('/api/v1/analytics/overview')).body;
    expect(s.netWorth.current).toBe(o.netWorth);
    expect(s.portfolio.totalValue).toBe(61270);
    expect(s.loans.items).toHaveLength(2);
    expect(s.goals.items).toHaveLength(3);
    expect(s.budgets.items.every((b: { status: string }) => ['ok', 'warning', 'over'].includes(b.status))).toBe(true);
    const tx = s.topTransactions.map((t: { amount: number }) => t.amount);
    expect(tx).toEqual([...tx].sort((a: number, b: number) => b - a));
    expect((await lastAudit(ledgerId))?.changes).toEqual({ format: 'pdf', period: 'month' });
    expect((await owner.get('/api/v1/analytics/snapshot?period=decade')).status).toBe(400);
  });

  it('empty ledger snapshot returns zeros', async () => {
    const res = await outsider.get('/api/v1/analytics/snapshot?period=6m');
    expect(res.status).toBe(200);
    expect(res.body.netWorth).toMatchObject({ current: 0, startOfPeriod: 0, deltaPercent: null });
    expect(res.body.topCategories).toEqual([]);
    expect(res.body.topTransactions).toEqual([]);
  });

  it('exports a styled, grouped xlsx workbook', async () => {
    const res = await owner.get('/api/v1/analytics/export?format=xlsx&period=6m').buffer(true).parse(binary);
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toContain(XLSX);
    expect(res.headers['content-disposition']).toMatch(/attachment; filename="mizan-report-6m-\d{4}-\d{2}-\d{2}\.xlsx"/);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.headers['content-encoding']).toBeUndefined();

    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(res.body);
    expect(wb.worksheets.map((w) => w.name)).toEqual([
      'Summary',
      'Transactions',
      'Monthly breakdown',
      'Budgets',
      'Assets & investments',
      'Asset history',
      'Loans',
      'Loan payments',
      'Savings goals',
      'Categories',
      'Accounts',
      'Transfers',
    ]);

    const txs = wb.getWorksheet('Transactions')!;
    expect(txs.getRow(1).getCell(8).value).toBe('Cashflow');
    expect(txs.getRow(1).getCell(12).value).toBe('Account');
    expect(txs.getRow(2).outlineLevel).toBe(1);
    const formulas: string[] = [];
    txs.eachRow((row) => {
      const v = row.getCell(8).value as { formula?: string } | null;
      if (v?.formula) formulas.push(v.formula);
    });
    expect(formulas.length).toBe(7); // 6 months + grand total
    expect(formulas.every((f) => f.startsWith('SUBTOTAL(9,H'))).toBe(true);

    let injected = false;
    txs.eachRow((row) => {
      if (row.getCell(4).value === `'=HYPERLINK("http://evil")`) injected = row.getCell(11).value === `'+cmd`;
    });
    expect(injected).toBe(true);

    expect(wb.getWorksheet('Assets & investments')!.rowCount).toBeGreaterThan(5);
    expect(wb.getWorksheet('Asset history')!.rowCount).toBe(1 + 5 * 6);
    expect((await lastAudit(ledgerId))?.changes).toEqual({ format: 'xlsx', period: '6m' });
  });

  it('keeps json/csv exports and validates params', async () => {
    const json = await owner.get('/api/v1/analytics/export?format=json&period=month');
    expect(json.status).toBe(200);
    expect(json.body.assetValuations).toHaveLength(5);
    expect((await owner.get('/api/v1/analytics/export?format=pdf')).status).toBe(400);
    expect((await owner.get('/api/v1/analytics/export?period=decade')).status).toBe(400);
  });

  it('lets viewers snapshot but not export; hides the ledger from outsiders', async () => {
    const invite = await owner.post(`/api/v1/ledgers/${ledgerId}/invites`, { email: 'viewer@example.com', role: 'viewer' });
    expect(invite.status).toBe(201);
    expect((await viewer.post('/api/v1/invites/accept', { token: invite.body.token })).status).toBe(200);

    const base = `/api/v1/ledgers/${ledgerId}/analytics`;
    const snap = await viewer.get(`${base}/snapshot?period=3m`);
    expect(snap.status).toBe(200);
    expect(snap.body.ledger.id).toBe(ledgerId);
    expect((await viewer.get(`${base}/export?format=xlsx`)).status).toBe(403);
    expect((await viewer.get(`${base}/export?format=json`)).status).toBe(403);
    expect((await outsider.get(`${base}/snapshot`)).status).toBe(404);
    expect((await outsider.get(`${base}/export?format=xlsx`)).status).toBe(404);
  });

  it('lets editors export on the ledger-scoped route', async () => {
    const editor = userClient('export-editor', { email: 'editor@example.com', fullName: 'Editor' });
    const invite = await owner.post(`/api/v1/ledgers/${ledgerId}/invites`, { email: 'editor@example.com', role: 'editor' });
    expect((await editor.post('/api/v1/invites/accept', { token: invite.body.token })).status).toBe(200);
    const res = await editor
      .get(`/api/v1/ledgers/${ledgerId}/analytics/export?format=xlsx&period=month`)
      .buffer(true)
      .parse(binary);
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toContain(XLSX);
  });

  it('exports period-filtered csv with formula escaping and no-store', async () => {
    const csv = await owner.get('/api/v1/analytics/export?format=csv&period=month');
    expect(csv.status).toBe(200);
    expect(csv.headers['cache-control']).toBe('no-store');
    expect(csv.headers['content-disposition']).toMatch(/attachment; filename="mizan-transactions-/);
    expect(csv.text).toContain(`"'=HYPERLINK(""http://evil"")"`);
    expect(csv.text).toContain(`,'+cmd,`);
    const rows = csv.text.trim().split('\n').slice(1);
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.every((r) => r.split(',')[1]!.startsWith(month))).toBe(true);
  });

  it('shows disposed assets only in asset history', async () => {
    const assets = await owner.get('/api/v1/assets');
    const btc = assets.body.items.find((a: { symbol: string }) => a.symbol === 'BTC');
    expect((await owner.delete(`/api/v1/assets/${btc.id}`)).status).toBe(204);
    const wb = await xlsx(await owner.get('/api/v1/analytics/export?format=xlsx&period=month').buffer(true).parse(binary));
    const names: unknown[] = [];
    wb.getWorksheet('Assets & investments')!.eachRow((r) => names.push(r.getCell(1).value));
    expect(names).not.toContain('Bitcoin');
    const history: unknown[][] = [];
    wb.getWorksheet('Asset history')!.eachRow((r) => history.push([r.getCell(2).value, r.getCell(5).value, r.getCell(8).value]));
    expect(history).toContainEqual(['Bitcoin', 'Disposed', 0]);
  });

  it('returns 413 without auditing when over the caps', async () => {
    const before = await exportAuditCount(ledgerId);
    const { maxRows, maxBytes } = EXPORT_LIMITS;
    try {
      EXPORT_LIMITS.maxRows = 1;
      const rows = await owner.get('/api/v1/analytics/export?format=json&period=6m');
      expect(rows.status).toBe(413);
      expect(rows.body.error.message).toMatch(/choose a shorter period/);
      EXPORT_LIMITS.maxRows = maxRows;
      EXPORT_LIMITS.maxBytes = 100;
      expect((await owner.get('/api/v1/analytics/export?format=csv&period=month')).status).toBe(413);
      expect((await owner.get('/api/v1/analytics/export?format=xlsx&period=month')).status).toBe(413);
    } finally {
      Object.assign(EXPORT_LIMITS, { maxRows, maxBytes });
    }
    expect(await exportAuditCount(ledgerId)).toBe(before);
  });
});

describe('edge cases', () => {
  const u = userClient('export-edges');

  it('exports an empty ledger with cached formula results', async () => {
    const res = await u.get('/api/v1/analytics/export?format=xlsx').buffer(true).parse(binary);
    expect(res.status).toBe(200);
    const wb = await xlsx(res);
    expect(wb.worksheets).toHaveLength(12);
    const broken: string[] = [];
    wb.eachSheet((ws) =>
      ws.eachRow((row) =>
        row.eachCell((cell) => {
          const v = cell.value as { formula?: string; result?: unknown } | null;
          if (v?.formula && typeof v.result !== 'number') broken.push(`${ws.name}!${cell.address}`);
        }),
      ),
    );
    expect(broken).toEqual([]);
    const totals: unknown[] = [];
    wb.getWorksheet('Monthly breakdown')!.eachRow((r) => totals.push(r.getCell(1).value));
    expect(totals).toEqual(['Type', 'Expense total', 'Income total']);
  });

  it('caches Monthly breakdown totals', async () => {
    await u.post('/api/v1/transactions', { type: 'expense', amount: 40, title: 'Lunch' });
    await u.post('/api/v1/transactions', { type: 'income', amount: 100, title: 'Gift' });
    const wb = await xlsx(await u.get('/api/v1/analytics/export?format=xlsx&period=month').buffer(true).parse(binary));
    const ws = wb.getWorksheet('Monthly breakdown')!;
    const expenseTotal = ws.getRow(3).getCell(3).value as { formula: string; result: number };
    expect(ws.getRow(3).getCell(1).value).toBe('Expense total');
    expect(expenseTotal).toMatchObject({ formula: 'SUM(C2:C2)', result: 40 });
  });

  it('rolls small categories into "Other" in the snapshot', async () => {
    const extra = await u.post('/api/v1/categories', { name: 'Pets', type: 'expense' });
    const extra2 = await u.post('/api/v1/categories', { name: 'Gifts', type: 'expense' });
    const cats = (await u.get('/api/v1/categories?type=expense')).body.items as { id: string }[];
    expect(cats.length).toBeGreaterThanOrEqual(10);
    for (const [i, c] of cats.entries()) {
      await u.post('/api/v1/transactions', { type: 'expense', amount: 100 - i, title: `Spend ${i}`, categoryId: c.id });
    }
    const s = (await u.get('/api/v1/analytics/snapshot?period=month')).body;
    expect(s.topCategories).toHaveLength(9);
    const other = s.topCategories.at(-1);
    expect(other).toMatchObject({ categoryId: null, name: 'Other' });
    // 10+ named categories plus the uncategorized lunch: everything past the top 8 is rolled up.
    expect(other.txCount).toBe(cats.length + 1 - 8);
    const sum = s.topCategories.reduce((acc: number, c: { amount: number }) => acc + c.amount, 0);
    expect(sum).toBeCloseTo(s.cashflow.totalExpense, 2);
    expect([extra.status, extra2.status]).toEqual([201, 201]);
  });

  it('keeps net worth consistent with a loan that starts in the future', async () => {
    const start = new Date(Date.now() + 120 * 86_400_000).toISOString();
    const loan = await u.post('/api/v1/loans', { name: 'Future', principalAmount: 5000, interestRate: 5, termMonths: 24, startDate: start });
    expect(loan.status).toBe(201);
    const o = (await u.get('/api/v1/analytics/overview')).body;
    expect(o.totalLiabilities).toBe(5000);
    expect(o.netWorthTrend.at(-1).netWorth).toBe(o.netWorth);
    expect(o.netWorthTrend.at(-2).netWorth).toBe(0);
  });

  it('handles far-future months without hanging', async () => {
    expect((await u.get('/api/v1/analytics/overview?month=9999-12')).status).toBe(400);
    const res = await u.get('/api/v1/analytics/overview?month=9999-11');
    expect(res.status).toBe(200);
    expect(res.body.netWorthTrend).toHaveLength(6);
  });
});

describe('accounts in exports', () => {
  const u = userClient('export-accounts', { email: 'accounts@example.com', fullName: 'Accounts' });
  const past = '2020-01-15T12:00:00.000Z';
  let cash = '';
  let savings = '';

  beforeAll(async () => {
    cash = (await u.post('/api/v1/accounts', { name: '=Cash wallet', kind: 'cash', balance: 100 })).body.id;
    savings = (await u.post('/api/v1/accounts', { name: 'Savings', kind: 'bank', balance: 0 })).body.id;
    const old = (await u.post('/api/v1/accounts', { name: 'Old wallet', kind: 'wallet', balance: 0 })).body.id;
    expect((await u.patch(`/api/v1/accounts/${old}`, { archived: true })).status).toBe(200);
    await u.post('/api/v1/transactions', { type: 'expense', amount: 10, title: 'Coffee', accountId: cash });
    await u.post('/api/v1/transactions', { type: 'expense', amount: 7, title: 'Bus' });
    await u.post('/api/v1/transfers', { fromAccountId: cash, toAccountId: savings, amount: 30, note: 'Save' });
    await u.post('/api/v1/transfers', { fromAccountId: cash, toAccountId: savings, amount: 5, date: past });
  });

  it('CSV gets a trailing account column; a null account means the default account', async () => {
    const csv = (await u.get('/api/v1/analytics/export?format=csv&period=all')).text;
    const [header, ...rows] = csv.trim().split('\n');
    expect(header!.endsWith(',addedBy,account')).toBe(true);
    expect(rows.find((r) => r.includes(',Coffee,'))!.endsWith(",'=Cash wallet")).toBe(true);
    expect(rows.find((r) => r.includes(',Bus,'))!.endsWith(',Main account')).toBe(true);
  });

  it('xlsx: Account column is last, Accounts and Transfers sheets hold rows and escape text', async () => {
    const json = (await u.get('/api/v1/analytics/export?format=json&period=all')).body;
    const wb = await xlsx(await u.get('/api/v1/analytics/export?format=xlsx&period=all').buffer(true).parse(binary));
    expect(wb.worksheets.map((w) => w.name).slice(-3)).toEqual(['Categories', 'Accounts', 'Transfers']);

    const txs = wb.getWorksheet('Transactions')!;
    expect(txs.getRow(1).getCell(12).value).toBe('Account');
    const accountOf: Record<string, unknown> = {};
    txs.eachRow((r, n) => {
      if (n > 1) accountOf[String(r.getCell(4).value)] = r.getCell(12).value;
    });
    expect(accountOf.Coffee).toBe("'=Cash wallet");
    expect(accountOf.Bus).toBe('Main account');

    const accRows: unknown[][] = [];
    wb.getWorksheet('Accounts')!.eachRow((r, n) => {
      if (n > 1) accRows.push([1, 2, 3, 4].map((c) => r.getCell(c).value));
    });
    expect(accRows).toContainEqual(["'=Cash wallet", 'Cash', 55, 'Active']);
    expect(accRows).toContainEqual(['Savings', 'Bank', 35, 'Active']);
    expect(accRows).toContainEqual(['Old wallet', 'Wallet', 0, 'Archived']);
    const main = json.accounts.find((a: { isDefault: boolean }) => a.isDefault);
    expect(accRows.find((r) => r[0] === main.name)![2]).toBe(main.needsBalance ? 'Not confirmed' : main.balance);

    const transfers: unknown[][] = [];
    wb.getWorksheet('Transfers')!.eachRow((r, n) => {
      if (n > 1) transfers.push([2, 3, 4, 5].map((c) => r.getCell(c).value));
    });
    expect(transfers).toHaveLength(2);
    expect(transfers).toContainEqual(['Transfer', "'=Cash wallet", 'Savings', 30]);
  });

  it('period filters transfers (json and xlsx) while balances stay current', async () => {
    const month = (await u.get('/api/v1/analytics/export?format=json&period=month')).body;
    expect(month.accountMovements).toHaveLength(1);
    expect(month.accountMovements[0]).toMatchObject({ kind: 'transfer', amount: 30, fromAccountName: '=Cash wallet', toAccountName: 'Savings' });
    expect(month.accounts.find((a: { name: string }) => a.name === '=Cash wallet').balance).toBe(55);
    expect((await u.get('/api/v1/analytics/export?format=json&period=all')).body.accountMovements).toHaveLength(2);

    const wb = await xlsx(await u.get('/api/v1/analytics/export?format=xlsx&period=month').buffer(true).parse(binary));
    expect(wb.getWorksheet('Transfers')!.rowCount).toBe(2);
  });

  it('JSON carries accounts (archived included) and movements without user identifiers', async () => {
    const body = (await u.get('/api/v1/analytics/export?format=json&period=all')).body;
    expect(body.accounts.map((a: { name: string }) => a.name).sort()).toEqual(['=Cash wallet', 'Main account', 'Old wallet', 'Savings'].sort());
    expect(body.accounts.find((a: { name: string }) => a.name === 'Old wallet').archivedAt).not.toBeNull();
    for (const row of [...body.accounts, ...body.accountMovements]) {
      expect(Object.keys(row).some((k) => /user|clerk/i.test(k))).toBe(false);
    }
  });
});
