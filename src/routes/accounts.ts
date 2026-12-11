import { and, desc, eq, isNull, or, sql } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import { Router } from 'express';
import { z } from 'zod';
import { getDb } from '../db/client.js';
import {
  ACCOUNT_KINDS,
  accountMovements,
  accounts,
  assetsInvestments,
  categories,
  transactions,
  users,
  type Account,
} from '../db/schema.js';
import { HttpError, notFound, parse } from '../lib/http.js';
import { round2 } from '../lib/money.js';
import { enforceLedgerWriteRole, lid, uid } from '../middleware/auth.js';
import {
  accountBalance,
  accountFlow,
  accountError,
  accountJson,
  accountsWithBalances,
  accountTotals,
  AsOfSchema,
  cutoffFor,
  liveCutoff,
  pgCode,
} from '../services/accounts.js';
import { diffFields, extractIdempotencyKey, recordAudit, runIdempotent, type Tx } from '../services/audit.js';
import { disposeAsset } from '../services/valuations.js';
import { IdParam } from './categories.js';
import { txColumns } from './transactions.js';

const Balance = z.coerce.number().min(-999_999_999_999).max(999_999_999_999).transform(round2);
const Name = z.string().trim().min(1).max(60);
const Kind = z.enum(ACCOUNT_KINDS);

const CreateSchema = z.object({ name: Name, kind: Kind, balance: Balance.default(0) });
const UpdateSchema = z
  .object({ name: Name, kind: Kind, isDefault: z.literal(true), archived: z.boolean() })
  .partial()
  .refine((o) => Object.keys(o).length > 0, 'No fields to update');
const BalanceSchema = z.object({ balance: Balance, date: z.coerce.date().optional(), asOf: AsOfSchema.optional() });
const FromAssetSchema = z.object({ assetId: z.string().uuid(), kind: Kind.default('bank') });
const ListQuery = z.object({
  asOf: AsOfSchema.optional(),
  includeArchived: z.enum(['true', 'false']).default('false'),
});
const ActivityQuery = z.object({
  limit: z.coerce.number().int().min(1).max(200).default(50),
  offset: z.coerce.number().int().min(0).default(0),
});

const NAME_TAKEN = () => accountError(409, 'ACCOUNT_NAME_TAKEN', 'You already have an account with that name');
/** A unique violation on accounts can only be the active-name index (the default row is inserted with DO NOTHING). */
const mapUnique = (e: unknown) => (pgCode(e) === '23505' ? NAME_TAKEN() : e);

/** Locks the account row, or 404s. */
async function lockAccount(tx: Tx, ledgerId: string, id: string): Promise<Account> {
  const [row] = await tx
    .select()
    .from(accounts)
    .where(and(eq(accounts.id, id), eq(accounts.ledgerId, ledgerId)))
    .for('update');
  if (!row) throw new HttpError(404, 'Account not found', { code: 'ACCOUNT_NOT_FOUND' });
  return row;
}

export const accountsRouter = Router();
accountsRouter.use(enforceLedgerWriteRole);

accountsRouter.get('/', async (req, res) => {
  const q = parse(ListQuery, req.query);
  const views = await accountsWithBalances(getDb(), lid(req), cutoffFor(q.asOf), uid(req));
  res.json({
    items: views.filter((v) => q.includeArchived === 'true' || !v.row.archivedAt).map(accountJson),
    totals: accountTotals(views),
  });
});

accountsRouter.post('/', async (req, res) => {
  const body = parse(CreateSchema, req.body);
  const ledgerId = lid(req);
  const userId = uid(req);
  try {
    const r = await runIdempotent(
      { ledgerId, actorUserId: userId, endpoint: 'account.create', key: extractIdempotencyKey(req), payload: req.body, statusCode: 201 },
      async (tx) => {
        const [row] = await tx
          .insert(accounts)
          .values({ ledgerId, userId, name: body.name, kind: body.kind, openingBalance: body.balance })
          .returning();
        await recordAudit(tx, {
          ledgerId,
          actorUserId: userId,
          action: 'account.create',
          entityType: 'account',
          entityId: row!.id,
          summary: `Added account ${row!.name}`,
          changes: { name: row!.name, kind: row!.kind, openingBalance: row!.openingBalance },
        });
        return accountJson({ row: row!, balance: body.balance });
      },
    );
    res.status(r.statusCode).json(r.body);
  } catch (e) {
    throw mapUnique(e);
  }
});

