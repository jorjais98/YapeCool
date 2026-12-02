import { Router } from 'express';
import { z } from 'zod';
import { withTenant } from '../db';
import { audit } from '../lib/audit';
import { conflict, notFound } from '../lib/errors';
import { asyncHandler, parse } from '../lib/http';
import { fromMinor } from '../lib/money';
import { A, requireAuth, requirePerm } from '../middleware/auth';
import { applyMovement, assertBranch, isInbound, type MovementType } from '../services/inventory';
import { money, qty3 } from '../services/sales';

export const inventoryRouter = Router();
export const branchesRouter = Router();
inventoryRouter.use(requireAuth);
branchesRouter.use(requireAuth);

const manualTypes = ['opening', 'purchase', 'return', 'adjustment_in', 'adjustment_out'] as const;

inventoryRouter.get('/balances', requirePerm('inventory:read'), asyncHandler(async (req, res) => {
  const a = A(req);
  const q = parse(z.object({ branch_id: z.string().uuid().optional() }), req.query);
  const rows = await withTenant(a.businessId, async (db) => (await db.query(
    `SELECT b.branch_id, br.name AS branch_name, b.product_id, p.name AS product_name, p.sku, b.quantity_on_hand, p.min_stock, b.updated_at
       FROM inventory_balances b JOIN products p ON p.business_id=b.business_id AND p.id=b.product_id JOIN branches br ON br.business_id=b.business_id AND br.id=b.branch_id
      WHERE b.business_id=$1 AND ($2::uuid IS NULL OR b.branch_id=$2) ORDER BY p.name, br.name`, [a.businessId, q.branch_id ?? null])).rows);
  res.json({ data: rows });
}));

inventoryRouter.get('/movements', requirePerm('inventory:read'), asyncHandler(async (req, res) => {
  const a = A(req);
  const q = parse(z.object({ product_id: z.string().uuid().optional(), branch_id: z.string().uuid().optional(), limit: z.coerce.number().int().min(1).max(200).default(50), offset: z.coerce.number().int().min(0).default(0) }), req.query);
  const rows = await withTenant(a.businessId, async (db) => (await db.query(
    `SELECT m.id, m.movement_type, m.quantity, m.unit_cost, m.reason, m.reference_type, m.reference_id, m.occurred_at, p.name AS product_name, br.name AS branch_name, u.full_name AS actor_name
       FROM inventory_movements m JOIN products p ON p.business_id=m.business_id AND p.id=m.product_id JOIN branches br ON br.business_id=m.business_id AND br.id=m.branch_id LEFT JOIN users u ON u.id=m.actor_user_id
      WHERE m.business_id=$1 AND ($2::uuid IS NULL OR m.product_id=$2) AND ($3::uuid IS NULL OR m.branch_id=$3)
      ORDER BY m.occurred_at DESC, m.id DESC LIMIT $4 OFFSET $5`, [a.businessId, q.product_id ?? null, q.branch_id ?? null, q.limit, q.offset])).rows);
  res.json({ data: rows });
}));

inventoryRouter.post('/movements', requirePerm('inventory:write'), asyncHandler(async (req, res) => {
  const a = A(req);
  const b = parse(z.object({
    branch_id: z.string().uuid(), product_id: z.string().uuid(), movement_type: z.enum(manualTypes), quantity: qty3,
    unit_cost: money.optional(), reason: z.string().trim().max(300).optional(),
  }), req.body);
  if ((b.movement_type === 'adjustment_in' || b.movement_type === 'adjustment_out') && !b.reason) throw conflict('Los ajustes requieren un motivo', 'reason_required');
  const out = await withTenant(a.businessId, async (db) => {
    await assertBranch(db, a.businessId, b.branch_id);
    const p = await db.query(`SELECT track_stock FROM products WHERE business_id=$1 AND id=$2`, [a.businessId, b.product_id]);
    if (!p.rows[0]) throw notFound('Producto no encontrado');
    if (!p.rows[0].track_stock) throw conflict('El producto no controla stock', 'stock_not_tracked');
    const r = await applyMovement(db, { businessId: a.businessId, branchId: b.branch_id, productId: b.product_id, type: b.movement_type as MovementType, qtyMilli: b.quantity, unitCostMinor: b.unit_cost, reason: b.reason, actorUserId: a.userId });
    await audit(db, { businessId: a.businessId, actorUserId: a.userId, action: 'inventory.movement', entityType: 'product', entityId: b.product_id, reason: b.reason,
      metadata: { type: b.movement_type, quantity: fromMinor(b.quantity, 3), branch_id: b.branch_id, direction: isInbound(b.movement_type as MovementType) ? 'in' : 'out' } });
    return r;
  });
  res.status(201).json({ movement_id: out.movementId, quantity_on_hand: out.balance });
}));

