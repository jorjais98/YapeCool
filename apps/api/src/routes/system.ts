import { Router } from 'express';
import { config } from '../config';
import { query } from '../db';
import { asyncHandler } from '../lib/http';

export const systemRouter = Router();

systemRouter.get('/healthz', (_req, res) => res.json({ status: 'ok' }));
systemRouter.get('/readyz', asyncHandler(async (_req, res) => {
  await query('SELECT 1');
  res.json({ status: 'ready' });
}));

/** Public, non-secret runtime config for the web client. */
export const publicConfigHandler = (_req: any, res: any) => {
  const c = config();
  res.json({ google_client_id: c.GOOGLE_CLIENT_ID ?? null, allow_signup: c.ALLOW_SIGNUP });
};
