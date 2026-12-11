import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { currentMonth } from '../../src/lib/dates.js';
import { setupDb, teardownDb, userClient } from '../helpers.js';

beforeAll(setupDb);
afterAll(teardownDb);

const u = userClient('loan-payments');
const DUE = '2031-01-31T00:00:00.000Z';

async function newLoan(fields: object = {}): Promise<string> {
  const res = await u.post('/api/v1/loans', {
    name: 'Card',
    principalAmount: 1000,
    interestRate: 12,
    monthlyPayment: 100,
    termMonths: 12,
    startDate: '2026-01-15T00:00:00Z',
    nextDueDate: DUE,
    ...fields,
  });
  expect(res.status).toBe(201);
  return res.body.id;
}

const pay = (id: string, body: object) => u.post(`/api/v1/loans/${id}/payments`, body);

describe('loan payments: interest once a month', () => {
  it('charges no interest again on a second payment in the same month', async () => {
    const id = await newLoan();
    const first = await pay(id, { amount: 100 });
    expect(first.body.payment).toMatchObject({ interestPaid: 10, principalPaid: 90 });
    const second = await pay(id, { amount: 100 });
    expect(second.body.payment).toMatchObject({ interestPaid: 0, principalPaid: 100 });
    expect(second.body.loan).toMatchObject({
      remainingBalance: 810,
      accounting: { month: currentMonth(), assessed: true, unpaidInterest: 0, paidThisMonth: 200 },
    });
  });

  it('charges one month of interest across simultaneous payments', async () => {
    const id = await newLoan();
    const results = await Promise.all([1, 2, 3, 4, 5, 6, 7].map((n) => pay(id, { amount: 20 + n })));
    expect(results.every((r) => r.status === 201)).toBe(true);
    const loan = (await u.get(`/api/v1/loans/${id}`)).body;
    expect(loan).toMatchObject({ totalInterestPaid: 10, remainingBalance: 842, paymentsCount: 7 });
    // More payments than the five listed still all count.
    expect(loan.accounting.paidThisMonth).toBe(168);
  });

  it('keeps the rest of the interest due after a partial payment', async () => {
    const id = await newLoan();
    const first = await pay(id, { amount: 4 });
    expect(first.body.payment).toMatchObject({ interestPaid: 4, principalPaid: 0 });
    expect(first.body.loan.accounting).toMatchObject({ assessed: true, unpaidInterest: 6, paidThisMonth: 4 });
    const second = await pay(id, { amount: 20 });
    expect(second.body.payment).toMatchObject({ interestPaid: 6, principalPaid: 14 });
    expect((await pay(id, { amount: 10 })).body.payment).toMatchObject({ interestPaid: 0, principalPaid: 10 });
  });

  it('charges no interest again after the balance or rate is edited', async () => {
    const id = await newLoan();
    await pay(id, { amount: 100 });
    const edited = await u.patch(`/api/v1/loans/${id}`, { remainingBalance: 5000, interestRate: 24 });
    expect(edited.body.accounting.unpaidInterest).toBe(0);
    expect((await pay(id, { amount: 100 })).body.payment).toMatchObject({ interestPaid: 0, principalPaid: 100 });
  });

  it('caps the final payment and its linked expense at what is owed', async () => {
    const id = await newLoan({ principalAmount: 40, interestRate: 12.3, monthlyPayment: 10 });
    const res = await pay(id, { amount: 50, recordAsExpense: true });
    expect(res.body).toMatchObject({
      payment: { amount: 40.41, interestPaid: 0.41, principalPaid: 40 },
      transaction: { amount: 40.41 },
      overpaymentIgnored: 9.59,
      loan: { remainingBalance: 0, status: 'paid_off', nextDueDate: null },
    });
  });

  it('starts a new charge in the next UTC month', async () => {
    const id = await newLoan();
    const dates = ['2026-03-31T23:59:59.999Z', '2026-04-01T00:00:00Z', '2026-04-30T23:59:59Z'];
    const interest = [];
    for (const paymentDate of dates) interest.push((await pay(id, { amount: 100, paymentDate })).body.payment.interestPaid);
    expect(interest).toEqual([10, 9.1, 0]);
    // Nothing paid this month yet.
    expect((await u.get(`/api/v1/loans/${id}`)).body.accounting).toEqual({
      month: currentMonth(),
      assessed: false,
      unpaidInterest: 0,
      paidThisMonth: 0,
      extraThisMonth: 0,
    });
  });

  it('handles interest-free loans', async () => {
    const id = await newLoan({ interestRate: 0 });
    for (const amount of [100, 50]) {
      expect((await pay(id, { amount })).body.payment).toMatchObject({ interestPaid: 0, principalPaid: amount });
    }
    const list = (await u.get('/api/v1/loans')).body.items;
    expect(list.find((l: { id: string }) => l.id === id).accounting).toMatchObject({
      assessed: true,
      unpaidInterest: 0,
      paidThisMonth: 150,
    });
  });
});

