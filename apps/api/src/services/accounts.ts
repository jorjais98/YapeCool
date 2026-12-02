import bcrypt from 'bcryptjs';
import crypto from 'node:crypto';
import { OAuth2Client } from 'google-auth-library';
import { config } from '../config';
import { query, withTx, type Db } from '../db';
import { audit } from '../lib/audit';
import { randomToken, sha256 } from '../lib/crypto';
import { HttpError, badRequest, conflict, forbidden, unauthorized } from '../lib/errors';
import type { Role } from '../lib/rbac';

const BCRYPT_COST = 12;
const MAX_FAILED = 5;
const LOCK_MINUTES = 15;
// Pre-computed hash used to equalize timing when the account does not exist.
const DUMMY_HASH = bcrypt.hashSync('yapecool-dummy-password', 8);

export const hashPassword = (p: string) => bcrypt.hash(p, BCRYPT_COST);
export const setTenant = (db: Db, businessId: string) => db.query("SELECT set_config('app.business_id', $1, true)", [businessId]);

export function slugify(name: string): string {
  const base = name.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40);
  return `${base || 'negocio'}-${crypto.randomBytes(3).toString('hex')}`;
}

export interface Membership { businessId: string; businessName: string; slug: string; role: Role }

export async function membershipsFor(userId: string): Promise<Membership[]> {
  const { rows } = await query(
    `SELECT b.id, b.display_name, b.slug, m.role FROM business_members m JOIN businesses b ON b.id = m.business_id
      WHERE m.user_id = $1 AND b.status = 'active' ORDER BY m.created_at ASC`, [userId]);
  return rows.map((r) => ({ businessId: r.id, businessName: r.display_name, slug: r.slug, role: r.role }));
}

async function createBusiness(db: Db, userId: string, name: string): Promise<string> {
  const b = await db.query(
    `INSERT INTO businesses (legal_name, display_name, slug) VALUES ($1,$1,$2) RETURNING id`, [name, slugify(name)]);
  const businessId: string = b.rows[0].id;
  await setTenant(db, businessId);
  await db.query(`INSERT INTO business_members (business_id, user_id, role) VALUES ($1,$2,'owner')`, [businessId, userId]);
  await db.query(`INSERT INTO branches (business_id, name) VALUES ($1,'Principal')`, [businessId]);
  await audit(db, { businessId, actorUserId: userId, action: 'business.created', entityType: 'business', entityId: businessId, metadata: { name } });
  return businessId;
}

export interface InviteInfo { businessId: string; businessName: string; email: string; role: Role; inviteId: string }

/** Invitation tokens are `<businessId>.<secret>`; only the hash of the whole token is stored. */
export async function lookupInvite(db: Db, token: string): Promise<InviteInfo> {
  const [bid] = token.split('.');
  if (!/^[0-9a-f-]{36}$/i.test(bid ?? '')) throw badRequest('Invitación no válida');
  await setTenant(db, bid);
  const { rows } = await db.query(
    `SELECT i.id, i.email, i.role, b.display_name FROM staff_invitations i JOIN businesses b ON b.id = i.business_id
      WHERE i.token_hash = $1 AND i.accepted_at IS NULL AND i.revoked_at IS NULL AND i.expires_at > now()`, [sha256(token)]);
  if (!rows[0]) throw badRequest('La invitación no existe, expiró o ya fue usada');
  return { businessId: bid, businessName: rows[0].display_name, email: rows[0].email, role: rows[0].role, inviteId: rows[0].id };
}

async function consumeInvite(db: Db, inv: InviteInfo, userId: string) {
  await setTenant(db, inv.businessId);
  await db.query(
    `INSERT INTO business_members (business_id, user_id, role) VALUES ($1,$2,$3) ON CONFLICT (business_id, user_id) DO NOTHING`,
    [inv.businessId, userId, inv.role]);
  await db.query(`UPDATE staff_invitations SET accepted_at = now() WHERE id = $1`, [inv.inviteId]);
  await audit(db, { businessId: inv.businessId, actorUserId: userId, action: 'team.invitation_accepted', entityType: 'staff_invitation', entityId: inv.inviteId, metadata: { role: inv.role } });
}

