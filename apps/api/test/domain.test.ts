import crypto from 'node:crypto';
import pg from 'pg';
import { afterAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import { addProduct, app, client, closePool, idem, newTenant, PASSWORD, uniq } from './helpers';

afterAll(async () => { await closePool(); });
const sale = (branchId: string, items: any[], over: Record<string, unknown> = {}) => ({ branch_id: branchId, payment_method: 'yape', items, ...over });

describe('multi-tenant isolation', () => {
  it("tenant B cannot read or touch tenant A's data (API + RLS)", async () => {
    const a = await newTenant('A'); const b = await newTenant('B');
    const prod = await addProduct(a.c, a.branchId);
    const cust = (await a.c.post('/api/v1/customers').send({ full_name: 'Cliente de A' })).body;
    expect((await b.c.get('/api/v1/products')).body.data.find((p: any) => p.id === prod.id)).toBeUndefined();
    expect((await b.c.get(`/api/v1/customers/${cust.id}`)).status).toBe(404);
    expect((await b.c.patch(`/api/v1/products/${prod.id}`).send({ name: 'Hack' })).status).toBe(404);
    const s = await b.c.post('/api/v1/sales').set('Idempotency-Key', idem()).send(sale(b.branchId, [{ product_id: prod.id, quantity: 1 }]));
    expect(s.status).toBe(404);
    const cross = await b.c.post('/api/v1/sales').set('Idempotency-Key', idem()).send(sale(a.branchId, [{ product_id: prod.id, quantity: 1 }]));
    expect(cross.status).toBe(404);
  });

  it('database enforces RLS even for raw queries with the runtime role', async () => {
    const a = await newTenant('RLS-A'); const b = await newTenant('RLS-B');
    await addProduct(a.c, a.branchId);
    const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
    try {
      const none = await pool.query('SELECT count(*)::int AS n FROM products'); // no tenant context
      expect(none.rows[0].n).toBe(0);
      const cl = await pool.connect();
      await cl.query('BEGIN'); await cl.query("SELECT set_config('app.business_id',$1,true)", [b.businessId]);
      expect((await cl.query('SELECT count(*)::int AS n FROM products')).rows[0].n).toBe(0);
      await expect(cl.query(`INSERT INTO customers (business_id, full_name) VALUES ($1,'x')`, [a.businessId])).rejects.toThrow(/row-level security/);
      await cl.query('ROLLBACK'); cl.release();
    } finally { await pool.end(); }
  });

  it('audit log and inventory ledger are append-only', async () => {
    const a = await newTenant('Immut');
    await addProduct(a.c, a.branchId);
    const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
    const cl = await pool.connect();
    try {
      await cl.query('BEGIN'); await cl.query("SELECT set_config('app.business_id',$1,true)", [a.businessId]);
      await expect(cl.query('DELETE FROM audit_logs')).rejects.toThrow(/append-only/);
      await cl.query('ROLLBACK'); await cl.query('BEGIN'); await cl.query("SELECT set_config('app.business_id',$1,true)", [a.businessId]);
      await expect(cl.query(`UPDATE inventory_movements SET quantity = 999`)).rejects.toThrow(/append-only/);
    } finally { try { await cl.query('ROLLBACK'); } catch {} cl.release(); await pool.end(); }
  });
});

describe('sales + inventory', () => {
  it('creates a sale atomically: totals, snapshot, stock decrement, sequential number', async () => {
    const t = await newTenant();
    const p = await addProduct(t.c, t.branchId, { sale_price: '12.50', initial_stock: 5 });
    const r = await t.c.post('/api/v1/sales').set('Idempotency-Key', idem()).send(sale(t.branchId, [{ product_id: p.id, quantity: 2, discount: '1.00' }]));
    expect(r.status).toBe(201);
    expect(r.body.sale_number).toBe('V-00001');
    expect(r.body.total).toBe('24.00');
    expect(r.body.status).toBe('awaiting_payment');
    expect(r.body.items[0].line_total).toBe('24.00');
    const bal = await t.c.get('/api/v1/inventory/balances');
    expect(bal.body.data.find((b: any) => b.product_id === p.id).quantity_on_hand).toBe('3.000');
    const second = await t.c.post('/api/v1/sales').set('Idempotency-Key', idem()).send(sale(t.branchId, [{ product_id: p.id, quantity: 1 }]));
    expect(second.body.sale_number).toBe('V-00002');
  });

  it('idempotency: same key replays, different payload is rejected, stock moves once', async () => {
    const t = await newTenant();
    const p = await addProduct(t.c, t.branchId, { initial_stock: 5 });
    const key = idem(); const body = sale(t.branchId, [{ product_id: p.id, quantity: 1 }]);
    const r1 = await t.c.post('/api/v1/sales').set('Idempotency-Key', key).send(body);
    const r2 = await t.c.post('/api/v1/sales').set('Idempotency-Key', key).send(body);
    expect(r1.status).toBe(201); expect(r2.status).toBe(201);
    expect(r2.body.id).toBe(r1.body.id);
    expect(r2.headers['idempotent-replayed']).toBe('true');
    const diff = await t.c.post('/api/v1/sales').set('Idempotency-Key', key).send(sale(t.branchId, [{ product_id: p.id, quantity: 2 }]));
    expect(diff.status).toBe(422);
    const bal = await t.c.get('/api/v1/inventory/balances');
    expect(bal.body.data[0].quantity_on_hand).toBe('4.000');
    expect((await t.c.post('/api/v1/sales').send(body)).status).toBe(422); // missing key
  });

  it('rejects insufficient stock without side effects; concurrent sales never oversell', async () => {
    const t = await newTenant();
    const p = await addProduct(t.c, t.branchId, { initial_stock: 5 });
    const over = await t.c.post('/api/v1/sales').set('Idempotency-Key', idem()).send(sale(t.branchId, [{ product_id: p.id, quantity: 6 }]));
    expect(over.status).toBe(409); expect(over.body.error.code).toBe('insufficient_stock');
    expect((await t.c.get('/api/v1/sales')).body.data).toHaveLength(0);
    const results = await Promise.all(Array.from({ length: 8 }, () =>
      t.c.post('/api/v1/sales').set('Idempotency-Key', idem()).send(sale(t.branchId, [{ product_id: p.id, quantity: 1 }]))));
    expect(results.filter((r) => r.status === 201)).toHaveLength(5);
    expect(results.filter((r) => r.status === 409)).toHaveLength(3);
    const bal = await t.c.get('/api/v1/inventory/balances');
    expect(bal.body.data[0].quantity_on_hand).toBe('0.000');
    const numbers = (await t.c.get('/api/v1/sales')).body.data.map((s: any) => s.sale_number).sort();
    expect(new Set(numbers).size).toBe(5);
  });

  it('cancelling an unpaid sale restores stock via compensating movement; paid sale cannot be cancelled', async () => {
    const t = await newTenant();
    const p = await addProduct(t.c, t.branchId, { initial_stock: 5 });
    const s = (await t.c.post('/api/v1/sales').set('Idempotency-Key', idem()).send(sale(t.branchId, [{ product_id: p.id, quantity: 3 }]))).body;
    const c = await t.c.post(`/api/v1/sales/${s.id}/cancel`).send({ reason: 'Cliente se arrepintió' });
    expect(c.status).toBe(200); expect(c.body.status).toBe('cancelled');
    expect((await t.c.get('/api/v1/inventory/balances')).body.data[0].quantity_on_hand).toBe('5.000');
    expect((await t.c.post(`/api/v1/sales/${s.id}/cancel`).send({ reason: 'otra vez' })).status).toBe(409);
    const mv = (await t.c.get('/api/v1/inventory/movements')).body.data.map((m: any) => m.movement_type);
    expect(mv).toEqual(expect.arrayContaining(['opening', 'sale', 'return']));
  });

  it('inventory adjust-to requires reason and appends compensating movements', async () => {
    const t = await newTenant();
    const p = await addProduct(t.c, t.branchId, { initial_stock: 10 });
    const bad = await t.c.post('/api/v1/inventory/movements').send({ branch_id: t.branchId, product_id: p.id, movement_type: 'adjustment_out', quantity: 1 });
    expect(bad.status).toBe(409);
    const adj = await t.c.post('/api/v1/inventory/adjust-to').send({ branch_id: t.branchId, product_id: p.id, new_quantity: 7, reason: 'Conteo físico' });
    expect(adj.body.quantity_on_hand).toBe('7.000');
    const out = await t.c.post('/api/v1/inventory/movements').send({ branch_id: t.branchId, product_id: p.id, movement_type: 'adjustment_out', quantity: 100, reason: 'merma' });
    expect(out.status).toBe(409);
  });

  it('cash sale requires an open cash session, then confirms payment and cash movement; closing computes difference', async () => {
    const t = await newTenant();
    const p = await addProduct(t.c, t.branchId, { sale_price: '20.00' });
    const noCash = await t.c.post('/api/v1/sales').set('Idempotency-Key', idem()).send(sale(t.branchId, [{ product_id: p.id, quantity: 1 }], { payment_method: 'cash' }));
    expect(noCash.status).toBe(409); expect(noCash.body.error.code).toBe('cash_session_required');
    const open = await t.c.post('/api/v1/cash-sessions/open').send({ branch_id: t.branchId, opening_amount: '100' });
    expect(open.status).toBe(201);
    expect((await t.c.post('/api/v1/cash-sessions/open').send({ branch_id: t.branchId, opening_amount: '5' })).status).toBe(409);
    const s = await t.c.post('/api/v1/sales').set('Idempotency-Key', idem()).send(sale(t.branchId, [{ product_id: p.id, quantity: 2 }], { payment_method: 'cash' }));
    expect(s.status).toBe(201); expect(s.body.status).toBe('paid');
    await t.c.post(`/api/v1/cash-sessions/${open.body.id}/movements`).send({ kind: 'expense', amount: '10', description: 'Bolsas' });
    const close = await t.c.post(`/api/v1/cash-sessions/${open.body.id}/close`).send({ closing_amount: '130' });
    expect(close.body.expected_amount).toBe('130.00');
    expect(close.body.status).toBe('closed');
    const dash = await t.c.get('/api/v1/dashboard/summary');
    expect(dash.body.income.today_income).toBe('40.00');
    expect(dash.body.expenses.amount).toBe('10.00');
  });
});

describe('payment reconciliation (webhook)', () => {
  async function setupKey() {
    const t = await newTenant();
    const k = await t.c.post('/api/v1/integrations/keys').send({ label: 'Pasarela' });
    expect(k.status).toBe(201);
    const p = await addProduct(t.c, t.branchId, { sale_price: '50.00', initial_stock: 20 });
    const mk = async () => (await t.c.post('/api/v1/sales').set('Idempotency-Key', idem()).send(sale(t.branchId, [{ product_id: p.id, quantity: 1 }]))).body;
    const send = (payload: any, opts: { secret?: string; ts?: number; keyId?: string } = {}) => {
      const raw = JSON.stringify(payload); const ts = String(opts.ts ?? Math.floor(Date.now() / 1000));
      const sig = crypto.createHmac('sha256', opts.secret ?? k.body.secret).update(`${ts}.${raw}`).digest('hex');
      return request(app).post('/api/v1/webhooks/payments').set('Content-Type', 'application/json')
        .set('X-YapeCool-Key-Id', opts.keyId ?? k.body.key_id).set('X-YapeCool-Timestamp', ts).set('X-YapeCool-Signature', `sha256=${sig}`).send(raw);
    };
    return { t, mk, send, key: k.body };
  }

  it('auto-confirms exact match with valid signature; replay is idempotent and does not double-pay', async () => {
    const { t, mk, send } = await setupKey();
    const s = await mk();
    const ev = { event_id: `evt-${uniq()}`, amount: '50.00', currency: 'PEN', provider: 'yape', reference: s.sale_number };
    const r1 = await send(ev);
    expect(r1.status).toBe(200); expect(r1.body.outcome).toBe('confirmed');
    const r2 = await send(ev);
    expect(r2.body.outcome).toBe('duplicate');
    const sale1 = await t.c.get(`/api/v1/sales/${s.id}`);
    expect(sale1.body.status).toBe('paid');
    expect(sale1.body.payments.filter((p: any) => p.status === 'confirmed')).toHaveLength(1);
    const reuse = await send({ ...ev, amount: '51.00' });
    expect(reuse.status).toBe(409); expect(reuse.body.error.code).toBe('event_id_reused');
  });

  it('rejects invalid signature, stale timestamp, revoked key', async () => {
    const { t, mk, send, key } = await setupKey();
    const s = await mk();
    const ev = { event_id: `evt-${uniq()}`, amount: '50.00', reference: s.sale_number };
    expect((await send(ev, { secret: 'ycs_wrong' })).status).toBe(401);
    expect((await send(ev, { ts: Math.floor(Date.now() / 1000) - 3600 })).status).toBe(401);
    expect((await send(ev, { keyId: crypto.randomUUID() })).status).toBe(401);
    expect((await t.c.get(`/api/v1/sales/${s.id}`)).body.status).toBe('awaiting_payment');
    await t.c.delete(`/api/v1/integrations/keys/${key.key_id}`);
    expect((await send(ev)).status).toBe(401);
  });

  it('never auto-confirms: amount mismatch, missing reference, unknown reference', async () => {
    const { t, mk, send } = await setupKey();
    const s = await mk();
    const a = await send({ event_id: `e-${uniq()}`, amount: '49.99', reference: s.sale_number });
    expect(a.body.outcome).toBe('needs_review'); expect(a.body.reason).toBe('amount_or_currency_mismatch');
    const b = await send({ event_id: `e-${uniq()}`, amount: '50.00' });
    expect(b.body.outcome).toBe('needs_review'); expect(b.body.reason).toBe('no_reference');
    const c = await send({ event_id: `e-${uniq()}`, amount: '50.00', reference: 'V-99999' });
    expect(c.body.reason).toBe('reference_not_found');
    expect((await t.c.get(`/api/v1/sales/${s.id}`)).body.status).toBe('awaiting_payment');
    const queue = await t.c.get('/api/v1/payments?status=needs_review');
    expect(queue.body.data).toHaveLength(3);
  });

  it('manual review: requires reason, confirms matching sale, blocks mismatch, blocks double resolution', async () => {
    const { t, mk, send } = await setupKey();
    const s = await mk();
    const amb = await send({ event_id: `e-${uniq()}`, amount: '50.00' });
    const noReason = await t.c.post(`/api/v1/payments/${amb.body.payment_id}/resolve`).send({ decision: 'confirm', sale_id: s.id });
    expect(noReason.status).toBe(422);
    const ok = await t.c.post(`/api/v1/payments/${amb.body.payment_id}/resolve`).send({ decision: 'confirm', sale_id: s.id, reason: 'Verificado en la app del banco' });
    expect(ok.status).toBe(200);
    expect((await t.c.get(`/api/v1/sales/${s.id}`)).body.status).toBe('paid');
    expect((await t.c.post(`/api/v1/payments/${amb.body.payment_id}/resolve`).send({ decision: 'reject', reason: 'otra vez no' })).status).toBe(409);
    const s2 = await mk();
    const wrong = await send({ event_id: `e-${uniq()}`, amount: '10.00' });
    const mismatch = await t.c.post(`/api/v1/payments/${wrong.body.payment_id}/resolve`).send({ decision: 'confirm', sale_id: s2.id, reason: 'intento de forzar' });
    expect(mismatch.status).toBe(409); expect(mismatch.body.error.code).toBe('amount_mismatch');
    const rej = await t.c.post(`/api/v1/payments/${wrong.body.payment_id}/resolve`).send({ decision: 'reject', reason: 'Importe no corresponde' });
    expect(rej.body.status).toBe('rejected');
    const audit = await t.c.get('/api/v1/admin/audit');
    expect(audit.body.data.map((x: any) => x.action)).toEqual(expect.arrayContaining(['payment.manually_confirmed', 'payment.rejected']));
  });

  it('device notifications are auxiliary evidence only; cashier manual payment needs reviewer', async () => {
    const { t, mk } = await setupKey();
    const s = await mk();
    const inv = await t.c.post('/api/v1/team/invitations').send({ email: `c-${uniq()}@test.pe`, role: 'cashier' });
    const cashier = client();
    await cashier.post('/api/v1/auth/register').send({ full_name: 'Cajero Uno', email: inv.body.email, password: PASSWORD, invite_token: inv.body.token });
    const m = await cashier.post(`/api/v1/sales/${s.id}/manual-payment`).send({ provider: 'yape', reference: 'OP-123456', reason: 'Cliente mostró captura' });
    expect(m.status).toBe(201); expect(m.body.outcome).toBe('needs_review');
    expect((await t.c.get(`/api/v1/sales/${s.id}`)).body.status).toBe('awaiting_payment');
    expect((await cashier.post(`/api/v1/payments/${m.body.payment_id}/resolve`).send({ decision: 'confirm', reason: 'yo mismo lo apruebo' })).status).toBe(403);
    const ok = await t.c.post(`/api/v1/payments/${m.body.payment_id}/resolve`).send({ decision: 'confirm', reason: 'Validado contra el estado de cuenta' });
    expect(ok.status).toBe(200);
    expect((await t.c.get(`/api/v1/sales/${s.id}`)).body.status).toBe('paid');
  });
});

describe('customer portal', () => {
  it('invitation → activation → login; customer sees only their own data', async () => {
    const t = await newTenant('Portal');
    const p = await addProduct(t.c, t.branchId, { initial_stock: 10 });
    const email = `cli-${uniq()}@test.pe`;
    const c1 = (await t.c.post('/api/v1/customers').send({ full_name: 'María Torres', email, document_type: 'dni', document_number: '12345678' })).body;
    const c2 = (await t.c.post('/api/v1/customers').send({ full_name: 'Otro Cliente' })).body;
    const s1 = (await t.c.post('/api/v1/sales').set('Idempotency-Key', idem()).send(sale(t.branchId, [{ product_id: p.id, quantity: 1 }], { customer_id: c1.id }))).body;
    const s2 = (await t.c.post('/api/v1/sales').set('Idempotency-Key', idem()).send(sale(t.branchId, [{ product_id: p.id, quantity: 1 }], { customer_id: c2.id }))).body;
    const inv = await t.c.post(`/api/v1/customers/${c1.id}/portal-invitations`).send({});
    expect(inv.status).toBe(201);
    const portal = client();
    expect((await portal.post('/api/v1/portal/auth/activate').send({ token: inv.body.token, password: 'ClavePortal#2026' })).status).toBe(201);
    expect((await portal.post('/api/v1/portal/auth/activate').send({ token: inv.body.token, password: 'OtraClave#2026x' })).status).toBe(400);
    const mine = await portal.get('/api/v1/portal/me/sales');
    expect(mine.body.data.map((x: any) => x.id)).toEqual([s1.id]);
    expect((await portal.get(`/api/v1/portal/me/sales/${s2.id}`)).status).toBe(404);
    expect((await portal.get('/api/v1/customers')).status).toBe(401); // portal cookie is not a staff session
    expect((await t.c.get('/api/v1/portal/me')).status).toBe(401);   // staff cookie is not a portal session
    const login = client();
    expect((await login.post('/api/v1/portal/auth/login').send({ business: t.slug, email, password: 'mala-clave-123' })).status).toBe(401);
    expect((await login.post('/api/v1/portal/auth/login').send({ business: t.slug, email, password: 'ClavePortal#2026' })).status).toBe(200);
    expect((await login.get('/api/v1/portal/me')).body.full_name).toBe('María Torres');
  });
});

describe('rbac + validation', () => {
  it('viewer is read-only; invalid input yields 422 with details', async () => {
    const t = await newTenant();
    const inv = await t.c.post('/api/v1/team/invitations').send({ email: `v-${uniq()}@test.pe`, role: 'viewer' });
    const viewer = client();
    await viewer.post('/api/v1/auth/register').send({ full_name: 'Vera Viewer', email: inv.body.email, password: PASSWORD, invite_token: inv.body.token });
    expect((await viewer.get('/api/v1/products')).status).toBe(200);
    expect((await viewer.post('/api/v1/products').send({ name: 'No', sale_price: '1' })).status).toBe(403);
    expect((await viewer.post('/api/v1/customers').send({ full_name: 'No' })).status).toBe(403);
    const bad = await t.c.post('/api/v1/customers').send({ full_name: 'A', document_type: 'dni', document_number: '123' });
    expect([409, 422]).toContain(bad.status);
    const badId = await t.c.get('/api/v1/customers/not-a-uuid');
    expect(badId.status).toBe(422);
  });

  it('health endpoints work and unknown API routes return JSON 404', async () => {
    expect((await request(app).get('/healthz')).body.status).toBe('ok');
    expect((await request(app).get('/readyz')).body.status).toBe('ready');
    const nf = await request(app).get('/api/v1/nope');
    expect(nf.status).toBe(404); expect(nf.body.error.code).toBe('not_found');
  });
});
