import { and, desc, eq, isNull } from 'drizzle-orm';
import { Router } from 'express';
import { z } from 'zod';
import { getDb } from '../db/client.js';
import { ASSET_CLASSES, assetsInvestments, type Asset } from '../db/schema.js';
import { notFound, parse } from '../lib/http.js';
import { round2 } from '../lib/money.js';
import { enforceLedgerWriteRole, lid, uid } from '../middleware/auth.js';
import { diffFields, recordAudit } from '../services/audit.js';
import { upsertValuation } from '../services/valuations.js';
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

/** Active (non-disposed) asset in the ledger. */
const activeAsset = (id: string, ledgerId: string) =>
  and(eq(assetsInvestments.id, id), eq(assetsInvestments.ledgerId, ledgerId), isNull(assetsInvestments.disposedAt));

export const assetsRouter = Router();
assetsRouter.use(enforceLedgerWriteRole);

assetsRouter.get('/', async (req, res) => {
  const rows = await getDb()
    .select()
    .from(assetsInvestments)
    .where(and(eq(assetsInvestments.ledgerId, lid(req)), isNull(assetsInvestments.disposedAt)))
    .orderBy(desc(assetsInvestments.currentValue));
  res.json({ items: rows.map(withGain), ...portfolioSummary(rows) });
});

assetsRouter.get('/:id', async (req, res) => {
  const { id } = parse(IdParam, req.params);
  const [row] = await getDb()
    .select()
    .from(assetsInvestments)
    .where(activeAsset(id, lid(req)));
  if (!row) throw notFound('Asset');
  res.json(withGain(row));
});

assetsRouter.post('/', async (req, res) => {
  const body = parse(CreateSchema, req.body);
  const ledgerId = lid(req);
  const userId = uid(req);
  const row = await getDb().transaction(async (tx) => {
    const [created] = await tx
      .insert(assetsInvestments)
      .values({ ...body, symbol: body.symbol ?? null, notes: body.notes ?? null, ledgerId, userId })
      .returning();
    await upsertValuation(tx, created!, created!.lastValuedAt);
    await recordAudit(tx, {
      ledgerId,
      actorUserId: userId,
      action: 'asset.create',
      entityType: 'asset',
      entityId: created!.id,
      summary: `Added asset ${created!.name} (${created!.currentValue})`,
      changes: { name: created!.name, assetClass: created!.assetClass, currentValue: created!.currentValue },
    });
    return created!;
  });
  res.status(201).json(withGain(row));
});

assetsRouter.patch('/:id', async (req, res) => {
  const { id } = parse(IdParam, req.params);
  const body = parse(UpdateSchema, req.body);
  const ledgerId = lid(req);
  const userId = uid(req);
  const row = await getDb().transaction(async (tx) => {
    const [before] = await tx
      .select()
      .from(assetsInvestments)
      .where(activeAsset(id, ledgerId))
      .for('update');
    if (!before) throw notFound('Asset');

    const revalued = body.currentValue !== undefined || body.quantity !== undefined || body.costBasis !== undefined;
    const now = new Date();
    const [after] = await tx
      .update(assetsInvestments)
      .set(revalued ? { ...body, lastValuedAt: now } : body)
      .where(and(eq(assetsInvestments.id, id), eq(assetsInvestments.ledgerId, ledgerId)))
      .returning();
    if (revalued) await upsertValuation(tx, after!, now);

    const changes = diffFields(before, after!, [
      'name',
      'symbol',
      'assetClass',
      'quantity',
      'costBasis',
      'currentValue',
    ]);
    if (changes) {
      await recordAudit(tx, {
        ledgerId,
        actorUserId: userId,
        action: 'asset.update',
        entityType: 'asset',
        entityId: id,
        summary: `Updated asset ${after!.name}`,
        changes,
      });
    }
    return after!;
  });
  res.json(withGain(row));
});

assetsRouter.delete('/:id', async (req, res) => {
  const { id } = parse(IdParam, req.params);
  const ledgerId = lid(req);
  const userId = uid(req);
  await getDb().transaction(async (tx) => {
    // Soft-dispose: keeps the asset's valuation history for reports and the net-worth trend.
    const now = new Date();
    const [before] = await tx.select().from(assetsInvestments).where(activeAsset(id, ledgerId)).for('update');
    if (!before) throw notFound('Asset');
    const [row] = await tx
      .update(assetsInvestments)
      .set({ disposedAt: now, currentValue: 0, lastValuedAt: now })
      .where(activeAsset(id, ledgerId))
      .returning();
    await upsertValuation(tx, { ...row!, quantity: 0, costBasis: 0 }, now);
    await recordAudit(tx, {
      ledgerId,
      actorUserId: userId,
      action: 'asset.delete',
      entityType: 'asset',
      entityId: id,
      summary: `Deleted asset ${before.name}`,
      changes: { name: before.name, currentValue: before.currentValue },
    });
  });
  res.status(204).end();
});