describe('loan payments: due date', () => {
  it('moves one installment for a regular payment and never for an extra one', async () => {
    const id = await newLoan();
    const extra = await pay(id, { amount: 100, isExtra: true, note: 'Extra payment' });
    expect(extra.body.loan.nextDueDate).toBe(DUE);
    // An extra payment still settles interest first.
    expect(extra.body.payment).toMatchObject({ interestPaid: 10, principalPaid: 90, note: 'Extra payment' });
    // Shipped apps send neither isExtra nor a date.
    const legacy = await pay(id, { amount: 100, recordAsExpense: true });
    expect(legacy.status).toBe(201);
    expect(legacy.body.loan.nextDueDate).toBe('2031-02-28T00:00:00.000Z');
    expect((await pay(id, { amount: 10, isExtra: true })).body.loan.nextDueDate).toBe('2031-02-28T00:00:00.000Z');
  });

  it('tells extra payments from regular ones', async () => {
    const id = await newLoan();
    await pay(id, { amount: 30, isExtra: true });
    await pay(id, { amount: 20, isExtra: true, note: 'Bonus' });
    const res = await pay(id, { amount: 50 });
    expect(res.body.payment.note).toBeNull();
    expect(res.body.loan.accounting).toMatchObject({ paidThisMonth: 100, extraThisMonth: 30 });
    expect(res.body.loan.recentPayments.map((p: { note: string }) => p.note).sort()).toEqual([
      'Bonus',
      'Extra payment',
      null,
    ]);
  });

  it('clears the due date when an extra payment finishes the loan', async () => {
    const id = await newLoan();
    expect((await pay(id, { amount: 1010, isExtra: true })).body.loan).toMatchObject({
      status: 'paid_off',
      nextDueDate: null,
    });
  });

  it('rejects an amount that rounds to nothing', async () => {
    expect((await pay(await newLoan(), { amount: 0.001 })).status).toBe(400);
  });
});

describe('editing a loan', () => {
  it('updates every field', async () => {
    const id = await newLoan();
    const edit = {
      name: 'New name',
      lender: 'Bank',
      loanType: 'credit',
      principalAmount: 900,
      remainingBalance: 1200.5, // the statement can exceed the original amount
      interestRate: 18.125,
      monthlyPayment: 0,
      termMonths: 24,
      startDate: '2026-02-01T00:00:00.000Z',
      nextDueDate: '2027-01-05T00:00:00.000Z',
    };
    const res = await u.patch(`/api/v1/loans/${id}`, edit);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ ...edit, status: 'active', payoffPercent: 0 });
    expect((await u.patch(`/api/v1/loans/${id}`, { interestRate: 101 })).status).toBe(400);
    expect((await u.patch(`/api/v1/loans/${id}`, { remainingBalance: -1 })).status).toBe(400);

    const ledgerId = (await u.get('/api/v1/me')).body.personalLedgerId;
    const activity = (await u.get(`/api/v1/ledgers/${ledgerId}/activity`)).body;
    expect(JSON.stringify(activity)).toContain('"nextDueDate":["2031-01-31T00:00:00.000Z","2027-01-05T00:00:00.000Z"]');
  });

  it('closes at a zero balance, reopens, and leaves history alone', async () => {
    const id = await newLoan();
    await pay(id, { amount: 100 });
    const closed = await u.patch(`/api/v1/loans/${id}`, { remainingBalance: 0 });
    expect(closed.body).toMatchObject({ status: 'paid_off', nextDueDate: null, paymentsCount: 1 });
    const open = await u.patch(`/api/v1/loans/${id}`, { remainingBalance: 500, nextDueDate: DUE });
    expect(open.body).toMatchObject({ status: 'active', nextDueDate: DUE, totalInterestPaid: 10 });
  });
});

describe('viewers', () => {
  it('can read loans but not change them', async () => {
    const owner = userClient('loan-owner', { email: 'loan-owner@test.com' });
    const viewer = userClient('loan-viewer', { email: 'loan-viewer@test.com' });
    const base = `/api/v1/ledgers/${(await owner.get('/api/v1/me')).body.personalLedgerId}`;
    const invite = await owner.post(`${base}/invites`, { role: 'viewer', email: 'loan-viewer@test.com' });
    expect(invite.status).toBe(201);
    await viewer.get('/api/v1/me');
    expect((await viewer.post('/api/v1/invites/accept', { token: invite.body.token })).status).toBeLessThan(300);

    const loan = await owner.post(`${base}/loans`, {
      name: 'House',
      principalAmount: 1000,
      interestRate: 6,
      termMonths: 24,
    });
    const url = `${base}/loans/${loan.body.id}`;
    expect((await viewer.get(url)).status).toBe(200);
    expect((await viewer.get(`${url}/simulate?extraMonthly=10`)).status).toBe(200);
    expect((await viewer.post(`${url}/payments`, { amount: 10, isExtra: true })).status).toBe(403);
    expect((await viewer.patch(url, { remainingBalance: 1 })).status).toBe(403);
    expect((await viewer.delete(url)).status).toBe(403);
    expect((await u.get(url)).status).toBe(404);
  });
});
