import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { getDb } from '../../src/db/client.js';
import { assetValuations, netWorthSnapshots } from '../../src/db/schema.js';
import { currentMonth, shiftMonth } from '../../src/lib/dates.js';
import { netWorthSeries } from '../../src/services/valuations.js';
import { app, setupDb, supertest, teardownDb, userClient } from '../helpers.js';

beforeAll(setupDb);
afterAll(teardownDb);

const cur = currentMonth();
const monthsAgo = (n: number) => shiftMonth(cur, -n);
const dayIn = (month: string) => `${month}-15T12:00:00Z`;

const snapshotRows = (ledgerId: string) =>
  getDb().select().from(netWorthSnapshots).where(eq(netWorthSnapshots.ledgerId, ledgerId));

describe('net worth history', () => {
  const owner = userClient('nw-owner', { email: 'nw-owner@example.com', fullName: 'Net Worth Owner' });
  const viewer = userClient('nw-viewer', { email: 'nw-viewer@example.com' });
  const outsider = userClient('nw-outsider');
  let ledgerId = '';
  let savingsId = '';

  beforeAll(async () => {
    ledgerId = (await owner.get('/api/v1/me')).body.personalLedgerId;

    // Confirmed account + asset with two backdated valuations + a loan that started 4 months ago.
    const savings = await owner.post('/api/v1/accounts', { name: 'Savings', kind: 'bank', balance: 500 });
    expect(savings.status).toBe(201);
    savingsId = savings.body.id;
    const asset = await owner.post('/api/v1/assets', {
      name: 'Brokerage',
      assetClass: 'stock',
      costBasis: 800,
      currentValue: 1000,
    });
    expect(asset.status).toBe(201);
    await getDb()
      .insert(assetValuations)
      .values([
        { ledgerId, assetId: asset.body.id, month: monthsAgo(2), value: 600, quantity: 1, costBasis: 800 },
        { ledgerId, assetId: asset.body.id, month: monthsAgo(1), value: 800, quantity: 1, costBasis: 800 },
      ]);
    const loan = await owner.post('/api/v1/loans', {
      name: 'Car',
      principalAmount: 1200,
      remainingBalance: 1000,
      interestRate: 0,
      monthlyPayment: 100,
      termMonths: 12,
      startDate: dayIn(monthsAgo(4)),
    });
    expect(loan.status).toBe(201);
  });

  it('requires auth on both mount points', async () => {
    expect((await supertest(app).get('/api/v1/net-worth/history')).status).toBe(401);
    expect(
      (await supertest(app).get('/api/v1/ledgers/00000000-0000-0000-0000-000000000000/net-worth/history')).status,
    ).toBe(401);
  });

  it('rejects an unknown range', async () => {
    const res = await owner.get('/api/v1/net-worth/history?range=5y');
    expect(res.status).toBe(400);
    expect(res.body.error.message).toBe('Validation failed');
    expect(res.body.error.issues[0].path).toBe('range');
  });

  it('gives a new user a single current-month point that is recorded', async () => {
    const fresh = userClient('nw-fresh');
    const res = await fresh.get('/api/v1/net-worth/history');
    expect(res.status).toBe(200);
    expect(res.headers['cache-control']).toBe('private, no-store');
    expect(res.body).toEqual({
      range: '6m',
      points: [{ month: cur, assetsTotal: 0, liabilitiesTotal: 0, netWorth: 0, source: 'recorded' }],
    });
  });

  it('estimates past months back to the first data month and matches the net-worth series', async () => {
    const res = await owner.get('/api/v1/net-worth/history');
    expect(res.status).toBe(200);
    const points = res.body.points as {
      month: string;
      assetsTotal: number;
      liabilitiesTotal: number;
      netWorth: number;
      source: string;
    }[];

    // The 6m window starts at cur-5, but the loan only starts at cur-4, so cur-5 is dropped.
    expect(points.map((p) => p.month)).toEqual([4, 3, 2, 1, 0].map((n) => monthsAgo(n)));
    expect(points.map((p) => p.source)).toEqual(['estimated', 'estimated', 'estimated', 'estimated', 'recorded']);
    expect(points.map((p) => p.assetsTotal)).toEqual([1100, 1100, 1100, 1300, 1500]);
    expect(points.map((p) => p.liabilitiesTotal)).toEqual([1000, 1000, 1000, 1000, 1000]);
    expect(points.map((p) => p.netWorth)).toEqual([100, 100, 100, 300, 500]);

    const series = await netWorthSeries(
      ledgerId,
      points.map((p) => p.month),
    );
    expect(series.map((p) => p.totalAssets)).toEqual(points.map((p) => p.assetsTotal));
    expect(series.map((p) => p.totalLiabilities)).toEqual(points.map((p) => p.liabilitiesTotal));
    expect(series.map((p) => p.netWorth)).toEqual(points.map((p) => p.netWorth));

    const rows = await snapshotRows(ledgerId);
    expect(rows.map((r) => r.month)).toEqual(points.map((p) => p.month));
    expect(rows.filter((r) => r.source === 'recorded')).toHaveLength(1);
  });

  it('keeps past points frozen and refreshes the running month', async () => {
    const before = (await owner.get('/api/v1/net-worth/history')).body.points as {
      month: string;
      netWorth: number;
      source: string;
    }[];

    const backdated = await owner.post('/api/v1/transactions', {
      type: 'expense',
      amount: 100,
      title: 'Backdated bill',
      date: dayIn(monthsAgo(2)),
      accountId: savingsId,
    });
    expect(backdated.status).toBe(201);

    const again = await owner.get('/api/v1/net-worth/history');
    expect(again.status).toBe(200);
    const after = again.body.points as typeof before;

    // Two identical requests, and past estimates stay exactly as first stored.
    expect(after.slice(0, -1)).toEqual(before.slice(0, -1));
    expect(after.at(-1)!.netWorth).toBe(before.at(-1)!.netWorth - 100);
    expect(after.at(-1)!.source).toBe('recorded');

    // The frozen value really differs from what live data would now produce for that month.
    const recomputed = await netWorthSeries(ledgerId, [monthsAgo(2)]);
    expect(recomputed[0]!.netWorth).toBe(before[2]!.netWorth - 100);
    expect(after[2]!.netWorth).toBe(before[2]!.netWorth);

    const rows = await snapshotRows(ledgerId);
    expect(rows).toHaveLength(after.length);
    expect(new Set(rows.map((r) => r.month)).size).toBe(rows.length);
  });

  it('covers every month from the first data month for range=all', async () => {
    const res = await owner.get('/api/v1/net-worth/history?range=all');
    expect(res.status).toBe(200);
    expect(res.body.range).toBe('all');
    expect(res.body.points).toHaveLength(5);
    expect(res.body.points[0].month).toBe(monthsAgo(4));
    expect(res.body.points.at(-1).month).toBe(cur);
  });

  it('caps range=all at 120 months', async () => {
    const deep = userClient('nw-deep');
    const deepLedgerId = (await deep.get('/api/v1/me')).body.personalLedgerId;
    const asset = await deep.post('/api/v1/assets', {
      name: 'Old holding',
      assetClass: 'other',
      costBasis: 100,
      currentValue: 100,
    });
    expect(asset.status).toBe(201);
    await getDb()
      .insert(assetValuations)
      .values({ ledgerId: deepLedgerId, assetId: asset.body.id, month: monthsAgo(200), value: 50, quantity: 1, costBasis: 50 });

    const res = await deep.get('/api/v1/net-worth/history?range=all');
    expect(res.status).toBe(200);
    expect(res.body.points).toHaveLength(120);
    expect(res.body.points[0].month).toBe(monthsAgo(119));
    expect(res.body.points.at(-1).month).toBe(cur);
  });

  it('works for a ledger member on the scoped route and 404s for non-members', async () => {
    const personal = await owner.get('/api/v1/net-worth/history?range=6m');
    const scoped = await owner.get(`/api/v1/ledgers/${ledgerId}/net-worth/history?range=6m`);
    expect(scoped.status).toBe(200);
    expect(scoped.body).toEqual(personal.body);

    const invited = await owner.post(`/api/v1/ledgers/${ledgerId}/invites`, {
      email: 'nw-viewer@example.com',
      role: 'viewer',
    });
    expect(invited.status).toBe(201);
    expect((await viewer.post('/api/v1/invites/accept', { token: invited.body.token })).status).toBe(200);

    const asViewer = await viewer.get(`/api/v1/ledgers/${ledgerId}/net-worth/history?range=6m`);
    expect(asViewer.status).toBe(200);
    expect(asViewer.body).toEqual(personal.body);

    expect((await outsider.get(`/api/v1/ledgers/${ledgerId}/net-worth/history`)).status).toBe(404);
  });
});
