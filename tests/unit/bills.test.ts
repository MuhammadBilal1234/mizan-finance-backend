import { describe, expect, it } from 'vitest';
import {
  detectSubscriptionSuggestions,
  projectUpcomingBills,
  type EmiRow,
  type ExpenseHistoryRow,
  type RecurringExpenseRow,
  type SubscriptionSuggestion,
} from '../../src/services/bills.js';

/** Charge timestamps carry a time of day; only the UTC civil day may matter. */
const at = (day: string) => new Date(`${day}T14:23:11.000Z`);

const sub = (over: Partial<RecurringExpenseRow> = {}): RecurringExpenseRow => ({
  id: 'sub-1',
  title: 'Music plan',
  amount: 12.99,
  date: at('2026-11-18'),
  interval: 'monthly',
  accountId: null,
  ...over,
});

const emi = (over: Partial<EmiRow> = {}): EmiRow => ({
  id: 'loan-1',
  name: 'Car loan',
  monthlyPayment: 240,
  nextDueDate: at('2027-01-02'),
  ...over,
});

const charge = (id: string, day: string, over: Partial<ExpenseHistoryRow> = {}): ExpenseHistoryRow => ({
  id,
  title: 'Cloud storage',
  amount: 4.99,
  date: at(day),
  categoryId: 'cat-1',
  categoryName: 'Software',
  accountId: null,
  ...over,
});

describe('projectUpcomingBills', () => {
  it('includes fromDate and excludes toDateExclusive', () => {
    // Anchor 2026-11-18 monthly: next occurrences 2026-12-18, 2027-01-18, ...
    const onFromDay = projectUpcomingBills([sub()], [], '2026-12-18', 1);
    expect(onFromDay).toMatchObject({ fromDate: '2026-12-18', toDateExclusive: '2026-12-19' });
    expect(onFromDay.items.map((i) => i.dueDate)).toEqual(['2026-12-18']);

    const pastFromDay = projectUpcomingBills([sub()], [], '2026-12-19', 1);
    expect(pastFromDay.items).toEqual([]);

    // 2027-01-11 is exactly toDateExclusive of a 30-day window from 2026-12-12.
    const edge = projectUpcomingBills([sub({ date: at('2026-12-11') })], [], '2026-12-12', 30);
    expect(edge.toDateExclusive).toBe('2027-01-11');
    expect(edge.items).toEqual([]);
    const inside = projectUpcomingBills([sub({ date: at('2026-12-10') })], [], '2026-12-12', 30);
    expect(inside.items.map((i) => i.dueDate)).toEqual(['2027-01-10']);
  });

  it('projects strictly after the anchor day and counts weekly multiples of 7 days', () => {
    const bills = projectUpcomingBills([sub({ interval: 'weekly', amount: 10, date: at('2026-12-01') })], [], '2026-12-01', 21);
    expect(bills.items.map((i) => i.dueDate)).toEqual(['2026-12-08', '2026-12-15']);
    expect(bills.items.every((i) => i.kind === 'subscription' && i.interval === 'weekly')).toBe(true);
  });

  it('recovers month ends from the original anchor (Jan 31 -> Feb 28 -> Mar 31)', () => {
    const bills = projectUpcomingBills([sub({ date: at('2026-01-31') })], [], '2026-02-01', 60);
    expect(bills.items.map((i) => i.dueDate)).toEqual(['2026-02-28', '2026-03-31']);
  });

  it('handles leap years, including Feb 29 returning in leap years', () => {
    const monthly = projectUpcomingBills([sub({ date: at('2024-01-31') })], [], '2024-02-01', 60);
    expect(monthly.items.map((i) => i.dueDate)).toEqual(['2024-02-29', '2024-03-31']);

    const yearly = projectUpcomingBills([sub({ interval: 'yearly', date: at('2024-02-29') })], [], '2024-03-01', 1461);
    expect(yearly.items.map((i) => i.dueDate)).toEqual(['2025-02-28', '2026-02-28', '2027-02-28', '2028-02-29']);
  });

  it('treats a legacy null interval as monthly', () => {
    const bills = projectUpcomingBills([sub({ interval: null })], [], '2026-12-12', 30);
    expect(bills.items.map((i) => i.dueDate)).toEqual(['2026-12-18']);
    expect(bills.items[0]!.interval).toBe('monthly');
    expect(bills.monthlySubscriptionTotal).toBe(12.99);
  });

  it('counts a yearly subscription in the total even when no occurrence is in the window', () => {
    const bills = projectUpcomingBills([sub({ interval: 'yearly', amount: 120, date: at('2026-06-01') })], [], '2026-12-12', 30);
    expect(bills.items).toEqual([]);
    expect(bills.subscriptionCount).toBe(1);
    expect(bills.monthlySubscriptionTotal).toBe(10);
  });

  it('sums the monthly-equivalent total in minor units and rounds once', () => {
    // Three weekly $10 anchors: 3 x 10 x 52/12 = 130 exactly; per-anchor rounding would give 129.99.
    const weekly = [sub({ id: 'w1', interval: 'weekly', amount: 10 }), sub({ id: 'w2', interval: 'weekly', amount: 10, title: 'Gym' }), sub({ id: 'w3', interval: 'weekly', amount: 10, title: 'Lessons' })];
    expect(projectUpcomingBills(weekly, [], '2026-12-12', 1)).toMatchObject({ monthlySubscriptionTotal: 130, subscriptionCount: 3 });

    // Monthly 9.99 + weekly 10 + yearly 120 = 9.99 + 43.33~ + 10 = 63.32 with a single rounding.
    const mixed = [
      sub({ id: 'm1', amount: 9.99 }),
      sub({ id: 'w1', interval: 'weekly', amount: 10 }),
      sub({ id: 'y1', interval: 'yearly', amount: 120 }),
    ];
    expect(projectUpcomingBills(mixed, [], '2026-12-12', 1)).toMatchObject({ monthlySubscriptionTotal: 63.32, subscriptionCount: 3 });
  });

  it('returns one EMI per active loan, only for the saved next due date', () => {
    const loans: EmiRow[] = [
      emi({ id: 'in-window', nextDueDate: at('2026-12-20') }),
      emi({ id: 'overdue', nextDueDate: at('2026-12-01') }), // before fromDate: stays in existing flows
      emi({ id: 'after-window', nextDueDate: at('2027-01-11') }), // == toDateExclusive
      emi({ id: 'no-due', nextDueDate: null }),
      emi({ id: 'no-schedule', monthlyPayment: 0 }),
    ];
    const bills = projectUpcomingBills([], loans, '2026-12-12', 30);
    expect(bills.items).toEqual([
      { kind: 'loanEmi', sourceId: 'in-window', title: 'Car loan', amount: 240, dueDate: '2026-12-20', interval: null },
    ]);
  });

  it('sorts by dueDate, then kind, then sourceId', () => {
    const bills = projectUpcomingBills(
      [sub({ id: 'sub-b', date: at('2026-11-15') }), sub({ id: 'sub-a', date: at('2026-11-15'), title: 'Video plan' })],
      [emi({ id: 'loan-a', nextDueDate: at('2026-12-15') }), emi({ id: 'loan-b', nextDueDate: at('2026-12-14') })],
      '2026-12-12',
      30,
    );
    expect(bills.items.map((i) => `${i.kind}:${i.sourceId}`)).toEqual([
      'loanEmi:loan-b',
      'loanEmi:loan-a',
      'subscription:sub-a',
      'subscription:sub-b',
    ]);
  });
});

