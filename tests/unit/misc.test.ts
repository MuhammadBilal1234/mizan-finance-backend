import { describe, expect, it } from 'vitest';
import { addMonths, lastMonths, monthRange, shiftMonth } from '../../src/lib/dates.js';
import { buildInsights, type InsightInputs } from '../../src/services/insights.js';
import { csvCell } from '../../src/services/analytics.js';
import { firstDueAfter } from '../../src/routes/loans.js';

describe('dates', () => {
  it('computes UTC month ranges', () => {
    const { start, end } = monthRange('2026-12');
    expect(start.toISOString()).toBe('2026-12-01T00:00:00.000Z');
    expect(end.toISOString()).toBe('2027-01-01T00:00:00.000Z');
  });
  it('shifts across year boundaries', () => {
    expect(shiftMonth('2026-01', -1)).toBe('2025-12');
    expect(lastMonths('2026-02', 3)).toEqual(['2025-12', '2026-01', '2026-02']);
  });
  it('clamps month-end days', () => {
    expect(addMonths(new Date('2026-01-31T00:00:00Z'), 1).toISOString().slice(0, 10)).toBe('2026-02-28');
    expect(addMonths(new Date('2028-01-31T00:00:00Z'), 1).toISOString().slice(0, 10)).toBe('2028-02-29');
  });
  it('finds the first due date after now', () => {
    const d = firstDueAfter(new Date('2026-01-15T00:00:00Z'), new Date('2026-04-20T00:00:00Z'));
    expect(d.toISOString().slice(0, 10)).toBe('2026-05-15');
  });
});

describe('csvCell', () => {
  it('escapes quotes, commas and newlines', () => {
    expect(csvCell('a,b')).toBe('"a,b"');
    expect(csvCell('say "hi"')).toBe('"say ""hi"""');
    expect(csvCell(null)).toBe('');
  });
  it('neutralises spreadsheet formulas', () => {
    expect(csvCell('=HYPERLINK("x")')).toBe(`"'=HYPERLINK(""x"")"`);
    expect(csvCell('+1')).toBe("'+1");
  });
});

describe('buildInsights', () => {
  const base: InsightInputs = {
    income: 5000,
    expense: 3000,
    prevExpense: 3000,
    savingsRate: 40,
    overBudget: [],
    nearBudget: [],
    dueSoonLoans: [],
    goalsNearDeadline: [],
  };
  it('praises a strong savings rate', () => {
    expect(buildInsights(base).map((i) => i.id)).toContain('savings-strong');
  });
  it('puts critical insights first and caps at 6', () => {
    const r = buildInsights({
      ...base,
      expense: 6000,
      savingsRate: -20,
      overBudget: [{ name: 'Food', spent: 700, limit: 500 }],
      nearBudget: [1, 2, 3, 4, 5].map((n) => ({ name: `B${n}`, percent: 85 })),
    });
    expect(r).toHaveLength(6);
    expect(r[0]!.severity).toBe('critical');
    expect(r.map((i) => i.id)).toContain('negative-cashflow');
  });
  it('flags spending spikes and due loans', () => {
    const r = buildInsights({
      ...base,
      prevExpense: 2000,
      dueSoonLoans: [{ name: 'Car', amount: 450, daysUntilDue: 1 }],
    });
    expect(r.find((i) => i.id === 'expense-trend')?.title).toBe('Spending up 50%');
    expect(r.find((i) => i.id === 'emi-due:Car')?.title).toBe('Car payment due in 1 day');
  });
});
