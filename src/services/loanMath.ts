import { round2 } from '../lib/money.js';

/** One month of interest, balance * (APR / 100 / 12), rounded half up in exact cents (the app does the same). */
export function monthlyInterest(balance: number, aprPercent: number): number {
  const cents = BigInt(Math.round(balance * 100));
  const aprMillis = BigInt(Math.round(aprPercent * 1000));
  return Number((cents * aprMillis + 600_000n) / 1_200_000n) / 100;
}

/**
 * Interest still owed for a calendar month, less what this month's payments
 * already covered. Interest is paid first, so any principal paid this month
 * means it is settled, whatever the balance or rate was edited to since.
 */
export function interestDue(
  balance: number,
  aprPercent: number,
  paidThisMonth: { principalPaid: number; interestPaid: number },
): number {
  if (paidThisMonth.principalPaid > 0) return 0;
  return Math.max(0, round2(monthlyInterest(balance, aprPercent) - paidThisMonth.interestPaid));
}

/** Round up to the next cent (lenders round EMIs up so the loan clears within term). */
const ceil2 = (n: number): number => Math.ceil(n * 100 - 1e-6) / 100; // epsilon guards float noise like 100.0000000001

/** Standard amortized EMI for a fully-amortizing loan. */
export function amortizedPayment(principal: number, aprPercent: number, termMonths: number): number {
  if (termMonths <= 0) throw new Error('termMonths must be positive');
  const r = aprPercent / 100 / 12;
  if (r === 0) return ceil2(principal / termMonths);
  return ceil2((principal * r) / (1 - Math.pow(1 + r, -termMonths)));
}

export interface PaymentSplit {
  /** Amount actually applied (capped at balance + interest due). */
  applied: number;
  interestPaid: number;
  principalPaid: number;
  newBalance: number;
  paidOff: boolean;
}

/**
 * Split a payment into interest-first then principal. Overpayments are capped
 * so the balance never goes negative.
 */
export function splitPayment(
  balance: number,
  aprPercent: number,
  amount: number,
  interest = monthlyInterest(balance, aprPercent),
): PaymentSplit {
  if (amount <= 0) throw new Error('amount must be positive');
  const interestPaid = round2(Math.min(amount, interest));
  const principalPaid = round2(Math.min(balance, amount - interestPaid));
  const newBalance = round2(Math.max(0, balance - principalPaid));
  return {
    applied: round2(interestPaid + principalPaid),
    interestPaid,
    principalPaid,
    newBalance,
    paidOff: newBalance <= 0,
  };
}

export interface PayoffResult {
  /** null when the payment never covers interest (loan never pays off). */
  months: number | null;
  totalInterest: number | null;
  totalPaid: number | null;
}

const MAX_MONTHS = 1200; // 100 years safety cap

export function simulatePayoff(balance: number, aprPercent: number, monthlyPayment: number): PayoffResult {
  if (balance <= 0) return { months: 0, totalInterest: 0, totalPaid: 0 };
  if (monthlyPayment <= 0 || monthlyPayment <= monthlyInterest(balance, aprPercent)) {
    return { months: null, totalInterest: null, totalPaid: null };
  }
  let b = balance;
  let months = 0;
  let totalInterest = 0;
  let totalPaid = 0;
  while (b > 0 && months < MAX_MONTHS) {
    const s = splitPayment(b, aprPercent, monthlyPayment);
    totalInterest += s.interestPaid;
    totalPaid += s.applied;
    b = s.newBalance;
    months++;
  }
  if (b > 0) return { months: null, totalInterest: null, totalPaid: null };
  return { months, totalInterest: round2(totalInterest), totalPaid: round2(totalPaid) };
}

export interface SimulationResult {
  balance: number;
  interestRate: number;
  monthlyPayment: number;
  extraMonthly: number;
  standard: PayoffResult & { payoffDate: string | null };
  accelerated: PayoffResult & { payoffDate: string | null };
  monthsSaved: number | null;
  interestSaved: number | null;
}

function payoffDate(from: Date, months: number | null): string | null {
  if (months === null) return null;
  const d = new Date(Date.UTC(from.getUTCFullYear(), from.getUTCMonth() + months, 1));
  return d.toISOString().slice(0, 7);
}

export function simulateExtraPayment(
  balance: number,
  aprPercent: number,
  monthlyPayment: number,
  extraMonthly: number,
  from: Date = new Date(),
): SimulationResult {
  const standard = simulatePayoff(balance, aprPercent, monthlyPayment);
  const accelerated = simulatePayoff(balance, aprPercent, monthlyPayment + extraMonthly);
  const bothFinite = standard.months !== null && accelerated.months !== null;
  return {
    balance: round2(balance),
    interestRate: aprPercent,
    monthlyPayment: round2(monthlyPayment),
    extraMonthly: round2(extraMonthly),
    standard: { ...standard, payoffDate: payoffDate(from, standard.months) },
    accelerated: { ...accelerated, payoffDate: payoffDate(from, accelerated.months) },
    monthsSaved: bothFinite ? standard.months! - accelerated.months! : null,
    interestSaved: bothFinite ? round2(standard.totalInterest! - accelerated.totalInterest!) : null,
  };
}
