import { Router } from 'express';
import { z } from 'zod';
import { parse } from '../lib/http.js';
import { lid } from '../middleware/auth.js';
import { getNetWorthHistory } from '../services/netWorthHistory.js';

const HistoryQuery = z.object({
  range: z.enum(['6m', '1y', 'all']).default('6m'),
});

/** Read-only for every ledger role; past snapshots are written internally on first read. */
export const netWorthRouter = Router();

netWorthRouter.get('/history', async (req, res) => {
  const q = parse(HistoryQuery, req.query);
  res.setHeader('Cache-Control', 'private, no-store');
  res.json(await getNetWorthHistory(lid(req), q.range));
});
