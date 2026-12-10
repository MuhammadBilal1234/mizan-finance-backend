import ExcelJS from 'exceljs';
import { currentMonth, monthIndex, monthKey, monthLabel, monthList, type Period } from '../lib/dates.js';
import { HttpError } from '../lib/http.js';
import { round2 } from '../lib/money.js';
import type { exportAll } from './analytics.js';
import type { NetWorthPoint } from './valuations.js';

type ExportData = Awaited<ReturnType<typeof exportAll>>;
type Value = ExcelJS.CellValue;

// Exact ARGB values from mobile/lib/core/theme/mizan_colors.dart ("Ledger" design system).
const C = {
  pine: 'FF115E49',
  paper: 'FFF6F4EF',
  surface: 'FFFFFFFF',
  hairline: 'FFE7E3DA',
  ink: 'FF14171A',
  textSecondary: 'FF5C636B',
  income: 'FF0F7A5A',
  expense: 'FFC93B2B',
  warning: 'FFB96B0B',
};
const FONT = 'Manrope';
const PCT = '0.00%';
const DATE = 'yyyy-mm-dd';
const QTY = '#,##0.######';

const SYMBOLS: Record<string, string> = { USD: '$', EUR: '€', GBP: '£', JPY: '¥', INR: '₹', CAD: 'CA$', AUD: 'A$', PKR: 'Rs ' };

/** Excel number format for a ledger's ISO-4217 currency (unknown codes print the code). */
export function currencyFormat(code: string): string {
  const s = SYMBOLS[code] ?? `${code} `;
  return `"${s}"#,##0.00;-"${s}"#,##0.00`;
}

/** Spreadsheet formula-injection guard: text that a spreadsheet could evaluate is prefixed with '. */
export const safeText = (s: string): string => (/^\s*[=+\-@]|^[\t\r\n]/.test(s) ? `'${s}` : s);

const cap = (s: string) => (s ? s[0]!.toUpperCase() + s.slice(1).replace(/_/g, ' ') : s);
const CLASS_LABELS: Record<string, string> = { etf: 'ETF' };
const classLabel = (c: string) => CLASS_LABELS[c] ?? cap(c);
const frac = (part: number, whole: number) => (whole > 0 ? part / whole : 0);

interface ColSpec {
  header: string;
  fmt?: string;
  /** Ink positive values income-green and negative values expense-red. */
  signed?: boolean;
}

const subtotal = (col: string, from: number, to: number, result: number): Value => ({
  formula: `SUBTOTAL(9,${col}${from}:${col}${to})`,
  result: round2(result),
});

