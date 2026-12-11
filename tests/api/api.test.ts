import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { currentMonth, shiftMonth } from '../../src/lib/dates.js';
import { seedDemo } from '../fixtures/demo.js';
import { app, setupDb, supertest, teardownDb, userClient } from '../helpers.js';

beforeAll(setupDb);
afterAll(teardownDb);

const month = currentMonth();
const midMonth = () => {
  const d = new Date();
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), Math.min(d.getUTCDate(), 28), 12)).toISOString();
};

describe('health & auth', () => {
  it('GET /health reports db up', async () => {
    const res = await supertest(app).get('/health');
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ status: 'ok', db: 'up' });
  });

  it('rejects unauthenticated requests', async () => {
    const res = await supertest(app).get('/api/v1/me');
    expect(res.status).toBe(401);
  });

  it('rejects an invalid bearer token', async () => {
    const res = await supertest(app).get('/api/v1/me').set('Authorization', 'Bearer not-a-jwt');
    expect([401, 500]).toContain(res.status);
  });

  it('rejects malformed dev user ids', async () => {
    const res = await supertest(app).get('/api/v1/me').set('x-dev-user-id', 'bad id with spaces');
    expect(res.status).toBe(400);
  });

  it('returns 404 JSON for unknown routes', async () => {
    const res = await supertest(app).get('/nope');
    expect(res.status).toBe(404);
    expect(res.body.error.message).toMatch(/not found/);
  });
});

describe('profile & categories', () => {
  const u = userClient('profile');

  it('auto-provisions the user with 12 default categories', async () => {
    const res = await u.get('/api/v1/me');
    expect(res.status).toBe(200);
    expect(res.body.currency).toBe('USD');
    expect(res.body.clerkId).toBeUndefined();
    expect(res.body.counts.categories).toBe(12);

    const cats = await u.get('/api/v1/categories');
    expect(cats.body.items).toHaveLength(12);
    expect(cats.body.items.filter((c: { type: string }) => c.type === 'income')).toHaveLength(4);
    expect(cats.body.items.every((c: { color: string }) => /^#[0-9A-F]{6}$/i.test(c.color))).toBe(true);
  });

  it('concurrent first requests provision exactly once', async () => {
    const c = userClient('race');
    const results = await Promise.all([c.get('/api/v1/me'), c.get('/api/v1/me'), c.get('/api/v1/me')]);
    expect(results.every((r) => r.status === 200)).toBe(true);
    expect((await c.get('/api/v1/categories')).body.items).toHaveLength(12);
  });

  it('PATCH /me updates profile fields', async () => {
    const res = await u.patch('/api/v1/me', { fullName: 'Amina Khan', currency: 'pkr', monthlyIncomeGoal: 9000 });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ fullName: 'Amina Khan', currency: 'PKR', monthlyIncomeGoal: 9000 });
  });

  it('validates PATCH /me', async () => {
    const res = await u.patch('/api/v1/me', { currency: 'DOLLARS' });
    expect(res.status).toBe(400);
    expect(res.body.error.issues[0].path).toBe('currency');
  });

  it('category CRUD', async () => {
    const created = await u.post('/api/v1/categories', { name: 'Pets', type: 'expense', icon: 'paw', color: '#56CCF2' });
    expect(created.status).toBe(201);
    const id = created.body.id;
    const filtered = await u.get('/api/v1/categories?type=expense');
    expect(filtered.body.items.some((c: { id: string }) => c.id === id)).toBe(true);
    const patched = await u.patch(`/api/v1/categories/${id}`, { name: 'Pet Care' });
    expect(patched.body.name).toBe('Pet Care');
    expect((await u.delete(`/api/v1/categories/${id}`)).status).toBe(204);
    expect((await u.delete(`/api/v1/categories/${id}`)).status).toBe(404);
  });
});

