import { and, desc, eq } from 'drizzle-orm';
import { Router } from 'express';
import { z } from 'zod';
import { getDb } from '../db/client.js';
import { ASSET_CLASSES, assetsInvestments, type Asset } from '../db/schema.js';
import { notFound, parse } from '../lib/http.js';
import { round2 } from '../lib/money.js';
import { uid } from '../middleware/auth.js';
import { IdParam } from './categories.js';

const Money = z.coerce.number().nonnegative().max(999_999_999_999).transform(round2);

const CreateSchema = z.object({
  name: z.string().trim().min(1).max(80),
  symbol: z.string().trim().max(20).nullish(),
  assetClass: z.enum(ASSET_CLASSES).default('other'),
  quantity: z.coerce.number().positive().max(1e12).default(1),
  costBasis: Money,
  currentValue: Money,
  notes: z.string().trim().max(1000).nullish(),
});
const UpdateSchema = z
  .object({
    name: z.string().trim().min(1).max(80),
    symbol: z.string().trim().max(20).nullable(),
    assetClass: z.enum(ASSET_CLASSES),
    quantity: z.coerce.number().positive().max(1e12),
    costBasis: Money,
    currentValue: Money,
    notes: z.string().trim().max(1000).nullable(),
  })
  .partial()
  .refine((o) => Object.keys(o).length > 0, 'No fields to update');

const withGain = (a: Asset) => {
  const gain = round2(a.currentValue - a.costBasis);
  return { ...a, gain, roiPercent: a.costBasis > 0 ? round2((gain / a.costBasis) * 100) : 0 };
};

/** Portfolio totals and allocation by asset class (sorted by value desc). */
export function portfolioSummary(items: Asset[]) {
  const totalValue = round2(items.reduce((s, a) => s + a.currentValue, 0));
  const totalCostBasis = round2(items.reduce((s, a) => s + a.costBasis, 0));
  const totalGain = round2(totalValue - totalCostBasis);
  const byClass = new Map<string, { value: number; costBasis: number; count: number }>();
  for (const a of items) {
    const c = byClass.get(a.assetClass) ?? { value: 0, costBasis: 0, count: 0 };
    c.value += a.currentValue;
    c.costBasis += a.costBasis;
    c.count++;
    byClass.set(a.assetClass, c);
  }
  const allocationByClass = [...byClass.entries()]
    .map(([assetClass, c]) => ({
      assetClass,
      value: round2(c.value),
      costBasis: round2(c.costBasis),
      count: c.count,
      percent: totalValue > 0 ? round2((c.value / totalValue) * 100) : 0,
    }))
    .sort((a, b) => b.value - a.value);
  return {
    totalValue,
    totalCostBasis,
    totalGain,
    roiPercent: totalCostBasis > 0 ? round2((totalGain / totalCostBasis) * 100) : 0,
    allocationByClass,
  };
}

export const assetsRouter = Router();

assetsRouter.get('/', async (req, res) => {
  const rows = await getDb()
    .select()
    .from(assetsInvestments)
    .where(eq(assetsInvestments.userId, uid(req)))
    .orderBy(desc(assetsInvestments.currentValue));
  res.json({ items: rows.map(withGain), ...portfolioSummary(rows) });
});

assetsRouter.get('/:id', async (req, res) => {
  const { id } = parse(IdParam, req.params);
  const [row] = await getDb()
    .select()
    .from(assetsInvestments)
    .where(and(eq(assetsInvestments.id, id), eq(assetsInvestments.userId, uid(req))));
  if (!row) throw notFound('Asset');
  res.json(withGain(row));
});

assetsRouter.post('/', async (req, res) => {
  const body = parse(CreateSchema, req.body);
  const [row] = await getDb()
    .insert(assetsInvestments)
    .values({ ...body, symbol: body.symbol ?? null, notes: body.notes ?? null, userId: uid(req) })
    .returning();
  res.status(201).json(withGain(row!));
});

assetsRouter.patch('/:id', async (req, res) => {
  const { id } = parse(IdParam, req.params);
  const body = parse(UpdateSchema, req.body);
  const patch = body.currentValue !== undefined ? { ...body, lastValuedAt: new Date() } : body;
  const [row] = await getDb()
    .update(assetsInvestments)
    .set(patch)
    .where(and(eq(assetsInvestments.id, id), eq(assetsInvestments.userId, uid(req))))
    .returning();
  if (!row) throw notFound('Asset');
  res.json(withGain(row));
});

assetsRouter.delete('/:id', async (req, res) => {
  const { id } = parse(IdParam, req.params);
  const [row] = await getDb()
    .delete(assetsInvestments)
    .where(and(eq(assetsInvestments.id, id), eq(assetsInvestments.userId, uid(req))))
    .returning({ id: assetsInvestments.id });
  if (!row) throw notFound('Asset');
  res.status(204).end();
});
