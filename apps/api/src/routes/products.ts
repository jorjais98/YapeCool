import { Router } from 'express';
import { z } from 'zod';
import { withTenant } from '../db';
import { audit } from '../lib/audit';
import { conflict, notFound } from '../lib/errors';
import { asyncHandler, idParam, parse } from '../lib/http';
import { fromMinor } from '../lib/money';
import { A, requireAuth, requirePerm } from '../middleware/auth';
import { applyMovement, assertBranch } from '../services/inventory';
import { money, qty3 } from '../services/sales';

export const productsRouter = Router();
productsRouter.use(requireAuth);

const nz = (s: string | null | undefined) => (s && s.length ? s : null);

productsRouter.get('/', requirePerm('products:read'), asyncHandler(async (req, res) => {
  const a = A(req);
  const q = parse(z.object({
    q: z.string().trim().max(80).optional(), branch_id: z.string().uuid().optional(), status: z.enum(['active', 'inactive']).optional(),
    limit: z.coerce.number().int().min(1).max(500).default(200), offset: z.coerce.number().int().min(0).default(0),
  }), req.query);
  const rows = await withTenant(a.businessId, async (db) => (await db.query(
    `SELECT p.id, p.sku, p.barcode, p.name, p.description, p.unit, p.sale_price, p.cost_price, p.track_stock, p.min_stock, p.status, p.category_id, c.name AS category_name,
            COALESCE((SELECT sum(b.quantity_on_hand) FROM inventory_balances b WHERE b.business_id=p.business_id AND b.product_id=p.id AND ($3::uuid IS NULL OR b.branch_id=$3)),0) AS stock
       FROM products p LEFT JOIN product_categories c ON c.business_id=p.business_id AND c.id=p.category_id
      WHERE p.business_id=$1 AND ($2::text IS NULL OR p.status=$2)
        AND ($4::text IS NULL OR p.name ILIKE '%'||$4||'%' OR p.sku ILIKE '%'||$4||'%' OR p.barcode ILIKE '%'||$4||'%')
      ORDER BY p.name ASC LIMIT $5 OFFSET $6`, [a.businessId, q.status ?? null, q.branch_id ?? null, q.q ?? null, q.limit, q.offset])).rows);
  res.json({ data: rows.map((r) => ({ ...r, low_stock: r.track_stock && Number(r.stock) <= Number(r.min_stock) })) });
}));

const minStock = z.union([z.number(), z.string()]).transform((v) => Number(v)).pipe(z.number().min(0).max(1_000_000));
// Base shape has NO defaults so PATCH can never overwrite untouched fields; create adds defaults explicitly.
const productShape = z.object({
  name: z.string().trim().min(2).max(160),
  sku: z.string().trim().max(60).nullish(), barcode: z.string().trim().max(60).nullish(), description: z.string().trim().max(1000).nullish(),
  unit: z.string().trim().min(1).max(20),
  sale_price: money, cost_price: money,
  track_stock: z.boolean(), min_stock: minStock,
  category_id: z.string().uuid().nullish(),
});
const productCreate = productShape.extend({
  unit: productShape.shape.unit.default('unidad'),
  cost_price: money.optional().transform((v) => v ?? 0),
  track_stock: z.boolean().default(true),
  min_stock: minStock.optional().transform((v) => v ?? 0),
});
const productPatch = productShape.partial().extend({ status: z.enum(['active', 'inactive']).optional() });

