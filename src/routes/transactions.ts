import { and, count, desc, eq, gte, ilike, lt, or, type SQL } from 'drizzle-orm';
import { Router } from 'express';
import { z } from 'zod';
import { getDb } from '../db/client.js';
import { categories, transactions } from '../db/schema.js';
import { MonthSchema, monthRange } from '../lib/dates.js';
import { notFound, parse } from '../lib/http.js';
import { round2 } from '../lib/money.js';
import { uid } from '../middleware/auth.js';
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

/** Columns returned for a transaction, with its category embedded flat. */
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
  createdAt: transactions.createdAt,
};

export const transactionsRouter = Router();

transactionsRouter.get('/', async (req, res) => {
  const q = parse(ListQuery, req.query);
  const userId = uid(req);
  const conds: (SQL | undefined)[] = [eq(transactions.userId, userId)];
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
      .where(where)
      .orderBy(desc(transactions.date), desc(transactions.createdAt))
      .limit(q.limit)
      .offset(q.offset),
    db.select({ total: count() }).from(transactions).where(where),
  ]);
  res.json({ items, total: totalRow?.total ?? 0, limit: q.limit, offset: q.offset });
});

async function fetchOne(userId: string, id: string) {
  const [row] = await getDb()
    .select(txColumns)
    .from(transactions)
    .leftJoin(categories, eq(categories.id, transactions.categoryId))
    .where(and(eq(transactions.id, id), eq(transactions.userId, userId)))
    .limit(1);
  return row;
}

transactionsRouter.get('/:id', async (req, res) => {
  const { id } = parse(IdParam, req.params);
  const row = await fetchOne(uid(req), id);
  if (!row) throw notFound('Transaction');
  res.json(row);
});

transactionsRouter.post('/', async (req, res) => {
  const body = parse(CreateSchema, req.body);
  const userId = uid(req);
  if (body.categoryId) await assertCategory(userId, body.categoryId, body.type);
  const [row] = await getDb()
    .insert(transactions)
    .values({
      ...body,
      userId,
      note: body.note ?? null,
      categoryId: body.categoryId ?? null,
      recurringInterval: body.isRecurring ? (body.recurringInterval ?? 'monthly') : null,
    })
    .returning({ id: transactions.id });
  res.status(201).json(await fetchOne(userId, row!.id));
});

transactionsRouter.patch('/:id', async (req, res) => {
  const { id } = parse(IdParam, req.params);
  const body = parse(UpdateSchema, req.body);
  const userId = uid(req);
  const current = await fetchOne(userId, id);
  if (!current) throw notFound('Transaction');
  const nextType = body.type ?? current.type;
  const nextCategory = body.categoryId === undefined ? current.categoryId : body.categoryId;
  if (nextCategory && (body.categoryId !== undefined || body.type !== undefined)) {
    await assertCategory(userId, nextCategory, nextType);
  }
  if (body.isRecurring === false) body.recurringInterval = null;
  if (body.isRecurring === true && !body.recurringInterval && !current.recurringInterval) body.recurringInterval = 'monthly';
  await getDb().update(transactions).set(body).where(and(eq(transactions.id, id), eq(transactions.userId, userId)));
  res.json(await fetchOne(userId, id));
});

transactionsRouter.delete('/:id', async (req, res) => {
  const { id } = parse(IdParam, req.params);
  const [row] = await getDb()
    .delete(transactions)
    .where(and(eq(transactions.id, id), eq(transactions.userId, uid(req))))
    .returning({ id: transactions.id });
  if (!row) throw notFound('Transaction');
  res.status(204).end();
});

