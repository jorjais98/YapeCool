import { z } from 'zod';
import type { Db } from '../db';
import { audit } from '../lib/audit';
import { sha256 } from '../lib/crypto';
import { conflict, notFound, unprocessable } from '../lib/errors';
import { fromMinor, grossMinor, toMinor } from '../lib/money';
import { applyMovement, assertBranch } from './inventory';
import { confirmForSale, lockSale } from './payments';

export const qty3 = z.union([z.number(), z.string()]).transform((v, ctx) => {
  const s = String(v).trim();
  if (!/^\d+(\.\d{1,3})?$/.test(s)) { ctx.addIssue({ code: 'custom', message: 'Cantidad inválida (máx. 3 decimales)' }); return z.NEVER; }
  const [i, f = ''] = s.split('.');
  const n = Number(i) * 1000 + Number(f.padEnd(3, '0'));
  if (!Number.isSafeInteger(n) || n <= 0) { ctx.addIssue({ code: 'custom', message: 'La cantidad debe ser mayor a cero' }); return z.NEVER; }
  return n;
});
export const money = z.union([z.number(), z.string()]).transform((v, ctx) => {
  try { return toMinor(v); } catch { ctx.addIssue({ code: 'custom', message: 'Importe inválido (máx. 2 decimales)' }); return z.NEVER; }
});

export const createSaleSchema = z.object({
  branch_id: z.string().uuid(),
  customer_id: z.string().uuid().nullish(),
  payment_method: z.enum(['cash', 'yape', 'plin', 'transfer', 'card', 'other']),
  external_ref: z.string().trim().min(1).max(80).nullish(),
  note: z.string().trim().max(500).nullish(),
  items: z.array(z.object({
    product_id: z.string().uuid(),
    quantity: qty3,
    discount: money.optional(),
  })).min(1, 'Agrega al menos un producto').max(100),
});
export type CreateSale = z.infer<typeof createSaleSchema>;

export async function nextSaleNumber(db: Db, businessId: string): Promise<string> {
  const r = await db.query(
    `INSERT INTO business_counters (business_id, name, value) VALUES ($1,'sale',1)
     ON CONFLICT (business_id, name) DO UPDATE SET value = business_counters.value + 1 RETURNING value`, [businessId]);
  return `V-${String(r.rows[0].value).padStart(5, '0')}`;
}

