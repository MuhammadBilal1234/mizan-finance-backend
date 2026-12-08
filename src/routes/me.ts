import { count, eq } from 'drizzle-orm';
import { Router } from 'express';
import { z } from 'zod';
import { getDb } from '../db/client.js';
import { assetsInvestments, budgets, categories, loans, savingsGoals, transactions, users } from '../db/schema.js';
import { notFound, parse } from '../lib/http.js';
import { round2 } from '../lib/money.js';
import { uid } from '../middleware/auth.js';
import { seedDemo } from '../services/demo.js';

const UpdateSchema = z
  .object({
    fullName: z.string().trim().min(1).max(120).nullable(),
    currency: z
      .string()
      .trim()
      .regex(/^[A-Za-z]{3}$/, 'Expected ISO-4217 code')
      .transform((s) => s.toUpperCase()),
    monthlyIncomeGoal: z.coerce.number().nonnegative().max(999_999_999_999).transform(round2).nullable(),
  })
  .partial()
  .refine((o) => Object.keys(o).length > 0, 'No fields to update');

async function profile(userId: string) {
  const db = getDb();
  const countOf = async (table: typeof transactions | typeof categories | typeof budgets | typeof loans | typeof assetsInvestments | typeof savingsGoals) =>
    (await db.select({ n: count() }).from(table).where(eq(table.userId, userId)))[0]?.n ?? 0;
  const [user] = await db.select().from(users).where(eq(users.id, userId));
  if (!user) throw notFound('User');
  const [tx, cat, bud, ln, as, gl] = await Promise.all([
    countOf(transactions),
    countOf(categories),
    countOf(budgets),
    countOf(loans),
    countOf(assetsInvestments),
    countOf(savingsGoals),
  ]);
  const { clerkId: _omit, ...safe } = user;
  return {
    ...safe,
    counts: { transactions: tx, categories: cat, budgets: bud, loans: ln, assets: as, goals: gl },
  };
}

export const meRouter = Router();

meRouter.get('/', async (req, res) => {
  res.json(await profile(uid(req)));
});

meRouter.patch('/', async (req, res) => {
  const body = parse(UpdateSchema, req.body);
  const userId = uid(req);
  await getDb()
    .update(users)
    .set({ ...body, updatedAt: new Date() })
    .where(eq(users.id, userId));
  res.json(await profile(userId));
});

meRouter.post('/seed-demo', async (req, res) => {
  const summary = await seedDemo(uid(req));
  res.status(201).json({ seeded: true, summary });
});
