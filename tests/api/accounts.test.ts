import { randomUUID } from 'node:crypto';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { and, count, eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { getDb } from '../../src/db/client.js';
import { accountMovements, accounts, transactions, users } from '../../src/db/schema.js';
import { currentMonth, lastMonths, monthRange, shiftMonth } from '../../src/lib/dates.js';
import { seedDemo } from '../fixtures/demo.js';
import { setupDb, teardownDb, userClient } from '../helpers.js';

beforeAll(setupDb);
afterAll(teardownDb);

type Client = ReturnType<typeof userClient>;
type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

const A = '/api/v1/accounts';
const code = (res: { body: Json }) => res.body.error?.details?.code;
const daysAgo = (n: number) => new Date(Date.now() - n * 86_400_000).toISOString();

async function ledgerOf(c: Client): Promise<string> {
  return (await c.get('/api/v1/me')).body.personalLedgerId;
}
async function list(c: Client, query = ''): Promise<Json> {
  return (await c.get(`${A}${query}`)).body;
}
async function defaultOf(c: Client): Promise<Json> {
  return (await list(c)).items.find((a: Json) => a.isDefault);
}
async function mk(c: Client, name: string, kind = 'bank', balance = 0): Promise<Json> {
  const res = await c.post(A, { name, kind, balance });
  expect(res.status).toBe(201);
  return res.body;
}
async function bal(c: Client, id: string, query = ''): Promise<number> {
  const found = (await list(c, `?includeArchived=true${query}`)).items.find((a: Json) => a.id === id);
  return found.balance;
}
async function addTx(c: Client, body: Json): Promise<Json> {
  const res = await c.post('/api/v1/transactions', { title: 'T', type: 'expense', amount: 10, ...body });
  expect(res.status).toBe(201);
  return res.body;
}
const overview = async (c: Client): Promise<Json> => (await c.get('/api/v1/analytics/overview')).body;

describe('accounts and balances', () => {
  const u = userClient('acc-main', { email: 'acc-main@test.dev', fullName: 'Acc Main' });

  it('provisions one default account per new user', async () => {
    const ledgerId = await ledgerOf(u);
    const rows = await getDb().select().from(accounts).where(eq(accounts.ledgerId, ledgerId));
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ name: 'Main account', kind: 'bank', isDefault: true, openingBalance: null });
    const body = await list(u);
    expect(body.items).toHaveLength(1);
    expect(body.items[0]).toMatchObject({ isDefault: true, needsBalance: true, balance: 0, openingBalance: null });
    expect(body.totals).toEqual({ assets: 0, liabilities: 0, net: 0 });
  });

  it('computes balance through create, edit amount, edit type, move and delete', async () => {
    const w = await mk(u, 'Wallet', 'wallet', 100);
    expect(w).toMatchObject({ balance: 100, openingBalance: 100, needsBalance: false });
    const income = await addTx(u, { type: 'income', amount: 50, accountId: w.id });
    const expense = await addTx(u, { type: 'expense', amount: 30, accountId: w.id });
    expect(await bal(u, w.id)).toBe(120);

    expect((await u.patch(`/api/v1/transactions/${expense.id}`, { amount: 40 })).status).toBe(200);
    expect(await bal(u, w.id)).toBe(110);

    await u.patch(`/api/v1/transactions/${expense.id}`, { type: 'income' });
    expect(await bal(u, w.id)).toBe(190);

    const def = await defaultOf(u);
    const moved = await u.patch(`/api/v1/transactions/${expense.id}`, { accountId: def.id });
    expect(moved.body.accountId).toBe(def.id);
    expect(await bal(u, w.id)).toBe(150);
    expect(await bal(u, def.id)).toBe(40);

    expect((await u.delete(`/api/v1/transactions/${income.id}`)).status).toBe(204);
    expect(await bal(u, w.id)).toBe(100);
    expect((await u.delete(`/api/v1/transactions/${expense.id}`)).status).toBe(204);
    expect(await bal(u, def.id)).toBe(0);
  });

  it('transfers move money between accounts without touching income or expense', async () => {
    const x = await mk(u, 'Transfer X', 'bank', 500);
    const y = await mk(u, 'Transfer Y', 'credit_card', -200);
    await addTx(u, { type: 'income', amount: 100, accountId: x.id });
    const before = await overview(u);
    const txTotal = (await u.get('/api/v1/transactions')).body.total;

    const t = await u.post('/api/v1/transfers', { fromAccountId: x.id, toAccountId: y.id, amount: 150.5, note: 'bill' });
    expect(t.status).toBe(201);
    expect(t.body).toMatchObject({ kind: 'transfer', amount: 150.5, fromAccountName: 'Transfer X', toAccountName: 'Transfer Y' });
    expect(await bal(u, x.id)).toBe(449.5);
    expect(await bal(u, y.id)).toBe(-49.5);

    const after = await overview(u);
    expect(after.monthly).toEqual(before.monthly);
    expect(after.cashflowTrend).toEqual(before.cashflowTrend);
    expect(after.netWorth).toBe(before.netWorth);
    expect((await u.get('/api/v1/transactions')).body.total).toBe(txTotal);

    const activity = (await u.get(`${A}/${x.id}/activity`)).body;
    expect(activity.hasMore).toBe(false);
    expect(activity.items[0]).toMatchObject({ kind: 'transfer', delta: -150.5, title: 'Transfer to Transfer Y' });
    expect(activity.items[0].movement).toMatchObject({ fromAccountId: x.id, toAccountId: y.id });
    expect(activity.items[1]).toMatchObject({ kind: 'income', delta: 100 });
    expect(activity.items[1].transaction.id).toBeTruthy();
    expect((await u.get(`${A}/${x.id}/activity?limit=1`)).body.hasMore).toBe(true);

    expect((await u.delete(`/api/v1/transfers/${t.body.id}`)).status).toBe(204);
    expect(await bal(u, x.id)).toBe(600);
    expect(await bal(u, y.id)).toBe(-200);
    expect((await u.delete(`/api/v1/transfers/${t.body.id}`)).status).toBe(404);
  });

  it('rejects bad transfers', async () => {
    const x = await mk(u, 'Bad X');
    const y = await mk(u, 'Bad Y');
    expect(code(await u.post('/api/v1/transfers', { fromAccountId: x.id, toAccountId: x.id, amount: 1 }))).toBe('SAME_ACCOUNT');
    const unknown = await u.post('/api/v1/transfers', { fromAccountId: x.id, toAccountId: randomUUID(), amount: 1 });
    expect(unknown.status).toBe(400);
    expect(code(unknown)).toBe('ACCOUNT_NOT_FOUND');
    expect((await u.post('/api/v1/transfers', { fromAccountId: x.id, toAccountId: y.id, amount: 0 })).status).toBe(400);
  });

  it('sets the balance: unconfirmed computes the opening, confirmed adds an adjustment', async () => {
    const owner = userClient('acc-setbal', { email: 'setbal@test.dev' });
    const def = await defaultOf(owner);
    await addTx(owner, { type: 'income', amount: 300, date: daysAgo(40), accountId: def.id });
    await addTx(owner, { type: 'expense', amount: 50, accountId: def.id });
    expect(def.needsBalance).toBe(true);
    expect(await bal(owner, def.id)).toBe(250);

    const set = await owner.post(`${A}/${def.id}/balance`, { balance: 1000 });
    expect(set.status).toBe(200);
    expect(set.body).toMatchObject({ balance: 1000, openingBalance: 750, needsBalance: false });
    expect((await owner.get('/api/v1/transactions')).body.total).toBe(2);
    const ledgerId = await ledgerOf(owner);
    const countMoves = async () =>
      (await getDb().select({ n: count() }).from(accountMovements).where(eq(accountMovements.ledgerId, ledgerId)))[0]!.n;
    expect(await countMoves()).toBe(0);

    const adj = await owner.post(`${A}/${def.id}/balance`, { balance: 1200 });
    expect(adj.body).toMatchObject({ balance: 1200, openingBalance: 750 });
    expect(await countMoves()).toBe(1);
    expect((await owner.post(`${A}/${def.id}/balance`, { balance: 1200 })).body.balance).toBe(1200);
    expect(await countMoves()).toBe(1);
    await owner.post(`${A}/${def.id}/balance`, { balance: 900 });
    const act = (await owner.get(`${A}/${def.id}/activity`)).body.items;
    expect(act.filter((i: Json) => i.kind === 'adjustment').map((i: Json) => i.delta).sort()).toEqual([-300, 200]);
    expect(await bal(owner, def.id)).toBe(900);

    // An adjustment only moves its own account: its empty side must not land on the default one.
    const other = await mk(owner, 'Other', 'bank', 100);
    await owner.post(`${A}/${other.id}/balance`, { balance: 120 });
    await owner.post(`${A}/${other.id}/balance`, { balance: 70 });
    expect(await bal(owner, other.id)).toBe(70);
    expect(await bal(owner, def.id)).toBe(900);
  });

  it('honours the asOf cutoff (rows before the day after asOf count)', async () => {
    const owner = userClient('acc-asof', { email: 'asof@test.dev' });
    const acct = await mk(owner, 'AsOf');
    await addTx(owner, { type: 'expense', amount: 10, date: '2030-01-10T12:00:00Z', accountId: acct.id });
    await addTx(owner, { type: 'expense', amount: 5, date: '2030-01-11T00:00:00Z', accountId: acct.id });
    expect(await bal(owner, acct.id)).toBe(0);
    expect(await bal(owner, acct.id, '&asOf=2030-01-09')).toBe(0);
    expect(await bal(owner, acct.id, '&asOf=2030-01-10')).toBe(-10);
    expect(await bal(owner, acct.id, '&asOf=2030-01-11')).toBe(-15);
    expect((await owner.get(`${A}?asOf=2030-02-31`)).status).toBe(400);
  });

  it('treats null account_id as the default account and adopts it when the default changes', async () => {
    const owner = userClient('acc-null', { email: 'null@test.dev' });
    const ledgerId = await ledgerOf(owner);
    const oldDef = await defaultOf(owner);
    const other = await mk(owner, 'Other', 'cash', 0);
    const stamp = new Date('2026-01-02T03:04:05Z');
    const [row] = await getDb()
      .insert(transactions)
      .values({ ledgerId, type: 'expense', amount: 25, title: 'legacy', date: new Date(), accountId: null, createdAt: stamp, updatedAt: stamp })
      .returning();
    expect(await bal(owner, oldDef.id)).toBe(-25);
    expect((await owner.get(`${A}/${oldDef.id}/activity`)).body.items).toHaveLength(1);

    const res = await owner.patch(`${A}/${other.id}`, { isDefault: true });
    expect(res.status).toBe(200);
    expect(res.body.isDefault).toBe(true);
    const items = (await list(owner)).items;
    expect(items[0].id).toBe(other.id);
    expect(items.find((a: Json) => a.id === oldDef.id).isDefault).toBe(false);
    expect(await bal(owner, oldDef.id)).toBe(-25);
    expect(await bal(owner, other.id)).toBe(0);
    const [after] = await getDb().select().from(transactions).where(eq(transactions.id, row!.id));
    expect(after!.accountId).toBe(oldDef.id);
    expect(after!.updatedAt.toISOString()).toBe(stamp.toISOString());
  });

  it('enforces archive and delete rules with codes', async () => {
    const owner = userClient('acc-rules', { email: 'rules@test.dev' });
    const def = await defaultOf(owner);
    expect(code(await owner.patch(`${A}/${def.id}`, { archived: true }))).toBe('ACCOUNT_IS_DEFAULT');
    expect(code(await owner.delete(`${A}/${def.id}`))).toBe('ACCOUNT_IS_DEFAULT');

    const funded = await mk(owner, 'Funded', 'bank', 100);
    const archiveBlocked = await owner.patch(`${A}/${funded.id}`, { archived: true });
    expect(archiveBlocked.status).toBe(409);
    expect(code(archiveBlocked)).toBe('ACCOUNT_HAS_BALANCE');
    expect((await owner.post('/api/v1/transfers', { fromAccountId: funded.id, toAccountId: def.id, amount: 100 })).status).toBe(201);
    expect((await owner.patch(`${A}/${funded.id}`, { archived: true })).body.archivedAt).toBeTruthy();

    expect((await list(owner)).items.map((a: Json) => a.id)).not.toContain(funded.id);
    expect((await list(owner, '?includeArchived=true')).items.map((a: Json) => a.id)).toContain(funded.id);
    expect(code(await owner.patch(`${A}/${funded.id}`, { isDefault: true }))).toBe('ACCOUNT_ARCHIVED');
    const toArchived = await owner.post('/api/v1/transfers', { fromAccountId: def.id, toAccountId: funded.id, amount: 1 });
    expect(toArchived.status).toBe(409);
    expect(code(toArchived)).toBe('ACCOUNT_ARCHIVED');

    // Offline rows must still sync into an archived account.
    const t = await addTx(owner, { accountId: funded.id, amount: 5 });
    expect(t.accountId).toBe(funded.id);
    expect((await owner.patch(`${A}/${funded.id}`, { archived: false })).body.archivedAt).toBeNull();

    // In use by a movement or transaction, so it cannot be deleted; an unused account can.
    expect(code(await owner.delete(`${A}/${funded.id}`))).toBe('ACCOUNT_IN_USE');
    const used = await mk(owner, 'Move only');
    await owner.post('/api/v1/transfers', { fromAccountId: def.id, toAccountId: used.id, amount: 3 });
    expect(code(await owner.delete(`${A}/${used.id}`))).toBe('ACCOUNT_IN_USE');
    const unused = await mk(owner, 'Unused');
    expect((await owner.delete(`${A}/${unused.id}`)).status).toBe(204);
    expect((await owner.delete(`${A}/${unused.id}`)).status).toBe(404);
  });

  it('rejects duplicate active names case-insensitively and frees archived names', async () => {
    const owner = userClient('acc-dup', { email: 'dup@test.dev' });
    await mk(owner, 'Savings');
    const dup = await owner.post(A, { name: '  savings ', kind: 'bank' });
    expect(dup.status).toBe(409);
    expect(code(dup)).toBe('ACCOUNT_NAME_TAKEN');
    const second = await mk(owner, 'Second');
    expect(code(await owner.patch(`${A}/${second.id}`, { name: 'SAVINGS' }))).toBe('ACCOUNT_NAME_TAKEN');
    expect(code(await owner.post(A, { name: 'main ACCOUNT', kind: 'cash' }))).toBe('ACCOUNT_NAME_TAKEN');
    await owner.patch(`${A}/${second.id}`, { archived: true });
    expect((await owner.post(A, { name: 'second', kind: 'cash' })).status).toBe(201);
  });
});

