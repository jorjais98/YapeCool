import type { Db } from '../db';
import { audit } from '../lib/audit';
import { sha256 } from '../lib/crypto';
import { conflict, notFound } from '../lib/errors';
import { fromMinor, toMinor } from '../lib/money';

export type PaymentSource = 'gateway_webhook' | 'device_notification' | 'manual';

export interface IncomingEvent {
  businessId: string; source: PaymentSource; sourceEventId: string; amountMinor: number; currency: string;
  provider?: string | null; reference?: string | null; accountRef?: string | null; occurredAt?: string | null;
  status?: 'succeeded' | 'failed' | 'pending'; payload: unknown; actorUserId?: string | null;
}
export interface EventOutcome {
  outcome: 'confirmed' | 'needs_review' | 'ignored' | 'duplicate';
  eventId: string; paymentId?: string; saleId?: string | null; reason?: string;
}

function stable(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(stable).join(',')}]`;
  if (v && typeof v === 'object') {
    return `{${Object.keys(v as object).sort().map((k) => `${JSON.stringify(k)}:${stable((v as any)[k])}`).join(',')}}`;
  }
  return JSON.stringify(v);
}

/** Marks a locked sale as paid and records the income transaction. Caller owns the payment row. */
export async function markSalePaid(db: Db, p: { businessId: string; sale: any; paymentId: string; description: string }) {
  await db.query(`UPDATE sales SET status='paid', paid_at=now() WHERE business_id=$1 AND id=$2`, [p.businessId, p.sale.id]);
  await db.query(
    `INSERT INTO transactions (business_id, payment_id, kind, amount, currency, description) VALUES ($1,$2,'income',$3,$4,$5)`,
    [p.businessId, p.paymentId, p.sale.total, p.sale.currency, p.description]);
}

export async function lockSale(db: Db, businessId: string, saleId: string) {
  const r = await db.query(`SELECT * FROM sales WHERE business_id=$1 AND id=$2 FOR UPDATE`, [businessId, saleId]);
  return r.rows[0] ?? null;
}

/** Confirms a sale paid with an already-recorded event (authenticated gateway, manual decision, cash). */
export async function confirmForSale(db: Db, p: {
  businessId: string; sale: any; eventId: string; accountId?: string | null; provider?: string | null;
  reference?: string | null; reason: string; actorUserId?: string | null; action: string;
}) {
  const pay = await db.query(
    `INSERT INTO payments (business_id, sale_id, event_id, account_id, amount, currency, status, confidence_reason, confirmed_at, provider, reference, reviewed_by, reviewed_at, review_reason)
     VALUES ($1,$2,$3,$4,$5,$6,'confirmed',$7, now(),$8,$9,$10, CASE WHEN $10::uuid IS NULL THEN NULL ELSE now() END, $7) RETURNING id`,
    [p.businessId, p.sale.id, p.eventId, p.accountId ?? null, p.sale.total, p.sale.currency, p.reason, p.provider ?? null, p.reference ?? null, p.actorUserId ?? null]);
  const paymentId: string = pay.rows[0].id;
  await markSalePaid(db, { businessId: p.businessId, sale: p.sale, paymentId, description: `Cobro de venta ${p.sale.sale_number ?? p.sale.id}` });
  await db.query(`UPDATE payment_events SET processing_status='processed' WHERE business_id=$1 AND id=$2`, [p.businessId, p.eventId]);
  await audit(db, { businessId: p.businessId, actorUserId: p.actorUserId, action: p.action, entityType: 'payment', entityId: paymentId, reason: p.reason, metadata: { sale_id: p.sale.id, amount: p.sale.total } });
  return paymentId;
}

async function insertReviewPayment(db: Db, e: IncomingEvent, eventId: string, saleId: string | null, reason: string, accountId: string | null) {
  const pay = await db.query(
    `INSERT INTO payments (business_id, sale_id, event_id, account_id, amount, currency, status, confidence_reason, provider, reference)
     VALUES ($1,$2,$3,$4,$5,$6,'needs_review',$7,$8,$9) RETURNING id`,
    [e.businessId, saleId, eventId, accountId, fromMinor(e.amountMinor), e.currency, reason, e.provider ?? null, e.reference ?? null]);
  await db.query(`UPDATE payment_events SET processing_status='needs_review' WHERE business_id=$1 AND id=$2`, [e.businessId, eventId]);
  await audit(db, { businessId: e.businessId, actorUserId: e.actorUserId, action: 'payment.needs_review', entityType: 'payment', entityId: pay.rows[0].id, reason, metadata: { source: e.source, amount: fromMinor(e.amountMinor) } });
  return pay.rows[0].id as string;
}

/**
 * Deterministic, idempotent reconciliation.
 * Auto-confirm ONLY when: authenticated gateway evidence + status succeeded + unambiguous reference +
 * exact amount/currency + known receiving account (when accounts are configured) + sale still awaiting payment.
 * Everything else is parked for human review.
 */
export async function processIncomingEvent(db: Db, e: IncomingEvent): Promise<EventOutcome> {
  if (e.amountMinor <= 0) throw conflict('El importe debe ser mayor a cero', 'invalid_amount');
  const hash = sha256(stable(e.payload));
  const ins = await db.query(
    `INSERT INTO payment_events (business_id, source, source_event_id, payload_hash, amount, currency, provider, occurred_at, reference, raw_payload)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) ON CONFLICT (business_id, source, source_event_id) DO NOTHING RETURNING id`,
    [e.businessId, e.source, e.sourceEventId, hash, fromMinor(e.amountMinor), e.currency, e.provider ?? null, e.occurredAt ?? null, e.reference ?? null, JSON.stringify(e.payload)]);

  if (ins.rowCount === 0) {
    const ex = await db.query(
      `SELECT ev.id, ev.payload_hash, p.id AS payment_id, p.sale_id FROM payment_events ev LEFT JOIN payments p ON p.event_id = ev.id AND p.business_id = ev.business_id
        WHERE ev.business_id=$1 AND ev.source=$2 AND ev.source_event_id=$3 LIMIT 1`, [e.businessId, e.source, e.sourceEventId]);
    const row = ex.rows[0];
    if (row.payload_hash !== hash) throw conflict('El identificador de evento ya fue usado con otro contenido', 'event_id_reused');
    return { outcome: 'duplicate', eventId: row.id, paymentId: row.payment_id ?? undefined, saleId: row.sale_id };
  }
  const eventId: string = ins.rows[0].id;

  if (e.status && e.status !== 'succeeded') {
    await db.query(`UPDATE payment_events SET processing_status='ignored' WHERE business_id=$1 AND id=$2`, [e.businessId, eventId]);
    return { outcome: 'ignored', eventId, reason: `provider_status_${e.status}` };
  }

  // Receiving account check
  let accountId: string | null = null;
  let accountReason: string | null = null;
  const accounts = await db.query(`SELECT id, external_account_ref FROM payment_accounts WHERE business_id=$1 AND status='active' AND external_account_ref IS NOT NULL`, [e.businessId]);
  if (e.accountRef) {
    const found = accounts.rows.find((a) => a.external_account_ref === e.accountRef);
    if (found) accountId = found.id; else accountReason = 'unknown_receiving_account';
  } else if (accounts.rows.length > 0 && e.source === 'gateway_webhook') {
    accountReason = 'receiving_account_not_provided';
  }

  // Sale matching by unambiguous reference
  let sale: any = null;
  let reason: string | null = null;
  if (e.reference) {
    const m = await db.query(
      `SELECT id FROM sales WHERE business_id=$1 AND (sale_number = $2 OR external_ref = $2)`, [e.businessId, e.reference]);
    if (m.rows.length === 1) sale = await lockSale(db, e.businessId, m.rows[0].id);
    else reason = m.rows.length === 0 ? 'reference_not_found' : 'ambiguous_reference';
  } else reason = 'no_reference';

  if (sale && !reason) {
    if (sale.status !== 'awaiting_payment') reason = 'sale_not_awaiting_payment';
    else if (sale.currency.trim() !== e.currency || toMinor(sale.total) !== e.amountMinor) reason = 'amount_or_currency_mismatch';
  }
  if (!reason && accountReason) reason = accountReason;
  if (!reason && e.source !== 'gateway_webhook') reason = e.source === 'device_notification' ? 'device_notification_is_auxiliary_evidence' : 'manual_entry_requires_review';

  if (!reason && sale) {
    const paymentId = await confirmForSale(db, {
      businessId: e.businessId, sale, eventId, accountId, provider: e.provider, reference: e.reference,
      reason: 'gateway_exact_match', action: 'payment.auto_confirmed',
    });
    return { outcome: 'confirmed', eventId, paymentId, saleId: sale.id };
  }
  const paymentId = await insertReviewPayment(db, e, eventId, sale?.id ?? null, reason ?? 'unmatched', accountId);
  return { outcome: 'needs_review', eventId, paymentId, saleId: sale?.id ?? null, reason: reason ?? 'unmatched' };
}

/** Human decision (reviewer+). Always requires a reason, always audited. */
export async function resolvePayment(db: Db, p: {
  businessId: string; paymentId: string; decision: 'confirm' | 'reject'; reason: string; saleId?: string | null; actorUserId: string;
}) {
  const r = await db.query(`SELECT * FROM payments WHERE business_id=$1 AND id=$2 FOR UPDATE`, [p.businessId, p.paymentId]);
  const pay = r.rows[0];
  if (!pay) throw notFound('Pago no encontrado');
  if (!['needs_review', 'detected', 'matching'].includes(pay.status)) throw conflict('El pago ya fue resuelto', 'already_resolved');

  if (p.decision === 'reject') {
    await db.query(`UPDATE payments SET status='rejected', reviewed_by=$3, reviewed_at=now(), review_reason=$4 WHERE business_id=$1 AND id=$2`, [p.businessId, p.paymentId, p.actorUserId, p.reason]);
    await db.query(`UPDATE payment_events SET processing_status='rejected' WHERE business_id=$1 AND id=$2`, [p.businessId, pay.event_id]);
    await audit(db, { businessId: p.businessId, actorUserId: p.actorUserId, action: 'payment.rejected', entityType: 'payment', entityId: p.paymentId, reason: p.reason });
    return { status: 'rejected' as const, saleId: pay.sale_id as string | null };
  }

  const saleId = p.saleId ?? pay.sale_id;
  if (!saleId) throw conflict('Selecciona la venta a la que corresponde este pago', 'sale_required');
  const sale = await lockSale(db, p.businessId, saleId);
  if (!sale) throw notFound('Venta no encontrada');
  if (sale.status !== 'awaiting_payment') throw conflict('La venta no está pendiente de pago', 'sale_not_awaiting_payment');
  if (sale.currency.trim() !== pay.currency.trim() || toMinor(sale.total) !== toMinor(pay.amount)) {
    throw conflict('El importe o la moneda del pago no coincide con la venta', 'amount_mismatch', { sale_total: sale.total, payment_amount: pay.amount });
  }
  await db.query(
    `UPDATE payments SET status='confirmed', sale_id=$3, confirmed_at=now(), reviewed_by=$4, reviewed_at=now(), review_reason=$5 WHERE business_id=$1 AND id=$2`,
    [p.businessId, p.paymentId, saleId, p.actorUserId, p.reason]);
  await markSalePaid(db, { businessId: p.businessId, sale, paymentId: p.paymentId, description: `Cobro de venta ${sale.sale_number ?? sale.id} (revisión manual)` });
  await db.query(`UPDATE payment_events SET processing_status='processed' WHERE business_id=$1 AND id=$2`, [p.businessId, pay.event_id]);
  await audit(db, { businessId: p.businessId, actorUserId: p.actorUserId, action: 'payment.manually_confirmed', entityType: 'payment', entityId: p.paymentId, reason: p.reason, metadata: { sale_id: saleId } });
  return { status: 'confirmed' as const, saleId: saleId as string };
}
