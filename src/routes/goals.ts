import { and, asc, eq, sql } from 'drizzle-orm';
import { Router } from 'express';
import { z } from 'zod';
import { getDb } from '../db/client.js';
import { savingsGoals, type SavingsGoal } from '../db/schema.js';
import { notFound, parse } from '../lib/http.js';
import { round2 } from '../lib/money.js';
import { enforceLedgerWriteRole, lid, uid } from '../middleware/auth.js';
import { diffFields, extractIdempotencyKey, recordAudit, runIdempotent } from '../services/audit.js';
import { IdParam } from './categories.js';

const Money = z.coerce.number().nonnegative().max(999_999_999_999).transform(round2);
const Hex = z.string().regex(/^#[0-9A-Fa-f]{6}$/, 'Expected #RRGGBB');

const CreateSchema = z.object({
  name: z.string().trim().min(1).max(80),
  targetAmount: z.coerce.number().positive().max(999_999_999_999).transform(round2),
  currentAmount: Money.default(0),
  deadline: z.coerce.date().nullish(),
  icon: z.string().trim().min(1).max(40).default('target'),
  color: Hex.default('#2DD4A0'),
});

const UpdateSchema = z
  .object({
    name: z.string().trim().min(1).max(80),
    targetAmount: z.coerce.number().positive().max(999_999_999_999).transform(round2),
    currentAmount: Money,
    deadline: z.coerce.date().nullable(),
    icon: z.string().trim().min(1).max(40),
    color: Hex,
    /** Quick contribute: atomically adds (or withdraws, if negative) from currentAmount. */
    contribute: z.coerce.number().refine((n) => n !== 0, 'contribute must be non-zero').transform(round2),
  })
  .partial()
  .refine((o) => Object.keys(o).length > 0, 'No fields to update')
  .refine((o) => !(o.contribute !== undefined && o.currentAmount !== undefined), 'Use either contribute or currentAmount, not both');

/** Decorate with progress and the monthly saving needed to hit the deadline. */
export function goalProgress(g: SavingsGoal, now = new Date()) {
  const remaining = round2(Math.max(0, g.targetAmount - g.currentAmount));
  const progressPercent = g.targetAmount > 0 ? round2(Math.min(100, (g.currentAmount / g.targetAmount) * 100)) : 0;
  let monthsLeft: number | null = null;
  let monthlyNeeded: number | null = null;
  if (g.deadline) {
    const ms = g.deadline.getTime() - now.getTime();
    monthsLeft = Math.max(0, Math.ceil(ms / (1000 * 60 * 60 * 24 * 30.4375)));
    monthlyNeeded = remaining === 0 ? 0 : round2(remaining / Math.max(1, monthsLeft));
  }
  return { ...g, remaining, progressPercent, isCompleted: remaining === 0, monthsLeft, monthlyNeeded };
}

export const goalsRouter = Router();
goalsRouter.use(enforceLedgerWriteRole);

goalsRouter.get('/', async (req, res) => {
  const rows = await getDb()
    .select()
    .from(savingsGoals)
    .where(eq(savingsGoals.ledgerId, lid(req)))
    .orderBy(asc(savingsGoals.deadline), asc(savingsGoals.createdAt));
  const items = rows.map((g) => goalProgress(g));
  const totalTarget = round2(items.reduce((s, g) => s + g.targetAmount, 0));
  const totalSaved = round2(items.reduce((s, g) => s + g.currentAmount, 0));
  res.json({ items, totalTarget, totalSaved, progressPercent: totalTarget > 0 ? round2((totalSaved / totalTarget) * 100) : 0 });
});

goalsRouter.post('/', async (req, res) => {
  const body = parse(CreateSchema, req.body);
  const ledgerId = lid(req);
  const userId = uid(req);
  const row = await getDb().transaction(async (tx) => {
    const [created] = await tx
      .insert(savingsGoals)
      .values({ ...body, deadline: body.deadline ?? null, ledgerId, userId })
      .returning();
    await recordAudit(tx, {
      ledgerId,
      actorUserId: userId,
      action: 'goal.create',
      entityType: 'goal',
      entityId: created!.id,
      summary: `Created goal ${created!.name} (${created!.targetAmount})`,
      changes: { name: created!.name, targetAmount: created!.targetAmount, currentAmount: created!.currentAmount },
    });
    return created!;
  });
  res.status(201).json(goalProgress(row));
});

goalsRouter.patch('/:id', async (req, res) => {
  const { id } = parse(IdParam, req.params);
  const { contribute, ...rest } = parse(UpdateSchema, req.body);
  const ledgerId = lid(req);
  const userId = uid(req);
  const idempotencyKey = contribute !== undefined ? extractIdempotencyKey(req) : null;

  const { statusCode, body } = await runIdempotent(
    { ledgerId, actorUserId: userId, endpoint: `goal.patch:${id}`, key: idempotencyKey, payload: { contribute, ...rest }, statusCode: 200 },
    async (tx) => {
      const [before] = await tx
        .select()
        .from(savingsGoals)
        .where(and(eq(savingsGoals.id, id), eq(savingsGoals.ledgerId, ledgerId)))
        .for('update');
      if (!before) throw notFound('Goal');

      const set: Record<string, unknown> = { ...rest };
      if (contribute !== undefined) {
        set.currentAmount = sql`greatest(0, ${savingsGoals.currentAmount} + ${contribute})`;
      }
      const [after] = await tx
        .update(savingsGoals)
        .set(set)
        .where(and(eq(savingsGoals.id, id), eq(savingsGoals.ledgerId, ledgerId)))
        .returning();

      const changes = diffFields(before, after!, ['name', 'targetAmount', 'currentAmount', 'deadline', 'icon', 'color']);
      if (changes || contribute !== undefined) {
        await recordAudit(tx, {
          ledgerId,
          actorUserId: userId,
          action: contribute !== undefined ? 'goal.contribute' : 'goal.update',
          entityType: 'goal',
          entityId: id,
          summary:
            contribute !== undefined
              ? `${contribute > 0 ? 'Added' : 'Withdrew'} ${Math.abs(contribute)} ${contribute > 0 ? 'to' : 'from'} ${after!.name}`
              : `Updated goal ${after!.name}`,
          changes: contribute !== undefined ? { contribute, currentAmount: [before.currentAmount, after!.currentAmount] } : changes,
        });
      }
      return goalProgress(after!);
    },
  );
  res.status(statusCode).json(body);
});

goalsRouter.post('/:id/contribute', async (req, res) => {
  const { id } = parse(IdParam, req.params);
  const { amount } = parse(
    z.object({ amount: z.coerce.number().refine((n) => n !== 0, 'amount must be non-zero').transform(round2) }),
    req.body,
  );
  const ledgerId = lid(req);
  const userId = uid(req);
  const idempotencyKey = extractIdempotencyKey(req);

  const { statusCode, body } = await runIdempotent(
    { ledgerId, actorUserId: userId, endpoint: `goal.contribute:${id}`, key: idempotencyKey, payload: { amount }, statusCode: 200 },
    async (tx) => {
      const [before] = await tx
        .select()
        .from(savingsGoals)
        .where(and(eq(savingsGoals.id, id), eq(savingsGoals.ledgerId, ledgerId)))
        .for('update');
      if (!before) throw notFound('Goal');

      const [after] = await tx
        .update(savingsGoals)
        .set({ currentAmount: sql`greatest(0, ${savingsGoals.currentAmount} + ${amount})` })
        .where(and(eq(savingsGoals.id, id), eq(savingsGoals.ledgerId, ledgerId)))
        .returning();

      await recordAudit(tx, {
        ledgerId,
        actorUserId: userId,
        action: 'goal.contribute',
        entityType: 'goal',
        entityId: id,
        summary: `${amount > 0 ? 'Added' : 'Withdrew'} ${Math.abs(amount)} ${amount > 0 ? 'to' : 'from'} ${after!.name}`,
        changes: { amount, currentAmount: [before.currentAmount, after!.currentAmount] },
      });
      return goalProgress(after!);
    },
  );
  res.status(statusCode).json(body);
});

goalsRouter.delete('/:id', async (req, res) => {
  const { id } = parse(IdParam, req.params);
  const ledgerId = lid(req);
  const userId = uid(req);
  await getDb().transaction(async (tx) => {
    const [row] = await tx
      .delete(savingsGoals)
      .where(and(eq(savingsGoals.id, id), eq(savingsGoals.ledgerId, ledgerId)))
      .returning();
    if (!row) throw notFound('Goal');
    await recordAudit(tx, {
      ledgerId,
      actorUserId: userId,
      action: 'goal.delete',
      entityType: 'goal',
      entityId: id,
      summary: `Deleted goal ${row.name}`,
      changes: { name: row.name, currentAmount: row.currentAmount, targetAmount: row.targetAmount },
    });
  });
  res.status(204).end();
});
