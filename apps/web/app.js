import { ApiError, ROLE_LABEL, api, esc, toast } from './common.js';
import { can, state } from './ui.js';
import { VIEWS } from './views.js';

const root = document.getElementById('app');
const params = new URLSearchParams(location.search);
const inviteToken = params.get('invite');
let cfg = { google_client_id: null, allow_signup: true };

// ------------------------------------------------------------------ boot
async function boot() {
  try { cfg = await api('GET', '/config'); } catch { /* defaults */ }
  try { state.me = await api('GET', '/auth/me'); }
  catch (e) { if (!(e instanceof ApiError) || e.status !== 401) { root.innerHTML = `<div class="authwrap"><div class="authcard"><h1>No pudimos conectar</h1><p class="sub">Revisa tu conexión e inténtalo de nuevo.</p><button class="primary" onclick="location.reload()">Reintentar</button></div></div>`; return; } }
  if (state.me) {
    if (inviteToken) { try { state.me = await api('POST', '/auth/accept-invite', { token: inviteToken }); toast('Te uniste al equipo'); } catch (e) { toast(e.message, true); } history.replaceState(null, '', location.pathname + location.hash); }
    return startApp();
  }
  renderAuth();
}

// ------------------------------------------------------------------ auth screens
async function renderAuth() {
  let invite = null;
  if (inviteToken) { try { invite = await api('GET', `/auth/invite-info?token=${encodeURIComponent(inviteToken)}`); } catch (e) { toast(e.message, true); } }
  let mode = invite ? 'register' : 'login';
  const draw = () => {
    const reg = mode === 'register';
    root.innerHTML = `<div class="authwrap"><div class="authcard">
      <div class="brand"><img src="logo.png" alt="YapeCool"><strong>Yape<span>Cool</span></strong></div>
      <h1>${invite ? `Únete a ${esc(invite.business_name)}` : reg ? 'Crea tu cuenta' : 'Bienvenido de nuevo'}</h1>
      <div class="sub">${invite ? `Te invitaron como ${esc(ROLE_LABEL[invite.role])}. Usa el correo ${esc(invite.email)}.` : 'Pagos inteligentes. Negocios en control.'}</div>
      ${invite || !cfg.allow_signup ? '' : `<div class="tabs"><button type="button" data-m="login" class="${reg ? '' : 'on'}">Ingresar</button><button type="button" data-m="register" class="${reg ? 'on' : ''}">Crear cuenta</button></div>`}
      <form id="af" novalidate>
        ${reg ? `<label>Tu nombre</label><input name="full_name" autocomplete="name" required>` : ''}
        <label>Correo</label><input name="email" type="email" autocomplete="email" required value="${esc(invite?.email)}" ${invite ? 'readonly' : ''}>
        ${reg && !invite ? `<label>Nombre de tu negocio</label><input name="business_name" required>` : ''}
        <label>Contraseña${reg ? ' (mín. 10 caracteres)' : ''}</label><input name="password" type="password" autocomplete="${reg ? 'new-password' : 'current-password'}" required minlength="${reg ? 10 : 1}">
        <div class="errbox" id="aerr"></div>
        <button class="primary" type="submit">${reg ? 'Crear cuenta' : 'Ingresar'}</button>
      </form>
      ${cfg.google_client_id ? `<div class="divider">o continúa con</div><div id="gbtn"></div>` : ''}
      <div class="fine">Al continuar aceptas el uso responsable de la plataforma. Nunca te pediremos el PIN ni claves de tus billeteras o bancos.</div>
    </div></div>`;
    root.querySelectorAll('[data-m]').forEach((b) => b.addEventListener('click', () => { mode = b.dataset.m; draw(); }));
    root.querySelector('#af').addEventListener('submit', async (e) => {
      e.preventDefault();
      const err = root.querySelector('#aerr'); err.classList.remove('show');
      const btn = e.target.querySelector('button[type=submit]'); btn.disabled = true;
      const f = Object.fromEntries(new FormData(e.target).entries());
      try {
        state.me = reg
          ? await api('POST', '/auth/register', { full_name: f.full_name, email: f.email, password: f.password, business_name: f.business_name || undefined, invite_token: inviteToken || undefined })
          : await api('POST', '/auth/login', { email: f.email, password: f.password });
        if (inviteToken) history.replaceState(null, '', location.pathname);
        startApp();
      } catch (ex) { err.textContent = ex.message; err.classList.add('show'); btn.disabled = false; }
    });
    if (cfg.google_client_id) initGoogle();
  };
  draw();
}

