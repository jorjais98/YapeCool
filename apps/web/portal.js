import { ApiError, api, esc, fmtDate, money, num, pill, toast } from './common.js';

const root = document.getElementById('portal');
const q = new URLSearchParams(location.search);
const activate = q.get('activate');
const shell = (inner) => `<div class="authwrap"><div class="authcard" style="width:min(560px,100%)"><div class="brand"><img src="logo.png" alt="YapeCool"><strong>Yape<span>Cool</span></strong></div>${inner}</div></div>`;

function loginView() {
  root.innerHTML = shell(`<h1>Mi cuenta</h1><div class="sub">Consulta tus compras y pagos.</div><form id="f" novalidate>
    <label>Código del negocio</label><input name="business" required value="${esc(q.get('business') || '')}" placeholder="Te lo dio el negocio">
    <label>Correo</label><input name="email" type="email" required autocomplete="email"><label>Contraseña</label><input name="password" type="password" required autocomplete="current-password">
    <div class="errbox" id="e"></div><button class="primary" type="submit">Ingresar</button></form>`);
  root.querySelector('#f').addEventListener('submit', async (e) => {
    e.preventDefault(); const err = root.querySelector('#e'); err.classList.remove('show');
    const f = Object.fromEntries(new FormData(e.target).entries());
    try { await api('POST', '/portal/auth/login', { business: f.business.trim().toLowerCase(), email: f.email, password: f.password }); home(); }
    catch (ex) { err.textContent = ex.message; err.classList.add('show'); }
  });
}

function activateView() {
  root.innerHTML = shell(`<h1>Activa tu cuenta</h1><div class="sub">Crea una contraseña para ver tus compras.</div><form id="f" novalidate>
    <label>Contraseña (mín. 10 caracteres)</label><input name="password" type="password" minlength="10" required autocomplete="new-password">
    <label>Repite la contraseña</label><input name="again" type="password" required autocomplete="new-password"><div class="errbox" id="e"></div><button class="primary" type="submit">Activar cuenta</button></form>`);
  root.querySelector('#f').addEventListener('submit', async (e) => {
    e.preventDefault(); const err = root.querySelector('#e'); err.classList.remove('show');
    const f = Object.fromEntries(new FormData(e.target).entries());
    if (f.password !== f.again) { err.textContent = 'Las contraseñas no coinciden'; err.classList.add('show'); return; }
    try { await api('POST', '/portal/auth/activate', { token: activate, password: f.password }); history.replaceState(null, '', '/portal.html'); home(); }
    catch (ex) { err.textContent = ex.message; err.classList.add('show'); }
  });
}

async function home() {
  try {
    const [me, sales, pays] = await Promise.all([api('GET', '/portal/me'), api('GET', '/portal/me/sales'), api('GET', '/portal/me/payments')]);
    root.innerHTML = `<div class="authwrap" style="align-items:start"><div class="authcard" style="width:min(760px,100%)"><div style="display:flex;justify-content:space-between;align-items:center"><div class="brand"><img src="logo.png" alt="YapeCool"><strong>Yape<span>Cool</span></strong></div><button class="btn small" id="out">Salir</button></div>
      <div class="fine" style="text-align:left;margin-top:10px">${esc(me.business_name).toUpperCase()}</div><h1>Hola, ${esc(me.full_name.split(' ')[0])} 👋</h1><div class="sub">Tus compras y pagos en un solo lugar.</div>
      <div class="tablewrap"><table><thead><tr><th>Compra</th><th>Fecha</th><th>Total</th><th>Estado</th><th></th></tr></thead><tbody>${sales.data.map((s) => `<tr><td><b>${esc(s.sale_number)}</b></td><td>${fmtDate(s.created_at)}</td><td class="amount">${money(s.total)}</td><td>${pill('sale', s.status)}</td><td><button class="action" data-s="${esc(s.id)}">Detalle</button></td></tr>`).join('')}</tbody></table>${sales.data.length ? '' : '<div class="empty">Aún no tienes compras registradas.</div>'}</div>
      <h2 style="font-size:15px;margin:18px 0 6px;color:#35105e">Pagos</h2><div class="tablewrap"><table><thead><tr><th>Compra</th><th>Fecha</th><th>Importe</th><th>Estado</th></tr></thead><tbody>${pays.data.map((p) => `<tr><td>${esc(p.sale_number)}</td><td>${fmtDate(p.confirmed_at || p.created_at)}</td><td class="amount">${money(p.amount)}</td><td>${p.status === 'confirmed' ? '<span class="pill ok">Confirmado</span>' : '<span class="pill review">En verificación</span>'}</td></tr>`).join('')}</tbody></table>${pays.data.length ? '' : '<div class="empty">Sin pagos todavía.</div>'}</div><div id="det"></div></div></div>`;
    root.querySelector('#out').addEventListener('click', async () => { await api('POST', '/portal/auth/logout'); loginView(); });
    root.querySelectorAll('[data-s]').forEach((b) => b.addEventListener('click', async () => {
      const s = await api('GET', `/portal/me/sales/${b.dataset.s}`);
      root.querySelector('#det').innerHTML = `<h2 style="font-size:15px;margin:18px 0 6px;color:#35105e">Detalle ${esc(s.sale_number)}</h2><div class="tablewrap"><table><thead><tr><th>Producto</th><th>Cant.</th><th>P. unit.</th><th>Total</th></tr></thead><tbody>${s.items.map((i) => `<tr><td>${esc(i.name)}</td><td>${num(i.quantity)}</td><td>${money(i.unit_price)}</td><td class="amount">${money(i.line_total)}</td></tr>`).join('')}</tbody></table></div><div class="total"><span>Total</span><span>${money(s.total)}</span></div>`;
    }));
  } catch (e) { if (e instanceof ApiError && e.status === 401) return loginView(); toast(e.message, true); loginView(); }
}

if (activate) activateView(); else home();
