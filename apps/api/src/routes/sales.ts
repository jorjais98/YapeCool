import { Router } from 'express';
import { z } from 'zod';
import { withTenant } from '../db';
import { sha256 } from '../lib/crypto';
import { conflict, notFound } from '../lib/errors';
import { asyncHandler, idParam, parse } from '../lib/http';
import { withIdempotency } from '../lib/idempotency';
import { A, requireAuth, requirePerm } from '../middleware/auth';
import { can } from '../lib/rbac';
import { audit } from '../lib/audit';
import { cancelSale, createSale, createSaleSchema, getSale } from '../services/sales';
import { confirmForSale, lockSale, processIncomingEvent } from '../services/payments';
import { toMinor } from '../lib/money';

export const salesRouter = Router();
salesRouter.use(requireAuth);

salesRouter.get('/', requirePerm('sales:read'), asyncHandler(async (req, res) => {
  const a = A(req);
  const q = parse(z.object({
    status: z.enum(['awaiting_payment', 'paid', 'cancelled', 'expired']).optional(), q: z.string().trim().max(80).optional(),
    customer_id: z.string().uuid().optional(), limit: z.coerce.number().int().min(1).max(200).default(50), offset: z.coerce.number().int().min(0).default(0),
  }), req.query);
  const rows = await withTenant(a.businessId, async (db) => (await db.query(
    `SELECT s.id, s.sale_number, s.status, s.payment_method, s.total, s.currency, s.created_at, s.paid_at, c.full_name AS customer_name, u.full_name AS cashier_name,
            (SELECT count(*)::int FROM sale_items i WHERE i.business_id=s.business_id AND i.sale_id=s.id) AS items
       FROM sales s LEFT JOIN customers c ON c.business_id=s.business_id AND c.id=s.customer_id LEFT JOIN users u ON u.id=s.cashier_user_id
      WHERE s.business_id=$1 AND ($2::text IS NULL OR s.status=$2) AND ($3::uuid IS NULL OR s.customer_id=$3)
        AND ($4::text IS NULL OR s.sale_number ILIKE '%'||$4||'%' OR c.full_name ILIKE '%'||$4||'%' OR s.external_ref ILIKE '%'||$4||'%')
      ORDER BY s.created_at DESC LIMIT $5 OFFSET $6`, [a.businessId, q.status ?? null, q.customer_id ?? null, q.q ?? null, q.limit, q.offset])).rows);
  res.json({ data: rows });
}));

salesRouter.get('/:id', requirePerm('sales:read'), asyncHandler(async (req, res) => {
  const a = A(req);
  res.json(await withTenant(a.businessId, (db) => getSale(db, a.businessId, idParam(req))));
}));

/** Idempotent: requires the Idempotency-Key header. Replays return the original response. */
salesRouter.post('/', requirePerm('sales:create'), asyncHandler(async (req, res) => {
  const a = A(req);
  const body = parse(createSaleSchema, req.body);
  const key = req.get('idempotency-key') ?? undefined;
  const out = await withTenant(a.businessId, (db) =>
    withIdempotency(db, a.businessId, 'sales.create', key, req.body, async () => ({
      status: 201, body: await createSale(db, { businessId: a.businessId, userId: a.userId }, body),
    })));
  res.status(out.status).set('Idempotent-Replayed', String(out.replayed)).json(out.body);
}));

salesRouter.post('/:id/cancel', requirePerm('sales:cancel'), asyncHandler(async (req, res) => {
  const a = A(req); const id = idParam(req);
  const b = parse(z.object({ reason: z.string().trim().min(3).max(300) }), req.body);
  res.json(await withTenant(a.businessId, (db) => cancelSale(db, { businessId: a.businessId, userId: a.userId }, id, b.reason)));
}));

/**
 * Manual payment for a sale (e.g. customer showed a Yape/transfer receipt).
 * Reviewers+ confirm directly with a reason; cashiers create a review item. A screenshot alone never marks a sale paid.
 */
salesRouter.post('/:id/manual-payment', requirePerm('payments:manual'), asyncHandler(async (req, res) => {
  const a = A(req); const id = idParam(req);
  const b = parse(z.object({
    provider: z.enum(['yape', 'plin', 'transfer', 'card', 'other']), reference: z.string().trim().min(3).max(80), reason: z.string().trim().min(5).max(300),
  }), req.body);
  const out = await withTenant(a.businessId, async (db) => {
    const sale = await lockSale(db, a.businessId, id);
    if (!sale) throw notFound('Venta no encontrada');
    if (sale.status !== 'awaiting_payment') throw conflict('La venta no está pendiente de pago', 'sale_not_awaiting_payment');
    const eventId = `manual:${sha256(`${id}:${b.provider}:${b.reference}`).slice(0, 24)}`;
    if (can(a.role, 'payments:review')) {
      const ev = await db.query(
        `INSERT INTO payment_events (business_id, source, source_event_id, payload_hash, amount, currency, provider, reference, raw_payload)
         VALUES ($1,'manual',$2,$3,$4,$5,$6,$7,$8) ON CONFLICT (business_id, source, source_event_id) DO NOTHING RETURNING id`,
        [a.businessId, eventId, sha256(JSON.stringify(b)), sale.total, sale.currency, b.provider, b.reference, JSON.stringify({ ...b, by: a.userId })]);
      if (!ev.rows[0]) throw conflict('Esta operación ya fue registrada', 'duplicate_operation');
      const paymentId = await confirmForSale(db, { businessId: a.businessId, sale, eventId: ev.rows[0].id, provider: b.provider, reference: b.reference, reason: b.reason, actorUserId: a.userId, action: 'payment.manually_confirmed' });
      return { outcome: 'confirmed', payment_id: paymentId };
    }
    const r = await processIncomingEvent(db, { businessId: a.businessId, source: 'manual', sourceEventId: eventId, amountMinor: toMinor(sale.total), currency: sale.currency.trim(),
      provider: b.provider, reference: sale.sale_number, payload: { ...b, by: a.userId }, actorUserId: a.userId });
    await audit(db, { businessId: a.businessId, actorUserId: a.userId, action: 'payment.manual_submitted', entityType: 'sale', entityId: id, reason: b.reason });
    return { outcome: r.outcome, payment_id: r.paymentId };
  });
  res.status(201).json(out);
}));
