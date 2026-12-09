import { and, count, desc, eq, gte, ilike, lt, or, sql, type SQL } from 'drizzle-orm';
import { Router } from 'express';
import { z } from 'zod';
import { getDb } from '../db/client.js';
import { categories, transactions, users } from '../db/schema.js';
import { MonthSchema, monthRange } from '../lib/dates.js';
import { notFound, parse } from '../lib/http.js';
import { round2 } from '../lib/money.js';
import { enforceLedgerWriteRole, lid, uid } from '../middleware/auth.js';
import { diffFields, recordAudit, type Tx } from '../services/audit.js';
import { assertCategory, IdParam } from './categories.js';

const Amount = z.coerce.number().positive().max(999_999_999_999).transform(round2);

const CreateSchema = z.object({
  type: z.enum(['expense', 'income']),
  amount: Amount,
  title: z.string().trim().min(1).max(120),
  note: z.string().trim().max(1000).nullish(),
  categoryId: z.string().uuid().nullish(),
  paymentMethod: z.enum(['card', 'cash', 'bank', 'wallet', 'other']).default('card'),
  date: z.coerce.date().default(() => new Date()),
  isRecurring: z.boolean().default(false),
  recurringInterval: z.enum(['monthly', 'weekly', 'yearly']).nullish(),
});

const UpdateSchema = z
  .object({
    type: z.enum(['expense', 'income']),
    amount: Amount,
    title: z.string().trim().min(1).max(120),
    note: z.string().trim().max(1000).nullable(),
    categoryId: z.string().uuid().nullable(),
    paymentMethod: z.enum(['card', 'cash', 'bank', 'wallet', 'other']),
    date: z.coerce.date(),
    isRecurring: z.boolean(),
    recurringInterval: z.enum(['monthly', 'weekly', 'yearly']).nullable(),
  })
  .partial()
  .refine((o) => Object.keys(o).length > 0, 'No fields to update');

const ListQuery = z.object({
  month: MonthSchema.optional(),
  type: z.enum(['expense', 'income']).optional(),
  categoryId: z.string().uuid().optional(),
  search: z.string().trim().min(1).max(100).optional(),
  limit: z.coerce.number().int().min(1).max(500).default(50),
  offset: z.coerce.number().int().min(0).default(0),
});

/** Columns returned for a transaction, with its category and creator embedded flat. */
export const txColumns = {
  id: transactions.id,
  type: transactions.type,
  amount: transactions.amount,
  title: transactions.title,
  note: transactions.note,
  paymentMethod: transactions.paymentMethod,
  date: transactions.date,
  isRecurring: transactions.isRecurring,
  recurringInterval: transactions.recurringInterval,
  loanPaymentId: transactions.loanPaymentId,
  categoryId: transactions.categoryId,
  categoryName: categories.name,
  categoryIcon: categories.icon,
  categoryColor: categories.color,
  createdByUserId: transactions.userId,
  createdByName: sql<string | null>`coalesce(nullif(trim(${users.fullName}), ''), split_part(${users.email}, '@', 1))`,
  createdAt: transactions.createdAt,
};

export const transactionsRouter = Router();
transactionsRouter.use(enforceLedgerWriteRole);

transactionsRouter.get('/', async (req, res) => {
  const q = parse(ListQuery, req.query);
  const ledgerId = lid(req);
  const conds: (SQL | undefined)[] = [eq(transactions.ledgerId, ledgerId)];
  if (q.month) {
    const { start, end } = monthRange(q.month);
    conds.push(gte(transactions.date, start), lt(transactions.date, end));
  }
  if (q.type) conds.push(eq(transactions.type, q.type));
  if (q.categoryId) conds.push(eq(transactions.categoryId, q.categoryId));
  if (q.search) {
    const pattern = `%${q.search.replace(/[\\%_]/g, (m) => `\\${m}`)}%`;
    conds.push(or(ilike(transactions.title, pattern), ilike(transactions.note, pattern)));
  }
  const where = and(...conds);
  const db = getDb();
  const [items, [totalRow]] = await Promise.all([
    db
      .select(txColumns)
      .from(transactions)
      .leftJoin(categories, eq(categories.id, transactions.categoryId))
      .leftJoin(users, eq(users.id, transactions.userId))
      .where(where)
      .orderBy(desc(transactions.date), desc(transactions.createdAt))
      .limit(q.limit)
      .offset(q.offset),
    db.select({ total: count() }).from(transactions).where(where),
  ]);
  res.json({ items, total: totalRow?.total ?? 0, limit: q.limit, offset: q.offset });
});