accountsRouter.post('/from-asset', async (req, res) => {
  const body = parse(FromAssetSchema, req.body);
  const ledgerId = lid(req);
  const userId = uid(req);
  try {
    const created = await getDb().transaction(async (tx) => {
      const [asset] = await tx
        .select()
        .from(assetsInvestments)
        .where(
          and(
            eq(assetsInvestments.id, body.assetId),
            eq(assetsInvestments.ledgerId, ledgerId),
            isNull(assetsInvestments.disposedAt),
          ),
        )
        .for('update');
      if (!asset) throw notFound('Asset');
      if (asset.assetClass !== 'cash') throw new HttpError(400, 'Only cash assets can be turned into an account');

      const taken = new Set(
        (await tx.select({ name: accounts.name }).from(accounts).where(and(eq(accounts.ledgerId, ledgerId), isNull(accounts.archivedAt)))).map(
          (a) => a.name.toLowerCase(),
        ),
      );
      let name = asset.name.slice(0, 60);
      if (taken.has(name.toLowerCase())) name = `${asset.name.slice(0, 52)} account`;
      if (taken.has(name.toLowerCase())) throw NAME_TAKEN();

      const [row] = await tx
        .insert(accounts)
        .values({ ledgerId, userId, name, kind: body.kind, openingBalance: asset.currentValue, sourceAssetId: asset.id })
        .returning();
      await disposeAsset(tx, ledgerId, userId, asset.id);
      await recordAudit(tx, {
        ledgerId,
        actorUserId: userId,
        action: 'account.create',
        entityType: 'account',
        entityId: row!.id,
        summary: `Added account ${row!.name} from asset ${asset.name}`,
        changes: { name: row!.name, kind: row!.kind, openingBalance: row!.openingBalance, sourceAssetId: asset.id },
      });
      return accountJson({ row: row!, balance: asset.currentValue });
    });
    res.status(201).json(created);
  } catch (e) {
    throw mapUnique(e);
  }
});

accountsRouter.patch('/:id', async (req, res) => {
  const { id } = parse(IdParam, req.params);
  const body = parse(UpdateSchema, req.body);
  const ledgerId = lid(req);
  const userId = uid(req);
  try {
    const view = await getDb().transaction(async (tx) => {
      const row = await lockAccount(tx, ledgerId, id);
      const now = new Date();
      const patch: Partial<typeof accounts.$inferInsert> = { updatedAt: now };
      if (body.name !== undefined) patch.name = body.name;
      if (body.kind !== undefined) patch.kind = body.kind;

      if (body.archived === true && !row.archivedAt) {
        if (row.isDefault) throw accountError(409, 'ACCOUNT_IS_DEFAULT', 'The default account cannot be archived');
        if (row.openingBalance !== null && (await accountBalance(tx, ledgerId, row, liveCutoff())) !== 0) {
          throw accountError(409, 'ACCOUNT_HAS_BALANCE', 'Move the remaining balance out before archiving');
        }
        patch.archivedAt = now;
      } else if (body.archived === false) {
        patch.archivedAt = null;
      }

      if (body.isDefault && !row.isDefault) {
        if (patch.archivedAt !== undefined ? patch.archivedAt : row.archivedAt) {
          throw accountError(409, 'ACCOUNT_ARCHIVED', 'Restore the account before making it the default');
        }
        const [old] = await tx
          .select({ id: accounts.id })
          .from(accounts)
          .where(and(eq(accounts.ledgerId, ledgerId), eq(accounts.isDefault, true)))
          .for('update');
        if (old) {
          // Rows that meant "the default account" keep pointing at the old one (updated_at untouched).
          await tx
            .update(transactions)
            .set({ accountId: old.id })
            .where(and(eq(transactions.ledgerId, ledgerId), isNull(transactions.accountId)));
          await tx.update(accounts).set({ isDefault: false }).where(eq(accounts.id, old.id));
        }
        patch.isDefault = true;
      }

      const [after] = await tx.update(accounts).set(patch).where(eq(accounts.id, id)).returning();
      const changes = diffFields(row, after!, ['name', 'kind', 'isDefault', 'archivedAt']);
      if (changes) {
        await recordAudit(tx, {
          ledgerId,
          actorUserId: userId,
          action: 'account.update',
          entityType: 'account',
          entityId: id,
          summary: `Updated account ${after!.name}`,
          changes,
        });
      }
      return { row: after!, balance: await accountBalance(tx, ledgerId, after!, liveCutoff()) };
    });
    res.json(accountJson(view));
  } catch (e) {
    throw mapUnique(e);
  }
});