function initGoogle() {
  const render = () => {
    window.google.accounts.id.initialize({
      client_id: cfg.google_client_id, ux_mode: 'popup',
      callback: async (resp) => {
        try {
          state.me = await api('POST', '/auth/google', { credential: resp.credential, invite_token: inviteToken || undefined });
          if (inviteToken) history.replaceState(null, '', location.pathname);
          startApp();
        } catch (ex) { toast(ex.message, true); }
      },
    });
    const el = document.getElementById('gbtn');
    if (el) window.google.accounts.id.renderButton(el, { theme: 'outline', size: 'large', text: 'continue_with', shape: 'pill', width: 320, locale: 'es' });
  };
  if (window.google?.accounts?.id) return render();
  const s = document.createElement('script');
  s.src = 'https://accounts.google.com/gsi/client'; s.async = true; s.defer = true; s.onload = render;
  s.onerror = () => { const el = document.getElementById('gbtn'); if (el) el.textContent = 'No se pudo cargar Google. Usa tu correo y contraseña.'; };
  document.head.appendChild(s);
}

// ------------------------------------------------------------------ app shell
async function startApp() {
  try { state.branches = can('products:read') ? (await api('GET', '/branches')).data : []; } catch { state.branches = []; }
  drawShell();
  window.addEventListener('hashchange', route);
  document.addEventListener('yc:refresh-shell', drawShell);
  route();
}

function visibleViews() { return VIEWS.filter((v) => !v.perm || can(v.perm)); }

function drawShell() {
  const me = state.me; const views = visibleViews();
  let lastGroup = '';
  const nav = views.map((v) => { const g = v.group && v.group !== lastGroup ? `<div class="navlabel">${esc(v.group)}</div>` : ''; if (v.group) lastGroup = v.group; return `${g}<a href="#${v.id}" data-view="${v.id}"><span class="ico">${v.icon}</span>${esc(v.label)}</a>`; }).join('');
  const multi = me.memberships.length > 1;
  root.innerHTML = `<div class="layout"><aside class="side" id="side"><div class="brand"><img src="logo.png" alt="YapeCool"><strong>Yape<span>Cool</span></strong></div>
    <div class="workspace"><small>ESPACIO DE TRABAJO</small>${multi ? `<select id="bizsel" style="width:100%;background:#ffffff18;color:#fff;border:0;border-radius:8px;padding:6px">${me.memberships.map((m) => `<option style="color:#000" value="${esc(m.businessId)}"${m.businessId === me.business.id ? ' selected' : ''}>${esc(m.businessName)}</option>`).join('')}</select>` : `<b>${esc(me.business.display_name)}</b>`}</div>
    <nav class="nav">${nav}</nav><div class="sidefoot">YapeCool · Panel de control<br>Pagos inteligentes. Negocios en control.</div></aside>
    <main class="main"><header class="top"><div style="display:flex;align-items:center"><button class="menu-toggle" id="mt" aria-label="Menú">☰</button><div class="crumb" id="crumb"></div></div>
    <div class="topright"><div class="who"><b>${esc(me.user.full_name)}</b><small>${esc(ROLE_LABEL[me.role])}</small></div><div class="avatar" title="${esc(me.user.email)}">${esc(me.user.full_name.split(' ').map((p) => p[0]).slice(0, 2).join('').toUpperCase())}</div><button class="btn small" id="logout">Salir</button></div></header>
    <div class="content" id="content"></div></main></div>`;
  document.getElementById('logout').addEventListener('click', async () => { try { await api('POST', '/auth/logout'); } catch { /* ignore */ } location.hash = ''; location.reload(); });
  document.getElementById('mt').addEventListener('click', () => document.getElementById('side').classList.toggle('open'));
  document.getElementById('bizsel')?.addEventListener('change', async (e) => { try { state.me = await api('POST', '/auth/switch', { business_id: e.target.value }); state.branches = can('products:read') ? (await api('GET', '/branches')).data : []; drawShell(); route(); } catch (ex) { toast(ex.message, true); } });
  document.getElementById('side').addEventListener('click', (e) => { if (e.target.closest('a')) document.getElementById('side').classList.remove('open'); });
  markActive();
}

function currentView() { const id = location.hash.replace('#', '') || 'inicio'; return visibleViews().find((v) => v.id === id) || visibleViews()[0]; }
function markActive() { const v = currentView(); document.querySelectorAll('[data-view]').forEach((a) => a.classList.toggle('active', a.dataset.view === v.id)); const c = document.getElementById('crumb'); if (c) c.textContent = `YapeCool  /  ${v.label}`; }

let renderToken = 0;
async function route() {
  const v = currentView(); markActive();
  const el = document.getElementById('content'); if (!el) return;
  const mine = ++renderToken;
  el.innerHTML = '<div class="loading">Cargando…</div>';
  try {
    const holder = document.createElement('div'); holder.className = 'view active';
    await v.render(holder);
    if (mine === renderToken) { el.innerHTML = ''; el.appendChild(holder); }
  } catch (e) {
    if (mine !== renderToken) return;
    if (e instanceof ApiError && e.status === 401) { state.me = null; toast('Tu sesión expiró. Ingresa de nuevo.', true); renderAuth(); return; }
    el.innerHTML = `<div class="panel"><h2 style="font-size:15px">No se pudo cargar</h2><p style="color:#82758e;font-size:13px">${esc(e.message)}</p><button class="btn" id="retry">Reintentar</button></div>`;
    document.getElementById('retry')?.addEventListener('click', route);
  }
}

boot();
