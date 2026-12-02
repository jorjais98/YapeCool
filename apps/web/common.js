// Shared helpers (no framework). Every dynamic string must go through esc().
export const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

const nf = new Intl.NumberFormat('es-PE', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
export const money = (v) => `S/ ${nf.format(Number(v || 0))}`;
export const num = (v) => new Intl.NumberFormat('es-PE', { maximumFractionDigits: 3 }).format(Number(v || 0));
export const fmtDate = (v) => (v ? new Date(v).toLocaleString('es-PE', { day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' }) : '—');
export const fmtDay = (v) => (v ? new Date(v).toLocaleDateString('es-PE', { day: '2-digit', month: 'short', year: 'numeric' }) : '—');

export class ApiError extends Error {
  constructor(status, code, message, details) { super(message); this.status = status; this.code = code; this.details = details; }
}

export async function api(method, path, body, headers = {}) {
  const res = await fetch(`/api/v1${path}`, {
    method, credentials: 'same-origin',
    headers: { 'X-Requested-With': 'yapecool', ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}), ...headers },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  if (res.status === 204) return null;
  let data = null;
  try { data = await res.json(); } catch { /* non-JSON */ }
  if (!res.ok) {
    const e = data?.error;
    let msg = e?.message || `Error ${res.status}`;
    if (e?.details?.length && e.code === 'validation_error') msg += ': ' + e.details.map((d) => d.message).join('; ');
    if (e?.code === 'insufficient_stock') msg = `Stock insuficiente (disponible: ${e.details?.available ?? 0})`;
    throw new ApiError(res.status, e?.code || 'error', msg, e?.details);
  }
  return data;
}

export function toast(msg, isErr = false) {
  const t = document.createElement('div');
  t.className = 'toast' + (isErr ? ' err' : '');
  t.textContent = msg;
  document.body.appendChild(t);
  setTimeout(() => t.remove(), 4200);
}

export const STATUS = {
  sale: { awaiting_payment: ['review', 'Pendiente de pago'], paid: ['ok', 'Pagada'], cancelled: ['gray', 'Anulada'], expired: ['gray', 'Expirada'] },
  payment: { confirmed: ['ok', 'Confirmado'], needs_review: ['review', 'Por revisar'], rejected: ['bad', 'Rechazado'], detected: ['pending', 'Detectado'], matching: ['pending', 'En conciliación'] },
};
export const pill = (kind, key) => { const [c, l] = STATUS[kind][key] || ['gray', key]; return `<span class="pill ${c}">${esc(l)}</span>`; };

export const METHODS = { cash: 'Efectivo', yape: 'Yape', plin: 'Plin', transfer: 'Transferencia', card: 'Tarjeta', other: 'Otro' };
export const REASONS = {
  no_reference: 'Sin referencia de venta', reference_not_found: 'Referencia no encontrada', ambiguous_reference: 'Referencia ambigua',
  amount_or_currency_mismatch: 'Importe o moneda no coinciden', sale_not_awaiting_payment: 'La venta ya no está pendiente',
  unknown_receiving_account: 'Cuenta receptora desconocida', receiving_account_not_provided: 'Cuenta receptora no informada',
  device_notification_is_auxiliary_evidence: 'Notificación de dispositivo (evidencia auxiliar)', manual_entry_requires_review: 'Registro manual pendiente de revisión',
  gateway_exact_match: 'Coincidencia exacta con pasarela', cash_received_by_cashier: 'Efectivo recibido en caja',
};
export const ROLE_LABEL = { owner: 'Dueño', admin: 'Administrador', manager: 'Gerente', supervisor: 'Supervisor', cashier: 'Cajero', reviewer: 'Revisor', viewer: 'Solo lectura' };

export async function copyText(text) {
  try { await navigator.clipboard.writeText(text); toast('Copiado'); } catch { toast('No se pudo copiar', true); }
}

export function newKey() {
  return (crypto.randomUUID ? crypto.randomUUID() : `${Date.now()}-${Math.random().toString(16).slice(2)}`) + '-ykey';
}
