import { round2 } from '../lib/money.js';

export interface HealthInputs {
  monthlyIncome: number;
  monthlyExpense: number;
  /** Sum of active loans' monthly payments. */
  monthlyDebtPayments: number;
  /** Cash-like assets (cash class) available for emergencies. */
  liquidAssets: number;
  /** Average monthly expense over recent months (falls back to monthlyExpense). */
  avgMonthlyExpense: number;
  budgetsTotal: number;
  budgetsWithinLimit: number;
  /** Net worth series oldest-first. */
  netWorthTrend: number[];
}

export interface HealthComponent {
  key: 'savingsRate' | 'debtToIncome' | 'emergencyFund' | 'budgetAdherence' | 'netWorthGrowth';
  label: string;
  score: number;
  max: number;
  detail: string;
}

export interface HealthScore {
  score: number;
  grade: 'excellent' | 'good' | 'fair' | 'needs_attention';
  breakdown: HealthComponent[];
}

const clamp01 = (x: number) => Math.min(1, Math.max(0, x));
const pts = (fraction: number, max: number) => Math.round(clamp01(fraction) * max);

/**
 * Financial health score 0–100 built from five weighted pillars:
 * savings rate (30), debt-to-income (25), emergency fund (15),
 * budget adherence (15), net worth growth (15).
 */
export function computeHealthScore(i: HealthInputs): HealthScore {
  const savingsRate = i.monthlyIncome > 0 ? (i.monthlyIncome - i.monthlyExpense) / i.monthlyIncome : 0;
  // 20%+ savings rate earns full marks; negative earns zero.
  const savings: HealthComponent = {
    key: 'savingsRate',
    label: 'Savings rate',
    max: 30,
    score: pts(savingsRate / 0.2, 30),
    detail: `${round2(savingsRate * 100)}% of income saved (target 20%)`,
  };

  // DTI <= 15% full marks, >= 50% zero, linear between.
  const dti = i.monthlyIncome > 0 ? i.monthlyDebtPayments / i.monthlyIncome : i.monthlyDebtPayments > 0 ? 1 : 0;
  const debt: HealthComponent = {
    key: 'debtToIncome',
    label: 'Debt-to-income',
    max: 25,
    score: pts((0.5 - dti) / 0.35, 25),
    detail: `${round2(dti * 100)}% of income goes to loan payments (target ≤ 15%)`,
  };

  // 6 months of expenses in liquid assets = full marks.
  const baseExpense = i.avgMonthlyExpense > 0 ? i.avgMonthlyExpense : i.monthlyExpense;
  const coverMonths = baseExpense > 0 ? i.liquidAssets / baseExpense : i.liquidAssets > 0 ? 6 : 0;
  const emergency: HealthComponent = {
    key: 'emergencyFund',
    label: 'Emergency fund',
    max: 15,
    score: pts(coverMonths / 6, 15),
    detail: `${round2(coverMonths)} months of expenses covered (target 6)`,
  };

  // No budgets set -> partial credit so users aren't punished before onboarding.
  const adherence = i.budgetsTotal > 0 ? i.budgetsWithinLimit / i.budgetsTotal : 0.6;
  const budget: HealthComponent = {
    key: 'budgetAdherence',
    label: 'Budget adherence',
    max: 15,
    score: pts(adherence, 15),
    detail:
      i.budgetsTotal > 0
        ? `${i.budgetsWithinLimit} of ${i.budgetsTotal} budgets on track`
        : 'No budgets set yet — set budgets to earn full marks',
  };

  // Growth of 5%+ over the trend window = full marks; flat = half; shrinking scales to zero at -5%.
  const first = i.netWorthTrend[0] ?? 0;
  const last = i.netWorthTrend[i.netWorthTrend.length - 1] ?? 0;
  const growth = first !== 0 ? (last - first) / Math.abs(first) : last > 0 ? 0.05 : last < 0 ? -0.05 : 0;
  const nw: HealthComponent = {
    key: 'netWorthGrowth',
    label: 'Net worth growth',
    max: 15,
    score: pts((growth + 0.05) / 0.1, 15),
    detail: `${round2(growth * 100)}% change over ${Math.max(0, i.netWorthTrend.length - 1)} months`,
  };

  const breakdown = [savings, debt, emergency, budget, nw];
  const score = breakdown.reduce((a, c) => a + c.score, 0);
  const grade = score >= 80 ? 'excellent' : score >= 60 ? 'good' : score >= 40 ? 'fair' : 'needs_attention';
  return { score, grade, breakdown };
}
