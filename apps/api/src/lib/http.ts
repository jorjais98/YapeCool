import type { NextFunction, Request, RequestHandler, Response } from 'express';
import { z } from 'zod';
import { unprocessable } from './errors';

export const asyncHandler =
  (fn: (req: Request, res: Response, next: NextFunction) => Promise<unknown>): RequestHandler =>
  (req, res, next) => {
    fn(req, res, next).catch(next);
  };

export function parse<S extends z.ZodTypeAny>(schema: S, data: unknown): z.infer<S> {
  const r = schema.safeParse(data);
  if (!r.success) {
    const details = r.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message }));
    throw unprocessable('Datos inválidos', details);
  }
  return r.data;
}

export const uuidParam = z.string().uuid();
export function idParam(req: Request, name = 'id'): string {
  return parse(uuidParam, req.params[name]);
}