describe('isolation and roles', () => {
  const a = userClient('acc-iso-a', { email: 'iso-a@test.dev' });
  const b = userClient('acc-iso-b', { email: 'iso-b@test.dev' });
  const viewer = userClient('acc-viewer', { email: 'viewer@test.dev' });
  let aLedger = '';
  let bLedger = '';

  beforeAll(async () => {
    aLedger = await ledgerOf(a);
    bLedger = await ledgerOf(b);
    await ledgerOf(viewer);
    const invite = await a.post(`/api/v1/ledgers/${aLedger}/invites`, { email: 'viewer@test.dev', role: 'viewer' });
    expect((await viewer.post('/api/v1/invites/accept', { token: invite.body.token })).status).toBe(200);
  });

  it("never exposes or accepts another ledger's account", async () => {
    const bAcct = await mk(b, 'B secret', 'bank', 999);
    const aAcct = await mk(a, 'A own', 'bank', 1);
    expect((await list(a)).items.map((x: Json) => x.id)).not.toContain(bAcct.id);

    expect((await a.get(`${A}/${bAcct.id}/activity`)).status).toBe(404);
    expect((await a.patch(`${A}/${bAcct.id}`, { name: 'x' })).status).toBe(404);
    expect((await a.delete(`${A}/${bAcct.id}`)).status).toBe(404);
    expect((await a.post(`${A}/${bAcct.id}/balance`, { balance: 1 })).status).toBe(404);

    const txRes = await a.post('/api/v1/transactions', { type: 'expense', amount: 1, title: 'x', accountId: bAcct.id });
    expect(txRes.status).toBe(400);
    expect(code(txRes)).toBe('ACCOUNT_NOT_FOUND');
    const own = await addTx(a, { accountId: aAcct.id });
    const patch = await a.patch(`/api/v1/transactions/${own.id}`, { accountId: bAcct.id });
    expect(patch.status).toBe(400);
    expect(code(patch)).toBe('ACCOUNT_NOT_FOUND');

    const fwd = await a.post('/api/v1/transfers', { fromAccountId: aAcct.id, toAccountId: bAcct.id, amount: 1 });
    expect(fwd.status).toBe(400);
    expect(code(fwd)).toBe('ACCOUNT_NOT_FOUND');
    expect(code(await a.post('/api/v1/transfers', { fromAccountId: bAcct.id, toAccountId: aAcct.id, amount: 1 }))).toBe('ACCOUNT_NOT_FOUND');
    expect(await bal(b, bAcct.id)).toBe(999);

    // Scoped routes: a non-member sees no such ledger.
    expect((await a.get(`/api/v1/ledgers/${bLedger}/accounts`)).status).toBe(404);
  });

  it('lets viewers read but not write', async () => {
    const scoped = `/api/v1/ledgers/${aLedger}`;
    const got = await viewer.get(`${scoped}/accounts`);
    expect(got.status).toBe(200);
    const target = got.body.items[0];
    expect((await viewer.post(`${scoped}/accounts`, { name: 'v', kind: 'bank' })).status).toBe(403);
    expect((await viewer.patch(`${scoped}/accounts/${target.id}`, { name: 'v' })).status).toBe(403);
    expect((await viewer.delete(`${scoped}/accounts/${target.id}`)).status).toBe(403);
    expect((await viewer.post(`${scoped}/accounts/${target.id}/balance`, { balance: 1 })).status).toBe(403);
    expect((await viewer.post(`${scoped}/transfers`, { fromAccountId: target.id, toAccountId: target.id, amount: 1 })).status).toBe(403);
    expect((await viewer.delete(`${scoped}/transfers/${randomUUID()}`)).status).toBe(403);
    expect((await viewer.get(`${scoped}/accounts/${target.id}/activity`)).status).toBe(200);
  });
});