export interface AuthResult { userId: string; businessId: string; sessionVersion: number }

export async function register(input: { fullName: string; email: string; password: string; businessName?: string; inviteToken?: string }): Promise<AuthResult> {
  const email = input.email.trim().toLowerCase();
  const hash = await hashPassword(input.password);
  try {
    return await withTx(async (db) => {
      let invite: InviteInfo | undefined;
      if (input.inviteToken) {
        invite = await lookupInvite(db, input.inviteToken);
        if (invite.email.toLowerCase() !== email) throw forbidden('Esta invitación fue emitida para otro correo');
      } else if (!input.businessName) {
        throw badRequest('Indica el nombre de tu negocio');
      }
      const u = await db.query(
        `INSERT INTO users (email, full_name, password_hash) VALUES ($1,$2,$3) RETURNING id, session_version`,
        [email, input.fullName.trim(), hash]);
      const userId: string = u.rows[0].id;
      let businessId: string;
      if (invite) { await consumeInvite(db, invite, userId); businessId = invite.businessId; }
      else businessId = await createBusiness(db, userId, input.businessName!.trim());
      return { userId, businessId, sessionVersion: u.rows[0].session_version };
    });
  } catch (e: any) {
    if (e?.code === '23505') throw conflict('Ya existe una cuenta con ese correo', 'email_taken');
    throw e;
  }
}

export async function loginWithPassword(emailRaw: string, password: string): Promise<AuthResult> {
  const email = emailRaw.trim().toLowerCase();
  const { rows } = await query(
    `SELECT id, password_hash, status, failed_login_attempts, locked_until, session_version FROM users WHERE email = $1`, [email]);
  const u = rows[0];
  if (!u || !u.password_hash) {
    await bcrypt.compare(password, DUMMY_HASH);
    throw unauthorized('Correo o contraseña incorrectos');
  }
  if (u.locked_until && new Date(u.locked_until) > new Date()) {
    throw new HttpError(429, 'account_locked', 'Cuenta bloqueada temporalmente por intentos fallidos. Intenta más tarde.');
  }
  const ok = await bcrypt.compare(password, u.password_hash);
  if (!ok) {
    await query(
      `UPDATE users SET failed_login_attempts = failed_login_attempts + 1,
         locked_until = CASE WHEN failed_login_attempts + 1 >= $2 THEN now() + make_interval(mins => $3) ELSE locked_until END
       WHERE id = $1`, [u.id, MAX_FAILED, LOCK_MINUTES]);
    throw unauthorized('Correo o contraseña incorrectos');
  }
  if (u.status !== 'active') throw forbidden('Tu cuenta está deshabilitada');
  await query(`UPDATE users SET failed_login_attempts = 0, locked_until = NULL, last_login_at = now() WHERE id = $1`, [u.id]);
  return finishLogin(u.id, u.session_version);
}

async function finishLogin(userId: string, sessionVersion: number): Promise<AuthResult> {
  const ms = await membershipsFor(userId);
  if (!ms[0]) throw forbidden('Tu usuario no pertenece a ningún negocio activo');
  return { userId, businessId: ms[0].businessId, sessionVersion };
}

// ---------- Google Sign-In (ID token verification) ----------
export interface GoogleProfile { sub: string; email: string; emailVerified: boolean; name: string; picture?: string }
export type GoogleVerifier = (credential: string) => Promise<GoogleProfile>;