describe('transactions', () => {
  const u = userClient('tx');
  const other = userClient('tx-other');
  let food: string;
  let salary: string;

  beforeAll(async () => {
    const cats = (await u.get('/api/v1/categories')).body.items as { id: string; name: string }[];
    food = cats.find((c) => c.name === 'Food & Dining')!.id;
    salary = cats.find((c) => c.name === 'Salary')!.id;
  });

  it('creates, lists, filters, searches and paginates', async () => {
    const a = await u.post('/api/v1/transactions', { type: 'expense', amount: 42.5, title: 'Sushi dinner', categoryId: food, date: midMonth() });
    expect(a.status).toBe(201);
    expect(a.body).toMatchObject({ amount: 42.5, categoryName: 'Food & Dining', paymentMethod: 'card' });
    await u.post('/api/v1/transactions', { type: 'income', amount: '5000', title: 'Salary', categoryId: salary, date: midMonth(), isRecurring: true });
    await u.post('/api/v1/transactions', { type: 'expense', amount: 10, title: 'Old coffee', date: '2020-01-05T10:00:00Z' });

    const all = await u.get(`/api/v1/transactions?month=${month}`);
    expect(all.body.total).toBe(2);
    const income = await u.get(`/api/v1/transactions?type=income`);
    expect(income.body.items[0].recurringInterval).toBe('monthly');
    const search = await u.get('/api/v1/transactions?search=sushi');
    expect(search.body.items).toHaveLength(1);
    expect((await u.get('/api/v1/transactions?search=dining')).body.items.map((t: { title: string }) => t.title)).toEqual(['Sushi dinner']);
    const byCat = await u.get(`/api/v1/transactions?categoryId=${food}`);
    expect(byCat.body.total).toBe(1);
    const page = await u.get('/api/v1/transactions?limit=1&offset=1');
    expect(page.body).toMatchObject({ total: 3, limit: 1, offset: 1 });
    expect(page.body.items).toHaveLength(1);
  });

  it('rejects a category of the wrong type or owned by another user', async () => {
    const wrongType = await u.post('/api/v1/transactions', { type: 'income', amount: 1, title: 'x', categoryId: food });
    expect(wrongType.status).toBe(400);
    const foreign = await other.post('/api/v1/transactions', { type: 'expense', amount: 1, title: 'x', categoryId: food });
    expect(foreign.status).toBe(400);
  });

  it('validates input', async () => {
    const res = await u.post('/api/v1/transactions', { type: 'expense', amount: -5, title: '' });
    expect(res.status).toBe(400);
    expect((await u.get('/api/v1/transactions?month=2026-13')).status).toBe(400);
    expect((await u.get('/api/v1/transactions/not-a-uuid')).status).toBe(400);
  });

  it('updates and deletes, isolated per user', async () => {
    const t = await u.post('/api/v1/transactions', { type: 'expense', amount: 20, title: 'Taxi' });
    const id = t.body.id;
    expect((await other.get(`/api/v1/transactions/${id}`)).status).toBe(404);
    expect((await other.patch(`/api/v1/transactions/${id}`, { amount: 1 })).status).toBe(404);
    expect((await other.delete(`/api/v1/transactions/${id}`)).status).toBe(404);
    const p = await u.patch(`/api/v1/transactions/${id}`, { amount: 25.555, note: 'airport' });
    expect(p.body).toMatchObject({ amount: 25.56, note: 'airport' });
    expect((await u.delete(`/api/v1/transactions/${id}`)).status).toBe(204);
  });
});

describe('budgets', () => {
  const u = userClient('budget');

  it('upserts and computes live spend', async () => {
    const cats = (await u.get('/api/v1/categories')).body.items as { id: string; name: string }[];
    const food = cats.find((c) => c.name === 'Food & Dining')!.id;
    const salary = cats.find((c) => c.name === 'Salary')!.id;
    await u.post('/api/v1/transactions', { type: 'expense', amount: 300, title: 'Groceries', categoryId: food, date: midMonth() });
    await u.post('/api/v1/transactions', { type: 'expense', amount: 90, title: 'Dinner', categoryId: food, date: midMonth() });

    const first = await u.put('/api/v1/budgets', { categoryId: food, month, limitAmount: 400 });
    expect(first.status).toBe(200);
    expect(first.body).toMatchObject({ spentAmount: 390, percentUsed: 97.5, status: 'over', remainingAmount: 10 });
    const second = await u.put('/api/v1/budgets', { categoryId: food, month, limitAmount: 600 });
    expect(second.body.id).toBe(first.body.id);
    expect(second.body).toMatchObject({ percentUsed: 65, status: 'on_track' });

    const list = await u.get(`/api/v1/budgets?month=${month}`);
    expect(list.body.items).toHaveLength(1);
    expect(list.body).toMatchObject({ totalLimit: 600, totalSpent: 390 });

    expect((await u.put('/api/v1/budgets', { categoryId: salary, month, limitAmount: 1 })).status).toBe(400);
    expect((await u.delete(`/api/v1/budgets/${first.body.id}`)).status).toBe(204);
    expect((await u.get(`/api/v1/budgets?month=${month}`)).body.items).toHaveLength(0);
  });
});