describe('idempotency, upsert and payment methods', () => {
  const u = userClient('acc-idem', { email: 'idem@test.dev' });

  it('replays account and transfer creates with the same Idempotency-Key', async () => {
    const body = { name: 'Idem', kind: 'wallet', balance: 10 };
    const first = await u.post(A, body, { 'Idempotency-Key': 'acct-1' });
    const second = await u.post(A, body, { 'Idempotency-Key': 'acct-1' });
    expect(first.status).toBe(201);
    expect(second.status).toBe(201);
    expect(second.body.id).toBe(first.body.id);
    expect((await list(u)).items.filter((x: Json) => x.name === 'Idem')).toHaveLength(1);
    expect((await u.post(A, { ...body, balance: 11 }, { 'Idempotency-Key': 'acct-1' })).status).toBe(409);

    const def = await defaultOf(u);
    const tb = { fromAccountId: first.body.id, toAccountId: def.id, amount: 4 };
    const t1 = await u.post('/api/v1/transfers', tb, { 'Idempotency-Key': 'tr-1' });
    const t2 = await u.post('/api/v1/transfers', tb, { 'Idempotency-Key': 'tr-1' });
    expect(t2.body.id).toBe(t1.body.id);
    expect(await bal(u, first.body.id)).toBe(6);
  });

  it('defaults to the default account and keeps the account on an upsert that omits it', async () => {
    const def = await defaultOf(u);
    const w = await mk(u, 'Upsert W', 'wallet', 0);
    const plain = await addTx(u, {});
    expect(plain.accountId).toBe(def.id);

    const id = randomUUID();
    const stamp1 = new Date(Date.now() - 20_000).toISOString();
    const stamp2 = new Date(Date.now() - 10_000).toISOString();
    const created = await addTx(u, { id, accountId: w.id, updatedAt: stamp1, title: 'first' });
    expect(created.accountId).toBe(w.id);
    const upsert = await u.post('/api/v1/transactions', { id, type: 'expense', amount: 12, title: 'second', updatedAt: stamp2 });
    expect(upsert.status).toBe(200);
    expect(upsert.body).toMatchObject({ title: 'second', amount: 12, accountId: w.id, paymentMethod: 'wallet' });
    const moved = await u.post('/api/v1/transactions', {
      id,
      type: 'expense',
      amount: 12,
      title: 'third',
      accountId: def.id,
      updatedAt: new Date(Date.now() - 5_000).toISOString(),
    });
    expect(moved.body.accountId).toBe(def.id);
  });

  it('derives paymentMethod from an explicit account unless one is given', async () => {
    const cash = await mk(u, 'Pm cash', 'cash');
    const card = await mk(u, 'Pm card', 'credit_card');
    const bank = await mk(u, 'Pm bank', 'bank');
    const other = await mk(u, 'Pm other', 'other');
    expect((await addTx(u, { accountId: cash.id })).paymentMethod).toBe('cash');
    expect((await addTx(u, { accountId: card.id })).paymentMethod).toBe('card');
    expect((await addTx(u, { accountId: bank.id })).paymentMethod).toBe('bank');
    expect((await addTx(u, { accountId: other.id })).paymentMethod).toBe('other');
    expect((await addTx(u, { accountId: cash.id, paymentMethod: 'wallet' })).paymentMethod).toBe('wallet');
    expect((await addTx(u, {})).paymentMethod).toBe('card');
    expect((await addTx(u, { paymentMethod: 'cash' })).paymentMethod).toBe('cash');

    const t = await addTx(u, {});
    const patched = await u.patch(`/api/v1/transactions/${t.id}`, { accountId: cash.id });
    expect(patched.body).toMatchObject({ accountId: cash.id, paymentMethod: 'cash' });
    const explicit = await u.patch(`/api/v1/transactions/${t.id}`, { accountId: bank.id, paymentMethod: 'other' });
    expect(explicit.body).toMatchObject({ accountId: bank.id, paymentMethod: 'other' });
    const toDefault = await u.patch(`/api/v1/transactions/${t.id}`, { accountId: null });
    expect(toDefault.body.accountId).toBe((await defaultOf(u)).id);
    const audit = await getDb().query.auditEvents.findMany({ where: (e, { eq: same }) => same(e.entityId, t.id) });
    expect(JSON.stringify(audit.map((e) => e.changes))).toContain('accountId');
  });

  it('records a loan payment against the chosen account', async () => {
    const card = await mk(u, 'Loan card', 'credit_card', 0);
    const loan = await u.post('/api/v1/loans', {
      name: 'L',
      principalAmount: 1000,
      interestRate: 5,
      termMonths: 12,
      monthlyPayment: 100,
    });
    expect(loan.status).toBe(201);
    const pay = await u.post(`/api/v1/loans/${loan.body.id}/payments`, { amount: 100, recordAsExpense: true, accountId: card.id });
    expect(pay.status).toBe(201);
    expect(pay.body.transaction).toMatchObject({ accountId: card.id, paymentMethod: 'card' });
    expect(await bal(u, card.id)).toBe(-100);
    const dflt = await u.post(`/api/v1/loans/${loan.body.id}/payments`, { amount: 50, recordAsExpense: true });
    expect(dflt.body.transaction).toMatchObject({ accountId: (await defaultOf(u)).id, paymentMethod: 'bank' });
  });
});