describe('detectSubscriptionSuggestions', () => {
  const AS_OF = '2026-12-12';

  it('detects a monthly series and reports the latest charge as representative', () => {
    const items = detectSubscriptionSuggestions(
      [charge('t1', '2026-10-05'), charge('t2', '2026-11-05'), charge('t3', '2026-12-05', { title: 'cloud  Storage ' })],
      [],
      AS_OF,
    );
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({
      transactionId: 't3',
      title: 'cloud  Storage ',
      amount: 4.99,
      interval: 'monthly',
      lastChargeDate: '2026-12-05',
      matchCount: 3,
    });
  });

  it('detects weekly and yearly series within their tolerances', () => {
    const weekly = detectSubscriptionSuggestions([charge('w1', '2026-11-21'), charge('w2', '2026-11-30'), charge('w3', '2026-12-09')], [], AS_OF);
    expect(weekly[0]).toMatchObject({ interval: 'weekly', matchCount: 3 });

    const yearly = detectSubscriptionSuggestions([charge('y1', '2025-06-10'), charge('y2', '2026-06-20')], [], AS_OF);
    expect(yearly[0]).toMatchObject({ interval: 'yearly', matchCount: 2, lastChargeDate: '2026-06-20' });
  });

  it('rejects false positives: amount drift over 10%, off-cadence dates, single charge', () => {
    const drift = detectSubscriptionSuggestions([charge('a1', '2026-11-05', { amount: 6.5 }), charge('a2', '2026-12-05')], [], AS_OF);
    expect(drift).toEqual([]);

    const offCadence = detectSubscriptionSuggestions([charge('b1', '2026-10-01'), charge('b2', '2026-11-19')], [], AS_OF);
    expect(offCadence).toEqual([]);

    const single = detectSubscriptionSuggestions([charge('c1', '2026-12-05')], [], AS_OF);
    expect(single).toEqual([]);
  });

  it('keeps the key stable when a newer charge becomes the representative', () => {
    const before = detectSubscriptionSuggestions([charge('t1', '2026-11-05'), charge('t2', '2026-12-05')], [], AS_OF);
    const after = detectSubscriptionSuggestions([charge('t1', '2026-11-05'), charge('t2', '2026-12-05'), charge('t3', '2027-01-05')], [], '2027-01-06');
    expect(after[0]!.key).toBe(before[0]!.key);
    expect(after[0]!.transactionId).toBe('t3');
    expect(after[0]!.matchCount).toBe(3);
    expect(before[0]!.matchCount).toBe(2);
  });

  it('suppresses a series covered by an existing recurring anchor (confirmation)', () => {
    // Confirming marks the latest charge recurring...
    const confirmed = detectSubscriptionSuggestions(
      [charge('t1', '2026-11-05'), charge('t2', '2026-12-05')],
      [sub({ id: 't2', title: 'Cloud storage', amount: 4.99, date: at('2026-12-05') })],
      AS_OF,
    );
    expect(confirmed).toEqual([]);

    // ...and an anchor elsewhere in the series, or matching by title + account, covers it too.
    const olderAnchor = detectSubscriptionSuggestions(
      [charge('t1', '2026-11-05'), charge('t2', '2026-12-05')],
      [sub({ id: 'other', title: 'cloud  STORAGE', amount: 4.79, date: at('2024-01-01') })],
      AS_OF,
    );
    expect(olderAnchor).toEqual([]);
  });

  it('suppresses stale series whose next expected charge is already past tolerance', () => {
    // Last charge 2026-08-05: next expected 2026-09-05, monthly tolerance ends 09-08.
    const items = detectSubscriptionSuggestions([charge('t1', '2026-07-05'), charge('t2', '2026-08-05')], [], AS_OF);
    expect(items).toEqual([]);
    // Same series is still fresh two days after the next expected charge.
    const fresh = detectSubscriptionSuggestions([charge('t1', '2026-07-05'), charge('t2', '2026-08-05')], [], '2026-09-07');
    expect(fresh).toHaveLength(1);
  });

  it('separates series by account', () => {
    const items = detectSubscriptionSuggestions(
      [charge('t1', '2026-11-05'), charge('t2', '2026-12-05', { accountId: 'acc-2' })],
      [],
      AS_OF,
    );
    expect(items).toEqual([]);
  });

  it('groups only same-title charges and keeps 10% tolerance inclusive', () => {
    const within = detectSubscriptionSuggestions([charge('t1', '2026-11-05', { amount: 5.29 }), charge('t2', '2026-12-05')], [], AS_OF);
    expect(within).toHaveLength(1);
    const outside = detectSubscriptionSuggestions([charge('t1', '2026-11-05', { amount: 5.6 }), charge('t2', '2026-12-05')], [], AS_OF);
    expect(outside).toEqual([]);
  });

  it('detects a category-only series with three distinct dates, exact amount and account', () => {
    // Two alternating titles, same category, account and amount, one clamped month apart.
    const items = detectSubscriptionSuggestions(
      [
        charge('a1', '2026-10-05', { title: 'Vendor A' }),
        charge('b1', '2026-11-05', { title: 'Vendor B' }),
        charge('a2', '2026-12-05', { title: 'Vendor A' }),
      ],
      [],
      AS_OF,
    );
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ title: 'Software', amount: 4.99, interval: 'monthly', matchCount: 3, transactionId: 'a2' });
    expect(items[0]!.key).toContain('category:');
  });

  it('suppresses overlapping category matches when a title match uses the same charges', () => {
    const items = detectSubscriptionSuggestions(
      [charge('t1', '2026-10-05'), charge('t2', '2026-11-05'), charge('t3', '2026-12-05')],
      [],
      AS_OF,
    );
    expect(items).toHaveLength(1); // the title match, not a second category match
    expect(items[0]!.title).toBe('Cloud storage');
    expect(items[0]!.key).toContain('title:');
  });

  it('returns at most 20 suggestions, newest first with a stable tie-break', () => {
    const charges: ExpenseHistoryRow[] = [];
    for (let i = 0; i < 25; i++) {
      charges.push(charge(`n${i}a`, `2026-12-${String(1 + (i % 10)).padStart(2, '0')}`, { title: `Series ${i}` }));
      charges.push(charge(`n${i}b`, `2026-11-${String(1 + (i % 10)).padStart(2, '0')}`, { title: `Series ${i}` }));
    }
    const items = detectSubscriptionSuggestions(charges, [], AS_OF);
    expect(items).toHaveLength(20);
    const sorted = [...items].sort((a, b) => b.lastChargeDate.localeCompare(a.lastChargeDate) || a.key.localeCompare(b.key));
    expect(items.map((i: SubscriptionSuggestion) => i.key)).toEqual(sorted.map((i) => i.key));
  });
});