async function fetchOne(ledgerId: string, id: string, tx: Tx = getDb()) {
  const [row] = await tx
    .select(txColumns)
    .from(transactions)
    .leftJoin(categories, eq(categories.id, transactions.categoryId))
    .leftJoin(users, eq(users.id, transactions.userId))
    .where(and(eq(transactions.id, id), eq(transactions.ledgerId, ledgerId)))
    .limit(1);
  return row;
}

transactionsRouter.get('/:id', async (req, res) => {
  const { id } = parse(IdParam, req.params);
  const row = await fetchOne(lid(req), id);
  if (!row) throw notFound('Transaction');
  res.json(row);
});

transactionsRouter.post('/', async (req, res) => {
  const body = parse(CreateSchema, req.body);
  const ledgerId = lid(req);
  const userId = uid(req);
  const created = await getDb().transaction(async (tx) => {
    if (body.categoryId) await assertCategory(ledgerId, body.categoryId, body.type, tx);
    const [row] = await tx
      .insert(transactions)
      .values({
        ...body,
        ledgerId,
        userId,
        note: body.note ?? null,
        categoryId: body.categoryId ?? null,
        recurringInterval: body.isRecurring ? (body.recurringInterval ?? 'monthly') : null,
      })
      .returning();
    await recordAudit(tx, {
      ledgerId,
      actorUserId: userId,
      action: 'transaction.create',
      entityType: 'transaction',
      entityId: row!.id,
      summary: `Added ${row!.title} (${row!.amount})`,
      changes: {
        type: row!.type,
        title: row!.title,
        amount: row!.amount,
        date: row!.date.toISOString(),
        paymentMethod: row!.paymentMethod,
      },
    });
    return fetchOne(ledgerId, row!.id, tx);
  });
  res.status(201).json(created);
});

transactionsRouter.patch('/:id', async (req, res) => {
  const { id } = parse(IdParam, req.params);
  const body = parse(UpdateSchema, req.body);
  const ledgerId = lid(req);
  const userId = uid(req);
  const updated = await getDb().transaction(async (tx) => {
    const [current] = await tx
      .select()
      .from(transactions)
      .where(and(eq(transactions.id, id), eq(transactions.ledgerId, ledgerId)))
      .for('update');
    if (!current) throw notFound('Transaction');
    const nextType = body.type ?? current.type;
    const nextCategory = body.categoryId === undefined ? current.categoryId : body.categoryId;
    if (nextCategory && (body.categoryId !== undefined || body.type !== undefined)) {
      await assertCategory(ledgerId, nextCategory, nextType, tx);
    }
    const patch = { ...body };
    if (patch.isRecurring === false) patch.recurringInterval = null;
    if (patch.isRecurring === true && !patch.recurringInterval && !current.recurringInterval) {
      patch.recurringInterval = 'monthly';
    }
    const [next] = await tx
      .update(transactions)
      .set(patch)
      .where(and(eq(transactions.id, id), eq(transactions.ledgerId, ledgerId)))
      .returning();
    const changes = diffFields(current, next!, [
      'type',
      'amount',
      'title',
      'categoryId',
      'paymentMethod',
      'date',
      'isRecurring',
      'recurringInterval',
    ]);
    const finalChanges: Record<string, unknown> | null =
      current.note !== next!.note
        ? { ...(changes ?? {}), note: ['changed', 'changed'] }
        : changes;
    if (finalChanges) {
      await recordAudit(tx, {
        ledgerId,
        actorUserId: userId,
        action: 'transaction.update',
        entityType: 'transaction',
        entityId: id,
        summary: `Updated ${next!.title}`,
        changes: finalChanges,
      });
    }
    return fetchOne(ledgerId, id, tx);
  });
  res.json(updated);
});

transactionsRouter.delete('/:id', async (req, res) => {
  const { id } = parse(IdParam, req.params);
  const ledgerId = lid(req);
  const userId = uid(req);
  await getDb().transaction(async (tx) => {
    const [row] = await tx
      .delete(transactions)
      .where(and(eq(transactions.id, id), eq(transactions.ledgerId, ledgerId)))
      .returning();
    if (!row) throw notFound('Transaction');
    await recordAudit(tx, {
      ledgerId,
      actorUserId: userId,
      action: 'transaction.delete',
      entityType: 'transaction',
      entityId: id,
      summary: `Deleted ${row.title} (${row.amount})`,
      changes: { type: row.type, title: row.title, amount: row.amount, date: row.date.toISOString() },
    });
  });
  res.status(204).end();
});