/** Data table with the shared house style: pine header, frozen header row, autofilter, zebra, hairlines. */
function table(wb: ExcelJS.Workbook, name: string, cols: ColSpec[]) {
  const ws = wb.addWorksheet(name, { views: [{ state: 'frozen', ySplit: 1 }] });
  ws.properties.outlineProperties = { summaryBelow: true, summaryRight: false };
  const widths = cols.map((c) => c.header.length + 2);
  let zebra = 0;

  const header = ws.addRow(cols.map((c) => c.header));
  header.font = { name: FONT, bold: true, color: { argb: C.surface } };
  header.eachCell((cell) => {
    cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: C.pine } };
    cell.border = { bottom: { style: 'thin', color: { argb: C.pine } } };
  });
  ws.autoFilter = { from: { row: 1, column: 1 }, to: { row: 1, column: cols.length } };

  const add = (values: Value[], opts: { level?: number; total?: boolean } = {}) => {
    const row = ws.addRow(values.map((v) => (typeof v === 'string' ? safeText(v) : v)));
    if (opts.level) row.outlineLevel = opts.level;
    const fill = opts.total ? C.paper : zebra++ % 2 ? C.paper : C.surface;
    cols.forEach((spec, i) => {
      const cell = row.getCell(i + 1);
      const v = values[i];
      const n = typeof v === 'number' ? v : (v as ExcelJS.CellFormulaValue | null)?.result;
      cell.font = {
        name: FONT,
        bold: !!opts.total,
        color: { argb: spec.signed && typeof n === 'number' && n !== 0 ? (n > 0 ? C.income : C.expense) : C.ink },
      };
      cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: fill } };
      cell.border = {
        top: opts.total ? { style: 'thin', color: { argb: C.ink } } : undefined,
        bottom: { style: 'hair', color: { argb: C.hairline } },
      };
      if (spec.fmt) cell.numFmt = spec.fmt;
      const len = v instanceof Date ? 10 : typeof v === 'number' || typeof n === 'number' ? 14 : typeof v === 'string' ? v.length : 0;
      widths[i] = Math.max(widths[i]!, len + 2);
    });
    return row;
  };

  /**
   * Detail rows in collapsible outline groups, each closed by a bold SUBTOTAL row,
   * then a grand total (SUBTOTAL skips the nested subtotals).
   */
  const grouped = (groups: { label: string; rows: Value[][] }[], sumCols: number[]) => {
    const first = ws.rowCount + 1;
    const grand = new Map<number, number>(sumCols.map((i) => [i, 0]));
    for (const g of groups) {
      const from = ws.rowCount + 1;
      for (const r of g.rows) add(r, { level: 1 });
      const to = ws.rowCount;
      const totals: Value[] = cols.map(() => null);
      totals[0] = g.label;
      for (const i of sumCols) {
        const s = g.rows.reduce((acc, r) => acc + ((r[i] as number) ?? 0), 0);
        grand.set(i, grand.get(i)! + s);
        totals[i] = subtotal(ws.getColumn(i + 1).letter, from, to, s);
      }
      add(totals, { total: true });
    }
    if (groups.length > 0) totalRow('Grand total', sumCols, first, (i) => grand.get(i)!);
  };

  /** Bold SUBTOTAL row over every data row written so far (from `from`). */
  const totalRow = (label: string, sumCols: number[], from: number, result: (i: number) => number) => {
    const to = ws.rowCount;
    const values: Value[] = cols.map(() => null);
    values[0] = label;
    for (const i of sumCols) values[i] = subtotal(ws.getColumn(i + 1).letter, from, to, result(i));
    add(values, { total: true });
  };

  const done = () => {
    widths.forEach((w, i) => (ws.getColumn(i + 1).width = Math.min(48, Math.max(10, w))));
  };

  return { ws, add, grouped, totalRow, done };
}

/** Groups rows (already sorted newest-first) by a key, preserving order. */
function groupBy<T>(items: T[], key: (t: T) => string): [string, T[]][] {
  const map = new Map<string, T[]>();
  for (const it of items) {
    const k = key(it);
    if (!map.has(k)) map.set(k, []);
    map.get(k)!.push(it);
  }
  return [...map.entries()];
}

/** "All time" spans every month with data (at least the current month). */
export const MAX_ALL_TIME_MONTHS = 600;

export function allTimePeriod(data: ExportData, now = new Date()): Period {
  const keys = [
    currentMonth(now),
    ...data.transactions.map((t) => monthKey(t.date)),
    ...data.loanPayments.map((p) => monthKey(p.paymentDate)),
    ...data.budgets.map((b) => b.month),
    ...data.assetValuations.map((v) => v.month),
  ].sort((a, b) => monthIndex(a) - monthIndex(b));
  const startMonth = keys[0]!;
  const endMonth = keys[keys.length - 1]!;
  // Typo dates (year 1900 / 3500) would otherwise create thousands of month columns.
  if (monthIndex(endMonth) - monthIndex(startMonth) + 1 > MAX_ALL_TIME_MONTHS) {
    throw new HttpError(413, 'Export spans more than 50 years; choose a shorter period');
  }
  return { key: 'all', label: 'All time', startMonth, endMonth, months: monthList(startMonth, endMonth) };
}

export interface WorkbookInput {
  data: ExportData;
  period: Period;
  /** Month-end net worth aligned with `period.months`. */
  netWorth: NetWorthPoint[];
  generatedAt: Date;
}

