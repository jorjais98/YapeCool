import { Router } from 'express';
import { z } from 'zod';
import { withTenant } from '../db';
import { audit } from '../lib/audit';
import { randomToken, sha256 } from '../lib/crypto';
import { conflict, notFound } from '../lib/errors';
import { asyncHandler, idParam, parse } from '../lib/http';
import { A, requireAuth, requirePerm } from '../middleware/auth';

export const customersRouter = Router();
customersRouter.use(requireAuth);

const docType = z.enum(['dni', 'ruc', 'ce', 'passport', 'other']);
const customerBody = z.object({
  full_name: z.string().trim().min(2).max(160),
  document_type: docType.nullish(),
  document_number: z.string().trim().max(30).nullish(),
  email: z.string().trim().toLowerCase().email().max(254).nullish().or(z.literal('').transform(() => null)),
  phone: z.string().trim().max(30).nullish(),
  notes: z.string().trim().max(1000).nullish(),
});
const refineDoc = (b: { document_type?: string | null; document_number?: string | null }) => {
  if (b.document_number && !b.document_type) throw conflict('Indica el tipo de documento', 'document_type_required');
  if (b.document_type === 'dni' && b.document_number && !/^\d{8}$/.test(b.document_number)) throw conflict('El DNI debe tener 8 dígitos', 'invalid_dni');
  if (b.document_type === 'ruc' && b.document_number && !/^\d{11}$/.test(b.document_number)) throw conflict('El RUC debe tener 11 dígitos', 'invalid_ruc');
};

customersRouter.get('/', requirePerm('customers:read'), asyncHandler(async (req, res) => {
  const a = A(req);
  const q = parse(z.object({ q: z.string().trim().max(80).optional(), status: z.enum(['active', 'inactive']).optional(), limit: z.coerce.number().int().min(1).max(200).default(100), offset: z.coerce.number().int().min(0).default(0) }), req.query);
  const rows = await withTenant(a.businessId, async (db) => (await db.query(
    `SELECT c.id, c.full_name, c.document_type, c.document_number, c.email, c.phone, c.notes, c.status, c.created_at,
            (SELECT count(*)::int FROM sales s WHERE s.business_id=c.business_id AND s.customer_id=c.id AND s.status <> 'cancelled') AS purchases,
            (SELECT COALESCE(sum(total),0) FROM sales s WHERE s.business_id=c.business_id AND s.customer_id=c.id AND s.status='paid') AS total_spent,
            (SELECT status FROM customer_portal_accounts p WHERE p.business_id=c.business_id AND p.customer_id=c.id) AS portal_status
       FROM customers c
      WHERE c.business_id=$1 AND ($2::text IS NULL OR c.status=$2)
        AND ($3::text IS NULL OR c.full_name ILIKE '%'||$3||'%' OR c.document_number ILIKE '%'||$3||'%' OR c.email::text ILIKE '%'||$3||'%' OR c.phone ILIKE '%'||$3||'%')
      ORDER BY c.created_at DESC LIMIT $4 OFFSET $5`, [a.businessId, q.status ?? null, q.q ?? null, q.limit, q.offset])).rows);
  res.json({ data: rows });
}));

customersRouter.post('/', requirePerm('customers:write'), asyncHandler(async (req, res) => {
  const a = A(req);
  const b = parse(customerBody, req.body);
  refineDoc(b);
  const row = await withTenant(a.businessId, async (db) => {
    const r = await db.query(
      `INSERT INTO customers (business_id, full_name, document_type, document_number, email, phone, notes) VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING *`,
      [a.businessId, b.full_name, b.document_type ?? null, b.document_number || null, b.email ?? null, b.phone || null, b.notes || null]);
    await audit(db, { businessId: a.businessId, actorUserId: a.userId, action: 'customer.created', entityType: 'customer', entityId: r.rows[0].id });
    return r.rows[0];
  });
  res.status(201).json(row);
}));