describe('net worth', () => {
  it('counts confirmed accounts, with cards as liabilities and past month-ends reconstructed', async () => {
    const owner = userClient('acc-nw', { email: 'nw@test.dev' });
    const def = await defaultOf(owner);
    const bank = await mk(owner, 'NW bank', 'bank', 1000);
    const card = await mk(owner, 'NW card', 'credit_card', -300);
    await addTx(owner, { accountId: def.id, amount: 50 }); // unconfirmed default stays out
    const cur = currentMonth();
    const twoAgo = new Date(monthRange(shiftMonth(cur, -2)).start.getTime() + 14 * 86_400_000).toISOString();
    await addTx(owner, { type: 'income', amount: 200, date: twoAgo, accountId: bank.id });
    const nextMonth = new Date(monthRange(shiftMonth(cur, 1)).start.getTime() + 86_400_000 * 5).toISOString();
    await addTx(owner, { type: 'income', amount: 777, date: nextMonth, accountId: bank.id });

    const o = await overview(owner);
    expect(o).toMatchObject({ totalAssets: 1200, totalLiabilities: 300, netWorth: 900, liquidAssets: 1200 });
    expect(o.accounts).toEqual({ count: 3, net: 900, needsBalance: true });
    const trend = o.netWorthTrend as { month: string; netWorth: number }[];
    expect(trend.map((p) => p.month)).toEqual(lastMonths(cur, 6));
    expect(trend.map((p) => p.netWorth)).toEqual([700, 700, 700, 900, 900, 900]);
    expect(trend.at(-1)!.netWorth).toBe(o.netWorth);

    const accts = await list(owner);
    expect(accts.totals).toEqual({ assets: 1200, liabilities: 300, net: 900 });
    expect(card.balance).toBe(-300);
  });

  it('converts a cash asset into an account without double counting history', async () => {
    const owner = userClient('acc-asset', { email: 'asset@test.dev' });
    await mk(owner, 'Savings');
    const asset = await owner.post('/api/v1/assets', { name: 'Savings', assetClass: 'cash', costBasis: 5000, currentValue: 5000 });
    const stock = await owner.post('/api/v1/assets', { name: 'ACME', assetClass: 'stock', costBasis: 10, currentValue: 10 });
    const before = await overview(owner);
    expect(before.netWorth).toBe(5010);

    expect((await owner.post(`${A}/from-asset`, { assetId: stock.body.id })).status).toBe(400);
    expect((await owner.post(`${A}/from-asset`, { assetId: randomUUID() })).status).toBe(404);
    const other = userClient('acc-asset-other', { email: 'asset-other@test.dev' });
    expect((await other.post(`${A}/from-asset`, { assetId: asset.body.id })).status).toBe(404);

    const res = await owner.post(`${A}/from-asset`, { assetId: asset.body.id, kind: 'bank' });
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({ name: 'Savings account', openingBalance: 5000, balance: 5000, kind: 'bank' });
    expect((await owner.get('/api/v1/assets')).body.items.map((x: Json) => x.id)).not.toContain(asset.body.id);
    expect((await owner.post(`${A}/from-asset`, { assetId: asset.body.id })).status).toBe(404);

    const after = await overview(owner);
    expect(after.netWorth).toBe(before.netWorth);
    expect(after.liquidAssets).toBe(before.liquidAssets);
    expect(after.netWorthTrend).toEqual(before.netWorthTrend);
    expect(after.totalAssets).toBe(before.totalAssets);
  });
});

