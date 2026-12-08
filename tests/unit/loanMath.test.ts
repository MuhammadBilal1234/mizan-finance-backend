import { describe, expect, it } from 'vitest';
import {
  amortizedPayment,
  monthlyInterest,
  simulateExtraPayment,
  simulatePayoff,
  splitPayment,
} from '../../src/services/loanMath.js';

describe('monthlyInterest', () => {
  it('computes balance * apr / 12', () => {
    expect(monthlyInterest(10_000, 12)).toBe(100);
    expect(monthlyInterest(24_000, 6.9)).toBe(138);
    expect(monthlyInterest(5_000, 0)).toBe(0);
  });
});

describe('amortizedPayment', () => {
  it('matches the standard EMI formula', () => {
    expect(amortizedPayment(10_000, 12, 12)).toBe(888.49);
    expect(amortizedPayment(200_000, 6, 360)).toBe(1199.11);
    expect(amortizedPayment(1000, 0, 3)).toBe(333.34);
  });
  it('divides evenly at 0% APR', () => {
    expect(amortizedPayment(1200, 0, 12)).toBe(100);
  });
  it('rejects non-positive terms', () => {
    expect(() => amortizedPayment(1000, 5, 0)).toThrow();
  });
});

describe('splitPayment', () => {
  it('applies interest first then principal', () => {
    const s = splitPayment(10_000, 12, 888.49);
    expect(s.interestPaid).toBe(100);
    expect(s.principalPaid).toBe(788.49);
    expect(s.newBalance).toBe(9211.51);
    expect(s.paidOff).toBe(false);
  });
  it('caps overpayment at balance + interest and marks paid off', () => {
    const s = splitPayment(500, 12, 2000);
    expect(s.interestPaid).toBe(5);
    expect(s.principalPaid).toBe(500);
    expect(s.applied).toBe(505);
    expect(s.newBalance).toBe(0);
    expect(s.paidOff).toBe(true);
  });
  it('goes entirely to interest when payment is smaller than interest due', () => {
    const s = splitPayment(10_000, 12, 50);
    expect(s.interestPaid).toBe(50);
    expect(s.principalPaid).toBe(0);
    expect(s.newBalance).toBe(10_000);
  });
  it('rejects non-positive amounts', () => {
    expect(() => splitPayment(100, 5, 0)).toThrow();
  });
});

describe('simulatePayoff', () => {
  it('pays off in the contractual term when paying the EMI', () => {
    const emi = amortizedPayment(10_000, 12, 12);
    const r = simulatePayoff(10_000, 12, emi);
    expect(r.months).toBe(12);
    expect(r.totalInterest).toBeCloseTo(661.86, 0);
    expect(r.totalPaid).toBeCloseTo(10_000 + r.totalInterest!, 2);
  });
  it('returns null when payment never covers interest', () => {
    expect(simulatePayoff(10_000, 12, 100)).toEqual({ months: null, totalInterest: null, totalPaid: null });
    expect(simulatePayoff(10_000, 12, 0).months).toBeNull();
  });
  it('is zero for an already-paid balance', () => {
    expect(simulatePayoff(0, 10, 100)).toEqual({ months: 0, totalInterest: 0, totalPaid: 0 });
  });
});

describe('simulateExtraPayment', () => {
  it('extra monthly payments shorten payoff and save interest', () => {
    const emi = amortizedPayment(200_000, 6, 360);
    const r = simulateExtraPayment(200_000, 6, emi, 200, new Date(Date.UTC(2026, 0, 15)));
    expect(r.standard.months).toBe(360);
    expect(r.accelerated.months!).toBeLessThan(300);
    expect(r.monthsSaved).toBe(r.standard.months! - r.accelerated.months!);
    expect(r.interestSaved!).toBeGreaterThan(50_000);
    expect(r.standard.payoffDate).toBe('2056-01');
  });
  it('zero extra yields zero savings', () => {
    const r = simulateExtraPayment(5000, 5, 500, 0);
    expect(r.monthsSaved).toBe(0);
    expect(r.interestSaved).toBe(0);
  });
  it('reports null savings when the base payment never pays off', () => {
    const r = simulateExtraPayment(10_000, 12, 50, 100);
    expect(r.standard.months).toBeNull();
    expect(r.accelerated.months).not.toBeNull();
    expect(r.monthsSaved).toBeNull();
  });
});
