import type { NextFunction, Request, Response } from 'express';
import { HttpError } from '../lib/errors';
import { logger } from '../logger';

export function notFoundHandler(req: Request, res: Response) {
  res.status(404).json({ error: { code: 'not_found', message: `Ruta no encontrada: ${req.method} ${req.path}` } });
}

export function errorHandler(err: any, req: Request, res: Response, _next: NextFunction) {
  if (err instanceof HttpError) {
    return res.status(err.status).json({ error: { code: err.code, message: err.message, details: err.details } });
  }
  if (err?.type === 'entity.parse.failed') {
    return res.status(400).json({ error: { code: 'bad_json', message: 'JSON inválido' } });
  }
  if (err?.type === 'entity.too.large') {
    return res.status(413).json({ error: { code: 'too_large', message: 'Solicitud demasiado grande' } });
  }
  // Postgres constraint violations that slip past validation → safe, generic client errors.
  if (err?.code === '23505') return res.status(409).json({ error: { code: 'duplicate', message: 'El registro ya existe' } });
  if (err?.code === '23503') return res.status(409).json({ error: { code: 'reference_error', message: 'Referencia a un registro inexistente o en uso' } });
  if (err?.code === '23514' || err?.code === '22P02') return res.status(422).json({ error: { code: 'validation_error', message: 'Datos fuera de las reglas permitidas' } });
  if (err?.code === '40001' || err?.code === '40P01') return res.status(409).json({ error: { code: 'retry', message: 'Conflicto de concurrencia, reintenta la operación' } });
  logger.error({ err, path: req.path, method: req.method }, 'Unhandled error');
  res.status(500).json({ error: { code: 'internal', message: 'Error interno del servidor' } });
}
