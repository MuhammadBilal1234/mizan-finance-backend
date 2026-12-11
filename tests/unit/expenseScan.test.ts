import { describe, expect, it } from 'vitest';
import { parseAmount } from '../../src/services/expenseScan.js';

describe('parseAmount', () => {
  const cases: [string | null, number | null, boolean][] = [
    ['1000', 1000, false],
    ['Rs 1,000', 1000, false],
    ['PKR 2500/-', 2500, false],
    ['rs. 750', 750, false],
    ['12,000', 12000, false],
    ['1,00,000', 100000, false],
    ['12,50,000', 1250000, false],
    ['1,000,000', 1000000, false],
    ['45.50', 45.5, false],
    ['.5', 0.5, false],
    ['1000.', 1000, false],
    ['2k', 2000, false],
    ['1.5K', 1500, false],
    ['2 lakh', 200000, false],
    ['1.5 lac', 150000, false],
    ['3 crore', 30000000, false],
    ['۱۲۰۰', 1200, true],
    ['١٢٠٠', 1200, true],
    ['۱,۲۰۰', 1200, true],
    ['1,00', 100, true],
    ['1,0000', 10000, true],
    ['0', null, true],
    ['-5', null, true],
    ['2000000000', null, true],
    ['5 crore 3', null, true],
    ['abc', null, true],
    ['', null, true],
    [null, null, true],
  ];
  it.each(cases)('%j -> %j (review %j)', (text, amount, needsReview) => {
    expect(parseAmount(text)).toEqual({ amount, needsReview });
  });
});
