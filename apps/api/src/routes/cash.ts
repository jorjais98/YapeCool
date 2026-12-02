import { Router } from 'express';
import { z } from 'zod';
import { withTenant } from '../db';
import { audit } from '../lib/audit';
import { conflict, notFound } from '../lib/errors';
import { asyncHandler, idParam, parse } from '../lib/http';
import { fromMinor, toMinor } from '../lib/money';
import { can } from '../lib/rbac';
import { A, requireAuth, requirePerm } from '../middleware/auth';
import { assertBranch } from '../services/inventory';
import { money } from '../services/sales';

export const cashRouter = Router();
cashRouter.use(requireAuth);

const SUMMARY = `
  SELECT cs.*, u.full_name AS cashier_name, br.name AS branch_name,
    COALESCE((SELECT sum(amount) FROM cash_movements m WHERE m.business_id=cs.business_id AND m.cash_session_id=cs.id AND m.kind IN ('income','deposit')),0) AS inflow,
    COALESCE((SELECT sum(amount) FROM cash_movements m WHERE m.business_id=cs.business_id AND m.cash_session_id=cs.id AND m.kind IN ('expense','withdrawal')),0) AS outflow
  FROM cash_sessions cs JOIN users u ON u.id=cs.cashier_user_id JOIN branches br ON br.business_id=cs.business_id AND br.id=cs.branch_id`;

cashRouter.get('/current', requirePerm('cash:use'), asyncHandler(async (req, res) => {
  const a = A(req);
  const q = parse(z.object({ branch_id: z.string().uuid().optional() }), req.query);
  const rows = await withTenant(a.businessId, async (db) => (await db.query(
    `${SUMMARY} WHERE cs.business_id=$1 AND cs.cashier_user_id=$2 AND cs.status='open' AND ($3::uuid IS NULL OR cs.branch_id=$3)`, [a.businessId, a.userId, q.branch_id ?? null])).rows);
  res.json({ data: rows.map((r) => ({ ...r, expected_amount: fromMinor(toMinor(r.opening_amount) + toMinor(r.inflow) - toMinor(r.outflow)) })) });
}));

cashRouter.get('/', requirePerm('cash:use'), asyncHandler(async (req, res) => {
  const a = A(req);
  const seeAll = can(a.role, 'cash:review');
  const rows = await withTenant(a.businessId, async (db) => (await db.query(
    `${SUMMARY} WHERE cs.business_id=$1 AND ($2::boolean OR cs.cashier_user_id=$3) ORDER BY cs.opened_at DESC LIMIT 50`, [a.businessId, seeAll, a.userId])).rows);
  res.json({ data: rows });
}));

cashRouter.post('/open', requirePerm('cash:use'), asyncHandler(async (req, res) => {
  const a = A(req);
  const b = parse(z.object({ branch_id: z.string().uuid(), opening_amount: money.default(0 as any) }), req.body);
  if (b.opening_amount < 0) throw conflict('El monto inicial no puede ser negativo', 'invalid_amount');
  const row = await withTenant(a.businessId, async (db) => {
    await assertBranch(db, a.businessId, b.branch_id);
    const r = await db.query(
      `INSERT INTO cash_sessions (business_id, branch_id, cashier_user_id, opening_amount) VALUES ($1,$2,$3,$4) RETURNING *`,
      [a.businessId, b.branch_id, a.userId, fromMinor(b.opening_amount)]).catch((e) => {
        if (e.code === '23505') throw conflict('Ya tienes una caja abierta en esta sucursal', 'cash_already_open');
        throw e;
      });
    await audit(db, { businessId: a.businessId, actorUserId: a.userId, action: 'cash.opened', entityType: 'cash_session', entityId: r.rows[0].id, metadata: { opening_amount: r.rows[0].opening_amount } });
    return r.rows[0];
  });
  res.status(201).json(row);
}));

cashRouter.post('/:id/movements', requirePerm('cash:use'), asyncHandler(async (req, res) => {
  const a = A(req); const id = idParam(req);
  const b = parse(z.object({ kind: z.enum(['expense', 'withdrawal', 'deposit']), amount: money, description: z.string().trim().min(3).max(200) }), req.body);
  if (b.amount <= 0) throw conflict('El importe debe ser mayor a cero', 'invalid_amount');
  const row = await withTenant(a.businessId, async (db) => {
    const s = await db.query(`SELECT cashier_user_id, status FROM cash_sessions WHERE business_id=$1 AND id=$2 FOR UPDATE`, [a.businessId, id]);
    if (!s.rows[0]) throw notFound('Caja no encontrada');
    if (s.rows[0].cashier_user_id !== a.userId) throw conflict('Solo el cajero titular puede registrar movimientos', 'not_session_owner');
    if (s.rows[0].status !== 'open') throw conflict('La caja está cerrada', 'cash_closed');
    const r = await db.query(`INSERT INTO cash_movements (business_id, cash_session_id, kind, amount, description, actor_user_id) VALUES ($1,$2,$3,$4,$5,$6) RETURNING *`,
      [a.businessId, id, b.kind, fromMinor(b.amount), b.description, a.userId]);
    await audit(db, { businessId: a.businessId, actorUserId: a.userId, action: 'cash.movement', entityType: 'cash_session', entityId: id, metadata: { kind: b.kind, amount: fromMinor(b.amount) } });
    return r.rows[0];
  });
  res.status(201).json(row);
}));

cashRouter.post('/:id/close', requirePerm('cash:use'), asyncHandler(async (req, res) => {
  const a = A(req); const id = idParam(req);
  const b = parse(z.object({ closing_amount: money, note: z.string().trim().max(300).optional() }), req.body);
  if (b.closing_amount < 0) throw conflict('El monto de cierre no puede ser negativo', 'invalid_amount');
  const row = await withTenant(a.businessId, async (db) => {
    const s = await db.query(`${SUMMARY} WHERE cs.business_id=$1 AND cs.id=$2 FOR UPDATE OF cs`, [a.businessId, id]);
    const cs = s.rows[0];
    if (!cs) throw notFound('Caja no encontrada');
    if (cs.cashier_user_id !== a.userId && !can(a.role, 'cash:review')) throw conflict('Solo el cajero titular o un supervisor puede cerrar esta caja', 'not_session_owner');
    if (cs.status !== 'open') throw conflict('La caja ya está cerrada', 'cash_closed');
    const expected = toMinor(cs.opening_amount) + toMinor(cs.inflow) - toMinor(cs.outflow);
    const diff = b.closing_amount - expected;
    const r = await db.query(
      `UPDATE cash_sessions SET status=$3, closed_at=now(), closing_amount=$4, expected_amount=$5, difference_amount=$6 WHERE business_id=$1 AND id=$2 RETURNING *`,
      [a.businessId, id, diff === 0 ? 'closed' : 'review', fromMinor(b.closing_amount), fromMinor(expected), fromMinor(diff)]);
    await audit(db, { businessId: a.businessId, actorUserId: a.userId, action: 'cash.closed', entityType: 'cash_session', entityId: id, reason: b.note,
      metadata: { expected: fromMinor(expected), counted: fromMinor(b.closing_amount), difference: fromMinor(diff) } });
    return r.rows[0];
  });
  res.json(row);
}));
