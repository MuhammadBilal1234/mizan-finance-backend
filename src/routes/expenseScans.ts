import { Router } from 'express';
import { z } from 'zod';
import { parse } from '../lib/http.js';
import { uid } from '../middleware/auth.js';
import { assertImage, readExpenseList, scanConfigured, unavailable } from '../services/expenseScan.js';
import { currentQuota, refundScan, reserveScan } from '../services/scanQuota.js';

const ScanBody = z.object({
  imageBase64: z.string().min(1).max(900_000),
  mimeType: z.enum(['image/jpeg', 'image/png']),
  categories: z.array(z.string().trim().min(1).max(60)).max(80),
});

export const expenseScansRouter = Router();

expenseScansRouter.get('/quota', async (req, res) => {
  res.json(await currentQuota(uid(req), req.auth!.personalLedgerId));
});

expenseScansRouter.post('/', async (req, res) => {
  const body = parse(ScanBody, req.body);
  if (!scanConfigured()) throw unavailable();
  assertImage(body.imageBase64, body.mimeType);

  const userId = uid(req);
  const ledgerId = req.auth!.personalLedgerId;
  const reservation = await reserveScan(userId, ledgerId);
  try {
    const items = await readExpenseList({ ...body, categories: [...new Set(body.categories)] });
    res.json({ items, quota: reservation.quota });
  } catch (err) {
    await refundScan(userId, ledgerId, reservation.key);
    throw err;
  }
});
