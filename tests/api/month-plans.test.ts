import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { currentMonth, shiftMonth } from '../../src/lib/dates.js';
import { setupDb, teardownDb, userClient } from '../helpers.js';

beforeAll(setupDb);
afterAll(teardownDb);

const cur = currentMonth();
const next = shiftMonth(cur, 1);
const last = shiftMonth(cur, -1);
const closed = shiftMonth(cur, -2);
const later = shiftMonth(cur, 2);
const fresh = shiftMonth(cur, 4);
const far = shiftMonth(cur, 6);

const mid = (month: string, day = 15) => {
  const [y, m] = month.split('-').map(Number) as [number, number];
  return new Date(Date.UTC(y, m - 1, day, 12)).toISOString();
};

async function catId(client: ReturnType<typeof userClient>, name: string) {
  const cats = (await client.get('/api/v1/categories')).body.items as { id: string; name: string }[];
  return cats.find((c) => c.name === name)!.id;
}

const byCat = <T extends { categoryId: string }>(rows: T[]) => [...rows].sort((a, b) => a.categoryId.localeCompare(b.categoryId));

describe('month plans', () => {
  const u = userClient('plan');
  let food: string;
  let transport: string;
  let salary: string;

  beforeAll(async () => {
    food = await catId(u, 'Food & Dining');
    transport = await catId(u, 'Transport');
    salary = await catId(u, 'Salary');
  });

  it('prefills from legacy budgets and lists planned months', async () => {
    await u.put('/api/v1/budgets', { categoryId: food, month: next, limitAmount: 300 });
    await u.put('/api/v1/budgets', { categoryId: transport, month: last, limitAmount: 100 });

    const months = await u.get('/api/v1/month-plans');
    expect(months.status).toBe(200);
    expect(months.body).toEqual({ months: [next, last] });

    const detail = await u.get(`/api/v1/month-plans/${next}`);
    expect(detail.status).toBe(200);
    expect(detail.body).toMatchObject({
      month: next,
      version: 1, // the legacy budget write upserted the plan row at version 1
      hasPlan: true,
      expectedIncome: null,
      defaultExpectedIncome: null,
      planned: [{ categoryId: food, amount: 300 }],
      previousMonthPlanned: [],
    });

    const thisMonth = await u.get(`/api/v1/month-plans/${cur}`);
    expect(thisMonth.body).toMatchObject({ month: cur, version: 0, hasPlan: false, planned: [] });
    expect(thisMonth.body.previousMonthPlanned).toEqual([{ categoryId: transport, amount: 100 }]);
  });

  it('returns an empty detail for an unplanned month', async () => {
    const res = await u.get(`/api/v1/month-plans/${far}`);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      month: far,
      version: 0,
      hasPlan: false,
      expectedIncome: null,
      defaultExpectedIncome: null,
      planned: [],
      previousMonthPlanned: [],
      history: { monthsUsed: 0, categories: [] },
    });
  });

  it('saves, replaces and removes planned amounts', async () => {
    const save = await u.put(`/api/v1/month-plans/${next}`, {
      version: 1,
      expectedIncome: 50000,
      amounts: [
        { categoryId: food, amount: 30000 },
        { categoryId: transport, amount: 5000 },
      ],
    });
    expect(save.status).toBe(200);
    expect(save.body).toMatchObject({
      month: next,
      version: 2,
      hasPlan: true,
      expectedIncome: 50000,
      defaultExpectedIncome: 50000,
    });
    expect(byCat(save.body.planned)).toEqual(
      byCat([
        { categoryId: food, amount: 30000 },
        { categoryId: transport, amount: 5000 },
      ]),
    );

    const before = (await u.get(`/api/v1/budgets?month=${next}`)).body.items as {
      id: string;
      categoryId: string;
    }[];
    expect(before).toHaveLength(2);

    const replace = await u.put(`/api/v1/month-plans/${next}`, {
      version: 2,
      expectedIncome: 60000,
      amounts: [
        { categoryId: food, amount: 20000 },
        { categoryId: transport, amount: 0 }, // zero = removed
      ],
    });
    expect(replace.status).toBe(200);
    expect(replace.body).toMatchObject({ version: 3, expectedIncome: 60000, hasPlan: true });
    expect(replace.body.planned).toEqual([{ categoryId: food, amount: 20000 }]);

    const after = (await u.get(`/api/v1/budgets?month=${next}`)).body.items as {
      id: string;
      categoryId: string;
      limitAmount: number;
    }[];
    expect(after).toHaveLength(1);
    expect(after[0]).toMatchObject({ limitAmount: 20000 });
    expect(after[0]!.id).toBe(before.find((b) => b.categoryId === food)!.id); // ids are kept

    const clear = await u.put(`/api/v1/month-plans/${next}`, { version: 3, expectedIncome: null, amounts: [] });
    expect(clear.status).toBe(200);
    expect(clear.body).toMatchObject({
      version: 4,
      hasPlan: false,
      expectedIncome: null,
      defaultExpectedIncome: null,
      planned: [],
    });
    expect((await u.get(`/api/v1/budgets?month=${next}`)).body.items).toHaveLength(0);
    // An empty plan row does not appear in the months list.
    expect((await u.get('/api/v1/month-plans')).body.months).toEqual([last]);
  });

  it('validates amounts and categories strictly', async () => {
    const otherFood = await catId(userClient('plan-other'), 'Food & Dining');
    const base = { version: 4, expectedIncome: null as number | null };
    const bodies = [
      { ...base, amounts: [{ categoryId: food, amount: -5 }] },
      { ...base, amounts: [{ categoryId: food, amount: 30000.123 }] },
      { ...base, amounts: [{ categoryId: food, amount: '30000' }] },
      { ...base, amounts: [{ categoryId: NaN, amount: 1 }] },
      {
        ...base,
        amounts: [
          { categoryId: food, amount: 30000 },
          { categoryId: food, amount: 1 },
        ],
      },
      { ...base, amounts: [{ categoryId: salary, amount: 30000 }] },
      { ...base, amounts: [{ categoryId: otherFood, amount: 10 }] },
      { ...base, expectedIncome: -1 },
      { ...base, expectedIncome: 10.005 },
      { ...base, amounts: [], extra: true },
      { ...base, amounts: [{ categoryId: food, amount: 1, note: 'x' }] },
      {
        ...base,
        amounts: [
          { categoryId: food, amount: 10 },
          { categoryId: food.toUpperCase(), amount: 20 },
        ],
      },
    ];
    for (const body of bodies) {
      const res = await u.put(`/api/v1/month-plans/${next}`, body);
      expect(res.status).toBe(400);
    }
    expect((await u.put('/api/v1/month-plans/2026-13', base)).status).toBe(400);
    expect((await u.get('/api/v1/month-plans/not-a-month')).status).toBe(400);
    expect((await u.put(`/api/v1/month-plans/${next}`, { version: 4, amounts: [] })).status).toBe(400);
    // Nothing above changed the stored plan.
    expect((await u.get(`/api/v1/month-plans/${next}`)).body).toMatchObject({ version: 4, hasPlan: false });
  });

  it('rejects stale versions, including two first saves', async () => {
    const first = await u.put(`/api/v1/month-plans/${later}`, {
      version: 0,
      expectedIncome: 1000,
      amounts: [{ categoryId: food, amount: 100 }],
    });
    expect(first.status).toBe(200);
    expect(first.body.version).toBe(1);

    const stale = await u.put(`/api/v1/month-plans/${later}`, { version: 0, expectedIncome: 2000, amounts: [] });
    expect(stale.status).toBe(409);
    expect(stale.body.error.details).toEqual({ code: 'PLAN_VERSION_CONFLICT', currentVersion: 1 });

    const ok = await u.put(`/api/v1/month-plans/${later}`, { version: 1, expectedIncome: 2000, amounts: [] });
    expect(ok.status).toBe(200);
    expect(ok.body.version).toBe(2);
  });

  it('bumps the version when a legacy budget write touches the month', async () => {
    await u.put('/api/v1/budgets', { categoryId: transport, month: later, limitAmount: 250 });
    const stale = await u.put(`/api/v1/month-plans/${later}`, { version: 2, expectedIncome: null, amounts: [] });
    expect(stale.status).toBe(409);
    expect(stale.body.error.details).toEqual({ code: 'PLAN_VERSION_CONFLICT', currentVersion: 3 });

    const detail = await u.get(`/api/v1/month-plans/${later}`);
    expect(detail.body).toMatchObject({ version: 3 });
    expect(detail.body.planned).toEqual([{ categoryId: transport, amount: 250 }]);

    const budgetId = (await u.get(`/api/v1/budgets?month=${later}`)).body.items[0].id;
    await u.delete(`/api/v1/budgets/${budgetId}`);
    expect((await u.get(`/api/v1/month-plans/${later}`)).body.version).toBe(4);

    // A legacy write on a month with no plan row still invalidates a version-0 editor.
    await u.put('/api/v1/budgets', { categoryId: food, month: fresh, limitAmount: 10 });
    expect((await u.get(`/api/v1/month-plans/${fresh}`)).body.version).toBe(1);
  });

  it('closes past months for planning', async () => {
    const res = await u.put(`/api/v1/month-plans/${closed}`, { version: 0, expectedIncome: null, amounts: [] });
    expect(res.status).toBe(409);
    expect(res.body.error.details).toEqual({ code: 'PLAN_MONTH_CLOSED' });
    expect((await u.get(`/api/v1/month-plans/${closed}`)).body.version).toBe(0);
  });
});