customersRouter.get('/:id', requirePerm('customers:read'), asyncHandler(async (req, res) => {
  const a = A(req); const id = idParam(req);
  const out = await withTenant(a.businessId, async (db) => {
    const c = await db.query(`SELECT * FROM customers WHERE business_id=$1 AND id=$2`, [a.businessId, id]);
    if (!c.rows[0]) throw notFound('Cliente no encontrado');
    const s = await db.query(`SELECT id, sale_number, status, total, created_at FROM sales WHERE business_id=$1 AND customer_id=$2 ORDER BY created_at DESC LIMIT 50`, [a.businessId, id]);
    return { ...c.rows[0], sales: s.rows };
  });
  res.json(out);
}));

customersRouter.patch('/:id', requirePerm('customers:write'), asyncHandler(async (req, res) => {
  const a = A(req); const id = idParam(req);
  const b = parse(customerBody.partial().extend({ status: z.enum(['active', 'inactive']).optional() }), req.body);
  refineDoc(b);
  const row = await withTenant(a.businessId, async (db) => {
    const r = await db.query(
      `UPDATE customers SET full_name=COALESCE($3,full_name), document_type=CASE WHEN $4::boolean THEN $5 ELSE document_type END,
         document_number=CASE WHEN $4::boolean THEN $6 ELSE document_number END, email=CASE WHEN $7::boolean THEN $8 ELSE email END,
         phone=CASE WHEN $9::boolean THEN $10 ELSE phone END, notes=CASE WHEN $11::boolean THEN $12 ELSE notes END, status=COALESCE($13,status)
       WHERE business_id=$1 AND id=$2 RETURNING *`,
      [a.businessId, id, b.full_name ?? null,
       'document_type' in b || 'document_number' in b, b.document_type ?? null, b.document_number || null,
       'email' in b, b.email ?? null, 'phone' in b, b.phone || null, 'notes' in b, b.notes || null, b.status ?? null]);
    if (!r.rows[0]) throw notFound('Cliente no encontrado');
    await audit(db, { businessId: a.businessId, actorUserId: a.userId, action: 'customer.updated', entityType: 'customer', entityId: id, metadata: { fields: Object.keys(b) } });
    return r.rows[0];
  });
  res.json(row);
}));

/** Creates a one-time portal invitation. The link is returned once; only its hash is stored. */
customersRouter.post('/:id/portal-invitations', requirePerm('customers:write'), asyncHandler(async (req, res) => {
  const a = A(req); const id = idParam(req);
  const b = parse(z.object({ email: z.string().trim().toLowerCase().email().max(254).optional() }), req.body ?? {});
  const out = await withTenant(a.businessId, async (db) => {
    const c = await db.query(`SELECT email, status FROM customers WHERE business_id=$1 AND id=$2`, [a.businessId, id]);
    if (!c.rows[0]) throw notFound('Cliente no encontrado');
    if (c.rows[0].status !== 'active') throw conflict('El cliente está inactivo', 'customer_inactive');
    const email = b.email ?? c.rows[0].email;
    if (!email) throw conflict('El cliente no tiene correo; indícalo para enviar la invitación', 'email_required');
    const existing = await db.query(`SELECT status FROM customer_portal_accounts WHERE business_id=$1 AND customer_id=$2`, [a.businessId, id]);
    if (existing.rows[0] && existing.rows[0].status === 'active') throw conflict('El cliente ya tiene acceso al portal', 'portal_active');
    await db.query(`UPDATE customer_portal_invitations SET revoked_at=now() WHERE business_id=$1 AND customer_id=$2 AND accepted_at IS NULL AND revoked_at IS NULL`, [a.businessId, id]);
    const token = `${a.businessId}.${randomToken(32)}`;
    await db.query(
      `INSERT INTO customer_portal_invitations (business_id, customer_id, email, token_hash, invited_by, expires_at) VALUES ($1,$2,$3,$4,$5, now() + interval '7 days')`,
      [a.businessId, id, email, sha256(token), a.userId]);
    await audit(db, { businessId: a.businessId, actorUserId: a.userId, action: 'customer.portal_invited', entityType: 'customer', entityId: id });
    const slug = (await db.query(`SELECT slug FROM businesses WHERE id=$1`, [a.businessId])).rows[0].slug;
    return { token, email, business: slug };
  });
  res.status(201).json({ ...out, expires_in_days: 7, activation_path: `/portal.html?activate=${encodeURIComponent(out.token)}` });
}));