describe('demo seed and cascades', () => {
  it('re-seeds the demo twice with three confirmed accounts and balanced transfers', async () => {
    const demo = userClient('acc-demo', { email: 'acc-demo@test.dev' });
    const { id, personalLedgerId: ledgerId } = (await demo.get('/api/v1/me')).body;
    for (let i = 0; i < 2; i++) {
      const summary = await seedDemo(ledgerId, id);
      expect(summary).toMatchObject({ accounts: 3 });
      expect(summary.transfers).toBeGreaterThan(0);
    }
    const body = await list(demo);
    expect(body.items.map((x: Json) => x.name)).toEqual(['Main account', 'Cash', 'Credit card']);
    expect(body.items.filter((x: Json) => x.isDefault)).toHaveLength(1);
    expect(body.items.map((x: Json) => x.balance)).toEqual([4850, 140, -620]);
    expect(body.items.every((x: Json) => !x.needsBalance)).toBe(true);
    const txAccounts = await getDb()
      .select({ id: transactions.accountId })
      .from(transactions)
      .where(and(eq(transactions.ledgerId, ledgerId)));
    expect(txAccounts.every((r) => r.id !== null)).toBe(true);
  });

  it("deletes the owner's user row with accounts, movements and transactions attached", async () => {
    const owner = userClient('acc-cascade', { email: 'cascade@test.dev' });
    const ledgerId = await ledgerOf(owner);
    const x = await mk(owner, 'Casc X', 'bank', 10);
    const y = await mk(owner, 'Casc Y', 'cash', 0);
    await addTx(owner, { accountId: x.id });
    await owner.post('/api/v1/transfers', { fromAccountId: x.id, toAccountId: y.id, amount: 1 });
    await owner.post(`${A}/${y.id}/balance`, { balance: 50 });

    const db = getDb();
    await db.delete(users).where(eq(users.clerkId, `dev_${owner.id}`));
    expect(await db.select().from(accounts).where(eq(accounts.ledgerId, ledgerId))).toHaveLength(0);
    expect(await db.select().from(accountMovements).where(eq(accountMovements.ledgerId, ledgerId))).toHaveLength(0);
    expect(await db.select().from(transactions).where(eq(transactions.ledgerId, ledgerId))).toHaveLength(0);
  });
});