/** Sets stock to an exact count by appending a compensating movement (never rewrites history). */
inventoryRouter.post('/adjust-to', requirePerm('inventory:write'), asyncHandler(async (req, res) => {
  const a = A(req);
  const b = parse(z.object({
    branch_id: z.string().uuid(), product_id: z.string().uuid(), reason: z.string().trim().min(3).max(300),
    new_quantity: z.union([z.number(), z.string()]).transform((v, ctx) => {
      const s = String(v).trim();
      if (!/^\d+(\.\d{1,3})?$/.test(s)) { ctx.addIssue({ code: 'custom', message: 'Cantidad inválida' }); return z.NEVER; }
      const [i, f = ''] = s.split('.'); return Number(i) * 1000 + Number(f.padEnd(3, '0'));
    }),
  }), req.body);
  const out = await withTenant(a.businessId, async (db) => {
    await assertBranch(db, a.businessId, b.branch_id);
    const p = await db.query(`SELECT track_stock FROM products WHERE business_id=$1 AND id=$2`, [a.businessId, b.product_id]);
    if (!p.rows[0]) throw notFound('Producto no encontrado');
    if (!p.rows[0].track_stock) throw conflict('El producto no controla stock', 'stock_not_tracked');
    const cur = await db.query(`SELECT quantity_on_hand FROM inventory_balances WHERE business_id=$1 AND branch_id=$2 AND product_id=$3 FOR UPDATE`, [a.businessId, b.branch_id, b.product_id]);
    const have = Math.round(Number(cur.rows[0]?.quantity_on_hand ?? 0) * 1000);
    const diff = b.new_quantity - have;
    if (diff === 0) return { quantity_on_hand: fromMinor(have, 3), changed: false };
    const r = await applyMovement(db, { businessId: a.businessId, branchId: b.branch_id, productId: b.product_id, type: diff > 0 ? 'adjustment_in' : 'adjustment_out', qtyMilli: Math.abs(diff), reason: b.reason, actorUserId: a.userId });
    await audit(db, { businessId: a.businessId, actorUserId: a.userId, action: 'inventory.adjusted', entityType: 'product', entityId: b.product_id, reason: b.reason, metadata: { from: fromMinor(have, 3), to: fromMinor(b.new_quantity, 3), branch_id: b.branch_id } });
    return { quantity_on_hand: r.balance, changed: true };
  });
  res.json(out);
}));

// ---------- Branches ----------
branchesRouter.get('/', asyncHandler(async (req, res) => {
  const a = A(req);
  const rows = await withTenant(a.businessId, async (db) => (await db.query(`SELECT id, name, address, status, created_at FROM branches WHERE business_id=$1 ORDER BY created_at`, [a.businessId])).rows);
  res.json({ data: rows });
}));
branchesRouter.post('/', requirePerm('branches:manage'), asyncHandler(async (req, res) => {
  const a = A(req);
  const b = parse(z.object({ name: z.string().trim().min(2).max(80), address: z.string().trim().max(200).optional() }), req.body);
  const row = await withTenant(a.businessId, async (db) => {
    const r = await db.query(`INSERT INTO branches (business_id, name, address) VALUES ($1,$2,$3) RETURNING id, name, address, status`, [a.businessId, b.name, b.address ?? null]);
    await audit(db, { businessId: a.businessId, actorUserId: a.userId, action: 'branch.created', entityType: 'branch', entityId: r.rows[0].id });
    return r.rows[0];
  });
  res.status(201).json(row);
}));
branchesRouter.patch('/:id', requirePerm('branches:manage'), asyncHandler(async (req, res) => {
  const a = A(req);
  const id = parse(z.string().uuid(), req.params.id);
  const b = parse(z.object({ name: z.string().trim().min(2).max(80).optional(), address: z.string().trim().max(200).nullish(), status: z.enum(['active', 'inactive']).optional() }), req.body);
  const row = await withTenant(a.businessId, async (db) => {
    if (b.status === 'inactive') {
      const act = await db.query(`SELECT count(*)::int AS n FROM branches WHERE business_id=$1 AND status='active' AND id<>$2`, [a.businessId, id]);
      if (act.rows[0].n === 0) throw conflict('Debe existir al menos una sucursal activa', 'last_branch');
    }
    const r = await db.query(`UPDATE branches SET name=COALESCE($3,name), address=CASE WHEN $4::boolean THEN $5 ELSE address END, status=COALESCE($6,status) WHERE business_id=$1 AND id=$2 RETURNING id, name, address, status`,
      [a.businessId, id, b.name ?? null, 'address' in b, b.address ?? null, b.status ?? null]);
    if (!r.rows[0]) throw notFound('Sucursal no encontrada');
    await audit(db, { businessId: a.businessId, actorUserId: a.userId, action: 'branch.updated', entityType: 'branch', entityId: id, metadata: b });
    return r.rows[0];
  });
  res.json(row);
}));
