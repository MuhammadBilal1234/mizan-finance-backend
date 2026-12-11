import { describe, expect, it } from 'vitest';
import { HttpError } from '../../src/lib/http.js';
import { monthKey, monthList, resolvePeriod } from '../../src/lib/dates.js';
import { csvCell } from '../../src/services/analytics.js';
import { allTimePeriod, currencyFormat, safeText } from '../../src/services/excelExport.js';
import { carryForwardTotals, loanBalanceAt } from '../../src/services/valuations.js';

describe('carryForwardTotals', () => {
  const months = ['2026-01', '2026-02', '2026-03', '2026-04'];

  it('carries the latest valuation forward across gaps and assumes the first value before it', () => {
    const vals = [
      { assetId: 'a', month: '2026-02', value: 100 },
      { assetId: 'a', month: '2026-04', value: 150 },
      { assetId: 'b', month: '2026-03', value: 50.25 },
    ];
    expect(carryForwardTotals(vals, months)).toEqual([150.25, 150.25, 150.25, 200.25]);
  });

  it('drops a disposed asset to zero from its disposal month', () => {
    const vals = [
      { assetId: 'a', month: '2026-01', value: 1000 },
      { assetId: 'a', month: '2026-03', value: 0 },
    ];
    expect(carryForwardTotals(vals, months)).toEqual([1000, 1000, 0, 0]);
  });

  it('counts valuations recorded before the window', () => {
    expect(carryForwardTotals([{ assetId: 'a', month: '2025-06', value: 7 }], months)).toEqual([7, 7, 7, 7]);
  });
});

describe('loanBalanceAt', () => {
  const loan = {
    id: 'L',
    principalAmount: 1000,
    remainingBalance: 600,
    startDate: new Date('2026-01-15T00:00:00Z'),
    status: 'active' as const,
  };
  const payments = [
    { loanId: 'L', principalPaid: 200, paymentDate: new Date('2026-02-15T00:00:00Z') },
    { loanId: 'L', principalPaid: 200, paymentDate: new Date('2026-03-15T00:00:00Z') },
    { loanId: 'other', principalPaid: 999, paymentDate: new Date('2026-03-15T00:00:00Z') },
  ];

  const now = new Date('2026-12-09T00:00:00Z');

  it('follows a balance corrected above the principal', () => {
    const corrected = { ...loan, remainingBalance: 1200 };
    expect(loanBalanceAt(corrected, payments, '2026-02', now)).toBe(1400);
  });

  it('is 0 before the loan starts', () => {
    expect(loanBalanceAt(loan, payments, '2025-12', now)).toBe(0);
  });

  it('adds back principal repaid after the month end', () => {
    expect(loanBalanceAt(loan, payments, '2026-01', now)).toBe(1000);
    expect(loanBalanceAt(loan, payments, '2026-02', now)).toBe(800);
    expect(loanBalanceAt(loan, payments, '2026-03', now)).toBe(600);
  });

  it('clamps to principal', () => {
    expect(loanBalanceAt({ ...loan, remainingBalance: 700 }, payments, '2026-01', now)).toBe(1000);
  });

  it('reconstructs paid-off loans from 0 today', () => {
    const paid = { ...loan, remainingBalance: 0, status: 'paid_off' as const };
    const all = [...payments, { loanId: 'L', principalPaid: 600, paymentDate: new Date('2026-04-15T00:00:00Z') }];
    expect(loanBalanceAt(paid, all, '2026-03', now)).toBe(600);
    expect(loanBalanceAt(paid, all, '2026-04', now)).toBe(0);
  });
});

describe('loanBalanceAt around the current month', () => {
  const now = new Date('2026-12-09T00:00:00Z');
  const future = {
    id: 'F',
    principalAmount: 5000,
    remainingBalance: 5000,
    startDate: new Date('2027-03-01T00:00:00Z'),
    status: 'active' as const,
  };

  it('uses the live balance for the current month even if the loan starts later', () => {
    expect(loanBalanceAt(future, [], '2026-12', now)).toBe(5000);
    expect(loanBalanceAt(future, [], '2026-11', now)).toBe(0);
  });

  it('ignores future-dated payments for the current month', () => {
    const pays = [{ loanId: 'F', principalPaid: 400, paymentDate: new Date('2027-01-15T00:00:00Z') }];
    expect(loanBalanceAt({ ...future, remainingBalance: 4600, startDate: new Date('2026-01-01T00:00:00Z') }, pays, '2026-12', now)).toBe(4600);
  });
});

describe('month math far from today', () => {
  it('pads years and lists months across the year-10000 boundary without looping forever', () => {
    expect(monthKey(new Date(Date.UTC(500, 0, 1)))).toBe('0500-01');
    expect(monthList('9999-11', '10000-02')).toEqual(['9999-11', '9999-12', '10000-01', '10000-02']);
    expect(monthList('2026-03', '2026-01')).toEqual([]);
  });

  it('caps the all-time export span', () => {
    const data = {
      transactions: [{ date: new Date(Date.UTC(1900, 0, 1)) }, { date: new Date(Date.UTC(9999, 11, 1)) }],
      loanPayments: [],
      budgets: [],
      assetValuations: [],
    } as never;
    const t0 = Date.now();
    let err: unknown;
    try {
      allTimePeriod(data);
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(HttpError);
    expect((err as HttpError).status).toBe(413);
    expect(Date.now() - t0).toBeLessThan(1000);
  });
});

describe('export helpers', () => {
  it('escapes spreadsheet formula injection', () => {
    expect(safeText('=HYPERLINK("x")')).toBe(`'=HYPERLINK("x")`);
    expect(safeText('+1')).toBe(`'+1`);
    expect(safeText('-2')).toBe(`'-2`);
    expect(safeText('@SUM(A1)')).toBe(`'@SUM(A1)`);
    expect(safeText('\tx')).toBe(`'\tx`);
    expect(safeText('\n=1')).toBe(`'\n=1`);
    expect(safeText('  =cmd')).toBe(`'  =cmd`);
    expect(safeText('Groceries')).toBe('Groceries');
    expect(csvCell('  @x')).toBe(`'  @x`);
    expect(csvCell('\n=1')).toBe(`"'\n=1"`);
  });

  it('maps currencies to number formats', () => {
    expect(currencyFormat('USD')).toBe('"$"#,##0.00;-"$"#,##0.00');
    expect(currencyFormat('AED')).toBe('"AED "#,##0.00;-"AED "#,##0.00');
  });

  it('resolves report periods in UTC', () => {
    const now = new Date('2026-03-10T00:00:00Z');
    expect(resolvePeriod('month', now)).toMatchObject({ startMonth: '2026-03', endMonth: '2026-03', label: 'Mar 2026' });
    expect(resolvePeriod('last_month', now).months).toEqual(['2026-02']);
    expect(resolvePeriod('3m', now).months).toEqual(['2026-01', '2026-02', '2026-03']);
    expect(resolvePeriod('6m', now)).toMatchObject({ startMonth: '2025-10', label: 'Oct 2025 – Mar 2026' });
    expect(resolvePeriod('ytd', now).months).toEqual(['2026-01', '2026-02', '2026-03']);
  });
});
