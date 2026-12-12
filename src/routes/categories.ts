import { and, asc, countDistinct, eq, lt } from 'drizzle-orm';
import { Router } from 'express';
import { z } from 'zod';
import { getDb } from '../db/client.js';
import { budgets, categories } from '../db/schema.js';
import { currentMonth } from '../lib/dates.js';
import { HttpError, notFound, parse } from '../lib/http.js';
import { enforceLedgerWriteRole, lid, uid } from '../middleware/auth.js';
import { diffFields, recordAudit, type Tx } from '../services/audit.js';

export const IdParam = z.object({ id: z.string().uuid() });
const Hex = z.string().regex(/^#[0-9A-Fa-f]{6}$/, 'Expected #RRGGBB');

const CreateSchema = z.object({
  name: z.string().trim().min(1).max(60),
  type: z.enum(['expense', 'income']),
  icon: z.string().trim().min(1).max(40).default('tag'),
  color: Hex.default('#9AA4B2'),
});
const UpdateSchema = CreateSchema.partial().refine((o) => Object.keys(o).length > 0, 'No fields to update');

/** Throws 400 unless the category exists, belongs to the ledger, and (optionally) matches type. */
export async function assertCategory(
  ledgerId: string,
  categoryId: string,
  type?: 'expense' | 'income',
  tx: Tx = getDb(),
) {
  const [cat] = await tx
    .select()
    .from(categories)
    .where(and(eq(categories.id, categoryId), eq(categories.ledgerId, ledgerId)))
    .limit(1);
  if (!cat) throw new HttpError(400, 'Unknown categoryId');
  if (type && cat.type !== type) throw new HttpError(400, `Category is of type '${cat.type}', expected '${type}'`);
  return cat;
}

export const categoriesRouter = Router();
categoriesRouter.use(enforceLedgerWriteRole);

categoriesRouter.get('/', async (req, res) => {
  const { type } = parse(z.object({ type: z.enum(['expense', 'income']).optional() }), req.query);
  const ledgerId = lid(req);
  const rows = await getDb()
    .select()
    .from(categories)
    .where(and(eq(categories.ledgerId, ledgerId), type ? eq(categories.type, type) : undefined))
    .orderBy(asc(categories.type), asc(categories.createdAt), asc(categories.name));
  res.json({ items: rows });
});

/** Past planned months for this category (the phone warns before deleting such a category). */
categoriesRouter.get('/:id/plan-impact', async (req, res) => {
  const { id } = parse(IdParam, req.params);
  const [row] = await getDb()
    .select({ n: countDistinct(budgets.month) })
    .from(budgets)
    .where(and(eq(budgets.ledgerId, lid(req)), eq(budgets.categoryId, id), lt(budgets.month, currentMonth())));
  res.json({ pastPlanMonths: row?.n ?? 0 });
});

categoriesRouter.post('/', async (req, res) => {
  const body = parse(CreateSchema, req.body);
  const ledgerId = lid(req);
  const userId = uid(req);
  const row = await getDb().transaction(async (tx) => {
    const [created] = await tx.insert(categories).values({ ...body, ledgerId, userId }).returning();
    await recordAudit(tx, {
      ledgerId,
      actorUserId: userId,
      action: 'category.create',
      entityType: 'category',
      entityId: created!.id,
      summary: `Created category ${created!.name}`,
      changes: { name: created!.name, type: created!.type },
    });
    return created!;
  });
  res.status(201).json(row);
});

categoriesRouter.patch('/:id', async (req, res) => {
  const { id } = parse(IdParam, req.params);
  const body = parse(UpdateSchema, req.body);
  const ledgerId = lid(req);
  const userId = uid(req);
  const row = await getDb().transaction(async (tx) => {
    const [before] = await tx
      .select()
      .from(categories)
      .where(and(eq(categories.id, id), eq(categories.ledgerId, ledgerId)))
      .for('update');
    if (!before) throw notFound('Category');
    const [updated] = await tx
      .update(categories)
      .set(body)
      .where(and(eq(categories.id, id), eq(categories.ledgerId, ledgerId)))
      .returning();
    const changes = diffFields(before, updated!, ['name', 'type', 'icon', 'color']);
    if (changes) {
      await recordAudit(tx, {
        ledgerId,
        actorUserId: userId,
        action: 'category.update',
        entityType: 'category',
        entityId: id,
        summary: `Updated category ${updated!.name}`,
        changes,
      });
    }
    return updated!;
  });
  res.json(row);
});

categoriesRouter.delete('/:id', async (req, res) => {
  const { id } = parse(IdParam, req.params);
  const ledgerId = lid(req);
  const userId = uid(req);
  // Transactions keep their history (category_id -> NULL); budgets cascade.
  await getDb().transaction(async (tx) => {
    const [deleted] = await tx
      .delete(categories)
      .where(and(eq(categories.id, id), eq(categories.ledgerId, ledgerId)))
      .returning();
    if (!deleted) throw notFound('Category');
    await recordAudit(tx, {
      ledgerId,
      actorUserId: userId,
      action: 'category.delete',
      entityType: 'category',
      entityId: id,
      summary: `Deleted category ${deleted.name}`,
      changes: { name: deleted.name, type: deleted.type },
    });
  });
  res.status(204).end();
});
