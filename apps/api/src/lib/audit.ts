import type { Db } from '../db';

export interface AuditEntry {
  businessId: string;
  actorUserId?: string | null;
  action: string;
  entityType: string;
  entityId?: string | null;
  reason?: string | null;
  metadata?: Record<string, unknown>;
}

/** Append-only audit trail (DB triggers forbid UPDATE/DELETE). */
export async function audit(db: Db, e: AuditEntry) {
  await db.query(
    `INSERT INTO audit_logs (business_id, actor_user_id, action, entity_type, entity_id, reason, metadata)
     VALUES ($1,$2,$3,$4,$5,$6,$7)`,
    [e.businessId, e.actorUserId ?? null, e.action, e.entityType, e.entityId ?? null, e.reason ?? null, JSON.stringify(e.metadata ?? {})],
  );
}
