import { config } from './config';
import { logger } from './logger';
import { runMigrations } from './migrate';

const cfg = config();
runMigrations(cfg.MIGRATION_DATABASE_URL ?? cfg.DATABASE_URL)
  .then(() => process.exit(0))
  .catch((err) => { logger.error({ err }, 'Migration failed'); process.exit(1); });
