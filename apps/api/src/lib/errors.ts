export class HttpError extends Error {
  constructor(public status: number, public code: string, message: string, public details?: unknown) {
    super(message);
    this.name = 'HttpError';
  }
}
export const badRequest = (m: string, d?: unknown) => new HttpError(400, 'bad_request', m, d);
export const unauthorized = (m = 'Sesión no válida o expirada') => new HttpError(401, 'unauthorized', m);
export const forbidden = (m = 'No tienes permiso para realizar esta acción') => new HttpError(403, 'forbidden', m);
export const notFound = (m = 'Recurso no encontrado') => new HttpError(404, 'not_found', m);
export const conflict = (m: string, code = 'conflict', d?: unknown) => new HttpError(409, code, m, d);
export const unprocessable = (m: string, d?: unknown) => new HttpError(422, 'validation_error', m, d);
