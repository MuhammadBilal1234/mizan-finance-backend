import { and, asc, eq } from 'drizzle-orm';
import { Router } from 'express';
import { z } from 'zod';
import { getDb } from '../db/client.js';
import { categories } from '../db/schema.js';
import { HttpError, notFound, parse } from '../lib/http.js';
import { uid } from '../middleware/auth.js';

export const IdParam = z.object({ id: z.string().uuid() });
const Hex = z.string().regex(/^#[0-9A-Fa-f]{6}$/, 'Expected #RRGGBB');

const CreateSchema = z.object({
  name: z.string().trim().min(1).max(60),
  type: z.enum(['expense', 'income']),
  icon: z.string().trim().min(1).max(40).default('tag'),
  color: Hex.default('#9AA4B2'),
});
const UpdateSchema = CreateSchema.partial().refine((o) => Object.keys(o).length > 0, 'No fields to update');

/** Throws 400 unless the category exists, belongs to the user, and (optionally) matches type. */
export async function assertCategory(userId: string, categoryId: string, type?: 'expense' | 'income') {
  const [cat] = await getDb()
    .select()
    .from(categories)
    .where(and(eq(categories.id, categoryId), eq(categories.userId, userId)))
    .limit(1);
  if (!cat) throw new HttpError(400, 'Unknown categoryId');
  if (type && cat.type !== type) throw new HttpError(400, `Category is of type '${cat.type}', expected '${type}'`);
  return cat;
}

export const categoriesRouter = Router();

categoriesRouter.get('/', async (req, res) => {
  const { type } = parse(z.object({ type: z.enum(['expense', 'income']).optional() }), req.query);
  const userId = uid(req);
  const rows = await getDb()
    .select()
    .from(categories)
    .where(and(eq(categories.userId, userId), type ? eq(categories.type, type) : undefined))
    .orderBy(asc(categories.type), asc(categories.createdAt), asc(categories.name));
  res.json({ items: rows });
});

categoriesRouter.post('/', async (req, res) => {
  const body = parse(CreateSchema, req.body);
  const [row] = await getDb().insert(categories).values({ ...body, userId: uid(req) }).returning();
  res.status(201).json(row);
});

categoriesRouter.patch('/:id', async (req, res) => {
  const { id } = parse(IdParam, req.params);
  const body = parse(UpdateSchema, req.body);
  const [row] = await getDb()
    .update(categories)
    .set(body)
    .where(and(eq(categories.id, id), eq(categories.userId, uid(req))))
    .returning();
  if (!row) throw notFound('Category');
  res.json(row);
});

categoriesRouter.delete('/:id', async (req, res) => {
  const { id } = parse(IdParam, req.params);
  // Transactions keep their history (category_id -> NULL); budgets cascade.
  const [row] = await getDb()
    .delete(categories)
    .where(and(eq(categories.id, id), eq(categories.userId, uid(req))))
    .returning({ id: categories.id });
  if (!row) throw notFound('Category');
  res.status(204).end();
});