accountsRouter.delete('/:id', async (req, res) => {
  const { id } = parse(IdParam, req.params);
  const ledgerId = lid(req);
  const userId = uid(req);
  const inUse = () => accountError(409, 'ACCOUNT_IN_USE', 'This account has activity, so archive it instead');
  try {
    await getDb().transaction(async (tx) => {
      const row = await lockAccount(tx, ledgerId, id);
      if (row.isDefault) throw accountError(409, 'ACCOUNT_IS_DEFAULT', 'The default account cannot be deleted');
      const [usedTx] = await tx
        .select({ one: sql`1` })
        .from(transactions)
        .where(and(eq(transactions.ledgerId, ledgerId), eq(transactions.accountId, id)))
        .limit(1);
      const [usedMove] = await tx
        .select({ one: sql`1` })
        .from(accountMovements)
        .where(and(eq(accountMovements.ledgerId, ledgerId), or(eq(accountMovements.fromAccountId, id), eq(accountMovements.toAccountId, id))))
        .limit(1);
      if (usedTx || usedMove) throw inUse();
      await tx.delete(accounts).where(eq(accounts.id, id));
      await recordAudit(tx, {
        ledgerId,
        actorUserId: userId,
        action: 'account.delete',
        entityType: 'account',
        entityId: id,
        summary: `Deleted account ${row.name}`,
        changes: { name: row.name, kind: row.kind },
      });
    });
  } catch (e) {
    throw pgCode(e) === '23503' ? inUse() : e;
  }
  res.status(204).end();
});

accountsRouter.post('/:id/balance', async (req, res) => {
  const { id } = parse(IdParam, req.params);
  const body = parse(BalanceSchema, req.body);
  const ledgerId = lid(req);
  const userId = uid(req);
  const view = await getDb().transaction(async (tx) => {
    const row = await lockAccount(tx, ledgerId, id);
    const now = new Date();
    const cutoff = cutoffFor(body.asOf, now);
    const flows = await accountFlow(tx, ledgerId, row, cutoff);
    let after: Account = row;
    if (row.openingBalance === null) {
      // First confirmation: the opening balance absorbs the history, so past transactions stay as they are.
      const [updated] = await tx
        .update(accounts)
        .set({ openingBalance: round2(body.balance - flows), updatedAt: now })
        .where(eq(accounts.id, id))
        .returning();
      after = updated!;
    } else {
      const diff = round2(body.balance - (row.openingBalance + flows));
      if (diff !== 0) {
        // Keep the adjustment inside the cutoff so the balance the client sees matches what it asked for.
        const date = body.date ?? (now < cutoff ? now : new Date(cutoff.getTime() - 1));
        await tx.insert(accountMovements).values({
          ledgerId,
          userId,
          kind: 'adjustment',
          fromAccountId: diff < 0 ? id : null,
          toAccountId: diff > 0 ? id : null,
          amount: Math.abs(diff),
          date,
        });
      }
    }
    await recordAudit(tx, {
      ledgerId,
      actorUserId: userId,
      action: 'account.balance',
      entityType: 'account',
      entityId: id,
      summary: `Set ${row.name} balance to ${body.balance}`,
      changes: { balance: body.balance, confirmed: row.openingBalance === null },
    });
    return { row: after, balance: await accountBalance(tx, ledgerId, after, cutoff) };
  });
  res.json(accountJson(view));
});

