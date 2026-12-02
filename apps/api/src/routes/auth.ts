import { Router } from 'express';
import { z } from 'zod';
import { config } from '../config';
import { query, withTx } from '../db';
import { audit } from '../lib/audit';
import { forbidden } from '../lib/errors';
import { asyncHandler, parse } from '../lib/http';
import { ROLE_PERMISSIONS } from '../lib/rbac';
import { STAFF_COOKIE, clearCookie, setStaffCookie } from '../lib/session';
import { A, requireAuth } from '../middleware/auth';
import { authLimiter } from '../middleware/security';
import * as acc from '../services/accounts';

export const authRouter = Router();

const password = z.string().min(10, 'La contraseña debe tener al menos 10 caracteres').max(128);
const email = z.string().trim().toLowerCase().email('Correo inválido').max(254);

authRouter.post('/register', authLimiter, asyncHandler(async (req, res) => {
  if (!config().ALLOW_SIGNUP && !req.body?.invite_token) throw forbidden('El registro está deshabilitado');
  const b = parse(z.object({
    full_name: z.string().trim().min(2).max(120), email, password,
    business_name: z.string().trim().min(2).max(120).optional(), invite_token: z.string().max(200).optional(),
  }), req.body);
  if (b.password.toLowerCase() === b.email) throw forbidden('La contraseña no puede ser igual al correo');
  const r = await acc.register({ fullName: b.full_name, email: b.email, password: b.password, businessName: b.business_name, inviteToken: b.invite_token });
  setStaffCookie(res, { sub: r.userId, bid: r.businessId, sv: r.sessionVersion });
  res.status(201).json(await sessionPayload(r.userId, r.businessId));
}));

authRouter.post('/login', authLimiter, asyncHandler(async (req, res) => {
  const b = parse(z.object({ email, password: z.string().min(1).max(128) }), req.body);
  const r = await acc.loginWithPassword(b.email, b.password);
  setStaffCookie(res, { sub: r.userId, bid: r.businessId, sv: r.sessionVersion });
  res.json(await sessionPayload(r.userId, r.businessId));
}));

authRouter.post('/google', authLimiter, asyncHandler(async (req, res) => {
  const b = parse(z.object({
    credential: z.string().min(20).max(4096), business_name: z.string().trim().min(2).max(120).optional(), invite_token: z.string().max(200).optional(),
  }), req.body);
  const r = await acc.loginWithGoogle(b.credential, { businessName: b.business_name, inviteToken: b.invite_token });
  setStaffCookie(res, { sub: r.userId, bid: r.businessId, sv: r.sessionVersion });
  res.status(r.created ? 201 : 200).json(await sessionPayload(r.userId, r.businessId));
}));

authRouter.post('/logout', (_req, res) => { clearCookie(res, STAFF_COOKIE); res.status(204).end(); });

authRouter.get('/invite-info', authLimiter, asyncHandler(async (req, res) => {
  const token = parse(z.string().min(20).max(200), req.query.token);
  const info = await withTx((db) => acc.lookupInvite(db, token));
  res.json({ business_name: info.businessName, email: info.email, role: info.role });
}));

authRouter.get('/me', requireAuth, asyncHandler(async (req, res) => {
  const a = A(req);
  res.json(await sessionPayload(a.userId, a.businessId));
}));

authRouter.post('/switch', requireAuth, asyncHandler(async (req, res) => {
  const a = A(req);
  const b = parse(z.object({ business_id: z.string().uuid() }), req.body);
  const ms = await acc.membershipsFor(a.userId);
  if (!ms.some((m) => m.businessId === b.business_id)) throw forbidden();
  const u = await query(`SELECT session_version FROM users WHERE id=$1`, [a.userId]);
  setStaffCookie(res, { sub: a.userId, bid: b.business_id, sv: u.rows[0].session_version });
  res.json(await sessionPayload(a.userId, b.business_id));
}));

authRouter.post('/change-password', requireAuth, authLimiter, asyncHandler(async (req, res) => {
  const a = A(req);
  const b = parse(z.object({ current_password: z.string().max(128).default(''), new_password: password }), req.body);
  const sv = await acc.changePassword(a.userId, b.current_password, b.new_password);
  setStaffCookie(res, { sub: a.userId, bid: a.businessId, sv }); // other sessions are invalidated
  res.json({ ok: true });
}));

authRouter.post('/accept-invite', requireAuth, authLimiter, asyncHandler(async (req, res) => {
  const a = A(req);
  const b = parse(z.object({ token: z.string().min(20).max(200) }), req.body);
  const out = await withTx(async (db) => {
    const inv = await acc.lookupInvite(db, b.token);
    if (inv.email.toLowerCase() !== a.email.toLowerCase()) throw forbidden('Esta invitación fue emitida para otro correo');
    await acc.setTenant(db, inv.businessId);
    await db.query(`INSERT INTO business_members (business_id, user_id, role) VALUES ($1,$2,$3) ON CONFLICT (business_id, user_id) DO NOTHING`, [inv.businessId, a.userId, inv.role]);
    await db.query(`UPDATE staff_invitations SET accepted_at = now() WHERE id=$1`, [inv.inviteId]);
    await audit(db, { businessId: inv.businessId, actorUserId: a.userId, action: 'team.invitation_accepted', entityType: 'staff_invitation', entityId: inv.inviteId });
    return inv;
  });
  const u = await query(`SELECT session_version FROM users WHERE id=$1`, [a.userId]);
  setStaffCookie(res, { sub: a.userId, bid: out.businessId, sv: u.rows[0].session_version });
  res.json(await sessionPayload(a.userId, out.businessId));
}));

async function sessionPayload(userId: string, businessId: string) {
  const u = await query(`SELECT id, email, full_name, avatar_url FROM users WHERE id=$1`, [userId]);
  const ms = await acc.membershipsFor(userId);
  const cur = ms.find((m) => m.businessId === businessId)!;
  const b = await query(`SELECT id, display_name, legal_name, slug, timezone, currency FROM businesses WHERE id=$1`, [businessId]);
  return {
    user: { id: u.rows[0].id, email: u.rows[0].email, full_name: u.rows[0].full_name, avatar_url: u.rows[0].avatar_url },
    business: b.rows[0], role: cur.role, permissions: ROLE_PERMISSIONS[cur.role], memberships: ms,
  };
}
