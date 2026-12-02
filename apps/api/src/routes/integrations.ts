import { Router } from 'express';
import { z } from 'zod';
import { query, withTenant } from '../db';
import { audit } from '../lib/audit';
import { decrypt, encrypt, hmacHex, randomToken, safeEqualHex } from '../lib/crypto';
import { HttpError, notFound, unauthorized } from '../lib/errors';
import { asyncHandler, idParam, parse } from '../lib/http';
import { toMinor } from '../lib/money';
import { A, requireAuth, requirePerm } from '../middleware/auth';
import { webhookLimiter } from '../middleware/security';
import { processIncomingEvent } from '../services/payments';

export const integrationsRouter = Router();
export const webhooksRouter = Router();
integrationsRouter.use(requireAuth);

integrationsRouter.get('/keys', requirePerm('integrations:manage'), asyncHandler(async (req, res) => {
  const a = A(req);
  const { rows } = await query(`SELECT id, label, status, last_used_at, created_at, revoked_at FROM integration_keys WHERE business_id=$1 ORDER BY created_at DESC`, [a.businessId]);
  res.json({ data: rows });
}));

/** The signing secret is returned exactly once; it is stored encrypted and cannot be read back. */
integrationsRouter.post('/keys', requirePerm('integrations:manage'), asyncHandler(async (req, res) => {
  const a = A(req);
  const b = parse(z.object({ label: z.string().trim().min(2).max(60) }), req.body);
  const secret = `ycs_${randomToken(32)}`;
  const out = await withTenant(a.businessId, async (db) => {
    const r = await db.query(`INSERT INTO integration_keys (business_id, label, secret_enc, created_by) VALUES ($1,$2,$3,$4) RETURNING id, label, created_at`, [a.businessId, b.label, encrypt(secret), a.userId]);
    await audit(db, { businessId: a.businessId, actorUserId: a.userId, action: 'integration.key_created', entityType: 'integration_key', entityId: r.rows[0].id });
    return r.rows[0];
  });
  res.status(201).json({ ...out, key_id: out.id, secret, note: 'Guarda el secreto ahora: no se puede volver a mostrar.' });
}));

integrationsRouter.delete('/keys/:id', requirePerm('integrations:manage'), asyncHandler(async (req, res) => {
  const a = A(req); const id = idParam(req);
  await withTenant(a.businessId, async (db) => {
    const r = await db.query(`UPDATE integration_keys SET status='revoked', revoked_at=now() WHERE business_id=$1 AND id=$2 AND status='active' RETURNING id`, [a.businessId, id]);
    if (!r.rows[0]) throw notFound('Credencial no encontrada');
    await audit(db, { businessId: a.businessId, actorUserId: a.userId, action: 'integration.key_revoked', entityType: 'integration_key', entityId: id });
  });
  res.status(204).end();
}));

integrationsRouter.get('/accounts', requirePerm('integrations:manage'), asyncHandler(async (req, res) => {
  const a = A(req);
  const rows = await withTenant(a.businessId, async (db) => (await db.query(`SELECT id, provider, display_name, external_account_ref, status FROM payment_accounts WHERE business_id=$1 ORDER BY created_at`, [a.businessId])).rows);
  res.json({ data: rows });
}));
integrationsRouter.post('/accounts', requirePerm('integrations:manage'), asyncHandler(async (req, res) => {
  const a = A(req);
  const b = parse(z.object({ provider: z.enum(['yape', 'plin', 'bank', 'gateway', 'other']), display_name: z.string().trim().min(2).max(80), external_account_ref: z.string().trim().min(2).max(80) }), req.body);
  const row = await withTenant(a.businessId, async (db) => {
    const r = await db.query(`INSERT INTO payment_accounts (business_id, provider, display_name, external_account_ref) VALUES ($1,$2,$3,$4) RETURNING id, provider, display_name, external_account_ref, status`, [a.businessId, b.provider, b.display_name, b.external_account_ref]);
    await audit(db, { businessId: a.businessId, actorUserId: a.userId, action: 'integration.account_created', entityType: 'payment_account', entityId: r.rows[0].id });
    return r.rows[0];
  });
  res.status(201).json(row);
}));

// ---------- Public webhook (HMAC-authenticated; no cookies) ----------
const TOLERANCE_SECONDS = 300;
const eventSchema = z.object({
  event_id: z.string().trim().min(1).max(120),
  status: z.enum(['succeeded', 'failed', 'pending']).default('succeeded'),
  amount: z.union([z.number(), z.string()]),
  currency: z.string().trim().toUpperCase().length(3).default('PEN'),
  provider: z.string().trim().min(1).max(30).optional(),
  reference: z.string().trim().min(1).max(80).optional(),
  account_ref: z.string().trim().min(1).max(80).optional(),
  occurred_at: z.string().datetime({ offset: true }).optional(),
});

webhooksRouter.post('/payments', webhookLimiter, asyncHandler(async (req, res) => {
  const keyId = req.get('x-yapecool-key-id') ?? '';
  const ts = req.get('x-yapecool-timestamp') ?? '';
  const sigHeader = (req.get('x-yapecool-signature') ?? '').replace(/^sha256=/, '');
  if (!/^[0-9a-f-]{36}$/i.test(keyId) || !/^\d{9,13}$/.test(ts) || !sigHeader || !req.rawBody) throw unauthorized('Firma de webhook inválida');
  const tsNum = Number(ts) > 1e11 ? Math.floor(Number(ts) / 1000) : Number(ts);
  if (Math.abs(Date.now() / 1000 - tsNum) > TOLERANCE_SECONDS) throw new HttpError(401, 'timestamp_out_of_range', 'Marca de tiempo fuera de tolerancia');

  const { rows } = await query(`SELECT id, business_id, secret_enc, status FROM integration_keys WHERE id=$1`, [keyId]);
  const key = rows[0];
  if (!key || key.status !== 'active') throw unauthorized('Firma de webhook inválida');
  const expected = hmacHex(decrypt(key.secret_enc), `${ts}.${req.rawBody.toString('utf8')}`);
  if (!safeEqualHex(expected, sigHeader.toLowerCase())) throw unauthorized('Firma de webhook inválida');

  const b = parse(eventSchema, req.body);
  const amountMinor = toMinor(b.amount);
  const out = await withTenant(key.business_id, async (db) => {
    await db.query(`UPDATE integration_keys SET last_used_at=now() WHERE id=$1`, [key.id]);
    return processIncomingEvent(db, {
      businessId: key.business_id, source: 'gateway_webhook', sourceEventId: b.event_id, amountMinor, currency: b.currency, provider: b.provider ?? null,
      reference: b.reference ?? null, accountRef: b.account_ref ?? null, occurredAt: b.occurred_at ?? null, status: b.status, payload: req.body,
    });
  });
  res.status(200).json({ received: true, outcome: out.outcome, payment_id: out.paymentId ?? null, sale_id: out.saleId ?? null, reason: out.reason ?? null });
}));
