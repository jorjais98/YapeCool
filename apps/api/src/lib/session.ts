import type { CookieOptions, Response } from 'express';
import jwt from 'jsonwebtoken';
import { config } from '../config';

export const STAFF_COOKIE = 'yc_session';
export const PORTAL_COOKIE = 'yc_portal';
const ISSUER = 'yapecool';

export interface StaffClaims { sub: string; bid: string; sv: number }
export interface PortalClaims { sub: string; bid: string; cid: string }

function cookieOpts(): CookieOptions {
  const cfg = config();
  return {
    httpOnly: true,
    secure: cfg.NODE_ENV === 'production',
    sameSite: 'lax',
    path: '/',
    maxAge: cfg.SESSION_HOURS * 3600 * 1000,
  };
}

export function signStaff(c: StaffClaims): string {
  return jwt.sign(c, config().JWT_SECRET, { algorithm: 'HS256', audience: 'staff', issuer: ISSUER, expiresIn: `${config().SESSION_HOURS}h` });
}
export function signPortal(c: PortalClaims): string {
  return jwt.sign(c, config().JWT_SECRET, { algorithm: 'HS256', audience: 'portal', issuer: ISSUER, expiresIn: '8h' });
}
export function verifyStaff(token: string): StaffClaims | null {
  try {
    const p = jwt.verify(token, config().JWT_SECRET, { algorithms: ['HS256'], audience: 'staff', issuer: ISSUER }) as any;
    return typeof p.sub === 'string' && typeof p.bid === 'string' ? { sub: p.sub, bid: p.bid, sv: p.sv ?? 0 } : null;
  } catch { return null; }
}
export function verifyPortal(token: string): PortalClaims | null {
  try {
    const p = jwt.verify(token, config().JWT_SECRET, { algorithms: ['HS256'], audience: 'portal', issuer: ISSUER }) as any;
    return p.sub && p.bid && p.cid ? { sub: p.sub, bid: p.bid, cid: p.cid } : null;
  } catch { return null; }
}
export const setStaffCookie = (res: Response, claims: StaffClaims) => res.cookie(STAFF_COOKIE, signStaff(claims), cookieOpts());
export const setPortalCookie = (res: Response, claims: PortalClaims) =>
  res.cookie(PORTAL_COOKIE, signPortal(claims), { ...cookieOpts(), maxAge: 8 * 3600 * 1000 });
export const clearCookie = (res: Response, name: string) =>
  res.clearCookie(name, { httpOnly: true, secure: config().NODE_ENV === 'production', sameSite: 'lax', path: '/' });