/** Sale + lines + stock movements + (cash) payment, all in the caller's transaction. */
export async function createSale(db: Db, ctx: { businessId: string; userId: string }, input: CreateSale) {
  const { businessId, userId } = ctx;
  await assertBranch(db, businessId, input.branch_id);
  if (input.customer_id) {
    const c = await db.query(`SELECT status FROM customers WHERE business_id=$1 AND id=$2`, [businessId, input.customer_id]);
    if (!c.rows[0]) throw notFound('Cliente no encontrado');
    if (c.rows[0].status !== 'active') throw conflict('El cliente está inactivo', 'customer_inactive');
  }

  // Deterministic lock order (by product id) avoids deadlocks between concurrent sales.
  const items = [...input.items].sort((a, b) => a.product_id.localeCompare(b.product_id));
  const ids = [...new Set(items.map((i) => i.product_id))];
  const pr = await db.query(`SELECT * FROM products WHERE business_id=$1 AND id = ANY($2::uuid[])`, [businessId, ids]);
  const products = new Map(pr.rows.map((p) => [p.id, p]));
  if (products.size !== ids.length) throw notFound('Uno o más productos no existen');

  let subtotal = 0; let discountTotal = 0;
  const lines = items.map((it) => {
    const p = products.get(it.product_id);
    if (p.status !== 'active') throw conflict(`El producto "${p.name}" está inactivo`, 'product_inactive');
    const unit = toMinor(p.sale_price);
    const gross = grossMinor(it.quantity, unit);
    const disc = it.discount ?? 0;
    if (disc < 0 || disc > gross) throw unprocessable(`Descuento inválido para "${p.name}"`);
    subtotal += gross; discountTotal += disc;
    return { it, p, unit, gross, disc, lineTotal: gross - disc };
  });
  const total = subtotal - discountTotal;
  if (total <= 0) throw unprocessable('El total de la venta debe ser mayor a cero');

  let cashSessionId: string | null = null;
  if (input.payment_method === 'cash') {
    const cs = await db.query(
      `SELECT id FROM cash_sessions WHERE business_id=$1 AND branch_id=$2 AND cashier_user_id=$3 AND status='open'`, [businessId, input.branch_id, userId]);
    if (!cs.rows[0]) throw conflict('Abre tu caja en esta sucursal antes de cobrar en efectivo', 'cash_session_required');
    cashSessionId = cs.rows[0].id;
  }

  const saleNumber = await nextSaleNumber(db, businessId);
  const s = await db.query(
    `INSERT INTO sales (business_id, branch_id, customer_id, cashier_user_id, sale_number, external_ref, amount, total, subtotal, discount, tax, currency, status, payment_method, note)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$7,$8,$9,0,(SELECT currency FROM businesses WHERE id=$1),'awaiting_payment',$10,$11) RETURNING id`,
    [businessId, input.branch_id, input.customer_id ?? null, userId, saleNumber, input.external_ref ?? null,
     fromMinor(total), fromMinor(subtotal), fromMinor(discountTotal), input.payment_method, input.note ?? null]);
  const saleId: string = s.rows[0].id;

  for (const l of lines) {
    await db.query(
      `INSERT INTO sale_items (business_id, sale_id, product_id, product_name_snapshot, sku_snapshot, quantity, unit_price, unit_cost_snapshot, discount, line_total)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
      [businessId, saleId, l.p.id, l.p.name, l.p.sku, fromMinor(l.it.quantity, 3), fromMinor(l.unit), l.p.cost_price, fromMinor(l.disc), fromMinor(l.lineTotal)]);
    if (l.p.track_stock) {
      await applyMovement(db, { businessId, branchId: input.branch_id, productId: l.p.id, type: 'sale', qtyMilli: l.it.quantity,
        referenceType: 'sale', referenceId: saleId, actorUserId: userId, reason: `Venta ${saleNumber}` });
    }
  }

  await audit(db, { businessId, actorUserId: userId, action: 'sale.created', entityType: 'sale', entityId: saleId,
    metadata: { sale_number: saleNumber, total: fromMinor(total), method: input.payment_method, items: lines.length } });

  if (cashSessionId) {
    const sale = await lockSale(db, businessId, saleId);
    const ev = await db.query(
      `INSERT INTO payment_events (business_id, source, source_event_id, payload_hash, amount, currency, provider, reference, processing_status)
       VALUES ($1,'manual',$2,$3,$4,$5,'cash',$6,'received') RETURNING id`,
      [businessId, `cash:${saleId}`, sha256(`cash:${saleId}`), fromMinor(total), sale.currency, saleNumber]);
    await confirmForSale(db, { businessId, sale, eventId: ev.rows[0].id, provider: 'cash', reference: saleNumber,
      reason: 'cash_received_by_cashier', actorUserId: userId, action: 'payment.cash_confirmed' });
    await db.query(
      `INSERT INTO cash_movements (business_id, cash_session_id, kind, amount, description, actor_user_id) VALUES ($1,$2,'income',$3,$4,$5)`,
      [businessId, cashSessionId, fromMinor(total), `Venta ${saleNumber} (efectivo)`, userId]);
  }
  return getSale(db, businessId, saleId);
}

export async function getSale(db: Db, businessId: string, saleId: string) {
  const s = await db.query(
    `SELECT s.id, s.sale_number, s.status, s.payment_method, s.subtotal, s.discount, s.tax, s.total, s.currency, s.note, s.external_ref,
            s.created_at, s.paid_at, s.cancelled_at, s.cancel_reason, s.branch_id, s.customer_id, c.full_name AS customer_name, u.full_name AS cashier_name
       FROM sales s LEFT JOIN customers c ON c.business_id=s.business_id AND c.id=s.customer_id LEFT JOIN users u ON u.id=s.cashier_user_id
      WHERE s.business_id=$1 AND s.id=$2`, [businessId, saleId]);
  if (!s.rows[0]) throw notFound('Venta no encontrada');
  const items = await db.query(
    `SELECT id, product_id, product_name_snapshot AS name, sku_snapshot AS sku, quantity, unit_price, discount, line_total FROM sale_items WHERE business_id=$1 AND sale_id=$2 ORDER BY created_at, id`, [businessId, saleId]);
  const pays = await db.query(
    `SELECT id, status, amount, provider, reference, confidence_reason, confirmed_at, created_at FROM payments WHERE business_id=$1 AND sale_id=$2 ORDER BY created_at`, [businessId, saleId]);
  return { ...s.rows[0], items: items.rows, payments: pays.rows };
}

/** Cancels an UNPAID sale and returns stock through compensating movements (ledger rows are never deleted). */
export async function cancelSale(db: Db, ctx: { businessId: string; userId: string }, saleId: string, reason: string) {
  const sale = await lockSale(db, ctx.businessId, saleId);
  if (!sale) throw notFound('Venta no encontrada');
  if (sale.status === 'cancelled') throw conflict('La venta ya está anulada', 'already_cancelled');
  if (sale.status === 'paid') throw conflict('Una venta pagada no puede anularse directamente; requiere el flujo de devolución', 'sale_paid');
  const items = await db.query(
    `SELECT si.product_id, si.quantity, p.track_stock FROM sale_items si JOIN products p ON p.business_id=si.business_id AND p.id=si.product_id
      WHERE si.business_id=$1 AND si.sale_id=$2 ORDER BY si.product_id`, [ctx.businessId, saleId]);
  for (const it of items.rows) {
    if (!it.track_stock) continue;
    await applyMovement(db, { businessId: ctx.businessId, branchId: sale.branch_id, productId: it.product_id, type: 'return',
      qtyMilli: Math.round(Number(it.quantity) * 1000), referenceType: 'sale_cancel', referenceId: saleId, actorUserId: ctx.userId, reason: `Anulación ${sale.sale_number}: ${reason}` });
  }
  await db.query(`UPDATE sales SET status='cancelled', cancelled_at=now(), cancel_reason=$3 WHERE business_id=$1 AND id=$2`, [ctx.businessId, saleId, reason]);
  await db.query(`UPDATE payments SET status='rejected', review_reason=COALESCE(review_reason,'sale_cancelled') , reviewed_by=$3, reviewed_at=now() WHERE business_id=$1 AND sale_id=$2 AND status='needs_review'`, [ctx.businessId, saleId, ctx.userId]);
  await audit(db, { businessId: ctx.businessId, actorUserId: ctx.userId, action: 'sale.cancelled', entityType: 'sale', entityId: saleId, reason });
  return getSale(db, ctx.businessId, saleId);
}
