import { and, count, desc, eq, gte, ilike, lt, or, sql, type SQL } from 'drizzle-orm';
import { Router } from 'express';
import { z } from 'zod';
import { getDb } from '../db/client.js';
import { categories, transactions, users, type Transaction } from '../db/schema.js';
import { MonthSchema, monthRange } from '../lib/dates.js';
import { HttpError, notFound, parse } from '../lib/http.js';
import { round2 } from '../lib/money.js';
import { enforceLedgerWriteRole, lid, uid } from '../middleware/auth.js';
import { paymentMethodForKind, resolveAccount } from '../services/accounts.js';
import { diffFields, recordAudit, type Tx } from '../services/audit.js';
import { assertCategory, IdParam } from './categories.js';

const PaymentMethod = z.enum(['card', 'cash', 'bank', 'wallet', 'other']);
const Amount = z.coerce.number().positive().max(999_999_999_999).transform(round2);

const CreateSchema = z.object({
  id: z.string().uuid().optional(),
  type: z.enum(['expense', 'income']),
  amount: Amount,
  title: z.string().trim().min(1).max(120),
  note: z.string().trim().max(1000).nullish(),
  categoryId: z.string().uuid().nullish(),
  paymentMethod: PaymentMethod.optional(),
  accountId: z.string().uuid().nullish(),
  date: z.coerce.date().default(() => new Date()),
  isRecurring: z.boolean().default(false),
  recurringInterval: z.enum(['monthly', 'weekly', 'yearly']).nullish(),
  updatedAt: z.coerce.date().optional(),
});

export const ImportRowSchema = CreateSchema.pick({
  id: true, type: true, amount: true, title: true, note: true, categoryId: true,
  accountId: true, paymentMethod: true, date: true,
}).extend({ id: z.string().uuid(), date: z.coerce.date(), paymentMethod: PaymentMethod.nullish() });

const UpdateSchema = z
  .object({
    type: z.enum(['expense', 'income']),
    amount: Amount,
    title: z.string().trim().min(1).max(120),
    note: z.string().trim().max(1000).nullable(),
    categoryId: z.string().uuid().nullable(),
    paymentMethod: PaymentMethod,
    accountId: z.string().uuid().nullable(),
    date: z.coerce.date(),
    isRecurring: z.boolean(),
    recurringInterval: z.enum(['monthly', 'weekly', 'yearly']).nullable(),
    updatedAt: z.coerce.date(),
  })
  .partial()
  .refine(
    (o) => Object.keys(o).some((k) => k !== 'updatedAt' && o[k as keyof typeof o] !== undefined),
    'No fields to update',
  );

const ListQuery = z.object({
  month: MonthSchema.optional(),
  type: z.enum(['expense', 'income']).optional(),
  categoryId: z.string().uuid().optional(),
  importId: z.string().uuid().optional(),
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
  accountId: transactions.accountId,
  importBatchId: transactions.importBatchId,
  affectsBalance: transactions.affectsBalance,
  categoryId: transactions.categoryId,
  categoryName: categories.name,
  categoryIcon: categories.icon,
  categoryColor: categories.color,
  createdByUserId: transactions.userId,
  createdByName: sql<string | null>`coalesce(nullif(trim(${users.fullName}), ''), split_part(${users.email}, '@', 1))`,
  createdAt: transactions.createdAt,
  updatedAt: transactions.updatedAt,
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
  if (q.importId) conds.push(eq(transactions.importBatchId, q.importId));
  if (q.search) {
    const pattern = `%${q.search.replace(/[\\%_]/g, (m) => `\\${m}`)}%`;
    conds.push(or(ilike(transactions.title, pattern), ilike(transactions.note, pattern), sql`exists (select 1 from categories c where c.id = ${transactions.categoryId} and c.name ilike ${pattern})`));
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
      .orderBy(desc(transactions.date), desc(transactions.createdAt), desc(transactions.id))
      .limit(q.limit)
      .offset(q.offset),
    db.select({ total: count() }).from(transactions).where(where),
  ]);
  res.json({ items, total: totalRow?.total ?? 0, limit: q.limit, offset: q.offset });
});

