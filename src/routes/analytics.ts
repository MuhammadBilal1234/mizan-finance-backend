import { Router } from 'express';
import { z } from 'zod';
import { getDb } from '../db/client.js';
import { currentMonth, MonthSchema, PERIOD_KEYS, resolvePeriod, shiftMonth } from '../lib/dates.js';
import { HttpError, parse } from '../lib/http.js';
import { lid, requireRole, uid } from '../middleware/auth.js';
import { categoryAmounts, EXPORT_LIMITS, exportAll, monthTotals, overview, transactionsCsv, trends } from '../services/analytics.js';
import { recordAudit } from '../services/audit.js';
import { compareMonths } from '../services/compare.js';
import { allTimePeriod, buildWorkbookBuffer } from '../services/excelExport.js';
import { buildSnapshot } from '../services/snapshot.js';
import { netWorthSeries } from '../services/valuations.js';

const XLSX_TYPE = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';

export const analyticsRouter = Router();

analyticsRouter.get('/overview', async (req, res) => {
  const { month } = parse(z.object({ month: MonthSchema.default(() => currentMonth()) }), req.query);
  res.json(await overview(lid(req), month));
});

analyticsRouter.get('/compare', async (req, res) => {
  const cur = currentMonth();
  const { monthA, monthB } = parse(
    z.object({ monthA: MonthSchema.default(() => shiftMonth(cur, -1)), monthB: MonthSchema.default(() => cur) }),
    req.query,
  );
  const ledgerId = lid(req);
  const [tA, tB, cA, cB] = await Promise.all([
    monthTotals(ledgerId, monthA),
    monthTotals(ledgerId, monthB),
    categoryAmounts(ledgerId, monthA),
    categoryAmounts(ledgerId, monthB),
  ]);
  res.json(compareMonths(monthA, monthB, tA, tB, cA, cB));
});

analyticsRouter.get('/trends', async (req, res) => {
  const { months, endMonth } = parse(
    z.object({ months: z.coerce.number().int().min(1).max(36).default(6), endMonth: MonthSchema.optional() }),
    req.query,
  );
  res.json(await trends(lid(req), months, endMonth));
});

const exportedAudit = (ledgerId: string, actorUserId: string, format: string, period: string) =>
  recordAudit(getDb(), {
    ledgerId,
    actorUserId,
    action: 'ledger.exported',
    entityType: 'ledger',
    entityId: ledgerId,
    summary: `Exported ledger data (${format.toUpperCase()}, ${period})`,
    changes: { format, period },
  });

/** Read-only report data for the on-device PDF; any member (viewer+) may generate it. */
analyticsRouter.get('/snapshot', async (req, res) => {
  const { period } = parse(z.object({ period: z.enum(PERIOD_KEYS).default('month') }), req.query);
  const ledgerId = lid(req);
  const snapshot = await buildSnapshot(ledgerId, period);
  await exportedAudit(ledgerId, uid(req), 'pdf', period);
  res.set('Cache-Control', 'no-store').json(snapshot);
});

analyticsRouter.get('/export', requireRole('editor'), async (req, res) => {
  const { format, period } = parse(
    z.object({
      format: z.enum(['json', 'csv', 'xlsx']).default('json'),
      period: z.enum(['all', ...PERIOD_KEYS]).default('all'),
    }),
    req.query,
  );
  const ledgerId = lid(req);
  const now = new Date();
  const fixed = period === 'all' ? null : resolvePeriod(period, now);
  // A fixed period's months are known up front, so its net-worth series loads alongside the data.
  const [data, fixedWorth] = await Promise.all([
    exportAll(ledgerId, period, now),
    fixed && format === 'xlsx' ? netWorthSeries(ledgerId, fixed.months, now) : null,
  ]);
  const stamp = now.toISOString().slice(0, 10);

  let body: Buffer;
  let type: string;
  let filename: string;
  if (format === 'xlsx') {
    const p = fixed ?? allTimePeriod(data, now);
    const netWorth = fixedWorth ?? (await netWorthSeries(ledgerId, p.months, now));
    body = await buildWorkbookBuffer({ data, period: p, netWorth, generatedAt: now });
    type = XLSX_TYPE;
    filename = `mizan-report-${period}-${stamp}.xlsx`;
  } else if (format === 'csv') {
    body = Buffer.from(transactionsCsv(data.transactions, data.accounts), 'utf8');
    type = 'text/csv; charset=utf-8';
    filename = `mizan-transactions-${stamp}.csv`;
  } else {
    body = Buffer.from(JSON.stringify(data), 'utf8');
    type = 'application/json; charset=utf-8';
    filename = `mizan-export-${stamp}.json`;
  }
  if (body.length > EXPORT_LIMITS.maxBytes) throw new HttpError(413, 'Export is too large; choose a shorter period');

  // Audit only once the file has built successfully.
  await exportedAudit(ledgerId, uid(req), format, period);
  res
    .status(200)
    .set({
      'Content-Type': type,
      'Content-Length': String(body.length),
      'Content-Disposition': `attachment; filename="${filename}"`,
      'Cache-Control': 'no-store',
    })
    .end(body);
});
