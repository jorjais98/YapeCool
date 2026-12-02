import type { NextFunction, Request, Response } from 'express';
import rateLimit from 'express-rate-limit';
import { HttpError } from '../lib/errors';

/**
 * CSRF defence for cookie-authenticated, state-changing API calls:
 *  1) cookies are SameSite=Lax; 2) a custom header is required (cannot be set cross-origin without CORS,
 *  which is not enabled); 3) if an Origin header is present it must match the request host.
 */
export function csrfGuard(req: Request, _res: Response, next: NextFunction) {
  if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) return next();
  if (req.path.startsWith('/webhooks/')) return next(); // HMAC-authenticated, no cookies
  if (req.get('x-requested-with') !== 'yapecool') {
    return next(new HttpError(403, 'csrf', 'Solicitud rechazada (CSRF)'));
  }
  const origin = req.get('origin');
  if (origin) {
    try {
      if (new URL(origin).host !== req.get('host')) return next(new HttpError(403, 'csrf', 'Origen no permitido'));
    } catch { return next(new HttpError(403, 'csrf', 'Origen no válido')); }
  }
  next();
}

const tooMany = (_req: Request, _res: Response, next: NextFunction) =>
  next(new HttpError(429, 'rate_limited', 'Demasiados intentos. Intenta nuevamente en unos minutos.'));

export const globalLimiter = rateLimit({ windowMs: 60_000, limit: 600, standardHeaders: true, legacyHeaders: false, handler: tooMany });
export const authLimiter = rateLimit({ windowMs: 15 * 60_000, limit: 30, standardHeaders: true, legacyHeaders: false, handler: tooMany });
export const webhookLimiter = rateLimit({ windowMs: 60_000, limit: 300, standardHeaders: true, legacyHeaders: false, handler: tooMany });