describe('migration 0004 backfill', () => {
  it('gives every ledger a default account and every transaction that account without touching updated_at', async () => {
    const { PGlite } = await import('@electric-sql/pglite');
    const { drizzle } = await import('drizzle-orm/pglite');
    const { migrate } = await import('drizzle-orm/pglite/migrator');
    const dir = mkdtempSync(join(tmpdir(), 'mizan-mig-'));
    const client = new PGlite();
    try {
      const journal = JSON.parse(readFileSync('drizzle/meta/_journal.json', 'utf8')) as { entries: { idx: number; tag: string }[] };
      const old = journal.entries.filter((e) => e.idx <= 3);
      mkdirSync(join(dir, 'meta'));
      for (const e of old) cpSync(`drizzle/${e.tag}.sql`, join(dir, `${e.tag}.sql`));
      writeFileSync(join(dir, 'meta/_journal.json'), JSON.stringify({ ...journal, entries: old }));

      const db = drizzle(client);
      await migrate(db, { migrationsFolder: dir });

      const [u1, u2, l1, l2] = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];
      await client.query(`insert into users (id, clerk_id) values ($1, 'c1'), ($2, 'c2')`, [u1, u2]);
      await client.query(`insert into ledgers (id, owner_user_id) values ($1, $2), ($3, $4)`, [l1, u1, l2, u2]);
      const stamp = '2026-01-02T03:04:05.000Z';
      for (const [ledger, n] of [[l1, 3], [l2, 0], [l1, 1]] as const) {
        for (let i = 0; i < n; i++) {
          await client.query(
            `insert into transactions (ledger_id, type, amount, title, date, created_at, updated_at)
             values ($1, 'expense', 5, 'old', now(), '2025-12-31T00:00:00Z', $2)`,
            [ledger, stamp],
          );
        }
      }

      await migrate(db, { migrationsFolder: 'drizzle' });

      const defaults = (
        await client.query<{ id: string; ledger_id: string; name: string; kind: string; opening_balance: string | null; is_default: boolean }>(
          `select * from accounts`,
        )
      ).rows;
      expect(defaults).toHaveLength(2);
      for (const d of defaults) expect(d).toMatchObject({ name: 'Main account', kind: 'bank', opening_balance: null, is_default: true });
      const txs = (await client.query<{ ledger_id: string; account_id: string; updated_at: Date }>(`select * from transactions`)).rows;
      expect(txs).toHaveLength(4);
      for (const t of txs) {
        expect(t.account_id).toBe(defaults.find((d) => d.ledger_id === t.ledger_id)!.id);
        expect(new Date(t.updated_at).toISOString()).toBe(stamp);
      }
    } finally {
      await client.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