describe('month plan history', () => {
  it('rounds the average in cents (4.27 over 2 months is 2.14)', async () => {
    const h = userClient('plan-hr');
    const food = await catId(h, 'Food & Dining');
    await h.post('/api/v1/transactions', { type: 'expense', amount: 4.27, title: 'a', categoryId: food, date: mid(shiftMonth(cur, -2)) });
    const res = await h.get(`/api/v1/month-plans/${next}`);
    expect(res.body.history.monthsUsed).toBe(2);
    expect(res.body.history.categories).toEqual([{ categoryId: food, lastMonthActual: 0, averageActual: 2.14 }]);
  });

  it('reports monthsUsed 0 with only current-month spending', async () => {
    const h = userClient('plan-h0');
    const food = await catId(h, 'Food & Dining');
    await h.post('/api/v1/transactions', { type: 'expense', amount: 120, title: 'Now', categoryId: food, date: mid(cur) });
    const res = await h.get(`/api/v1/month-plans/${next}`);
    expect(res.status).toBe(200);
    expect(res.body.history).toEqual({
      monthsUsed: 0,
      categories: [{ categoryId: food, lastMonthActual: 120, averageActual: null }],
    });
  });

  it('averages one completed month of history', async () => {
    const h = userClient('plan-h1');
    const food = await catId(h, 'Food & Dining');
    await h.post('/api/v1/transactions', { type: 'expense', amount: 200, title: 'Then', categoryId: food, date: mid(last) });
    const res = await h.get(`/api/v1/month-plans/${next}`);
    expect(res.body.history).toEqual({
      monthsUsed: 1,
      categories: [{ categoryId: food, lastMonthActual: 0, averageActual: 200 }],
    });
  });

  it('averages the last 3 completed months, capped, with last-month spending separate', async () => {
    const h = userClient('plan-h3');
    const food = await catId(h, 'Food & Dining');
    const transport = await catId(h, 'Transport');
    await h.post('/api/v1/transactions', { type: 'expense', amount: 10, title: 'a', categoryId: food, date: mid(shiftMonth(cur, -4)) });
    await h.post('/api/v1/transactions', { type: 'expense', amount: 20, title: 'b', categoryId: food, date: mid(shiftMonth(cur, -3)) });
    await h.post('/api/v1/transactions', { type: 'expense', amount: 30, title: 'c', categoryId: food, date: mid(shiftMonth(cur, -2)) });
    await h.post('/api/v1/transactions', { type: 'expense', amount: 40, title: 'd', categoryId: food, date: mid(last) });
    await h.post('/api/v1/transactions', { type: 'expense', amount: 5, title: 'e', categoryId: transport, date: mid(last) });
    await h.post('/api/v1/transactions', { type: 'expense', amount: 7, title: 'f', categoryId: food, date: mid(cur) });

    const res = await h.get(`/api/v1/month-plans/${next}`);
    expect(res.body.history.monthsUsed).toBe(3);
    expect(byCat(res.body.history.categories)).toEqual(
      byCat([
        { categoryId: food, lastMonthActual: 7, averageActual: 30 },
        { categoryId: transport, lastMonthActual: 0, averageActual: 1.67 },
      ]),
    );
  });
});