accountsRouter.get('/:id/activity', async (req, res) => {
  const { id } = parse(IdParam, req.params);
  const q = parse(ActivityQuery, req.query);
  const ledgerId = lid(req);
  const db = getDb();
  const [account] = await db
    .select()
    .from(accounts)
    .where(and(eq(accounts.id, id), eq(accounts.ledgerId, ledgerId)));
  if (!account) throw new HttpError(404, 'Account not found', { code: 'ACCOUNT_NOT_FOUND' });

  const from = alias(accounts, 'from_account');
  const to = alias(accounts, 'to_account');
  const take = q.offset + q.limit + 1;
  const [txRows, moveRows] = await Promise.all([
    db
      .select(txColumns)
      .from(transactions)
      .leftJoin(categories, eq(categories.id, transactions.categoryId))
      .leftJoin(users, eq(users.id, transactions.userId))
      .where(
        and(
          eq(transactions.ledgerId, ledgerId),
          account.isDefault ? or(eq(transactions.accountId, id), isNull(transactions.accountId)) : eq(transactions.accountId, id),
        ),
      )
      .orderBy(desc(transactions.date), desc(transactions.createdAt))
      .limit(take),
    db
      .select({
        id: accountMovements.id,
        kind: accountMovements.kind,
        amount: accountMovements.amount,
        note: accountMovements.note,
        date: accountMovements.date,
        createdAt: accountMovements.createdAt,
        fromAccountId: accountMovements.fromAccountId,
        fromAccountName: from.name,
        toAccountId: accountMovements.toAccountId,
        toAccountName: to.name,
      })
      .from(accountMovements)
      .leftJoin(from, eq(from.id, accountMovements.fromAccountId))
      .leftJoin(to, eq(to.id, accountMovements.toAccountId))
      .where(
        and(eq(accountMovements.ledgerId, ledgerId), or(eq(accountMovements.fromAccountId, id), eq(accountMovements.toAccountId, id))),
      )
      .orderBy(desc(accountMovements.date), desc(accountMovements.createdAt))
      .limit(take),
  ]);

  const merged = [
    ...txRows.map((t) => ({
      sort: [t.date.getTime(), t.createdAt.getTime()],
      item: {
        id: t.id,
        kind: t.type,
        delta: !t.affectsBalance ? 0 : t.type === 'income' ? t.amount : -t.amount,
        date: t.date,
        title: t.title,
        transaction: t,
        movement: null,
      },
    })),
    ...moveRows.map((m) => {
      const { createdAt: _createdAt, ...movement } = m;
      const out = m.fromAccountId === id;
      return {
        sort: [m.date.getTime(), m.createdAt.getTime()],
        item: {
          id: m.id,
          kind: m.kind,
          delta: out ? -m.amount : m.amount,
          date: m.date,
          title:
            m.kind === 'adjustment'
              ? 'Balance adjustment'
              : out
                ? `Transfer to ${m.toAccountName ?? 'account'}`
                : `Transfer from ${m.fromAccountName ?? 'account'}`,
          transaction: null,
          movement,
        },
      };
    }),
  ].sort((a, b) => b.sort[0]! - a.sort[0]! || b.sort[1]! - a.sort[1]!);

  const page = merged.slice(q.offset, q.offset + q.limit);
  res.json({ items: page.map((p) => p.item), hasMore: merged.length > q.offset + q.limit });
});
