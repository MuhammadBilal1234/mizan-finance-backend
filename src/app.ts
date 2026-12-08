import compression from 'compression';
import cors from 'cors';
import express, { Router } from 'express';
import helmet from 'helmet';
import morgan from 'morgan';
import { sql } from 'drizzle-orm';
import { env } from './config/env.js';
import { getDb } from './db/client.js';
import { requireAuth } from './middleware/auth.js';
import { errorHandler, notFoundHandler } from './middleware/errors.js';
import { analyticsRouter } from './routes/analytics.js';
import { assetsRouter } from './routes/assets.js';
import { budgetsRouter } from './routes/budgets.js';
import { categoriesRouter } from './routes/categories.js';
import { goalsRouter } from './routes/goals.js';
import { loansRouter } from './routes/loans.js';
import { meRouter } from './routes/me.js';
import { transactionsRouter } from './routes/transactions.js';

const startedAt = Date.now();

export function createApp() {
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', 1);
  app.use(helmet());
  app.use(
    cors({
      origin: env.CORS_ORIGINS ? env.CORS_ORIGINS.split(',').map((s) => s.trim()) : true,
      allowedHeaders: ['Authorization', 'Content-Type', 'x-dev-user-id', 'x-dev-user-email', 'x-dev-user-name'],
    }),
  );
  app.use(compression());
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
  api.use('/categories', categoriesRouter);
  api.use('/transactions', transactionsRouter);
  api.use('/budgets', budgetsRouter);
  api.use('/loans', loansRouter);
  api.use('/assets', assetsRouter);
  api.use('/goals', goalsRouter);
  api.use('/analytics', analyticsRouter);
  app.use('/api/v1', api);

  app.use(notFoundHandler);
  app.use(errorHandler);
  return app;
}