describe('month plan default expected income', () => {
  const inc = userClient('plan-income');
  let food: string;

  beforeAll(async () => {
    food = await catId(inc, 'Food & Dining');
    await inc.patch('/api/v1/me', { monthlyIncomeGoal: 40000 });
  });

  it('falls back to the caller income goal when nothing is planned', async () => {
    const res = await inc.get(`/api/v1/month-plans/${next}`);
    expect(res.body).toMatchObject({ expectedIncome: null, defaultExpectedIncome: 40000 });
  });

  it('prefers the most recent earlier month with an expected income', async () => {
    const save = await inc.put(`/api/v1/month-plans/${next}`, { version: 0, expectedIncome: 50000, amounts: [] });
    expect(save.status).toBe(200);
    const res = await inc.get(`/api/v1/month-plans/${later}`);
    expect(res.body).toMatchObject({ expectedIncome: null, defaultExpectedIncome: 50000 });
  });

  it('prefers this month value over earlier months', async () => {
    const res = await inc.get(`/api/v1/month-plans/${next}`);
    expect(res.body.defaultExpectedIncome).toBe(50000);
  });

  it('falls through to the income goal once earlier plans are cleared', async () => {
    const clear = await inc.put(`/api/v1/month-plans/${next}`, { version: 1, expectedIncome: null, amounts: [] });
    expect(clear.status).toBe(200);
    const res = await inc.get(`/api/v1/month-plans/${later}`);
    expect(res.body.defaultExpectedIncome).toBe(40000);
  });
});