describe('review regressions', () => {
  const AS_OF = '2026-12-12';

  it('counts duplicate recurring anchors of one bill once (latest wins)', () => {
    const out = projectUpcomingBills(
      [
        sub({ id: 'a-old', date: at('2026-10-18') }),
        sub({ id: 'a-new', date: at('2026-11-18'), title: 'music  PLAN' }),
        sub({ id: 'other', title: 'Gym', amount: 30 }),
      ],
      [],
      '2026-12-12',
      30,
    );
    expect(out.subscriptionCount).toBe(2);
    expect(out.items.filter((i) => i.title !== 'Gym').map((i) => i.sourceId)).toEqual(['a-new']);
    expect(out.monthlySubscriptionTotal).toBe(42.99);
  });

  it('ignores unsupported stored intervals', () => {
    const out = projectUpcomingBills([sub({ interval: 'quarterly' as never })], [], '2026-12-12', 30);
    expect(out).toMatchObject({ items: [], subscriptionCount: 0, monthlySubscriptionTotal: 0 });
  });

  it('keeps the monthly total exact near the amount limit', () => {
    const out = projectUpcomingBills(
      [
        sub({ id: 'w1', interval: 'weekly', amount: 999999999998 }),
        sub({ id: 'w2', interval: 'weekly', amount: 999999999998, title: 'Other' }),
        sub({ id: 'y1', interval: 'yearly', amount: 0.01, title: 'Y1' }),
        sub({ id: 'y2', interval: 'yearly', amount: 0.01, title: 'Y2' }),
      ],
      [],
      '2026-12-12',
      30,
    );
    expect(out.monthlySubscriptionTotal).toBe(8666666666649.34);
  });

  it('requires three dates in the matched run for category-only series', () => {
    const items = detectSubscriptionSuggestions(
      ['2026-05-01', '2026-11-05', '2026-12-05'].map((d, i) => charge(`c${i}`, d, { title: `Shop ${i}`, amount: 10 })),
      [],
      AS_OF,
    );
    expect(items).toEqual([]);
  });

  it('does not let an unrelated older amount hide a title series', () => {
    const items = detectSubscriptionSuggestions(
      [charge('x', '2026-10-01', { amount: 50 }), charge('t1', '2026-11-05', { amount: 10 }), charge('t2', '2026-12-05', { amount: 10 })],
      [],
      AS_OF,
    );
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ transactionId: 't2', matchCount: 2 });
  });

  it('a differently priced yearly anchor does not hide a monthly series', () => {
    const items = detectSubscriptionSuggestions(
      [charge('t1', '2026-11-05', { amount: 10 }), charge('t2', '2026-12-05', { amount: 10 })],
      [sub({ id: 'y', title: 'Cloud storage', amount: 100, interval: 'yearly' })],
      AS_OF,
    );
    expect(items).toHaveLength(1);
  });

  it('keeps title keys stable when the price drifts and separates same-named categories', () => {
    const before = detectSubscriptionSuggestions([charge('t1', '2026-10-05', { amount: 10 }), charge('t2', '2026-11-05', { amount: 10 })], [], '2026-11-10');
    const after = detectSubscriptionSuggestions(
      [charge('t1', '2026-10-05', { amount: 10 }), charge('t2', '2026-11-05', { amount: 10 }), charge('t3', '2026-12-05', { amount: 10.5 })],
      [],
      AS_OF,
    );
    expect(after[0]!.key).toBe(before[0]!.key);

    const days = ['2026-10-05', '2026-11-05', '2026-12-05'];
    const cats = detectSubscriptionSuggestions(
      [
        ...days.map((d, i) => charge(`a${i}`, d, { title: `A${i}`, amount: 7, categoryId: 'cat-a' })),
        ...days.map((d, i) => charge(`b${i}`, d, { title: `B${i}`, amount: 7, categoryId: 'cat-b' })),
      ],
      [],
      AS_OF,
    );
    expect(cats).toHaveLength(2);
    expect(cats[0]!.key).not.toBe(cats[1]!.key);
  });
});
