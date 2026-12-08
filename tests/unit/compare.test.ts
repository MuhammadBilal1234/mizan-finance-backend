import { describe, expect, it } from 'vitest';
import { compareMonths, type CategoryAmount } from '../../src/services/compare.js';
import { pctChange, round2 } from '../../src/lib/money.js';

const cat = (id: string | null, name: string, amount: number, type: 'expense' | 'income' = 'expense'): CategoryAmount => ({
  categoryId: id,
  name,
  type,
  icon: null,
  color: null,
  amount,
});

describe('pctChange / round2', () => {
  it('handles zero baselines', () => {
    expect(pctChange(0, 0)).toBe(0);
    expect(pctChange(0, 50)).toBeNull();
    expect(pctChange(200, 250)).toBe(25);
    expect(pctChange(-100, -50)).toBe(50);
  });
  it('rounds half-cents up without float drift', () => {
    expect(round2(1.005)).toBe(1.01);
    expect(round2(0.1 + 0.2)).toBe(0.3);
  });
});

describe('compareMonths', () => {
  const r = compareMonths(
    '2026-10',
    '2026-11',
    { income: 5000, expense: 3000 },
    { income: 5500, expense: 3600 },
    [cat('food', 'Food', 500), cat('rent', 'Rent', 2000), cat('fun', 'Fun', 300), cat('sal', 'Salary', 5000, 'income')],
    [cat('food', 'Food', 800), cat('rent', 'Rent', 2000), cat('edu', 'Education', 450), cat('sal', 'Salary', 5500, 'income')],
  );

  it('computes totals deltas as B − A', () => {
    expect(r.income).toEqual({ a: 5000, b: 5500, delta: 500, percentChange: 10 });
    expect(r.expense).toEqual({ a: 3000, b: 3600, delta: 600, percentChange: 20 });
    expect(r.savings).toEqual({ a: 2000, b: 1900, delta: -100, percentChange: -5 });
    expect(r.savingsRate).toEqual({ a: 40, b: 34.55, delta: -5.45 });
  });

  it('merges categories present in only one month', () => {
    const edu = r.categories.find((c) => c.categoryId === 'edu')!;
    expect(edu).toMatchObject({ amountA: 0, amountB: 450, delta: 450, percentChange: null });
    const fun = r.categories.find((c) => c.categoryId === 'fun')!;
    expect(fun).toMatchObject({ amountA: 300, amountB: 0, delta: -300, percentChange: -100 });
  });

  it('sorts by absolute delta descending', () => {
    const deltas = r.categories.map((c) => Math.abs(c.delta));
    expect(deltas).toEqual([...deltas].sort((a, b) => b - a));
    expect(r.categories[0]!.name).toBe('Salary');
    expect(r.categories.at(-1)!.name).toBe('Rent');
  });

  it('keeps income and expense categories with the same id apart', () => {
    const x = compareMonths('a', 'b', { income: 0, expense: 0 }, { income: 0, expense: 0 }, [cat(null, 'Uncategorized', 10)], [cat(null, 'Uncategorized', 20, 'income')]);
    expect(x.categories).toHaveLength(2);
  });
});