describe('category plan impact', () => {
  const imp = userClient('plan-impact');
  let food: string;
  let transport: string;

  beforeAll(async () => {
    food = await catId(imp, 'Food & Dining');
    transport = await catId(imp, 'Transport');
    // Two past planned months; current and next month do not count.
    await imp.put('/api/v1/budgets', { categoryId: food, month: shiftMonth(cur, -1), limitAmount: 10 });
    await imp.put('/api/v1/budgets', { categoryId: food, month: shiftMonth(cur, -3), limitAmount: 10 });
    await imp.put('/api/v1/budgets', { categoryId: food, month: cur, limitAmount: 10 });
    await imp.put('/api/v1/budgets', { categoryId: food, month: next, limitAmount: 10 });
  });

  it('counts distinct past planned months for the category', async () => {
    const res = await imp.get(`/api/v1/categories/${food}/plan-impact`);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ pastPlanMonths: 2 });
    expect((await imp.get(`/api/v1/categories/${transport}/plan-impact`)).body).toEqual({ pastPlanMonths: 0 });
  });
});

describe('month plans on shared ledgers', () => {
  const owner = userClient('plan-owner', { email: 'planowner@example.com', fullName: 'Plan Owner' });
  const partner = userClient('plan-partner', { email: 'planpartner@example.com', fullName: 'Plan Partner' });
  let ledgerId: string;
  let food: string;

  beforeAll(async () => {
    ledgerId = (await owner.get('/api/v1/me')).body.personalLedgerId;
    food = await catId(owner, 'Food & Dining');
    const inv = await owner.post(`/api/v1/ledgers/${ledgerId}/invites`, {
      email: 'planpartner@example.com',
      role: 'viewer',
    });
    expect(inv.status).toBe(201);
    const accepted = await partner.post('/api/v1/invites/accept', { token: inv.body.token });
    expect(accepted.status).toBe(200);
  });

  it('viewers read but cannot save', async () => {
    const detail = await partner.get(`/api/v1/ledgers/${ledgerId}/month-plans/${next}`);
    expect(detail.status).toBe(200);
    expect(detail.body).toMatchObject({ month: next, version: 0, hasPlan: false });

    const denied = await partner.put(`/api/v1/ledgers/${ledgerId}/month-plans/${next}`, {
      version: 0,
      expectedIncome: null,
      amounts: [],
    });
    expect(denied.status).toBe(403);

    const months = await partner.get(`/api/v1/ledgers/${ledgerId}/month-plans`);
    expect(months.status).toBe(200);
    expect(months.body).toEqual({ months: [] });
  });

  it('the owner saves via the scoped route and the viewer sees it', async () => {
    const save = await owner.put(`/api/v1/ledgers/${ledgerId}/month-plans/${next}`, {
      version: 0,
      expectedIncome: 3000,
      amounts: [{ categoryId: food, amount: 500 }],
    });
    expect(save.status).toBe(200);
    expect(save.body).toMatchObject({ version: 1, hasPlan: true, expectedIncome: 3000 });
    expect(save.body.planned).toEqual([{ categoryId: food, amount: 500 }]);

    const viewer = await partner.get(`/api/v1/ledgers/${ledgerId}/month-plans/${next}`);
    expect(viewer.body).toMatchObject({ version: 1, expectedIncome: 3000 });
    expect((await partner.get(`/api/v1/ledgers/${ledgerId}/month-plans`)).body.months).toEqual([next]);
  });
});
