import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { getDb } from '../../src/db/client.js';
import { auditEvents, importBatches, transactions, users } from '../../src/db/schema.js';
import { setupDb, teardownDb, userClient } from '../helpers.js';

beforeAll(setupDb);
afterAll(teardownDb);

type Client = ReturnType<typeof userClient>;
const path = (id: string, ledger?: string) => `/api/v1${ledger ? `/ledgers/${ledger}` : ''}/imports/${id}`;
const batch = (overrides = {}) => ({ fileName: 'bank.csv', fileDigest: 'a'.repeat(64), affectsBalance: false,
  rowCount: 2, skipped: 0, failed: 0, ...overrides });
const row = (overrides = {}) => ({ id: randomUUID(), type: 'expense', amount: 12.5, title: ' Coffee ',
  date: '2026-01-02T00:00:00.000Z', ...overrides });
const code = (res: { body: { error?: { details?: { code?: string } } } }) => res.body.error?.details?.code;
async function ledger(c: Client) { return (await c.get('/api/v1/me')).body.personalLedgerId as string; }
async function create(c: Client, body = batch(), ledgerId?: string) {
  const id = randomUUID();
  const response = await c.put(path(id, ledgerId), body);
  expect(response.status).toBe(200);
  return id;
}
async function send(c: Client, id: string, rows: object[], ledgerId?: string) {
  return c.post(`${path(id, ledgerId)}/rows`, { rows });
}

