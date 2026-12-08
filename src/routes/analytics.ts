import { Router } from 'express';
import { z } from 'zod';
import { currentMonth, MonthSchema, shiftMonth } from '../lib/dates.js';
import { parse } from '../lib/http.js';
import { uid } from '../middleware/auth.js';
import { categoryAmounts, exportAll, monthTotals, overview, transactionsCsv, trends } from '../services/analytics.js';
import { compareMonths } from '../services/compare.js';

export const analyticsRouter = Router();

analyticsRouter.get('/overview', async (req, res) => {
  const { month } = parse(z.object({ month: MonthSchema.default(() => currentMonth()) }), req.query);
  res.json(await overview(uid(req), month));
});

analyticsRouter.get('/compare', async (req, res) => {
  const cur = currentMonth();
  const { monthA, monthB } = parse(
    z.object({ monthA: MonthSchema.default(() => shiftMonth(cur, -1)), monthB: MonthSchema.default(() => cur) }),
    req.query,
  );
  const userId = uid(req);
  const [tA, tB, cA, cB] = await Promise.all([
    monthTotals(userId, monthA),
    monthTotals(userId, monthB),
    categoryAmounts(userId, monthA),
    categoryAmounts(userId, monthB),
  ]);
  res.json(compareMonths(monthA, monthB, tA, tB, cA, cB));
});

analyticsRouter.get('/trends', async (req, res) => {
  const { months, endMonth } = parse(
    z.object({ months: z.coerce.number().int().min(1).max(36).default(6), endMonth: MonthSchema.optional() }),
    req.query,
  );
  res.json(await trends(uid(req), months, endMonth));
});

analyticsRouter.get('/export', async (req, res) => {
  const { format } = parse(z.object({ format: z.enum(['csv', 'json']).default('json') }), req.query);
  const data = await exportAll(uid(req));
  const stamp = new Date().toISOString().slice(0, 10);
  if (format === 'csv') {
    res
      .type('text/csv; charset=utf-8')
      .attachment(`mizan-transactions-${stamp}.csv`)
      .send(transactionsCsv(data.transactions));
    return;
  }
  res.attachment(`mizan-export-${stamp}.json`).json(data);
});
