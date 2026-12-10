import { and, eq, inArray } from 'drizzle-orm';
import { Router } from 'express';
import { z } from 'zod';
import { getDb } from '../db/client.js';
import { accountMovements, accounts } from '../db/schema.js';
import { HttpError, parse } from '../lib/http.js';
import { round2 } from '../lib/money.js';
import { enforceLedgerWriteRole, lid, uid } from '../middleware/auth.js';
import { accountError } from '../services/accounts.js';
import { extractIdempotencyKey, recordAudit, runIdempotent } from '../services/audit.js';
import { IdParam } from './categories.js';

const CreateSchema = z.object({
  fromAccountId: z.string().uuid(),
  toAccountId: z.string().uuid(),
  amount: z.coerce.number().positive().max(999_999_999_999).transform(round2),
  note: z.string().trim().max(500).nullish(),
  date: z.coerce.date().default(() => new Date()),
});

export const transfersRouter = Router();
transfersRouter.use(enforceLedgerWriteRole);

transfersRouter.post('/', async (req, res) => {
  const body = parse(CreateSchema, req.body);
  const ledgerId = lid(req);
  const userId = uid(req);
  if (body.fromAccountId === body.toAccountId) {
    throw accountError(400, 'SAME_ACCOUNT', 'Choose two different accounts');
  }
  const r = await runIdempotent(
    { ledgerId, actorUserId: userId, endpoint: 'transfer.create', key: extractIdempotencyKey(req), payload: req.body, statusCode: 201 },
    async (tx) => {
      // A share lock keeps a concurrent archive from slipping past the archived check.
      const rows = await tx
        .select()
        .from(accounts)
        .where(and(eq(accounts.ledgerId, ledgerId), inArray(accounts.id, [body.fromAccountId, body.toAccountId])))
        .for('share');
      const from = rows.find((a) => a.id === body.fromAccountId);
      const to = rows.find((a) => a.id === body.toAccountId);
      if (!from || !to) throw accountError(400, 'ACCOUNT_NOT_FOUND', 'Unknown account');
      if (from.archivedAt || to.archivedAt) throw accountError(409, 'ACCOUNT_ARCHIVED', 'Archived accounts cannot take transfers');

      const [m] = await tx
        .insert(accountMovements)
        .values({
          ledgerId,
          userId,
          kind: 'transfer',
          fromAccountId: from.id,
          toAccountId: to.id,
          amount: body.amount,
          note: body.note ?? null,
          date: body.date,
        })
        .returning();
      await recordAudit(tx, {
        ledgerId,
        actorUserId: userId,
        action: 'transfer.create',
        entityType: 'account',
        entityId: m!.id,
        summary: `Moved ${body.amount} from ${from.name} to ${to.name}`,
        changes: { amount: body.amount, from: from.name, to: to.name },
      });
      return {
        id: m!.id,
        kind: m!.kind,
        amount: m!.amount,
        note: m!.note,
        date: m!.date,
        fromAccountId: from.id,
        fromAccountName: from.name,
        toAccountId: to.id,
        toAccountName: to.name,
      };
    },
  );
  res.status(r.statusCode).json(r.body);
});

transfersRouter.delete('/:id', async (req, res) => {
  const { id } = parse(IdParam, req.params);
  const ledgerId = lid(req);
  const userId = uid(req);
  await getDb().transaction(async (tx) => {
    const [m] = await tx
      .delete(accountMovements)
      .where(and(eq(accountMovements.id, id), eq(accountMovements.ledgerId, ledgerId)))
      .returning();
    if (!m) throw new HttpError(404, 'Transfer not found');
    await recordAudit(tx, {
      ledgerId,
      actorUserId: userId,
      action: `${m.kind}.delete`,
      entityType: 'account',
      entityId: id,
      summary: `Deleted ${m.kind} of ${m.amount}`,
      changes: { kind: m.kind, amount: m.amount, date: m.date.toISOString() },
    });
  });
  res.status(204).end();
});