export async function buildWorkbookBuffer({ data, period, netWorth, generatedAt }: WorkbookInput): Promise<Buffer> {
  const money = currencyFormat(data.ledger.currency);
  const wb = new ExcelJS.Workbook();
  wb.creator = 'Mizan';
  wb.created = generatedAt;

  const catName = new Map(data.categories.map((c) => [c.id, c.name]));
  const loanName = new Map(data.loans.map((l) => [l.id, l.name]));
  const accountName = new Map(data.accounts.map((a) => [a.id, a.name]));
  const defaultAccountName = data.accounts.find((a) => a.isDefault)?.name ?? '';

  // In-memory monthly cashflow and per-category spend (transactions are already period-filtered).
  const flow = new Map(period.months.map((m) => [m, { income: 0, expense: 0 }]));
  const byCat = new Map<string, { type: 'income' | 'expense'; name: string; months: Map<string, number> }>();
  const spent = new Map<string, number>();
  for (const t of data.transactions) {
    const m = monthKey(t.date);
    const f = flow.get(m);
    if (f) f[t.type] += t.amount;
    const key = `${t.type}|${t.categoryId ?? ''}`;
    const c = byCat.get(key) ?? { type: t.type, name: t.categoryName ?? 'Uncategorized', months: new Map() };
    c.months.set(m, (c.months.get(m) ?? 0) + t.amount);
    byCat.set(key, c);
    if (t.type === 'expense' && t.categoryId) spent.set(`${m}|${t.categoryId}`, (spent.get(`${m}|${t.categoryId}`) ?? 0) + t.amount);
  }

  // 1. Summary
  {
    const ws = wb.addWorksheet('Summary');
    ws.getColumn(1).width = 24;
    for (let i = 2; i <= 8; i++) ws.getColumn(i).width = 17;
    const label = (r: ExcelJS.Row) => (r.font = { name: FONT, color: { argb: C.ink } });
    const title = ws.addRow(['Mizan report']);
    title.font = { name: FONT, bold: true, size: 16, color: { argb: C.pine } };
    for (const [k, v] of [
      ['Ledger', data.ledger.name],
      ['Currency', data.ledger.currency],
      ['Period', period.label],
      ['Generated', generatedAt.toISOString().slice(0, 10)],
    ]) {
      const r = ws.addRow([k, safeText(v!)]);
      label(r);
      r.getCell(1).font = { name: FONT, color: { argb: C.textSecondary } };
    }
    ws.addRow([]);
    ws.addRow(['Key figures']).font = { name: FONT, bold: true, color: { argb: C.pine } };
    const end = netWorth[netWorth.length - 1];
    const income = round2([...flow.values()].reduce((s, f) => s + f.income, 0));
    const expense = round2([...flow.values()].reduce((s, f) => s + f.expense, 0));
    const kpis: [string, number, string][] = [
      ['Net worth', end?.netWorth ?? 0, money],
      ['Total assets', end?.totalAssets ?? 0, money],
      ['Total liabilities', end?.totalLiabilities ?? 0, money],
      ['Total income', income, money],
      ['Total expenses', expense, money],
      ['Net savings', round2(income - expense), money],
      ['Savings rate', frac(income - expense, income), PCT],
    ];
    for (const [k, v, fmt] of kpis) {
      const r = ws.addRow([k, v]);
      label(r);
      r.getCell(2).numFmt = fmt;
      r.getCell(2).font = { name: FONT, bold: true, color: { argb: C.ink } };
    }
    ws.addRow([]);
    const head = ws.addRow(['Month', 'Income', 'Expenses', 'Net savings', 'Savings rate', 'Total assets', 'Total liabilities', 'Net worth']);
    head.font = { name: FONT, bold: true, color: { argb: C.surface } };
    head.eachCell((c) => (c.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: C.pine } }));
    period.months.forEach((m, i) => {
      const f = flow.get(m)!;
      const nw = netWorth[i];
      const net = round2(f.income - f.expense);
      const r = ws.addRow([monthLabel(m), round2(f.income), round2(f.expense), net, frac(net, f.income), nw?.totalAssets ?? 0, nw?.totalLiabilities ?? 0, nw?.netWorth ?? 0]);
      label(r);
      r.eachCell((c, col) => {
        if (col > 1) c.numFmt = col === 5 ? PCT : money;
        c.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: i % 2 ? C.paper : C.surface } };
        c.border = { bottom: { style: 'hair', color: { argb: C.hairline } } };
      });
      r.getCell(4).font = { name: FONT, color: { argb: net >= 0 ? C.income : C.expense } };
    });
  }

  // 2. Transactions
  {
    const t = table(wb, 'Transactions', [
      { header: 'Month' },
      { header: 'Date', fmt: DATE },
      { header: 'Type' },
      { header: 'Title' },
      { header: 'Category' },
      { header: 'Payment method' },
      { header: 'Amount', fmt: money },
      { header: 'Cashflow', fmt: money, signed: true },
      { header: 'Recurring' },
      { header: 'Added by' },
      { header: 'Note' },
      { header: 'Account' },
    ]);
    t.grouped(
      groupBy(data.transactions, (x) => monthKey(x.date)).map(([m, rows]) => ({
        label: `${monthLabel(m)} total`,
        rows: rows.map((x) => [
          m,
          x.date,
          cap(x.type),
          x.title,
          x.categoryName ?? 'Uncategorized',
          cap(x.paymentMethod),
          x.amount,
          x.type === 'income' ? x.amount : -x.amount,
          x.isRecurring ? cap(x.recurringInterval ?? 'yes') : 'No',
          x.createdByName,
          x.note,
          // NULL account_id means the ledger's default account.
          x.accountId ? (accountName.get(x.accountId) ?? '') : defaultAccountName,
        ]),
      })),
      [7],
    );
    t.done();
  }

  // 3. Monthly breakdown
  {
    const cols: ColSpec[] = [
      { header: 'Type' },
      { header: 'Category' },
      ...period.months.map((m) => ({ header: monthLabel(m), fmt: money })),
      { header: 'Period total', fmt: money },
      { header: 'Monthly avg', fmt: money },
    ];
    const t = table(wb, 'Monthly breakdown', cols);
    const firstMonthCol = t.ws.getColumn(3).letter;
    const lastMonthCol = t.ws.getColumn(2 + period.months.length).letter;
    for (const type of ['expense', 'income'] as const) {
      const cats = [...byCat.values()]
        .filter((c) => c.type === type)
        .map((c) => ({ ...c, total: [...c.months.values()].reduce((s, v) => s + v, 0) }))
        .sort((a, b) => b.total - a.total);
      const from = t.ws.rowCount + 1;
      // Cached results so previewers that don't recalculate (Quick Look, Android) still show totals.
      const colTotals = new Array<number>(cols.length - 2).fill(0);
      for (const c of cats) {
        const r = t.ws.rowCount + 1;
        const vals = period.months.map((m) => round2(c.months.get(m) ?? 0));
        [...vals, c.total, c.total / period.months.length].forEach((v, i) => (colTotals[i]! += v));
        t.add([
          cap(type),
          c.name,
          ...vals,
          { formula: `SUM(${firstMonthCol}${r}:${lastMonthCol}${r})`, result: round2(c.total) },
          { formula: `AVERAGE(${firstMonthCol}${r}:${lastMonthCol}${r})`, result: round2(c.total / period.months.length) },
        ]);
      }
      const to = t.ws.rowCount;
      const totals: Value[] = [`${cap(type)} total`, null];
      for (let i = 2; i < cols.length; i++) {
        const col = t.ws.getColumn(i + 1).letter;
        totals.push(cats.length ? { formula: `SUM(${col}${from}:${col}${to})`, result: round2(colTotals[i - 2]!) } : 0);
      }
      t.add(totals, { total: true });
    }
    t.done();
  }

  // 4. Budgets
  {
    const t = table(wb, 'Budgets', [
      { header: 'Month' },
      { header: 'Category' },
      { header: 'Limit', fmt: money },
      { header: 'Spent', fmt: money },
      { header: 'Remaining', fmt: money, signed: true },
      { header: '% used', fmt: PCT },
      { header: 'Status' },
    ]);
    t.grouped(
      groupBy(data.budgets, (b) => b.month).map(([m, rows]) => ({
        label: `${monthLabel(m)} total`,
        rows: rows.map((b) => {
          const s = round2(spent.get(`${m}|${b.categoryId}`) ?? 0);
          const used = frac(s, b.limitAmount);
          // Same thresholds as budgetsWithSpend.
          const status = used * 100 > 95 ? 'Over' : used * 100 >= 75 ? 'Warning' : 'On track';
          return [m, catName.get(b.categoryId) ?? 'Uncategorized', b.limitAmount, s, round2(b.limitAmount - s), used, status];
        }),
      })),
      [2, 3, 4],
    );
    t.ws.getColumn(7).eachCell((cell, row) => {
      if (row === 1) return;
      const ink = cell.value === 'Over' ? C.expense : cell.value === 'Warning' ? C.warning : cell.value === 'On track' ? C.income : null;
      if (ink) cell.font = { name: FONT, bold: true, color: { argb: ink } };
    });
    t.done();
  }

  // 5. Assets & investments (active only)
  {
    const active = data.assets.filter((a) => !a.disposedAt);
    const total = active.reduce((s, a) => s + a.currentValue, 0);
    const t = table(wb, 'Assets & investments', [
      { header: 'Name' },
      { header: 'Symbol' },
      { header: 'Class' },
      { header: 'Quantity', fmt: QTY },
      { header: 'Cost basis', fmt: money },
      { header: 'Current value', fmt: money },
      { header: 'Gain/loss', fmt: money, signed: true },
      { header: 'ROI %', fmt: PCT },
      { header: 'Allocation %', fmt: PCT },
      { header: 'Last valued', fmt: DATE },
      { header: 'Notes' },
    ]);
    const groups = groupBy(
      [...active].sort((a, b) => b.currentValue - a.currentValue),
      (a) => a.assetClass,
    ).sort((a, b) => b[1].reduce((s, x) => s + x.currentValue, 0) - a[1].reduce((s, x) => s + x.currentValue, 0));
    t.grouped(
      groups.map(([cls, rows]) => ({
        label: `${classLabel(cls)} total`,
        rows: rows.map((a) => {
          const gain = round2(a.currentValue - a.costBasis);
          return [a.name, a.symbol, classLabel(a.assetClass), a.quantity, a.costBasis, a.currentValue, gain, frac(gain, a.costBasis), frac(a.currentValue, total), a.lastValuedAt, a.notes];
        }),
      })),
      [4, 5, 6],
    );
    t.ws.addRow([]);
    t.ws.addRow([`Values as of ${generatedAt.toISOString().slice(0, 10)}`]).font = { name: FONT, italic: true, color: { argb: C.textSecondary } };
    t.done();
  }

  // 6. Asset history
  {
    const t = table(wb, 'Asset history', [
      { header: 'Month' },
      { header: 'Asset' },
      { header: 'Symbol' },
      { header: 'Class' },
      { header: 'Status' },
      { header: 'Quantity', fmt: QTY },
      { header: 'Cost basis', fmt: money },
      { header: 'Value', fmt: money },
      { header: 'Recorded at', fmt: DATE },
    ]);
    for (const v of data.assetValuations) {
      t.add([v.month, v.assetName, v.symbol, classLabel(v.assetClass), v.disposedAt ? 'Disposed' : 'Active', v.quantity, v.costBasis, v.value, v.recordedAt]);
    }
    t.done();
  }

  // 7. Loans
  {
    const t = table(wb, 'Loans', [
      { header: 'Name' },
      { header: 'Lender' },
      { header: 'Type' },
      { header: 'Status' },
      { header: 'Principal', fmt: money },
      { header: 'Remaining', fmt: money },
      { header: 'APR %', fmt: PCT },
      { header: 'Monthly EMI', fmt: money },
      { header: 'Payoff %', fmt: PCT },
      { header: 'Next due', fmt: DATE },
    ]);
    // Paid-off loans owe nothing and need no EMI, so they add 0 to the totals (matches net-worth liabilities).
    const rows = data.loans.map((l) => {
      const active = l.status === 'active';
      return [
        l.name, l.lender, cap(l.loanType), cap(l.status), l.principalAmount, active ? l.remainingBalance : 0,
        l.interestRate / 100, active ? l.monthlyPayment : 0, frac(l.principalAmount - (active ? l.remainingBalance : 0), l.principalAmount),
        active ? l.nextDueDate : null,
      ] as Value[];
    });
    rows.forEach((r) => t.add(r));
    if (rows.length) t.totalRow('Total', [4, 5, 7], 2, (i) => rows.reduce((s, r) => s + (r[i] as number), 0));
    t.done();
  }

  // 8. Loan payments
  {
    const t = table(wb, 'Loan payments', [
      { header: 'Month' },
      { header: 'Payment date', fmt: DATE },
      { header: 'Loan' },
      { header: 'Amount', fmt: money },
      { header: 'Principal paid', fmt: money },
      { header: 'Interest paid', fmt: money },
      { header: 'Note' },
    ]);
    t.grouped(
      groupBy(data.loanPayments, (p) => monthKey(p.paymentDate)).map(([m, rows]) => ({
        label: `${monthLabel(m)} total`,
        rows: rows.map((p) => [m, p.paymentDate, loanName.get(p.loanId) ?? 'Loan', p.amount, p.principalPaid, p.interestPaid, p.note]),
      })),
      [3, 4, 5],
    );
    t.done();
  }

  // 9. Savings goals
  {
    const t = table(wb, 'Savings goals', [
      { header: 'Name' },
      { header: 'Current', fmt: money },
      { header: 'Target', fmt: money },
      { header: 'Remaining', fmt: money },
      { header: 'Progress %', fmt: PCT },
      { header: 'Deadline', fmt: DATE },
    ]);
    const rows = data.savingsGoals.map((g) => {
      const remaining = round2(Math.max(0, g.targetAmount - g.currentAmount));
      return [g.name, g.currentAmount, g.targetAmount, remaining, Math.min(1, frac(g.currentAmount, g.targetAmount)), g.deadline] as Value[];
    });
    rows.forEach((r) => t.add(r));
    if (rows.length) t.totalRow('Total', [1, 2, 3], 2, (i) => rows.reduce((s, r) => s + (r[i] as number), 0));
    t.done();
  }

  // 10. Categories
  {
    const t = table(wb, 'Categories', [{ header: 'Name' }, { header: 'Type' }, { header: 'Default' }, { header: 'Icon' }, { header: 'Color' }]);
    for (const c of data.categories) t.add([c.name, cap(c.type), c.isDefault ? 'Yes' : 'No', c.icon, c.color]);
    t.done();
  }

  // 11. Accounts (balances are current, not period-filtered)
  {
    const t = table(wb, 'Accounts', [
      { header: 'Name' },
      { header: 'Type' },
      { header: 'Balance', fmt: money, signed: true },
      { header: 'Status' },
    ]);
    for (const a of data.accounts) {
      t.add([a.name, cap(a.kind), a.openingBalance === null ? 'Not confirmed' : a.balance, a.archivedAt ? 'Archived' : 'Active']);
    }
    t.done();
  }

  // 12. Transfers and balance adjustments
  {
    const t = table(wb, 'Transfers', [
      { header: 'Date', fmt: DATE },
      { header: 'Type' },
      { header: 'From' },
      { header: 'To' },
      { header: 'Amount', fmt: money },
      { header: 'Note' },
    ]);
    for (const m of data.accountMovements) {
      t.add([m.date, cap(m.kind), m.fromAccountName ?? '', m.toAccountName ?? '', m.amount, m.note ?? '']);
    }
    t.done();
  }

  return Buffer.from(await wb.xlsx.writeBuffer());
}