transactionsRouter.get('/months', async (req, res) => {
  const [row] = await getDb().select({ oldest: sql<string | null>`to_char(min(${transactions.date}) at time zone 'UTC', 'YYYY-MM')` })
    .from(transactions).where(eq(transactions.ledgerId, lid(req)));
  res.json({ oldest: row?.oldest ?? null });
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

function clampStamp(clientUpdatedAt?: Date, now = new Date()): Date {
  if (!clientUpdatedAt) return now;
  return clientUpdatedAt.getTime() > now.getTime() ? now : clientUpdatedAt;
}

interface TransactionPatchFields {
  type?: 'expense' | 'income';
  amount?: number;
  title?: string;
  note?: string | null;
  categoryId?: string | null;
  paymentMethod?: 'card' | 'cash' | 'bank' | 'wallet' | 'other';
  /** Already resolved: a real account id, never null. */
  accountId?: string;
  date?: Date;
  isRecurring?: boolean;
  recurringInterval?: 'monthly' | 'weekly' | 'yearly' | null;
}

async function applyTransactionUpdate(
  tx: Tx,
  current: Transaction,
  patchFields: TransactionPatchFields,
  stamp: Date,
  ledgerId: string,
  userId: string,
): Promise<void> {
  const nextType = patchFields.type ?? current.type;
  const nextCategory = patchFields.categoryId === undefined ? current.categoryId : patchFields.categoryId;
  if (nextCategory && (patchFields.categoryId !== undefined || patchFields.type !== undefined)) {
    await assertCategory(ledgerId, nextCategory, nextType, tx);
  }
  const patch: TransactionPatchFields & { updatedAt: Date } = {
    ...patchFields,
    updatedAt: stamp,
  };
  if (patch.isRecurring === false) patch.recurringInterval = null;
  if (patch.isRecurring === true && !patch.recurringInterval && !current.recurringInterval) {
    patch.recurringInterval = 'monthly';
  }
  const [next] = await tx
    .update(transactions)
    .set(patch)
    .where(and(eq(transactions.id, current.id), eq(transactions.ledgerId, ledgerId)))
    .returning();
  const changes = diffFields(current, next!, [
    'type',
    'amount',
    'title',
    'categoryId',
    'paymentMethod',
    'accountId',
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
      entityId: current.id,
      summary: `Updated ${next!.title}`,
      changes: finalChanges,
    });
  }
}

transactionsRouter.post('/', async (req, res) => {
  const body = parse(CreateSchema, req.body);
  const ledgerId = lid(req);
  const userId = uid(req);
  const result = await getDb().transaction(async (tx) => {
    const stamp = clampStamp(body.updatedAt);
    if (body.categoryId) await assertCategory(ledgerId, body.categoryId, body.type, tx);
    const account = await resolveAccount(tx, ledgerId, body.accountId, userId);
    // Explicit payment method wins; otherwise follow an explicitly chosen account.
    const derivedMethod = body.accountId ? paymentMethodForKind(account.kind) : undefined;
    const [row] = await tx
      .insert(transactions)
      .values({
        ...(body.id ? { id: body.id } : {}),
        type: body.type,
        amount: body.amount,
        title: body.title,
        note: body.note ?? null,
        categoryId: body.categoryId ?? null,
        paymentMethod: body.paymentMethod ?? derivedMethod ?? 'card',
        accountId: account.id,
        date: body.date,
        isRecurring: body.isRecurring,
        recurringInterval: body.isRecurring ? (body.recurringInterval ?? 'monthly') : null,
        ledgerId,
        userId,
        updatedAt: stamp,
      })
      .onConflictDoNothing({ target: transactions.id })
      .returning();

    if (row) {
      await recordAudit(tx, {
        ledgerId,
        actorUserId: userId,
        action: 'transaction.create',
        entityType: 'transaction',
        entityId: row.id,
        summary: `Added ${row.title} (${row.amount})`,
        changes: {
          type: row.type,
          title: row.title,
          amount: row.amount,
          date: row.date.toISOString(),
          paymentMethod: row.paymentMethod,
          accountId: row.accountId,
        },
      });
      return { status: 201 as const, body: await fetchOne(ledgerId, row.id, tx) };
    }

    const [mine] = await tx
      .select()
      .from(transactions)
      .where(
        and(
          eq(transactions.id, body.id!),
          eq(transactions.ledgerId, ledgerId),
          eq(transactions.userId, userId),
        ),
      )
      .for('update');

    if (!mine) {
      throw new HttpError(409, 'Transaction id unavailable', { code: 'ID_CONFLICT' });
    }

    if (stamp.getTime() > mine.updatedAt.getTime()) {
      await applyTransactionUpdate(
        tx,
        mine,
        {
          type: body.type,
          amount: body.amount,
          title: body.title,
          note: body.note ?? null,
          categoryId: body.categoryId ?? null,
          paymentMethod: body.paymentMethod ?? derivedMethod,
          // An omitted accountId keeps the current account.
          accountId: body.accountId === undefined ? undefined : account.id,
          date: body.date,
          isRecurring: body.isRecurring,
          recurringInterval: body.isRecurring ? (body.recurringInterval ?? 'monthly') : null,
        },
        stamp,
        ledgerId,
        userId,
      );
    }

    return { status: 200 as const, body: await fetchOne(ledgerId, mine.id, tx) };
  });
  res.status(result.status).json(result.body);
});

transactionsRouter.patch('/:id', async (req, res) => {
  const { id } = parse(IdParam, req.params);
  const { updatedAt: clientUpdatedAt, ...patchFields } = parse(UpdateSchema, req.body);
  const ledgerId = lid(req);
  const userId = uid(req);
  const updated = await getDb().transaction(async (tx) => {
    const [current] = await tx
      .select()
      .from(transactions)
      .where(and(eq(transactions.id, id), eq(transactions.ledgerId, ledgerId)))
      .for('update');
    if (!current) {
      throw new HttpError(404, 'Transaction not found', { code: 'TRANSACTION_NOT_FOUND' });
    }
    const now = new Date();
    let stamp: Date;
    if (clientUpdatedAt) {
      stamp = clampStamp(clientUpdatedAt, now);
      if (stamp.getTime() < current.updatedAt.getTime()) {
        return fetchOne(ledgerId, id, tx);
      }
    } else {
      stamp = now;
    }
    const { accountId, ...rest } = patchFields;
    const fields: TransactionPatchFields = rest;
    if (accountId !== undefined) {
      const account = await resolveAccount(tx, ledgerId, accountId, userId);
      fields.accountId = account.id;
      fields.paymentMethod ??= paymentMethodForKind(account.kind);
    }
    await applyTransactionUpdate(tx, current, fields, stamp, ledgerId, userId);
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
