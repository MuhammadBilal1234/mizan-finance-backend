import { and, count, desc, eq, gte, inArray, lt, sql } from 'drizzle-orm';
import { Router } from 'express';
import { z } from 'zod';
import { getDb } from '../db/client.js';
import { accounts, categories, importBatches, transactions, users } from '../db/schema.js';
import { HttpError, notFound, parse } from '../lib/http.js';
import { enforceLedgerWriteRole, lid, uid } from '../middleware/auth.js';
import { ensureDefaultAccount, paymentMethodForKind } from '../services/accounts.js';
import { recordAudit, type Tx } from '../services/audit.js';
import { ImportRowSchema } from './transactions.js';

const IdParam = z.object({ id: z.string().uuid() });
const BatchBody = z.object({
  fileName: z.string().trim().min(1).max(200),
  fileDigest: z.string().regex(/^[0-9a-fA-F]{64}$/),
  affectsBalance: z.boolean(),
  rowCount: z.number().int().min(1).max(25000),
  skipped: z.number().int().min(0).max(25000),
  failed: z.number().int().min(0).max(25000),
});
const RowsBody = z.object({ rows: z.array(ImportRowSchema).min(1).max(250) });
const DAY_MS = 86_400_000;
const Day = z.iso.date();
const ExistingQuery = z.object({ from: Day, to: Day }).refine((q) => q.from <= q.to, 'from must be before or equal to to');

const conflict = () => new HttpError(409, 'Import id unavailable', { code: 'ID_CONFLICT' });
const closed = () => new HttpError(409, 'Import is closed', { code: 'IMPORT_CLOSED' });

const selectBatches = (tx: Tx, ledgerId: string) =>
  tx.select({
    id: importBatches.id,
    fileName: importBatches.fileName,
    fileDigest: importBatches.fileDigest,
    status: importBatches.status,
    affectsBalance: importBatches.affectsBalance,
    rowCount: importBatches.rowCount,
    skipped: importBatches.skipped,
    failed: importBatches.failed,
    addedCount: sql<number>`(select count(*)::int from transactions where ledger_id = ${ledgerId} and import_batch_id = ${importBatches.id})`,
    createdByName: sql<string | null>`coalesce(nullif(trim(${users.fullName}), ''), split_part(${users.email}, '@', 1))`,
    createdAt: importBatches.createdAt,
    completedAt: importBatches.completedAt,
    undoneAt: importBatches.undoneAt,
  }).from(importBatches).leftJoin(users, eq(users.id, importBatches.userId)).$dynamic();

async function batchResponse(tx: Tx, ledgerId: string, id: string) {
  const [batch] = await selectBatches(tx, ledgerId)
    .where(and(eq(importBatches.ledgerId, ledgerId), eq(importBatches.id, id))).limit(1);
  return batch;
}

async function lockedBatch(tx: Tx, ledgerId: string, id: string) {
  const [batch] = await tx.select().from(importBatches)
    .where(and(eq(importBatches.ledgerId, ledgerId), eq(importBatches.id, id))).for('update');
  if (!batch) throw notFound('Import');
  return batch;
}

export const importsRouter = Router();
importsRouter.use(enforceLedgerWriteRole);

importsRouter.get('/', async (req, res) => {
  const ledgerId = lid(req);
  const items = await selectBatches(getDb(), ledgerId)
    .where(eq(importBatches.ledgerId, ledgerId))
    .orderBy(desc(importBatches.createdAt), desc(importBatches.id)).limit(100);
  res.json({ items });
});

importsRouter.get('/existing', async (req, res) => {
  const q = parse(ExistingQuery, req.query);
  const day = sql<string>`to_char(${transactions.date} at time zone 'UTC', 'YYYY-MM-DD')`;
  const title = sql<string>`lower(trim(${transactions.title}))`;
  const items = await getDb().select({ day, type: transactions.type, amount: transactions.amount, title, count: count() })
    .from(transactions)
    .where(and(eq(transactions.ledgerId, lid(req)), gte(transactions.date, new Date(q.from)), lt(transactions.date, new Date(Date.parse(q.to) + DAY_MS))))
    .groupBy(day, transactions.type, transactions.amount, title)
    .orderBy(day, transactions.type, transactions.amount, title);
  res.json({ items });
});

importsRouter.put('/:id', async (req, res) => {
  const { id } = parse(IdParam, req.params);
  const body = parse(BatchBody, req.body);
  const ledgerId = lid(req);
  const userId = uid(req);
  const result = await getDb().transaction(async (tx) => {
    const [created] = await tx.insert(importBatches).values({ id, ledgerId, userId, ...body })
      .onConflictDoNothing({ target: importBatches.id }).returning({ id: importBatches.id });
    if (!created) {
      const [existing] = await tx.select().from(importBatches).where(eq(importBatches.id, id));
      if (!existing || existing.ledgerId !== ledgerId || existing.userId !== userId ||
          existing.fileName !== body.fileName || existing.fileDigest !== body.fileDigest ||
          existing.affectsBalance !== body.affectsBalance || existing.rowCount !== body.rowCount ||
          existing.skipped !== body.skipped || existing.failed !== body.failed) throw conflict();
    }
    return batchResponse(tx, ledgerId, id);
  });
  res.json(result);
});

