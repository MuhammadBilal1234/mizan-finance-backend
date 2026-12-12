import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { app, setupDb, supertest, teardownDb, userClient } from '../helpers.js';

beforeAll(setupDb);
afterAll(teardownDb);

const DAY_MS = 86_400_000;
const isoDay = (d: Date) => d.toISOString().slice(0, 10);

describe('bills: upcoming & suggestions', () => {
  const owner = userClient('bills-owner', { email: 'bills-owner@example.com', fullName: 'Bills Owner' });
  const viewer = userClient('bills-viewer', { email: 'bills-viewer@example.com' });
  const outsider = userClient('bills-outsider');

  let ledgerId = '';
  let musicId = '';
  let weeklyId = '';
  let yearlyId = '';
  let carLoanId = '';
  let historyLoanId = '';
  let latestChargeId = '';

  it('requires auth on both mount points', async () => {
    expect((await supertest(app).get('/api/v1/bills/upcoming')).status).toBe(401);
    expect((await supertest(app).get('/api/v1/bills/suggestions')).status).toBe(401);
    expect((await supertest(app).get(`/api/v1/ledgers/00000000-0000-0000-0000-000000000000/bills/upcoming`)).status).toBe(401);
  });

  it('returns an empty window for a ledger with no data', async () => {
    const res = await outsider.get('/api/v1/bills/upcoming?asOf=2026-12-12');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      fromDate: '2026-12-12',
      toDateExclusive: '2027-01-11',
      items: [],
      monthlySubscriptionTotal: 0,
      subscriptionCount: 0,
    });
  });

  it('defaults asOf to the current UTC date and days to 30', async () => {
    const res = await outsider.get('/api/v1/bills/upcoming');
    expect(res.status).toBe(200);
    const today = isoDay(new Date());
    expect(res.body).toMatchObject({ fromDate: today, items: [], subscriptionCount: 0 });
    expect(res.body.toDateExclusive).toBe(isoDay(new Date(new Date(`${today}T00:00:00Z`).getTime() + 30 * DAY_MS)));
  });

  it('projects subscriptions and EMIs into the window', async () => {
    const me = await owner.get('/api/v1/me');
    ledgerId = me.body.personalLedgerId;

    const post = (body: object) => owner.post('/api/v1/transactions', body);
    const music = await post({ type: 'expense', amount: 12.99, title: 'Music plan', date: '2026-11-18T09:00:00Z', isRecurring: true, recurringInterval: 'monthly' });
    const weekly = await post({ type: 'expense', amount: 10, title: 'Weekly news', date: '2026-11-13T00:00:00Z', isRecurring: true, recurringInterval: 'weekly' });
    const yearly = await post({ type: 'expense', amount: 120, title: 'Cloud backup', date: '2025-12-20T00:00:00Z', isRecurring: true, recurringInterval: 'yearly' });
    // Recurring income is not a subscription.
    await post({ type: 'income', amount: 5000, title: 'Salary', date: '2026-11-30T00:00:00Z', isRecurring: true });
    musicId = music.body.id;
    weeklyId = weekly.body.id;
    yearlyId = yearly.body.id;

    const newLoan = (body: object) => owner.post('/api/v1/loans', { principalAmount: 10000, interestRate: 0, monthlyPayment: 100, termMonths: 120, startDate: '2025-01-01T00:00:00Z', ...body });
    const car = await newLoan({ name: 'Car loan', principalAmount: 20000, interestRate: 5, monthlyPayment: 240, termMonths: 84, nextDueDate: '2027-01-02T00:00:00Z' });
    const history = await newLoan({ name: 'History loan', nextDueDate: '2027-03-01T00:00:00Z' });
    await newLoan({ name: 'Paid off loan', remainingBalance: 0, nextDueDate: '2026-12-15T00:00:00Z' });
    carLoanId = car.body.id;
    historyLoanId = history.body.id;

    const res = await owner.get('/api/v1/bills/upcoming?asOf=2026-12-12');
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ fromDate: '2026-12-12', toDateExclusive: '2027-01-11', monthlySubscriptionTotal: 66.32, subscriptionCount: 3 });
    expect(res.body.items.map((i: { dueDate: string }) => i.dueDate)).toEqual([
      '2026-12-18',
      '2026-12-18',
      '2026-12-20',
      '2026-12-25',
      '2027-01-01',
      '2027-01-02',
      '2027-01-08',
    ]);
    const datesFor = (sourceId: string) => res.body.items.filter((i: { sourceId: string }) => i.sourceId === sourceId).map((i: { dueDate: string }) => i.dueDate);
    expect(datesFor(musicId)).toEqual(['2026-12-18']);
    expect(datesFor(weeklyId)).toEqual(['2026-12-18', '2026-12-25', '2027-01-01', '2027-01-08']);
    expect(datesFor(yearlyId)).toEqual(['2026-12-20']);
    expect(res.body.items.find((i: { kind: string }) => i.kind === 'loanEmi')).toMatchObject({
      kind: 'loanEmi',
      sourceId: carLoanId,
      title: 'Car loan',
      amount: 240,
      dueDate: '2027-01-02',
      interval: null,
    });
    expect(res.body.items.some((i: { sourceId: string }) => i.sourceId === historyLoanId)).toBe(false);

    // The scoped path returns the same ledger data for the owner.
    const scoped = await owner.get(`/api/v1/ledgers/${ledgerId}/bills/upcoming?asOf=2026-12-12`);
    expect(scoped.status).toBe(200);
    expect(scoped.body).toEqual(res.body);
  });

  it('advances the EMI on a regular payment but not an extra one', async () => {
    const before = await owner.get('/api/v1/bills/upcoming?asOf=2026-12-12');
    expect(before.body.items.some((i: { sourceId: string }) => i.sourceId === carLoanId)).toBe(true);

    const extra = await owner.post(`/api/v1/loans/${carLoanId}/payments`, { amount: 50, isExtra: true });
    expect(extra.status).toBe(201);
    const afterExtra = await owner.get('/api/v1/bills/upcoming?asOf=2026-12-12');
    expect(afterExtra.body.items.some((i: { sourceId: string }) => i.sourceId === carLoanId)).toBe(true);

    const regular = await owner.post(`/api/v1/loans/${carLoanId}/payments`, { amount: 240 });
    expect(regular.status).toBe(201);
    expect(regular.body.loan.nextDueDate).toBe('2027-02-02T00:00:00.000Z');
    const afterRegular = await owner.get('/api/v1/bills/upcoming?asOf=2026-12-12');
    expect(afterRegular.body.items.some((i: { sourceId: string }) => i.sourceId === carLoanId)).toBe(false);
  });

  it('suggests a subscription detected from charge history', async () => {
    for (const day of ['2026-10-05', '2026-11-05', '2026-12-05']) {
      const created = await owner.post('/api/v1/transactions', {
        type: 'expense',
        amount: 4.99,
        title: 'Cloud storage',
        date: `${day}T12:00:00Z`,
      });
      expect(created.status).toBe(201);
      latestChargeId = created.body.id;
    }
    const res = await owner.get('/api/v1/bills/suggestions?asOf=2026-12-12');
    expect(res.status).toBe(200);
    expect(res.body.items).toHaveLength(1);
    expect(res.body.items[0]).toMatchObject({
      transactionId: latestChargeId,
      title: 'Cloud storage',
      amount: 4.99,
      interval: 'monthly',
      lastChargeDate: '2026-12-05',
      matchCount: 3,
    });
    expect(typeof res.body.items[0].key).toBe('string');
  });

  it('keeps loan-linked expenses out of suggestions', async () => {
    // Two equal monthly "History loan payment" expenses that would otherwise look like a subscription.
    for (const day of ['2026-10-10', '2026-11-10']) {
      const paid = await owner.post(`/api/v1/loans/${historyLoanId}/payments`, {
        amount: 100,
        paymentDate: `${day}T12:00:00Z`,
        recordAsExpense: true,
      });
      expect(paid.status).toBe(201);
      expect(paid.body.transaction.amount).toBe(100);
    }
    const res = await owner.get('/api/v1/bills/suggestions?asOf=2026-12-12');
    expect(res.status).toBe(200);
    expect(res.body.items.some((i: { title: string }) => i.title === 'History loan payment')).toBe(false);
  });

  it('lets a viewer read and keeps outsiders out', async () => {
    const invited = await owner.post(`/api/v1/ledgers/${ledgerId}/invites`, {
      email: 'bills-viewer@example.com',
      role: 'viewer',
    });
    expect(invited.status).toBe(201);
    const accepted = await viewer.post('/api/v1/invites/accept', { token: invited.body.token });
    expect(accepted.status).toBe(200);

    const upcoming = await viewer.get(`/api/v1/ledgers/${ledgerId}/bills/upcoming?asOf=2026-12-12`);
    expect(upcoming.status).toBe(200);
    expect(upcoming.body).toMatchObject({ monthlySubscriptionTotal: 66.32, subscriptionCount: 3 });
    expect(upcoming.body.items).toHaveLength(6); // Car loan EMI moved out of the window
    const suggestions = await viewer.get(`/api/v1/ledgers/${ledgerId}/bills/suggestions?asOf=2026-12-12`);
    expect(suggestions.status).toBe(200);
    expect(suggestions.body.items).toHaveLength(1);

    // Non-members get 404 so ledger existence does not leak; their own ledger stays empty.
    expect((await outsider.get(`/api/v1/ledgers/${ledgerId}/bills/upcoming`)).status).toBe(404);
    const own = await outsider.get('/api/v1/bills/upcoming?asOf=2026-12-12');
    expect(own.status).toBe(200);
    expect(own.body.items).toEqual([]);
    expect(own.body.monthlySubscriptionTotal).toBe(0);
  });

  it('suppresses a suggestion after confirmation and starts projecting it', async () => {
    const confirmed = await owner.patch(`/api/v1/transactions/${latestChargeId}`, {
      isRecurring: true,
      recurringInterval: 'monthly',
      updatedAt: new Date().toISOString(),
    });
    expect(confirmed.status).toBe(200);
    expect(confirmed.body).toMatchObject({ isRecurring: true, recurringInterval: 'monthly' });

    const suggestions = await owner.get('/api/v1/bills/suggestions?asOf=2026-12-12');
    expect(suggestions.body.items).toEqual([]);

    const upcoming = await owner.get('/api/v1/bills/upcoming?asOf=2026-12-12');
    expect(upcoming.body.items.find((i: { sourceId: string }) => i.sourceId === latestChargeId)).toMatchObject({
      kind: 'subscription',
      title: 'Cloud storage',
      amount: 4.99,
      dueDate: '2027-01-05',
      interval: 'monthly',
    });
    expect(upcoming.body).toMatchObject({ monthlySubscriptionTotal: 71.31, subscriptionCount: 4 });
  });

  it('rejects invalid query params', async () => {
    for (const url of [
      '/api/v1/bills/upcoming?days=0',
      '/api/v1/bills/upcoming?days=367',
      '/api/v1/bills/upcoming?days=30.5',
      '/api/v1/bills/upcoming?days=abc',
      '/api/v1/bills/upcoming?asOf=banana',
      '/api/v1/bills/upcoming?asOf=2026-13-01',
      '/api/v1/bills/upcoming?asOf=2026-02-30',
      '/api/v1/bills/upcoming?asOf=2026-02-29', // 2026 is not a leap year
      '/api/v1/bills/suggestions?asOf=2026-02-30',
    ]) {
      const res = await owner.get(url);
      expect(res.status).toBe(400);
      expect(res.body.error.message).toBe('Validation failed');
    }
    const days = await owner.get('/api/v1/bills/upcoming?days=0');
    expect(days.body.error.issues[0].path).toBe('days');
    const asOf = await owner.get('/api/v1/bills/upcoming?asOf=banana');
    expect(asOf.body.error.issues[0].path).toBe('asOf');
  });
});
