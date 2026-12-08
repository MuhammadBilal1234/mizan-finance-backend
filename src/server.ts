import { createApp } from './app.js';
import { devAuthEnabled, env } from './config/env.js';
import { closeDb } from './db/client.js';

const app = createApp();
const server = app.listen(env.PORT, () => {
  console.log(`Mizan API listening on :${env.PORT} (${env.NODE_ENV})${devAuthEnabled() ? ' [dev auth enabled]' : ''}`);
});

const shutdown = (signal: string) => {
  console.log(`${signal} received, shutting down`);
  server.close(() => {
    closeDb().finally(() => process.exit(0));
  });
  setTimeout(() => process.exit(1), 10_000).unref();
};
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