importsRouter.post('/:id/rows', async (req, res) => {
  const { id } = parse(IdParam, req.params);
  const { rows } = parse(RowsBody, req.body);
  if (new Set(rows.map((r) => r.id)).size !== rows.length) throw new HttpError(400, 'Duplicate row ids');
  const ledgerId = lid(req);
  const userId = uid(req);
  await getDb().transaction(async (tx) => {
    const batch = await lockedBatch(tx, ledgerId, id);
    if (batch.status !== 'importing') throw closed();
    const categoryIds = [...new Set(rows.map((r) => r.categoryId).filter((v): v is string => !!v))];
    const accountIds = [...new Set(rows.map((r) => r.accountId).filter((v): v is string => !!v))];
    const cats = categoryIds.length ? await tx.select({ id: categories.id, type: categories.type }).from(categories)
      .where(and(eq(categories.ledgerId, ledgerId), inArray(categories.id, categoryIds))) : [];
    const accts = accountIds.length ? await tx.select({ id: accounts.id, kind: accounts.kind }).from(accounts)
      .where(and(eq(accounts.ledgerId, ledgerId), inArray(accounts.id, accountIds))) : [];
    const categoryById = new Map(cats.map((c) => [c.id, c]));
    const accountById = new Map(accts.map((a) => [a.id, a]));
    for (const row of rows) {
      if (row.categoryId && (!categoryById.has(row.categoryId) || categoryById.get(row.categoryId)!.type !== row.type))
        throw new HttpError(400, 'Unknown or mismatched categoryId');
      if (row.accountId && !accountById.has(row.accountId)) throw new HttpError(400, 'Unknown accountId', { code: 'ACCOUNT_NOT_FOUND' });
    }
    const defaultAccount = rows.some((r) => !r.accountId) ? await ensureDefaultAccount(tx, ledgerId, userId) : null;
    await tx.insert(transactions).values(rows.map((row) => {
      const account = row.accountId ? accountById.get(row.accountId)! : defaultAccount!;
      return {
        id: row.id, ledgerId, userId, importBatchId: id, affectsBalance: batch.affectsBalance,
        type: row.type, amount: row.amount, title: row.title, note: row.note ?? null,
        categoryId: row.categoryId ?? null, accountId: account.id, date: row.date,
        paymentMethod: row.paymentMethod ?? (row.accountId ? paymentMethodForKind(account.kind) : undefined) ?? 'card',
      };
    })).onConflictDoNothing({ target: transactions.id });
    const found = await tx.select({ id: transactions.id }).from(transactions)
      .where(and(eq(transactions.ledgerId, ledgerId), eq(transactions.importBatchId, id), inArray(transactions.id, rows.map((r) => r.id))));
    if (found.length !== rows.length) throw conflict();
  });
  res.json({ accepted: rows.length });
});

importsRouter.post('/:id/complete', async (req, res) => {
  const { id } = parse(IdParam, req.params);
  const ledgerId = lid(req);
  const result = await getDb().transaction(async (tx) => {
    const batch = await lockedBatch(tx, ledgerId, id);
    if (batch.status === 'undone') throw closed();
    if (batch.status === 'importing') {
      await tx.update(importBatches).set({ status: 'completed', completedAt: new Date() })
        .where(and(eq(importBatches.ledgerId, ledgerId), eq(importBatches.id, id)));
      const [n] = await tx.select({ value: count() }).from(transactions)
        .where(and(eq(transactions.ledgerId, ledgerId), eq(transactions.importBatchId, id)));
      await recordAudit(tx, { ledgerId, actorUserId: uid(req), action: 'import.complete', entityType: 'import', entityId: id,
        summary: `Imported ${n?.value ?? 0} records from ${batch.fileName}` });
    }
    return batchResponse(tx, ledgerId, id);
  });
  res.json(result);
});

importsRouter.post('/:id/undo', async (req, res) => {
  const { id } = parse(IdParam, req.params);
  const ledgerId = lid(req);
  const result = await getDb().transaction(async (tx) => {
    const batch = await lockedBatch(tx, ledgerId, id);
    if (batch.status !== 'undone') {
      const [n] = await tx.select({ value: count() }).from(transactions)
        .where(and(eq(transactions.ledgerId, ledgerId), eq(transactions.importBatchId, id)));
      await tx.delete(transactions).where(and(eq(transactions.ledgerId, ledgerId), eq(transactions.importBatchId, id)));
      await tx.update(importBatches).set({ status: 'undone', undoneAt: new Date() })
        .where(and(eq(importBatches.ledgerId, ledgerId), eq(importBatches.id, id)));
      await recordAudit(tx, { ledgerId, actorUserId: uid(req), action: 'import.undo', entityType: 'import', entityId: id,
        summary: `Undid ${n?.value ?? 0} records from ${batch.fileName}` });
    }
    return batchResponse(tx, ledgerId, id);
  });
  res.json(result);
});
