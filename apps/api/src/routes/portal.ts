import bcrypt from 'bcryptjs';
import { Router } from 'express';
import { z } from 'zod';
import { query, withTenant } from '../db';
import { audit } from '../lib/audit';
import { sha256 } from '../lib/crypto';
import { badRequest, forbidden, notFound, unauthorized } from '../lib/errors';
import { asyncHandler, idParam, parse } from '../lib/http';
import { PORTAL_COOKIE, clearCookie, setPortalCookie } from '../lib/session';
import { requirePortal } from '../middleware/auth';
import { authLimiter } from '../middleware/security';
import { hashPassword } from '../services/accounts';

/** Customer portal: separate identity, cookie and audience from staff. Every query is pinned to portal.customerId. */
export const portalRouter = Router();
const DUMMY = bcrypt.hashSync('portal-dummy', 8);
const emailSchema = z.string().trim().toLowerCase().email().max(254);

portalRouter.post('/auth/activate', authLimiter, asyncHandler(async (req, res) => {
  const b = parse(z.object({ token: z.string().min(20).max(200), password: z.string().min(10).max(128) }), req.body);
  const [bid] = b.token.split('.');
  if (!/^[0-9a-f-]{36}$/i.test(bid ?? '')) throw badRequest('Invitación no válida');
  const hash = await hashPassword(b.password);
  const out = await withTenant(bid, async (db) => {
    const inv = await db.query(
      `SELECT id, customer_id, email FROM customer_portal_invitations WHERE token_hash=$1 AND accepted_at IS NULL AND revoked_at IS NULL AND expires_at > now() FOR UPDATE`, [sha256(b.token)]);
    if (!inv.rows[0]) throw badRequest('La invitación no existe, expiró o ya fue usada');
    const { customer_id, email, id } = inv.rows[0];
    const acc = await db.query(
      `INSERT INTO customer_portal_accounts (business_id, customer_id, email, password_hash, status, email_verified_at) VALUES ($1,$2,$3,$4,'active', now())
       ON CONFLICT (business_id, customer_id) DO UPDATE SET email=EXCLUDED.email, password_hash=EXCLUDED.password_hash, status='active', email_verified_at=now()
       RETURNING id`, [bid, customer_id, email, hash]);
    await db.query(`UPDATE customer_portal_invitations SET accepted_at=now() WHERE id=$1`, [id]);
    await audit(db, { businessId: bid, action: 'portal.account_activated', entityType: 'customer', entityId: customer_id });
    return { accountId: acc.rows[0].id as string, customerId: customer_id as string };
  });
  setPortalCookie(res, { sub: out.accountId, bid, cid: out.customerId });
  res.status(201).json({ ok: true });
}));

portalRouter.post('/auth/login', authLimiter, asyncHandler(async (req, res) => {
  const b = parse(z.object({ business: z.string().trim().min(3).max(80), email: emailSchema, password: z.string().min(1).max(128) }), req.body);
  const biz = await query(`SELECT id FROM businesses WHERE slug=$1 AND status='active'`, [b.business]);
  const bid: string | undefined = biz.rows[0]?.id;
  let acc: any;
  if (bid) acc = await withTenant(bid, async (db) => (await db.query(`SELECT id, customer_id, password_hash, status FROM customer_portal_accounts WHERE business_id=$1 AND email=$2`, [bid, b.email])).rows[0]);
  const ok = await bcrypt.compare(b.password, acc?.password_hash ?? DUMMY);
  if (!bid || !acc || !ok) throw unauthorized('Correo o contraseña incorrectos');
  if (acc.status !== 'active') throw forbidden('Tu acceso al portal no está activo');
  await withTenant(bid, (db) => db.query(`UPDATE customer_portal_accounts SET last_login_at=now() WHERE business_id=$1 AND id=$2`, [bid, acc.id]));
  setPortalCookie(res, { sub: acc.id, bid, cid: acc.customer_id });
  res.json({ ok: true });
}));

portalRouter.post('/auth/logout', (_req, res) => { clearCookie(res, PORTAL_COOKIE); res.status(204).end(); });

portalRouter.use(requirePortal);
// Re-validate that the account is still active on every request (supports revocation).
portalRouter.use(asyncHandler(async (req, _res, next) => {
  const p = req.portal!;
  const ok = await withTenant(p.businessId, async (db) =>
    (await db.query(`SELECT 1 FROM customer_portal_accounts WHERE business_id=$1 AND id=$2 AND customer_id=$3 AND status='active'`, [p.businessId, p.accountId, p.customerId])).rows[0]);
  if (!ok) throw unauthorized();
  next();
}));

portalRouter.get('/me', asyncHandler(async (req, res) => {
  const p = req.portal!;
  const out = await withTenant(p.businessId, async (db) => {
    const c = await db.query(`SELECT c.full_name, c.email, c.phone, b.display_name AS business_name FROM customers c JOIN businesses b ON b.id=c.business_id WHERE c.business_id=$1 AND c.id=$2`, [p.businessId, p.customerId]);
    return c.rows[0];
  });
  res.json(out);
}));

portalRouter.get('/me/sales', asyncHandler(async (req, res) => {
  const p = req.portal!;
  const rows = await withTenant(p.businessId, async (db) => (await db.query(
    `SELECT id, sale_number, status, total, currency, created_at, paid_at FROM sales WHERE business_id=$1 AND customer_id=$2 ORDER BY created_at DESC LIMIT 100`, [p.businessId, p.customerId])).rows);
  res.json({ data: rows });
}));

portalRouter.get('/me/sales/:id', asyncHandler(async (req, res) => {
  const p = req.portal!; const id = idParam(req);
  const out = await withTenant(p.businessId, async (db) => {
    const s = await db.query(`SELECT id, sale_number, status, subtotal, discount, total, currency, created_at, paid_at FROM sales WHERE business_id=$1 AND id=$2 AND customer_id=$3`, [p.businessId, id, p.customerId]);
    if (!s.rows[0]) throw notFound('Compra no encontrada');
    const items = await db.query(`SELECT product_name_snapshot AS name, quantity, unit_price, discount, line_total FROM sale_items WHERE business_id=$1 AND sale_id=$2 ORDER BY created_at, id`, [p.businessId, id]);
    return { ...s.rows[0], items: items.rows };
  });
  res.json(out);
}));

portalRouter.get('/me/payments', asyncHandler(async (req, res) => {
  const p = req.portal!;
  const rows = await withTenant(p.businessId, async (db) => (await db.query(
    `SELECT py.id, py.status, py.amount, py.currency, py.provider, py.confirmed_at, py.created_at, s.sale_number
       FROM payments py JOIN sales s ON s.business_id=py.business_id AND s.id=py.sale_id
      WHERE py.business_id=$1 AND s.customer_id=$2 AND py.status IN ('confirmed','needs_review') ORDER BY py.created_at DESC LIMIT 100`, [p.businessId, p.customerId])).rows);
  res.json({ data: rows.map((r) => ({ ...r, status: r.status === 'confirmed' ? 'confirmed' : 'pending' })) });
}));

