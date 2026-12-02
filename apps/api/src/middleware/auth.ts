import type { NextFunction, Request, RequestHandler, Response } from 'express';
import { query } from '../db';
import { forbidden, unauthorized } from '../lib/errors';
import { asyncHandler } from '../lib/http';
import { can, type Permission, type Role } from '../lib/rbac';
import { PORTAL_COOKIE, STAFF_COOKIE, verifyPortal, verifyStaff } from '../lib/session';

export interface AuthCtx {
  userId: string; businessId: string; role: Role; email: string; fullName: string;
}
export interface PortalCtx { accountId: string; businessId: string; customerId: string }

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request { auth?: AuthCtx; portal?: PortalCtx; rawBody?: Buffer }
  }
}

/** Authenticates staff via httpOnly cookie and re-reads role/membership from the DB on every request. */
export const requireAuth: RequestHandler = asyncHandler(async (req, _res, next) => {
  const token = req.cookies?.[STAFF_COOKIE];
  const claims = token ? verifyStaff(token) : null;
  if (!claims) throw unauthorized();
  const { rows } = await query(
    `SELECT u.id, u.email, u.full_name, u.status, u.session_version, m.role, b.status AS business_status
       FROM users u
       JOIN business_members m ON m.user_id = u.id AND m.business_id = $2
       JOIN businesses b ON b.id = m.business_id
      WHERE u.id = $1`,
    [claims.sub, claims.bid],
  );
  const r = rows[0];
  if (!r || r.status !== 'active' || r.business_status !== 'active' || r.session_version !== claims.sv) throw unauthorized();
  req.auth = { userId: r.id, businessId: claims.bid, role: r.role, email: r.email, fullName: r.full_name };
  next();
});

export const requirePerm = (...perms: Permission[]): RequestHandler => (req: Request, _res: Response, next: NextFunction) => {
  if (!req.auth) return next(unauthorized());
  if (!perms.every((p) => can(req.auth!.role, p))) return next(forbidden());
  next();
};

export const requirePortal: RequestHandler = asyncHandler(async (req, _res, next) => {
  const token = req.cookies?.[PORTAL_COOKIE];
  const claims = token ? verifyPortal(token) : null;
  if (!claims) throw unauthorized();
  const { rows } = await query(
    `SELECT 1 FROM businesses WHERE id=$1 AND status='active'`, [claims.bid]);
  if (!rows[0]) throw unauthorized();
  req.portal = { accountId: claims.sub, businessId: claims.bid, customerId: claims.cid };
  next();
});

/** Helper for handlers: auth is guaranteed by requireAuth. */
export const A = (req: Request): AuthCtx => {
  if (!req.auth) throw unauthorized();
  return req.auth;
};
