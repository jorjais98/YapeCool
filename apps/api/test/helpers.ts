import crypto from 'node:crypto';
import request from 'supertest';
import { createApp } from '../src/app';
import { closePool } from '../src/db';
import { setGoogleVerifier } from '../src/services/accounts';

export const app = createApp();
export const uniq = () => crypto.randomBytes(5).toString('hex');
export const PASSWORD = 'Contrase\u00f1aSegura#2026';

export function client() {
  const agent = request.agent(app);
  const wrap = (m: 'get' | 'post' | 'patch' | 'delete') => (url: string) => {
    const r = (agent as any)[m](url);
    return m === 'get' ? r : r.set('X-Requested-With', 'yapecool');
  };
  return { get: wrap('get'), post: wrap('post'), patch: wrap('patch'), delete: wrap('delete') };
}
export type Client = ReturnType<typeof client>;

export async function newTenant(name = 'Bodega Test') {
  const c = client();
  const email = `owner-${uniq()}@test.pe`;
  const res = await c.post('/api/v1/auth/register').send({ full_name: 'Dueña Prueba', email, password: PASSWORD, business_name: `${name} ${uniq()}` });
  if (res.status !== 201) throw new Error(`register failed ${res.status} ${JSON.stringify(res.body)}`);
  const branches = await c.get('/api/v1/branches');
  return { c, email, businessId: res.body.business.id as string, slug: res.body.business.slug as string, branchId: branches.body.data[0].id as string };
}

export async function addProduct(c: Client, branchId: string, over: Record<string, unknown> = {}) {
  const r = await c.post('/api/v1/products').send({ name: `Producto ${uniq()}`, sale_price: '10.00', cost_price: '6.00', initial_stock: 10, branch_id: branchId, min_stock: 2, ...over });
  if (r.status !== 201) throw new Error(`product failed ${r.status} ${JSON.stringify(r.body)}`);
  return r.body;
}

export const idem = () => `idem-${uniq()}-${uniq()}`;
export { setGoogleVerifier, closePool };
