import { Router } from 'express';
import { z } from 'zod';
import { query, withTenant } from '../db';
import { audit } from '../lib/audit';
import { randomToken, sha256 } from '../lib/crypto';
import { conflict, forbidden, notFound } from '../lib/errors';
import { asyncHandler, idParam, parse } from '../lib/http';
import { INVITABLE_ROLES, ROLES } from '../lib/rbac';
import { A, requireAuth, requirePerm } from '../middleware/auth';

export const teamRouter = Router();
teamRouter.use(requireAuth);

teamRouter.get('/members', requirePerm('team:read'), asyncHandler(async (req, res) => {
  const a = A(req);
  const { rows } = await query(
    `SELECT u.id, u.email, u.full_name, m.role, m.created_at, u.last_login_at, u.status FROM business_members m JOIN users u ON u.id=m.user_id
      WHERE m.business_id=$1 ORDER BY m.created_at`, [a.businessId]);
  res.json({ data: rows });
}));

teamRouter.get('/invitations', requirePerm('team:manage'), asyncHandler(async (req, res) => {
  const a = A(req);
  const rows = await withTenant(a.businessId, async (db) => (await db.query(
    `SELECT id, email, role, expires_at, accepted_at, revoked_at, created_at FROM staff_invitations WHERE business_id=$1 ORDER BY created_at DESC LIMIT 50`, [a.businessId])).rows);
  res.json({ data: rows });
}));

teamRouter.post('/invitations', requirePerm('team:manage'), asyncHandler(async (req, res) => {
  const a = A(req);
  const b = parse(z.object({ email: z.string().trim().toLowerCase().email().max(254), role: z.enum(INVITABLE_ROLES as [string, ...string[]]) }), req.body);
  if (b.role === 'admin' && a.role !== 'owner') throw forbidden('Solo el dueño puede invitar administradores');
  const out = await withTenant(a.businessId, async (db) => {
    const member = await db.query(`SELECT 1 FROM business_members m JOIN users u ON u.id=m.user_id WHERE m.business_id=$1 AND u.email=$2`, [a.businessId, b.email]);
    if (member.rows[0]) throw conflict('Esa persona ya pertenece al equipo', 'already_member');
    await db.query(`UPDATE staff_invitations SET revoked_at=now() WHERE business_id=$1 AND email=$2 AND accepted_at IS NULL AND revoked_at IS NULL`, [a.businessId, b.email]);
    const token = `${a.businessId}.${randomToken(32)}`;
    const r = await db.query(
      `INSERT INTO staff_invitations (business_id, email, role, token_hash, invited_by, expires_at) VALUES ($1,$2,$3,$4,$5, now() + interval '7 days') RETURNING id, expires_at`,
      [a.businessId, b.email, b.role, sha256(token), a.userId]);
    await audit(db, { businessId: a.businessId, actorUserId: a.userId, action: 'team.invited', entityType: 'staff_invitation', entityId: r.rows[0].id, metadata: { email: b.email, role: b.role } });
    return { id: r.rows[0].id, expires_at: r.rows[0].expires_at, token };
  });
  res.status(201).json({ ...out, email: b.email, role: b.role, invite_path: `/?invite=${encodeURIComponent(out.token)}` });
}));

teamRouter.delete('/invitations/:id', requirePerm('team:manage'), asyncHandler(async (req, res) => {
  const a = A(req); const id = idParam(req);
  await withTenant(a.businessId, async (db) => {
    const r = await db.query(`UPDATE staff_invitations SET revoked_at=now() WHERE business_id=$1 AND id=$2 AND accepted_at IS NULL AND revoked_at IS NULL RETURNING id`, [a.businessId, id]);
    if (!r.rows[0]) throw notFound('Invitación no encontrada');
    await audit(db, { businessId: a.businessId, actorUserId: a.userId, action: 'team.invitation_revoked', entityType: 'staff_invitation', entityId: id });
  });
  res.status(204).end();
}));

async function ownerCount(db: any, businessId: string) {
  return (await db.query(`SELECT count(*)::int AS n FROM business_members WHERE business_id=$1 AND role='owner'`, [businessId])).rows[0].n as number;
}

teamRouter.patch('/members/:userId', requirePerm('team:manage'), asyncHandler(async (req, res) => {
  const a = A(req); const userId = idParam(req, 'userId');
  const b = parse(z.object({ role: z.enum(ROLES as [string, ...string[]]) }), req.body);
  await withTenant(a.businessId, async (db) => {
    const cur = await db.query(`SELECT role FROM business_members WHERE business_id=$1 AND user_id=$2 FOR UPDATE`, [a.businessId, userId]);
    if (!cur.rows[0]) throw notFound('Miembro no encontrado');
    const target = cur.rows[0].role as string;
    if ((target === 'owner' || target === 'admin' || b.role === 'owner' || b.role === 'admin') && a.role !== 'owner') throw forbidden('Solo el dueño puede gestionar dueños y administradores');
    if (target === 'owner' && b.role !== 'owner' && (await ownerCount(db, a.businessId)) <= 1) throw conflict('Debe existir al menos un dueño', 'last_owner');
    await db.query(`UPDATE business_members SET role=$3 WHERE business_id=$1 AND user_id=$2`, [a.businessId, userId, b.role]);
    await audit(db, { businessId: a.businessId, actorUserId: a.userId, action: 'team.role_changed', entityType: 'user', entityId: userId, metadata: { from: target, to: b.role } });
  });
  res.json({ ok: true });
}));

teamRouter.delete('/members/:userId', requirePerm('team:manage'), asyncHandler(async (req, res) => {
  const a = A(req); const userId = idParam(req, 'userId');
  await withTenant(a.businessId, async (db) => {
    const cur = await db.query(`SELECT role FROM business_members WHERE business_id=$1 AND user_id=$2 FOR UPDATE`, [a.businessId, userId]);
    if (!cur.rows[0]) throw notFound('Miembro no encontrado');
    const target = cur.rows[0].role as string;
    if ((target === 'owner' || target === 'admin') && a.role !== 'owner') throw forbidden('Solo el dueño puede quitar dueños y administradores');
    if (target === 'owner' && (await ownerCount(db, a.businessId)) <= 1) throw conflict('No puedes quitar al único dueño', 'last_owner');
    await db.query(`DELETE FROM business_members WHERE business_id=$1 AND user_id=$2`, [a.businessId, userId]);
    await audit(db, { businessId: a.businessId, actorUserId: a.userId, action: 'team.member_removed', entityType: 'user', entityId: userId, metadata: { role: target } });
  });
  res.status(204).end();
}));
