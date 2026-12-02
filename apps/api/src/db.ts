import pg from 'pg';
import { config } from './config';
import { logger } from './logger';

// Keep NUMERIC / BIGINT as strings: money and quantities must never go through floating point.
let pool: pg.Pool | undefined;

export function getPool(): pg.Pool {
  if (!pool) {
    const cfg = config();
    pool = new pg.Pool({
      connectionString: cfg.DATABASE_URL,
      max: cfg.DB_POOL_MAX,
      idleTimeoutMillis: 30_000,
      connectionTimeoutMillis: 10_000,
    });
    pool.on('error', (err) => logger.error({ err }, 'Unexpected idle PG client error'));
  }
  return pool;
}

export async function closePool() {
  if (pool) {
    await pool.end();
    pool = undefined;
  }
}

export type Db = pg.PoolClient;

/** Plain query on a pooled connection (no tenant context: only for global tables like users). */
export function query<T extends pg.QueryResultRow = any>(text: string, params?: unknown[]) {
  return getPool().query<T>(text, params as any[]);
}

/** Run `fn` inside a transaction with a trusted, transaction-local tenant id for RLS. */
export async function withTenant<T>(businessId: string, fn: (db: Db) => Promise<T>): Promise<T> {
  const client = await getPool().connect();
  try {
    await client.query('BEGIN');
    await client.query("SELECT set_config('app.business_id', $1, true)", [businessId]);
    await client.query("SET LOCAL statement_timeout = '20s'"); // set per-tx: poolers reject it as a startup parameter
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    try { await client.query('ROLLBACK'); } catch { /* connection may already be broken */ }
    throw err;
  } finally {
    client.release();
  }
}

/** Transaction without tenant context (global tables). */
export async function withTx<T>(fn: (db: Db) => Promise<T>): Promise<T> {
  const client = await getPool().connect();
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    try { await client.query('ROLLBACK'); } catch { /* ignore */ }
    throw err;
  } finally {
    client.release();
  }
}
