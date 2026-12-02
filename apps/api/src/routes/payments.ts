import { Router } from 'express';
import { z } from 'zod';
import { withTenant } from '../db';
import { asyncHandler, idParam, parse } from '../lib/http';
import { A, requireAuth, requirePerm } from '../middleware/auth';
import { resolvePayment } from '../services/payments';

export const paymentsRouter = Router();
paymentsRouter.use(requireAuth);

paymentsRouter.get('/', requirePerm('payments:read'), asyncHandler(async (req, res) => {
  const a = A(req);
  const q = parse(z.object({
    status: z.enum(['detected', 'matching', 'confirmed', 'needs_review', 'rejected']).optional(), q: z.string().trim().max(80).optional(),
    limit: z.coerce.number().int().min(1).max(200).default(50), offset: z.coerce.number().int().min(0).default(0),
  }), req.query);
  const rows = await withTenant(a.businessId, async (db) => (await db.query(
    `SELECT p.id, p.status, p.amount, p.currency, p.provider, p.reference, p.confidence_reason, p.review_reason, p.created_at, p.confirmed_at, p.sale_id,
            s.sale_number, ev.source, ev.source_event_id, ev.occurred_at, rv.full_name AS reviewed_by_name
       FROM payments p JOIN payment_events ev ON ev.business_id=p.business_id AND ev.id=p.event_id
       LEFT JOIN sales s ON s.business_id=p.business_id AND s.id=p.sale_id LEFT JOIN users rv ON rv.id=p.reviewed_by
      WHERE p.business_id=$1 AND ($2::text IS NULL OR p.status=$2)
        AND ($3::text IS NULL OR p.reference ILIKE '%'||$3||'%' OR s.sale_number ILIKE '%'||$3||'%' OR p.provider ILIKE '%'||$3||'%')
      ORDER BY p.created_at DESC LIMIT $4 OFFSET $5`, [a.businessId, q.status ?? null, q.q ?? null, q.limit, q.offset])).rows);
  res.json({ data: rows });
}));

paymentsRouter.post('/:id/resolve', requirePerm('payments:review'), asyncHandler(async (req, res) => {
  const a = A(req); const id = idParam(req);
  const b = parse(z.object({ decision: z.enum(['confirm', 'reject']), reason: z.string().trim().min(5, 'Indica el motivo (mín. 5 caracteres)').max(300), sale_id: z.string().uuid().optional() }), req.body);
  const out = await withTenant(a.businessId, (db) => resolvePayment(db, { businessId: a.businessId, paymentId: id, decision: b.decision, reason: b.reason, saleId: b.sale_id, actorUserId: a.userId }));
  res.json(out);
}));

paymentsRouter.get('/transactions', requirePerm('payments:read'), asyncHandler(async (req, res) => {
  const a = A(req);
  const rows = await withTenant(a.businessId, async (db) => (await db.query(
    `SELECT id, kind, amount, currency, description, occurred_at FROM transactions WHERE business_id=$1 ORDER BY occurred_at DESC LIMIT 100`, [a.businessId])).rows);
  res.json({ data: rows });
}));