describe('loans', () => {
  const u = userClient('loans');
  let loanId: string;

  it('creates a loan with computed EMI and next due date', async () => {
    const res = await u.post('/api/v1/loans', {
      name: 'Car Loan',
      lender: 'Bank',
      loanType: 'auto',
      principalAmount: 10_000,
      interestRate: 12,
      termMonths: 12,
      startDate: '2026-01-15T00:00:00Z',
    });
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({ monthlyPayment: 888.49, remainingBalance: 10_000, status: 'active', payoffPercent: 0 });
    expect(new Date(res.body.nextDueDate).getTime()).toBeGreaterThan(Date.now());
    loanId = res.body.id;
  });

  it('logs a payment with interest/principal split and linked expense', async () => {
    const res = await u.post(`/api/v1/loans/${loanId}/payments`, { amount: 888.49, recordAsExpense: true });
    expect(res.status).toBe(201);
    expect(res.body.payment).toMatchObject({ interestPaid: 100, principalPaid: 788.49 });
    expect(res.body.transaction).toMatchObject({ type: 'expense', amount: 888.49, loanPaymentId: res.body.payment.id });
    expect(res.body.loan).toMatchObject({ remainingBalance: 9211.51, payoffPercent: 7.88, totalInterestPaid: 100, paymentsCount: 1 });
    expect(res.body.loan.recentPayments).toHaveLength(1);
  });

  it('simulates extra payments', async () => {
    const res = await u.get(`/api/v1/loans/${loanId}/simulate?extraMonthly=300`);
    expect(res.status).toBe(200);
    expect(res.body.standard.months).toBe(11);
    expect(res.body.accelerated.months).toBeLessThan(11);
    expect(res.body.interestSaved).toBeGreaterThan(0);
    expect((await u.get(`/api/v1/loans/${loanId}/simulate?extraMonthly=-1`)).status).toBe(400);
  });

  it('marks the loan paid off and refuses further payments', async () => {
    const res = await u.post(`/api/v1/loans/${loanId}/payments`, { amount: 50_000 });
    expect(res.body.loan).toMatchObject({ remainingBalance: 0, status: 'paid_off', payoffPercent: 100, nextDueDate: null });
    expect(res.body.overpaymentIgnored).toBeGreaterThan(40_000);
    expect((await u.post(`/api/v1/loans/${loanId}/payments`, { amount: 10 })).status).toBe(409);
  });

  it('lists, patches and deletes loans', async () => {
    const list = await u.get('/api/v1/loans');
    expect(list.body.items).toHaveLength(1);
    expect(list.body.totalRemaining).toBe(0);
    const p = await u.patch(`/api/v1/loans/${loanId}`, { remainingBalance: 500 });
    expect(p.body.status).toBe('active');
    expect((await userClient('loans-other').get(`/api/v1/loans/${loanId}`)).status).toBe(404);
    expect((await u.delete(`/api/v1/loans/${loanId}`)).status).toBe(204);
    expect((await u.get('/api/v1/loans')).body.items).toHaveLength(0);
  });
});

describe('assets & goals', () => {
  const u = userClient('wealth');

  it('computes portfolio summary', async () => {
    await u.post('/api/v1/assets', { name: 'VOO', symbol: 'VOO', assetClass: 'etf', quantity: 10, costBasis: 4000, currentValue: 5000 });
    const btc = await u.post('/api/v1/assets', { name: 'Bitcoin', assetClass: 'crypto', quantity: 0.1, costBasis: 6000, currentValue: 3000 });
    expect(btc.body).toMatchObject({ gain: -3000, roiPercent: -50 });
    const res = await u.get('/api/v1/assets');
    expect(res.body).toMatchObject({ totalValue: 8000, totalCostBasis: 10000, totalGain: -2000, roiPercent: -20 });
    expect(res.body.allocationByClass[0]).toMatchObject({ assetClass: 'etf', percent: 62.5 });
    const p = await u.patch(`/api/v1/assets/${btc.body.id}`, { currentValue: 9000 });
    expect(p.body.roiPercent).toBe(50);
    expect((await u.delete(`/api/v1/assets/${btc.body.id}`)).status).toBe(204);
  });

  it('supports goals with quick contribute', async () => {
    const g = await u.post('/api/v1/goals', { name: 'Trip', targetAmount: 1000, deadline: new Date(Date.now() + 90 * 86400000).toISOString() });
    expect(g.status).toBe(201);
    expect(g.body).toMatchObject({ currentAmount: 0, progressPercent: 0, remaining: 1000 });
    const c = await u.patch(`/api/v1/goals/${g.body.id}`, { contribute: 250 });
    expect(c.body).toMatchObject({ currentAmount: 250, progressPercent: 25 });
    const c2 = await u.post(`/api/v1/goals/${g.body.id}/contribute`, { amount: 800 });
    expect(c2.body).toMatchObject({ currentAmount: 1050, progressPercent: 100, isCompleted: true, remaining: 0 });
    const w = await u.post(`/api/v1/goals/${g.body.id}/contribute`, { amount: -5000 });
    expect(w.body.currentAmount).toBe(0);
    expect((await u.patch(`/api/v1/goals/${g.body.id}`, { contribute: 1, currentAmount: 5 })).status).toBe(400);
    const list = await u.get('/api/v1/goals');
    expect(list.body.items).toHaveLength(1);
    expect((await u.delete(`/api/v1/goals/${g.body.id}`)).status).toBe(204);
  });
});

