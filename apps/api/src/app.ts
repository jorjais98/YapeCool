import compression from 'compression';
import cookieParser from 'cookie-parser';
import express from 'express';
import helmet from 'helmet';
import path from 'node:path';
import pinoHttp from 'pino-http';
import { config } from './config';
import { findUp } from './lib/paths';
import { logger } from './logger';
import { errorHandler, notFoundHandler } from './middleware/errorHandler';
import { csrfGuard, globalLimiter } from './middleware/security';
import { adminRouter } from './routes/admin';
import { authRouter } from './routes/auth';
import { cashRouter } from './routes/cash';
import { customersRouter } from './routes/customers';
import { dashboardRouter } from './routes/dashboard';
import { integrationsRouter, webhooksRouter } from './routes/integrations';
import { branchesRouter, inventoryRouter } from './routes/inventory';
import { paymentsRouter } from './routes/payments';
import { portalRouter } from './routes/portal';
import { productsRouter } from './routes/products';
import { salesRouter } from './routes/sales';
import { publicConfigHandler, systemRouter } from './routes/system';
import { teamRouter } from './routes/team';

export function createApp() {
  const prod = config().NODE_ENV === 'production';
  const app = express();
  app.set('trust proxy', 1);
  app.disable('x-powered-by');

  app.use(pinoHttp({
    logger,
    autoLogging: { ignore: (req) => req.url === '/healthz' || req.url === '/readyz' },
    serializers: { req: (r) => ({ id: r.id, method: r.method, url: r.url?.split('?')[0] }), res: (r) => ({ statusCode: r.statusCode }) },
  }));
  app.use(helmet({
    contentSecurityPolicy: {
      useDefaults: false,
      directives: {
        'default-src': ["'self'"],
        'script-src': ["'self'", 'https://accounts.google.com/gsi/client'],
        'style-src': ["'self'", "'unsafe-inline'", 'https://accounts.google.com/gsi/style'],
        'img-src': ["'self'", 'data:', 'https:'],
        'connect-src': ["'self'", 'https://accounts.google.com/gsi/'],
        'frame-src': ['https://accounts.google.com/gsi/'],
        'font-src': ["'self'"],
        'object-src': ["'none'"],
        'base-uri': ["'self'"],
        'form-action': ["'self'"],
        'frame-ancestors': ["'none'"],
        ...(prod ? { 'upgrade-insecure-requests': [] } : {}),
      },
    },
    crossOriginOpenerPolicy: { policy: 'same-origin-allow-popups' }, // required by Google Identity popup flow
    hsts: prod ? { maxAge: 31536000, includeSubDomains: true } : false,
  }));
  app.use(compression());
  app.use(express.json({ limit: '256kb', verify: (req, _res, buf) => { (req as any).rawBody = buf; } }));
  app.use(cookieParser());
  app.use(globalLimiter);

  app.use(systemRouter);

  const api = express.Router();
  api.use((_req, res, next) => { res.set('Cache-Control', 'no-store'); next(); });
  api.use(csrfGuard);
  api.get('/config', publicConfigHandler);
  api.use('/auth', authRouter);
  api.use('/dashboard', dashboardRouter);
  api.use('/customers', customersRouter);
  api.use('/products', productsRouter);
  api.use('/inventory', inventoryRouter);
  api.use('/branches', branchesRouter);
  api.use('/sales', salesRouter);
  api.use('/payments', paymentsRouter);
  api.use('/cash-sessions', cashRouter);
  api.use('/team', teamRouter);
  api.use('/integrations', integrationsRouter);
  api.use('/webhooks', webhooksRouter);
  api.use('/portal', portalRouter);
  api.use('/admin', adminRouter);
  api.use(notFoundHandler);
  app.use('/api/v1', api);

  // Static web app
  const webDir = findUp(path.join('apps', 'web'));
  app.use(express.static(webDir, {
    index: 'index.html', maxAge: '1h', etag: true,
    setHeaders: (res, file) => { if (file.endsWith('.html')) res.setHeader('Cache-Control', 'no-cache'); },
  }));
  app.use('/api', notFoundHandler);
  app.get('*', (_req, res) => res.sendFile(path.join(webDir, 'index.html')));

  app.use(errorHandler);
  return app;
}
