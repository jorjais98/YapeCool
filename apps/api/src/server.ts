import { createApp } from './app';
import { config } from './config';
import { closePool, query } from './db';
import { logger } from './logger';
import { runMigrations } from './migrate';

async function main() {
  const cfg = config();
  if (cfg.RUN_MIGRATIONS_ON_START) {
    await runMigrations(cfg.MIGRATION_DATABASE_URL ?? cfg.DATABASE_URL);
  }
  await query('SELECT 1'); // fail fast if the database is unreachable
  const app = createApp();
  const server = app.listen(cfg.PORT, () => logger.info({ port: cfg.PORT, env: cfg.NODE_ENV }, 'YapeCool API listening'));
  server.keepAliveTimeout = 65_000; // above typical proxy idle timeouts
  server.headersTimeout = 66_000;

  const shutdown = (signal: string) => {
    logger.info({ signal }, 'Shutting down');
    server.close(async () => { await closePool(); process.exit(0); });
    setTimeout(() => process.exit(1), 10_000).unref();
  };
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
}

process.on('unhandledRejection', (err) => logger.error({ err }, 'Unhandled rejection'));
main().catch((err) => { logger.error({ err }, 'Fatal startup error'); process.exit(1); });
