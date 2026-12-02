import pg from 'pg';
import { runMigrations } from '../src/migrate';

/** Fresh schema + all migrations on every run. Runtime role (yc_app) is a NON-owner so RLS is really enforced. */
export default async function setup() {
  const owner = process.env.MIGRATION_DATABASE_URL ?? 'postgres://yc_owner:owner_pw@127.0.0.1:5432/yapecool_test';
  const c = new pg.Client({ connectionString: owner });
  await c.connect();
  await c.query('DROP SCHEMA IF EXISTS public CASCADE; CREATE SCHEMA public;');
  await c.query('CREATE EXTENSION IF NOT EXISTS citext; CREATE EXTENSION IF NOT EXISTS pgcrypto;');
  await c.end();
  await runMigrations(owner);
  const c2 = new pg.Client({ connectionString: owner });
  await c2.connect();
  await c2.query('GRANT USAGE ON SCHEMA public TO yc_app; GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO yc_app; GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA public TO yc_app;');
  await c2.end();
}
