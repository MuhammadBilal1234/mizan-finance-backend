import { describe, expect, it } from 'vitest';
import { computeHealthScore, type HealthInputs } from '../../src/services/healthScore.js';

const ideal: HealthInputs = {
  monthlyIncome: 10_000,
  monthlyExpense: 6_000, // 40% savings
  monthlyDebtPayments: 1_000, // 10% DTI
  liquidAssets: 40_000, // > 6 months
  avgMonthlyExpense: 6_000,
  budgetsTotal: 3,
  budgetsWithinLimit: 3,
  netWorthTrend: [100_000, 102_000, 104_000, 106_000],
};

const byKey = (r: ReturnType<typeof computeHealthScore>, k: string) => r.breakdown.find((b) => b.key === k)!;

describe('computeHealthScore', () => {
  it('awards 100 for ideal finances', () => {
    const r = computeHealthScore(ideal);
    expect(r.score).toBe(100);
    expect(r.grade).toBe('excellent');
    expect(r.breakdown.reduce((s, b) => s + b.max, 0)).toBe(100);
  });

  it('is bounded to 0 for the worst case', () => {
    const r = computeHealthScore({
      monthlyIncome: 1000,
      monthlyExpense: 3000,
      monthlyDebtPayments: 900,
      liquidAssets: 0,
      avgMonthlyExpense: 3000,
      budgetsTotal: 2,
      budgetsWithinLimit: 0,
      netWorthTrend: [10_000, 5_000],
    });
    expect(r.score).toBe(0);
    expect(r.grade).toBe('needs_attention');
  });

  it('scales savings rate linearly up to 20%', () => {
    const r = computeHealthScore({ ...ideal, monthlyExpense: 9_000 }); // 10%
    expect(byKey(r, 'savingsRate').score).toBe(15);
  });

  it('scores debt-to-income between 15% and 50%', () => {
    expect(byKey(computeHealthScore({ ...ideal, monthlyDebtPayments: 1500 }), 'debtToIncome').score).toBe(25);
    expect(byKey(computeHealthScore({ ...ideal, monthlyDebtPayments: 5000 }), 'debtToIncome').score).toBe(0);
    expect(byKey(computeHealthScore({ ...ideal, monthlyDebtPayments: 3250 }), 'debtToIncome').score).toBe(13);
  });

  it('gives partial budget credit when no budgets exist', () => {
    expect(byKey(computeHealthScore({ ...ideal, budgetsTotal: 0, budgetsWithinLimit: 0 }), 'budgetAdherence').score).toBe(9);
  });

  it('treats no income with debt as maximal DTI', () => {
    const r = computeHealthScore({ ...ideal, monthlyIncome: 0 });
    expect(byKey(r, 'debtToIncome').score).toBe(0);
    expect(byKey(r, 'savingsRate').score).toBe(0);
  });

  it('gives half net-worth credit for a flat trend', () => {
    expect(byKey(computeHealthScore({ ...ideal, netWorthTrend: [50_000, 50_000] }), 'netWorthGrowth').score).toBe(8);
  });

  it('grades by thresholds', () => {
    const r = computeHealthScore({ ...ideal, liquidAssets: 0, budgetsWithinLimit: 0 }); // 100 - 15 - 15
    expect(r.score).toBe(70);
    expect(r.grade).toBe('good');
  });
});
