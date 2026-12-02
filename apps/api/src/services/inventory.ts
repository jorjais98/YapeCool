import type { Db } from '../db';
import { conflict, notFound } from '../lib/errors';
import { fromMinor } from '../lib/money';

export type MovementType = 'opening' | 'purchase' | 'sale' | 'return' | 'adjustment_in' | 'adjustment_out' | 'transfer_in' | 'transfer_out';
const INBOUND: MovementType[] = ['opening', 'purchase', 'return', 'adjustment_in', 'transfer_in'];
export const isInbound = (t: MovementType) => INBOUND.includes(t);

export interface MovementInput {
  businessId: string; branchId: string; productId: string; type: MovementType;
  qtyMilli: number; unitCostMinor?: number | null; reason?: string | null;
  referenceType?: string | null; referenceId?: string | null; actorUserId?: string | null;
}

/**
 * Atomically appends to the immutable ledger AND updates the balance (same transaction).
 * Outbound movements never drive the balance negative: the conditional UPDATE is race-safe.
 */
export async function applyMovement(db: Db, m: MovementInput) {
  if (m.qtyMilli <= 0) throw conflict('La cantidad debe ser mayor a cero', 'invalid_quantity');
  const qty = fromMinor(m.qtyMilli, 3);
  let balance: string;
  if (isInbound(m.type)) {
    const r = await db.query(
      `INSERT INTO inventory_balances (business_id, branch_id, product_id, quantity_on_hand) VALUES ($1,$2,$3,$4)
       ON CONFLICT (business_id, branch_id, product_id)
       DO UPDATE SET quantity_on_hand = inventory_balances.quantity_on_hand + EXCLUDED.quantity_on_hand, updated_at = now()
       RETURNING quantity_on_hand`, [m.businessId, m.branchId, m.productId, qty]);
    balance = r.rows[0].quantity_on_hand;
  } else {
    const r = await db.query(
      `UPDATE inventory_balances SET quantity_on_hand = quantity_on_hand - $4, updated_at = now()
        WHERE business_id=$1 AND branch_id=$2 AND product_id=$3 AND quantity_on_hand >= $4
        RETURNING quantity_on_hand`, [m.businessId, m.branchId, m.productId, qty]);
    if (!r.rows[0]) {
      const cur = await db.query(
        `SELECT quantity_on_hand FROM inventory_balances WHERE business_id=$1 AND branch_id=$2 AND product_id=$3`,
        [m.businessId, m.branchId, m.productId]);
      throw conflict('Stock insuficiente en la sucursal', 'insufficient_stock',
        { product_id: m.productId, available: cur.rows[0]?.quantity_on_hand ?? '0.000', requested: qty });
    }
    balance = r.rows[0].quantity_on_hand;
  }
  const mv = await db.query(
    `INSERT INTO inventory_movements (business_id, branch_id, product_id, movement_type, quantity, unit_cost, reference_type, reference_id, reason, actor_user_id)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING id, occurred_at`,
    [m.businessId, m.branchId, m.productId, m.type, qty,
     m.unitCostMinor == null ? null : fromMinor(m.unitCostMinor), m.referenceType ?? null, m.referenceId ?? null, m.reason ?? null, m.actorUserId ?? null]);
  return { movementId: mv.rows[0].id as string, balance };
}

export async function assertBranch(db: Db, businessId: string, branchId: string) {
  const r = await db.query(`SELECT id, status FROM branches WHERE business_id=$1 AND id=$2`, [businessId, branchId]);
  if (!r.rows[0]) throw notFound('Sucursal no encontrada');
  if (r.rows[0].status !== 'active') throw conflict('La sucursal está inactiva', 'branch_inactive');
}