describe('imports', () => {
  it('retries, resumes, and keeps edited rows until undo', async () => {
    const c = userClient('imp-retry', { email: 'retry@test.dev', fullName: 'Retry Owner' });
    const id = await create(c);
    const a = row();
    const b = row({ title: 'Tea', amount: 7 });
    expect((await c.put(path(id), batch())).body).toMatchObject({ id, status: 'importing', addedCount: 0, createdByName: 'Retry Owner' });
    expect(code(await c.put(path(id), batch({ rowCount: 3 })))).toBe('ID_CONFLICT');
    expect((await send(c, id, [a])).body).toEqual({ accepted: 1 });
    expect((await send(c, id, [a, b])).body).toEqual({ accepted: 2 });
    expect((await send(c, id, [a, b])).status).toBe(200);
    const ordinary = (await c.post('/api/v1/transactions', row({ title: 'Keep me' }))).body.id;
    expect((await c.get('/api/v1/imports')).body.items[0]).toMatchObject({ id, addedCount: 2 });
    const list = await c.get(`/api/v1/transactions?importId=${id}`);
    expect(list.body.total).toBe(2);
    expect(list.body.items[0]).toMatchObject({ importBatchId: id, affectsBalance: false });
    const edited = await c.patch(`/api/v1/transactions/${a.id}`, { title: 'Edited', affectsBalance: true, importBatchId: randomUUID() });
    expect(edited.body).toMatchObject({ title: 'Edited', importBatchId: id, affectsBalance: false });
    expect((await c.post(`${path(id)}/complete`)).body).toMatchObject({ status: 'completed', addedCount: 2 });
    expect((await c.post(`${path(id)}/complete`)).status).toBe(200);
    expect(code(await send(c, id, [row()]))).toBe('IMPORT_CLOSED');
    const audits = await getDb().select().from(auditEvents).where(eq(auditEvents.entityId, id));
    expect(audits.map((a) => a.action)).toEqual(['import.complete']);
    expect((await c.post(`${path(id)}/undo`)).body).toMatchObject({ status: 'undone', addedCount: 0 });
    expect((await c.post(`${path(id)}/undo`)).status).toBe(200);
    expect(code(await send(c, id, [row()]))).toBe('IMPORT_CLOSED');
    expect(code(await c.post(`${path(id)}/complete`))).toBe('IMPORT_CLOSED');
    expect((await c.get(`/api/v1/transactions?importId=${id}`)).body.total).toBe(0);
    expect((await c.get(`/api/v1/transactions/${ordinary}`)).status).toBe(200);
    expect((await getDb().select().from(auditEvents).where(eq(auditEvents.entityId, id))).map((a) => a.action))
      .toEqual(['import.complete', 'import.undo']);
  });

  it('rejects invalid references and id conflicts without saving any row', async () => {
    const a = userClient('imp-refs-a');
    const b = userClient('imp-refs-b');
    const id = await create(a);
    const other = await ledger(b);
    const foreignCategory = (await b.get('/api/v1/categories?type=expense')).body.items[0].id;
    const foreignAccount = (await b.get('/api/v1/accounts')).body.items[0].id;
    const ownCategory = (await a.get('/api/v1/categories?type=expense')).body.items[0].id;
    const existing = (await b.post('/api/v1/transactions', row({ title: 'Other user' }))).body.id;
    for (const bad of [
      row({ categoryId: foreignCategory }), row({ categoryId: randomUUID() }),
      row({ categoryId: ownCategory, type: 'income' }), row({ accountId: foreignAccount }),
      row({ accountId: randomUUID() }),
    ]) {
      expect((await send(a, id, [row(), bad])).status).toBe(400);
      expect((await a.get(`/api/v1/transactions?importId=${id}`)).body.total).toBe(0);
    }
    const duplicate = row();
    expect((await send(a, id, [duplicate, duplicate])).status).toBe(400);
    expect(code(await send(a, id, [row(), row({ id: existing })]))).toBe('ID_CONFLICT');
    expect((await a.get(`/api/v1/transactions?importId=${id}`)).body.total).toBe(0);
    expect((await b.get(`/api/v1/transactions/${existing}`)).body.title).toBe('Other user');
    expect(code(await b.put(path(id, other), batch()))).toBe('ID_CONFLICT');
  });

  it('allows viewers to read, blocks writes, and hides non-member ledgers', async () => {
    const owner = userClient('imp-owner', { email: 'imp-owner@test.dev' });
    const viewer = userClient('imp-viewer', { email: 'imp-viewer@test.dev' });
    const outsider = userClient('imp-outsider');
    const ownerLedger = await ledger(owner);
    await ledger(viewer);
    const invite = await owner.post(`/api/v1/ledgers/${ownerLedger}/invites`, { email: 'imp-viewer@test.dev', role: 'viewer' });
    expect((await viewer.post('/api/v1/invites/accept', { token: invite.body.token })).status).toBe(200);
    const id = await create(owner, batch(), ownerLedger);
    const base = path(id, ownerLedger);
    expect((await viewer.get(`/api/v1/ledgers/${ownerLedger}/imports`)).body.items[0].id).toBe(id);
    expect((await viewer.get(`/api/v1/ledgers/${ownerLedger}/imports/existing?from=2026-01-01&to=2026-01-03`)).status).toBe(200);
    expect((await viewer.put(base, batch())).status).toBe(403);
    expect((await send(viewer, id, [row()], ownerLedger)).status).toBe(403);
    expect((await viewer.post(`${base}/complete`)).status).toBe(403);
    expect((await viewer.post(`${base}/undo`)).status).toBe(403);
    expect((await outsider.get(`/api/v1/ledgers/${ownerLedger}/imports`)).status).toBe(404);
  });

  it('keeps neutral balances and net worth unchanged, then applies opt-in rows', async () => {
    const c = userClient('imp-balance');
    const account = (await c.post('/api/v1/accounts', { name: 'Import bank', kind: 'bank', balance: 100 })).body;
    const current = new Date();
    const past = new Date(Date.UTC(current.getUTCFullYear(), current.getUTCMonth() - 1, 4)).toISOString();
    const overview = async () => (await c.get('/api/v1/analytics/overview')).body;
    const balances = async () => (await c.get('/api/v1/accounts')).body.items.find((a: { id: string }) => a.id === account.id).balance;
    const before = await overview();
    const neutral = await create(c, batch({ rowCount: 1 }));
    const n = row({ accountId: account.id, amount: 20, date: past });
    expect((await send(c, neutral, [n])).status).toBe(200);
    expect(await balances()).toBe(100);
    expect((await overview()).netWorth).toBe(before.netWorth);
    expect((await overview()).netWorthTrend).toEqual(before.netWorthTrend);
    const activity = (await c.get(`/api/v1/accounts/${account.id}/activity`)).body.items;
    expect(activity.find((x: { id: string }) => x.id === n.id)?.delta).toBe(0);
    const applied = await create(c, batch({ affectsBalance: true, rowCount: 1 }));
    expect((await send(c, applied, [row({ accountId: account.id, amount: 20, date: past })])).status).toBe(200);
    expect(await balances()).toBe(80);
    expect((await overview()).netWorth).toBe(before.netWorth - 20);
    expect((await overview()).netWorthTrend).not.toEqual(before.netWorthTrend);
  });

  it('groups existing rows, exposes months, and includes imports in reports and export', async () => {
    const c = userClient('imp-read');
    expect((await c.get('/api/v1/transactions/months')).body.oldest).toBeNull();
    const id = await create(c);
    const one = row({ title: ' COFFEE ' });
    const two = row({ title: 'coffee' });
    expect((await send(c, id, [one, two])).status).toBe(200);
    expect((await c.get('/api/v1/transactions/months')).body.oldest).toBe('2026-01');
    const existing = await c.get('/api/v1/imports/existing?from=2026-01-02&to=2026-01-02');
    expect(existing.body.items).toEqual([{ day: '2026-01-02', type: 'expense', amount: 12.5, title: 'coffee', count: 2 }]);
    expect((await c.get('/api/v1/imports/existing?from=2026-01-03&to=2026-01-02')).status).toBe(400);
    expect((await c.get('/api/v1/transactions?search=coffee')).body.total).toBe(2);
    expect((await c.get('/api/v1/analytics/compare?monthA=2026-01&monthB=2026-02')).body.expense.a).toBe(25);
    const exported = await c.get('/api/v1/analytics/export?format=json');
    expect(exported.status).toBe(200);
    expect(exported.body.transactions.filter((t: { importBatchId: string }) => t.importBatchId === id)).toHaveLength(2);
    expect((await c.delete(`/api/v1/transactions/${one.id}`)).status).toBe(204);
    expect((await c.post(`${path(id)}/undo`)).body.addedCount).toBe(0);
  });

  it('accepts 5,000 rows in resumable 250-row chunks', async () => {
    const c = userClient('imp-large');
    const id = await create(c, batch({ rowCount: 5000 }));
    for (let chunk = 0; chunk < 20; chunk++) {
      const rows = Array.from({ length: 250 }, (_, i) => row({ title: `Record ${chunk * 250 + i}` }));
      const result = await send(c, id, rows);
      expect(result.status).toBe(200);
      expect(result.body.accepted).toBe(250);
    }
    expect((await c.post(`${path(id)}/complete`)).body.addedCount).toBe(5000);
    expect((await c.get(`/api/v1/transactions?importId=${id}&limit=1`)).body.total).toBe(5000);
  }, 120_000);

  it('cancels unfinished imports and cascades on owner deletion', async () => {
    const c = userClient('imp-cascade');
    const ledgerId = await ledger(c);
    const id = await create(c);
    expect((await send(c, id, [row()])).status).toBe(200);
    expect((await c.post(`${path(id)}/undo`)).body.status).toBe('undone');
    const second = await create(c);
    expect((await send(c, second, [row()])).status).toBe(200);
    await getDb().delete(users).where(eq(users.clerkId, `dev_${c.id}`));
    expect(await getDb().select().from(importBatches).where(eq(importBatches.ledgerId, ledgerId))).toHaveLength(0);
    expect(await getDb().select().from(transactions).where(eq(transactions.ledgerId, ledgerId))).toHaveLength(0);
  });
});
