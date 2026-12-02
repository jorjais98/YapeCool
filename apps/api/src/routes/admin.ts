import { Router } from 'express';
import { z } from 'zod';
import { withTenant } from '../db';
import { audit } from '../lib/audit';
import { unprocessable } from '../lib/errors';
import { asyncHandler, parse } from '../lib/http';
import { A, requireAuth, requirePerm } from '../middleware/auth';

export const adminRouter = Router();
adminRouter.use(requireAuth);

adminRouter.get('/audit', requirePerm('audit:read'), asyncHandler(async (req, res) => {
  const a = A(req);
  const q = parse(z.object({ limit: z.coerce.number().int().min(1).max(200).default(50), offset: z.coerce.number().int().min(0).default(0), entity_type: z.string().max(40).optional() }), req.query);
  const rows = await withTenant(a.businessId, async (db) => (await db.query(
    `SELECT l.id, l.action, l.entity_type, l.entity_id, l.reason, l.metadata, l.created_at, u.full_name AS actor_name
       FROM audit_logs l LEFT JOIN users u ON u.id=l.actor_user_id WHERE l.business_id=$1 AND ($2::text IS NULL OR l.entity_type=$2)
      ORDER BY l.created_at DESC, l.id DESC LIMIT $3 OFFSET $4`, [a.businessId, q.entity_type ?? null, q.limit, q.offset])).rows);
  res.json({ data: rows });
}));

adminRouter.patch('/business', requirePerm('settings:manage'), asyncHandler(async (req, res) => {
  const a = A(req);
  const b = parse(z.object({
    display_name: z.string().trim().min(2).max(120).optional(), legal_name: z.string().trim().min(2).max(160).optional(),
    timezone: z.string().trim().min(3).max(60).optional(),
  }), req.body);
  const row = await withTenant(a.businessId, async (db) => {
    if (b.timezone) {
      const ok = await db.query(`SELECT 1 FROM pg_timezone_names WHERE name=$1`, [b.timezone]);
      if (!ok.rows[0]) throw unprocessable('Zona horaria no válida');
    }
    const r = await db.query(`UPDATE businesses SET display_name=COALESCE($2,display_name), legal_name=COALESCE($3,legal_name), timezone=COALESCE($4,timezone) WHERE id=$1 RETURNING id, display_name, legal_name, slug, timezone, currency`,
      [a.businessId, b.display_name ?? null, b.legal_name ?? null, b.timezone ?? null]);
    await audit(db, { businessId: a.businessId, actorUserId: a.userId, action: 'business.updated', entityType: 'business', entityId: a.businessId, metadata: b });
    return r.rows[0];
  });
  res.json(row);
}));
