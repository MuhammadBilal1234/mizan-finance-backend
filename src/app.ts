import compression from 'compression';
import cors from 'cors';
import express, { Router } from 'express';
import helmet from 'helmet';
import morgan from 'morgan';
import { sql } from 'drizzle-orm';
import { env } from './config/env.js';
import { getDb } from './db/client.js';
import { attachPersonalLedger, requireAuth } from './middleware/auth.js';
import { errorHandler, notFoundHandler } from './middleware/errors.js';
import { accountsRouter } from './routes/accounts.js';
import { analyticsRouter } from './routes/analytics.js';
import { assetsRouter } from './routes/assets.js';
import { billsRouter } from './routes/bills.js';
import { budgetsRouter } from './routes/budgets.js';
import { categoriesRouter } from './routes/categories.js';
import { expenseScansRouter } from './routes/expenseScans.js';
import { goalsRouter } from './routes/goals.js';
import { importsRouter } from './routes/imports.js';
import { invitesRouter } from './routes/invites.js';
import { ledgersRouter } from './routes/ledgers.js';
import { loansRouter } from './routes/loans.js';
import { meRouter } from './routes/me.js';
import { monthPlansRouter } from './routes/monthPlans.js';
import { netWorthRouter } from './routes/netWorth.js';
import { transactionsRouter } from './routes/transactions.js';
import { transfersRouter } from './routes/transfers.js';

const startedAt = Date.now();

export function createApp() {
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', 1);
  app.use(helmet());
  app.use(
    cors({
      origin: env.CORS_ORIGINS ? env.CORS_ORIGINS.split(',').map((s) => s.trim()) : true,
      allowedHeaders: [
        'Authorization',
        'Content-Type',
        'Idempotency-Key',
        'x-dev-user-id',
        'x-dev-user-email',
        'x-dev-user-name',
      ],
    }),
  );
  // xlsx is already a zip archive; recompressing wastes CPU.
  app.use(
    compression({
      filter: (req, res) => !String(res.getHeader('Content-Type') ?? '').includes('spreadsheetml') && compression.filter(req, res),
    }),
  );
  app.use(express.json({ limit: '1mb' }));
  if (env.NODE_ENV !== 'test') app.use(morgan(env.NODE_ENV === 'production' ? 'combined' : 'dev'));

  app.get('/health', async (_req, res) => {
    const uptimeSeconds = Math.round((Date.now() - startedAt) / 1000);
    try {
      const t0 = Date.now();
      await getDb().execute(sql`select 1`);
      res.json({ status: 'ok', db: 'up', dbLatencyMs: Date.now() - t0, uptimeSeconds, timestamp: new Date().toISOString() });
    } catch {
      res.status(503).json({ status: 'degraded', db: 'down', uptimeSeconds, timestamp: new Date().toISOString() });
    }
  });

  const api = Router();
  api.use(requireAuth);
  api.use('/me', meRouter);
  api.use('/ledgers', ledgersRouter);
  api.use('/invites', invitesRouter);
  api.use('/expense-scans', expenseScansRouter);

  // Legacy unscoped endpoints stay permanently pinned to the caller's personal ledger.
  const personal = Router();
  personal.use(attachPersonalLedger);
  personal.use('/categories', categoriesRouter);
  personal.use('/accounts', accountsRouter);
  personal.use('/transfers', transfersRouter);
  personal.use('/transactions', transactionsRouter);
  personal.use('/imports', importsRouter);
  personal.use('/budgets', budgetsRouter);
personal.use('/month-plans', monthPlansRouter);
  personal.use('/loans', loansRouter);
  personal.use('/assets', assetsRouter);
  personal.use('/goals', goalsRouter);
  personal.use('/analytics', analyticsRouter);
  personal.use('/bills', billsRouter);
  personal.use('/net-worth', netWorthRouter);
  api.use(personal);

  app.use('/api/v1', api);

  app.use(notFoundHandler);
  app.use(errorHandler);
  return app;
}
