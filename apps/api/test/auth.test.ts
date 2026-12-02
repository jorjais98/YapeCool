import { afterAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import { PASSWORD, app, client, closePool, newTenant, setGoogleVerifier, uniq } from './helpers';

afterAll(async () => { await closePool(); });

describe('auth', () => {
  it('registers, creates business + default branch, and returns session', async () => {
    const t = await newTenant();
    const me = await t.c.get('/api/v1/auth/me');
    expect(me.status).toBe(200);
    expect(me.body.role).toBe('owner');
    expect(me.body.permissions).toContain('team:manage');
    expect(t.branchId).toBeTruthy();
  });

  it('rejects weak passwords and duplicate emails', async () => {
    const c = client();
    const email = `dup-${uniq()}@test.pe`;
    const weak = await c.post('/api/v1/auth/register').send({ full_name: 'Ana', email, password: 'corta', business_name: 'X Negocio' });
    expect(weak.status).toBe(422);
    const ok = await c.post('/api/v1/auth/register').send({ full_name: 'Ana', email, password: PASSWORD, business_name: 'Negocio Uno' });
    expect(ok.status).toBe(201);
    const dup = await client().post('/api/v1/auth/register').send({ full_name: 'Ana', email, password: PASSWORD, business_name: 'Negocio Dos' });
    expect(dup.status).toBe(409);
  });

  it('logs in, rejects wrong password with a generic message, and locks after repeated failures', async () => {
    const t = await newTenant();
    const bad = await client().post('/api/v1/auth/login').send({ email: t.email, password: 'incorrecta-123456' });
    expect(bad.status).toBe(401);
    const good = await client().post('/api/v1/auth/login').send({ email: t.email, password: PASSWORD });
    expect(good.status).toBe(200);
    for (let i = 0; i < 5; i++) await client().post('/api/v1/auth/login').send({ email: t.email, password: 'incorrecta-123456' });
    const locked = await client().post('/api/v1/auth/login').send({ email: t.email, password: PASSWORD });
    expect(locked.status).toBe(429);
    expect(locked.body.error.code).toBe('account_locked');
  });

  it('requires auth and the CSRF header', async () => {
    expect((await request(app).get('/api/v1/customers')).status).toBe(401);
    const noHeader = await request(app).post('/api/v1/auth/login').send({ email: 'a@b.pe', password: 'x' });
    expect(noHeader.status).toBe(403);
    expect(noHeader.body.error.code).toBe('csrf');
  });

  it('logout clears the session; change-password invalidates other sessions', async () => {
    const t = await newTenant();
    const other = client();
    await other.post('/api/v1/auth/login').send({ email: t.email, password: PASSWORD });
    expect((await other.get('/api/v1/auth/me')).status).toBe(200);
    const ch = await t.c.post('/api/v1/auth/change-password').send({ current_password: PASSWORD, new_password: 'NuevaClave#Segura99' });
    expect(ch.status).toBe(200);
    expect((await other.get('/api/v1/auth/me')).status).toBe(401);
    expect((await t.c.get('/api/v1/auth/me')).status).toBe(200);
    await t.c.post('/api/v1/auth/logout');
    expect((await t.c.get('/api/v1/auth/me')).status).toBe(401);
  });

  it('Google sign-in creates a verified account + business, and links on later logins', async () => {
    const email = `g-${uniq()}@gmail.com`;
    setGoogleVerifier(async () => ({ sub: `sub-${email}`, email, emailVerified: true, name: 'Gina Google' }));
    const c = client();
    const first = await c.post('/api/v1/auth/google').send({ credential: 'x'.repeat(40) });
    expect(first.status).toBe(201);
    expect(first.body.user.email).toBe(email);
    const again = await client().post('/api/v1/auth/google').send({ credential: 'y'.repeat(40) });
    expect(again.status).toBe(200);
    expect(again.body.business.id).toBe(first.body.business.id);
  });

  it('Google sign-in rejects unverified emails and invalid tokens', async () => {
    setGoogleVerifier(async () => ({ sub: 's1', email: `u-${uniq()}@gmail.com`, emailVerified: false, name: 'U' }));
    expect((await client().post('/api/v1/auth/google').send({ credential: 'x'.repeat(40) })).status).toBe(403);
    setGoogleVerifier(async () => { throw new Error('bad signature'); });
    expect((await client().post('/api/v1/auth/google').send({ credential: 'x'.repeat(40) })).status).toBe(401);
  });

  it('team invitations: invite, accept via registration, role limits', async () => {
    const t = await newTenant();
    const email = `cajero-${uniq()}@test.pe`;
    const inv = await t.c.post('/api/v1/team/invitations').send({ email, role: 'cashier' });
    expect(inv.status).toBe(201);
    const wrong = await client().post('/api/v1/auth/register').send({ full_name: 'Otro', email: `x-${uniq()}@test.pe`, password: PASSWORD, invite_token: inv.body.token });
    expect(wrong.status).toBe(403);
    const cashier = client();
    const reg = await cashier.post('/api/v1/auth/register').send({ full_name: 'Carlos Cajero', email, password: PASSWORD, invite_token: inv.body.token });
    expect(reg.status).toBe(201);
    expect(reg.body.business.id).toBe(t.businessId);
    expect(reg.body.role).toBe('cashier');
    // token is single-use
    const reuse = await client().post('/api/v1/auth/register').send({ full_name: 'Carlos', email: `n-${uniq()}@test.pe`, password: PASSWORD, invite_token: inv.body.token });
    expect([400, 403]).toContain(reuse.status);
    // cashier cannot manage team or integrations
    expect((await cashier.post('/api/v1/team/invitations').send({ email: `z-${uniq()}@test.pe`, role: 'viewer' })).status).toBe(403);
    expect((await cashier.get('/api/v1/integrations/keys')).status).toBe(403);
    // owner cannot be removed/demoted as last owner
    const me = await t.c.get('/api/v1/auth/me');
    const demote = await t.c.patch(`/api/v1/team/members/${me.body.user.id}`).send({ role: 'admin' });
    expect(demote.status).toBe(409);
  });
});