describe('demo seed & analytics', () => {
  const u = userClient('demo');
  let firstSummary: Awaited<ReturnType<typeof seedDemo>>;

  it('seeds demo data idempotently', async () => {
    await u.post('/api/v1/categories', { name: 'Temp', type: 'expense' });
    const { id, personalLedgerId } = (await u.get('/api/v1/me')).body;
    expect((await u.post('/api/v1/me/seed-demo')).status).toBe(404);
    expect((await u.post(`/api/v1/ledgers/${personalLedgerId}/seed-demo`)).status).toBe(404);
    firstSummary = await seedDemo(personalLedgerId, id);
    expect(firstSummary).toMatchObject({ categories: 12, loans: 2, assets: 5, budgets: 3, goals: 3 });
    expect(firstSummary.transactions).toBeGreaterThan(100);
    expect(await seedDemo(personalLedgerId, id)).toEqual(firstSummary);
    const me = await u.get('/api/v1/me');
    expect(me.body.counts).toMatchObject({ categories: 12, loans: 2, assets: 5, budgets: 3, goals: 3, transactions: firstSummary.transactions });
    const loans = await u.get('/api/v1/loans');
    expect(loans.body.items.every((l: { paymentsCount: number }) => l.paymentsCount > 6)).toBe(true);
  });

  it('GET /analytics/overview', async () => {
    const res = await u.get(`/api/v1/analytics/overview?month=${month}`);
    expect(res.status).toBe(200);
    const o = res.body;
    // 61270 of demo assets + 4990 from the seeded Main account (4850) and Cash (140); the card (-620) is a liability.
    expect(o.totalAssets).toBe(66260);
    expect(o.netWorth).toBeCloseTo(o.totalAssets - o.totalLiabilities, 2);
    expect(o.healthScore.score).toBeGreaterThanOrEqual(0);
    expect(o.healthScore.score).toBeLessThanOrEqual(100);
    expect(o.healthScore.breakdown).toHaveLength(5);
    expect(o.netWorthTrend).toHaveLength(6);
    expect(o.netWorthTrend.at(-1).netWorth).toBe(o.netWorth);
    expect(o.cashflowTrend).toHaveLength(6);
    expect(o.upcomingEmis).toHaveLength(2);
    expect(o.recentTransactions.length).toBeLessThanOrEqual(6);
    expect(Array.isArray(o.insights)).toBe(true);
    expect(o.monthly.income).toBeGreaterThanOrEqual(6800);
  });

  it('GET /analytics/compare', async () => {
    const a = shiftMonth(month, -2);
    const b = shiftMonth(month, -1);
    const res = await u.get(`/api/v1/analytics/compare?monthA=${a}&monthB=${b}`);
    expect(res.status).toBe(200);
    expect(res.body.monthA).toBe(a);
    expect(res.body.expense.delta).toBeCloseTo(res.body.expense.b - res.body.expense.a, 2);
    const deltas = res.body.categories.map((c: { delta: number }) => Math.abs(c.delta));
    expect(deltas).toEqual([...deltas].sort((x: number, y: number) => y - x));
    expect((await u.get('/api/v1/analytics/compare?monthA=bad')).status).toBe(400);
  });

  it('GET /analytics/trends', async () => {
    const res = await u.get('/api/v1/analytics/trends?months=6');
    expect(res.body.months).toHaveLength(6);
    expect(res.body.months.at(-1).month).toBe(month);
    for (const p of res.body.months) expect(p.netSavings).toBeCloseTo(p.income - p.expense, 2);
    expect((await u.get('/api/v1/analytics/trends?months=0')).status).toBe(400);
  });

  it('GET /analytics/export (json & csv)', async () => {
    const json = await u.get('/api/v1/analytics/export?format=json');
    expect(json.status).toBe(200);
    expect(json.body.transactions).toHaveLength(firstSummary.transactions);
    expect(json.body.profile).toBeUndefined();
    expect(json.body.ledger).toBeDefined();
    expect(json.body.ledger.clerkId).toBeUndefined();
    expect(json.body.loanPayments.length).toBe(firstSummary.loanPayments);
    const csv = await u.get('/api/v1/analytics/export?format=csv');
    expect(csv.headers['content-type']).toMatch(/text\/csv/);
    expect(csv.headers['content-disposition']).toMatch(/attachment/);
    const lines = csv.text.trim().split('\n');
    expect(lines[0]).toBe('id,date,type,amount,title,category,paymentMethod,note,isRecurring,recurringInterval,addedBy,account');
    expect(lines).toHaveLength(firstSummary.transactions + 1);
  });
});