let verifier: GoogleVerifier = async (credential) => {
  const clientId = config().GOOGLE_CLIENT_ID;
  if (!clientId) throw new HttpError(501, 'google_not_configured', 'El acceso con Google no está configurado');
  const client = new OAuth2Client(clientId);
  const ticket = await client.verifyIdToken({ idToken: credential, audience: clientId });
  const p = ticket.getPayload();
  if (!p?.sub || !p.email) throw unauthorized('Token de Google inválido');
  return { sub: p.sub, email: p.email, emailVerified: !!p.email_verified, name: p.name ?? p.email, picture: p.picture };
};
export const setGoogleVerifier = (v: GoogleVerifier) => { verifier = v; };

export async function loginWithGoogle(credential: string, opts: { businessName?: string; inviteToken?: string }): Promise<AuthResult & { created: boolean }> {
  let profile: GoogleProfile;
  try { profile = await verifier(credential); }
  catch (e) {
    if (e instanceof HttpError) throw e;
    throw unauthorized('No se pudo verificar tu cuenta de Google');
  }
  if (!profile.emailVerified) throw forbidden('Tu correo de Google no está verificado');
  const email = profile.email.toLowerCase();

  return withTx(async (db) => {
    let { rows } = await db.query(`SELECT id, status, google_sub, session_version FROM users WHERE google_sub = $1 OR email = $2 ORDER BY (google_sub = $1) DESC LIMIT 1`, [profile.sub, email]);
    let created = false;
    let userId: string; let sv: number;
    if (rows[0]) {
      if (rows[0].status !== 'active') throw forbidden('Tu cuenta está deshabilitada');
      if (rows[0].google_sub && rows[0].google_sub !== profile.sub) throw forbidden('Este correo está vinculado a otra cuenta de Google');
      userId = rows[0].id; sv = rows[0].session_version;
      await db.query(
        `UPDATE users SET google_sub = COALESCE(google_sub,$2), email_verified_at = COALESCE(email_verified_at, now()),
           avatar_url = COALESCE($3, avatar_url), last_login_at = now(), failed_login_attempts = 0, locked_until = NULL WHERE id = $1`,
        [userId, profile.sub, profile.picture ?? null]);
    } else {
      if (!opts.inviteToken && !config().ALLOW_SIGNUP) throw forbidden('El registro está deshabilitado');
      const ins = await db.query(
        `INSERT INTO users (email, full_name, google_sub, email_verified_at, avatar_url, last_login_at) VALUES ($1,$2,$3,now(),$4,now()) RETURNING id, session_version`,
        [email, profile.name, profile.sub, profile.picture ?? null]);
      userId = ins.rows[0].id; sv = ins.rows[0].session_version; created = true;
    }
    if (opts.inviteToken) {
      const inv = await lookupInvite(db, opts.inviteToken);
      if (inv.email.toLowerCase() !== email) throw forbidden('Esta invitación fue emitida para otro correo');
      await consumeInvite(db, inv, userId);
    } else if (created) {
      await createBusiness(db, userId, opts.businessName?.trim() || `Negocio de ${profile.name}`.slice(0, 80));
    }
    const m = await db.query(
      `SELECT b.id FROM business_members m JOIN businesses b ON b.id = m.business_id WHERE m.user_id = $1 AND b.status='active' ORDER BY m.created_at ASC LIMIT 1`, [userId]);
    if (!m.rows[0]) throw forbidden('Tu usuario no pertenece a ningún negocio activo');
    return { userId, businessId: m.rows[0].id, sessionVersion: sv, created };
  });
}

export async function changePassword(userId: string, current: string, next: string): Promise<number> {
  const { rows } = await query(`SELECT password_hash FROM users WHERE id = $1`, [userId]);
  if (rows[0]?.password_hash && !(await bcrypt.compare(current, rows[0].password_hash))) throw forbidden('La contraseña actual es incorrecta');
  const hash = await hashPassword(next);
  const r = await query(`UPDATE users SET password_hash = $2, session_version = session_version + 1 WHERE id = $1 RETURNING session_version`, [userId, hash]);
  return r.rows[0].session_version;
}

export { randomToken };
