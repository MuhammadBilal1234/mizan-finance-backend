import { Router } from 'express';
import { z } from 'zod';
import { parse } from '../lib/http.js';
import { lid } from '../middleware/auth.js';
import { loadSubscriptionSuggestions, loadUpcomingBills } from '../services/bills.js';

/** YYYY-MM-DD that is also a real calendar date (years 1970-8999). */
const DateParam = z
  .string()
  // Years 1970-8999 keep the lookback start and the window end inside 4-digit years.
  .regex(/^(19[7-9]\d|[2-8]\d{3})-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/, 'Expected YYYY-MM-DD')
  .refine((s) => {
    const [y, m, d] = s.split('-').map(Number);
    return new Date(Date.UTC(y!, m! - 1, d!)).getUTCDate() === d;
  }, 'Invalid calendar date');

const UpcomingQuery = z.object({
  days: z.coerce.number().int().min(1).max(366).default(30),
  asOf: DateParam.optional(),
});

const SuggestionsQuery = z.object({ asOf: DateParam.optional() });

const todayUtc = (): string => new Date().toISOString().slice(0, 10);

/** Read-only: available to every member of the resolved ledger. */
export const billsRouter = Router();

billsRouter.get('/upcoming', async (req, res) => {
  const q = parse(UpcomingQuery, req.query);
  res.json(await loadUpcomingBills(lid(req), q.asOf ?? todayUtc(), q.days));
});

billsRouter.get('/suggestions', async (req, res) => {
  const q = parse(SuggestionsQuery, req.query);
  res.json({ items: await loadSubscriptionSuggestions(lid(req), q.asOf ?? todayUtc()) });
});