productsRouter.post('/', requirePerm('products:write'), asyncHandler(async (req, res) => {
  const a = A(req);
  const b = parse(productCreate.extend({ initial_stock: qty3.optional(), branch_id: z.string().uuid().optional() }), req.body);
  if (b.sale_price < 0 || b.cost_price < 0) throw conflict('Los precios no pueden ser negativos', 'invalid_price');
  const row = await withTenant(a.businessId, async (db) => {
    if (b.category_id) {
      const c = await db.query(`SELECT 1 FROM product_categories WHERE business_id=$1 AND id=$2`, [a.businessId, b.category_id]);
      if (!c.rows[0]) throw notFound('Categoría no encontrada');
    }
    const r = await db.query(
      `INSERT INTO products (business_id, category_id, sku, barcode, name, description, unit, sale_price, cost_price, track_stock, min_stock)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING *`,
      [a.businessId, b.category_id ?? null, nz(b.sku), nz(b.barcode), b.name, nz(b.description), b.unit, fromMinor(b.sale_price), fromMinor(b.cost_price), b.track_stock, b.min_stock]);
    const p = r.rows[0];
    await audit(db, { businessId: a.businessId, actorUserId: a.userId, action: 'product.created', entityType: 'product', entityId: p.id, metadata: { sale_price: p.sale_price } });
    if (b.initial_stock && b.track_stock) {
      let branchId = b.branch_id;
      if (!branchId) branchId = (await db.query(`SELECT id FROM branches WHERE business_id=$1 AND status='active' ORDER BY created_at LIMIT 1`, [a.businessId])).rows[0]?.id;
      if (!branchId) throw conflict('Crea una sucursal antes de registrar stock', 'branch_required');
      await assertBranch(db, a.businessId, branchId);
      await applyMovement(db, { businessId: a.businessId, branchId, productId: p.id, type: 'opening', qtyMilli: b.initial_stock, unitCostMinor: b.cost_price, reason: 'Stock inicial', actorUserId: a.userId });
    }
    return p;
  });
  res.status(201).json(row);
}));

productsRouter.patch('/:id', requirePerm('products:write'), asyncHandler(async (req, res) => {
  const a = A(req); const id = idParam(req);
  const b = parse(productPatch, req.body);
  const row = await withTenant(a.businessId, async (db) => {
    const prev = await db.query(`SELECT sale_price, cost_price FROM products WHERE business_id=$1 AND id=$2 FOR UPDATE`, [a.businessId, id]);
    if (!prev.rows[0]) throw notFound('Producto no encontrado');
    const r = await db.query(
      `UPDATE products SET name=COALESCE($3,name), sku=CASE WHEN $4::boolean THEN $5 ELSE sku END, barcode=CASE WHEN $6::boolean THEN $7 ELSE barcode END,
         description=CASE WHEN $8::boolean THEN $9 ELSE description END, unit=COALESCE($10,unit), sale_price=COALESCE($11,sale_price), cost_price=COALESCE($12,cost_price),
         track_stock=COALESCE($13,track_stock), min_stock=COALESCE($14,min_stock), category_id=CASE WHEN $15::boolean THEN $16 ELSE category_id END, status=COALESCE($17,status)
       WHERE business_id=$1 AND id=$2 RETURNING *`,
      [a.businessId, id, b.name ?? null, 'sku' in b, nz(b.sku), 'barcode' in b, nz(b.barcode), 'description' in b, nz(b.description), b.unit ?? null,
       b.sale_price == null ? null : fromMinor(b.sale_price), b.cost_price == null ? null : fromMinor(b.cost_price), b.track_stock ?? null, b.min_stock ?? null,
       'category_id' in b, b.category_id ?? null, b.status ?? null]);
    const p = r.rows[0];
    const priceChanged = p.sale_price !== prev.rows[0].sale_price || p.cost_price !== prev.rows[0].cost_price;
    await audit(db, { businessId: a.businessId, actorUserId: a.userId, action: priceChanged ? 'product.price_changed' : 'product.updated', entityType: 'product', entityId: id,
      metadata: priceChanged ? { sale_price: { from: prev.rows[0].sale_price, to: p.sale_price }, cost_price: { from: prev.rows[0].cost_price, to: p.cost_price } } : { fields: Object.keys(b) } });
    return p;
  });
  res.json(row);
}));

productsRouter.get('/categories/list', requirePerm('products:read'), asyncHandler(async (req, res) => {
  const a = A(req);
  const rows = await withTenant(a.businessId, async (db) => (await db.query(`SELECT id, name FROM product_categories WHERE business_id=$1 ORDER BY name`, [a.businessId])).rows);
  res.json({ data: rows });
}));
productsRouter.post('/categories', requirePerm('products:write'), asyncHandler(async (req, res) => {
  const a = A(req);
  const b = parse(z.object({ name: z.string().trim().min(2).max(80) }), req.body);
  const row = await withTenant(a.businessId, async (db) => {
    const r = await db.query(`INSERT INTO product_categories (business_id, name) VALUES ($1,$2) RETURNING id, name`, [a.businessId, b.name]);
    await audit(db, { businessId: a.businessId, actorUserId: a.userId, action: 'category.created', entityType: 'product_category', entityId: r.rows[0].id });
    return r.rows[0];
  });
  res.status(201).json(row);
}));
