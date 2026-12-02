import type { Db } from '../db';
import { sha256 } from './crypto';
import { HttpError, unprocessable } from './errors';

export interface IdemResult<T> { status: number; body: T; replayed: boolean }

/**
 * Executes `work` at most once per (business, scope, key). A replay with the same payload returns
 * the stored response; a replay with a different payload is rejected (422).
 * Must run inside the same tenant transaction as `work`, so the key and its effects commit atomically.
 */
export async function withIdempotency<T>(
  db: Db, businessId: string, scope: string, key: string | undefined, payload: unknown,
  work: () => Promise<{ status: number; body: T }>,
): Promise<IdemResult<T>> {
  if (!key || key.length < 8 || key.length > 128) {
    throw unprocessable('Se requiere el encabezado Idempotency-Key (8 a 128 caracteres)');
  }
  const hash = sha256(JSON.stringify(payload));
  const ins = await db.query(
    `INSERT INTO idempotency_keys (business_id, scope, key, request_hash) VALUES ($1,$2,$3,$4)
     ON CONFLICT (business_id, scope, key) DO NOTHING RETURNING key`,
    [businessId, scope, key, hash],
  );
  if (ins.rowCount === 0) {
    const { rows } = await db.query(
      `SELECT request_hash, response_status, response_body FROM idempotency_keys WHERE business_id=$1 AND scope=$2 AND key=$3`,
      [businessId, scope, key],
    );
    const row = rows[0];
    if (!row || row.request_hash !== hash) {
      throw new HttpError(422, 'idempotency_key_reuse', 'Idempotency-Key ya fue usada con datos distintos');
    }
    return { status: row.response_status ?? 200, body: row.response_body as T, replayed: true };
  }
  const out = await work();
  await db.query(
    `UPDATE idempotency_keys SET response_status=$4, response_body=$5 WHERE business_id=$1 AND scope=$2 AND key=$3`,
    [businessId, scope, key, out.status, JSON.stringify(out.body)],
  );
  return { ...out, replayed: false };
}
