import { ApiError, METHODS, REASONS, ROLE_LABEL, api, copyText, esc, fmtDate, fmtDay, money, newKey, num, pill, toast } from './common.js';
import { can, closeModal, nn, openForm, openModal, opts, state } from './ui.js';

const head = (eyebrow, title, sub, actions = '') =>
  `<div class="heading"><div><div class="eyebrow">${esc(eyebrow)}</div><h1>${esc(title)}</h1><div class="sub">${esc(sub)}</div></div><div class="toolbar">${actions}</div></div>`;
const card = (label, value, foot = '', icon = '') =>
  `<div class="card"><div class="metric-head">${esc(label)} <span class="metric-icon">${icon}</span></div><div class="metric">${value}</div><div class="trend neutral">${foot}</div></div>`;
const table = (cols, rows, empty = 'No hay registros todavía.') =>
  `<div class="tablewrap"><table><thead><tr>${cols.map((c) => `<th>${esc(c)}</th>`).join('')}</tr></thead><tbody>${rows.join('')}</tbody></table>${rows.length ? '' : `<div class="empty">${esc(empty)}</div>`}</div>`;
const panel = (title, inner, right = '') => `<div class="transactions"><div class="transhead"><h2>${esc(title)}</h2>${right}</div>${inner}</div>`;
const activeBranches = () => state.branches.filter((b) => b.status === 'active');
const debounce = (fn, ms = 300) => { let t; return (...a) => { clearTimeout(t); t = setTimeout(() => fn(...a), ms); }; };
const $ = (el, sel) => el.querySelector(sel);

// ============================== Resumen ==============================
async function inicio(el) {
  const first = esc(state.me.user.full_name.split(' ')[0]);
  if (!can('reports:read')) {
    el.innerHTML = head('Panel de control', `¡Hola, ${first}! 👋`, 'Usa el menú para registrar ventas, clientes o caja.');
    return;
  }
  const [d, pays] = await Promise.all([api('GET', '/dashboard/summary'), can('payments:read') ? api('GET', '/payments?limit=8') : { data: [] }]);
  const inc = d.income, y = Number(inc.yesterday_income), t = Number(inc.today_income);
  const pct = y > 0 ? ((t - y) / y) * 100 : null;
  const trend = pct === null ? 'Sin datos de ayer' : `${pct >= 0 ? '↑' : '↓'} ${Math.abs(pct).toFixed(1)}% vs. ayer`;
  const cur = d.series.slice(7), prev = d.series.slice(0, 7);
  const max = Math.max(1, ...d.series.map((s) => Number(s.income)));
  const bars = cur.map((s, i) => `<div class="barcol"><div class="bar" style="height:${Math.max(2, (Number(s.income) / max) * 100)}%" title="${money(s.income)}"></div><div class="bar alt" style="height:${Math.max(2, (Number(prev[i].income) / max) * 100)}%" title="${money(prev[i].income)}"></div><span class="barlabel">${esc(new Date(s.day + 'T12:00:00').toLocaleDateString('es-PE', { weekday: 'short' }))}</span></div>`).join('');
  const totalProv = d.by_provider.reduce((a, p) => a + Number(p.total), 0) || 1;
  const prov = d.by_provider.map((p) => `<div class="method"><div class="methodicon">${esc(p.provider[0].toUpperCase())}</div><div class="methodname"><b>${esc(METHODS[p.provider] || p.provider)}</b><small>${p.operations} operaciones</small><div class="progress"><i style="width:${(Number(p.total) / totalProv) * 100}%"></i></div></div><div class="methodamount">${money(p.total)}</div></div>`).join('') || '<div class="empty">Aún no hay cobros hoy.</div>';
  el.innerHTML = `${head('Panel de control', `¡Hola, ${first}! 👋`, 'Así se mueve tu negocio hoy.', `<span class="date">◷ ${esc(new Date().toLocaleDateString('es-PE', { dateStyle: 'long' }))}</span>`)}
  <div class="cards">${card('Ingresos confirmados', money(t), trend, '↗')}${card('Pagos confirmados', inc.today_count, `${inc.today_count - inc.yesterday_count >= 0 ? '+' : ''}${inc.today_count - inc.yesterday_count} vs. ayer`, '✓')}${card('Por revisar', d.needs_review, 'Requieren validación manual', '◷')}${card('Pendientes de cobro', d.awaiting.n, money(d.awaiting.amount), '⇄')}</div>
  <div class="section"><section class="panel"><div class="paneltitle"><h2>Actividad de pagos</h2><span>Últimos 7 días</span></div><div class="chart">${bars}</div><div class="legend"><span><i></i>Ingresos confirmados</span><span><i class="pale"></i>Periodo anterior</span></div></section>
  <section class="panel"><div class="paneltitle"><h2>Cobros por medio</h2><span>Hoy</span></div><div class="methods">${prov}</div></section></div>
  <div class="cards" style="margin:15px 0">${card('Ticket promedio hoy', money(d.ticket.avg_ticket), `${d.ticket.n} ventas pagadas`)}${card('Egresos de caja hoy', money(d.expenses.amount), `${d.expenses.n} movimientos`)}${card('Stock bajo', d.stock.low_stock, `${d.stock.products} productos activos`)}${card('Valor de inventario', money(d.stock.value), `${num(d.stock.units)} unidades (costo)`)}</div>
  ${panel('Movimientos recientes', table(['Operación', 'Medio', 'Fecha', 'Importe', 'Estado'], pays.data.map((p) => `<tr><td><b>${esc(p.sale_number || p.reference || '—')}</b></td><td>${esc(METHODS[p.provider] || p.provider || '—')}</td><td>${fmtDate(p.created_at)}</td><td class="amount">${money(p.amount)}</td><td>${pill('payment', p.status)}</td></tr>`), 'Sin movimientos todavía. Registra una venta para comenzar.'))}`;
}

// ============================== Ventas ==============================
async function ventas(el) {
  let status = '', q = '';
  el.innerHTML = head('Comercial', 'Ventas', 'Registra ventas, asocia clientes y controla el estado del cobro.', can('sales:create') ? '<button class="primary" id="newSale">+ Registrar venta</button>' : '') +
    `<div id="salesBox"></div>`;
  const load = async () => {
    const r = await api('GET', `/sales?limit=100${status ? `&status=${status}` : ''}${q ? `&q=${encodeURIComponent(q)}` : ''}`);
    $(el, '#salesBox').innerHTML = panel('Ventas recientes', table(['Venta', 'Cliente', 'Fecha', 'Medio', 'Total', 'Estado', ''],
      r.data.map((s) => `<tr><td><b>${esc(s.sale_number)}</b><span class="subcell">${s.items} ítems</span></td><td>${esc(s.customer_name || 'Cliente mostrador')}</td><td>${fmtDate(s.created_at)}</td><td>${esc(METHODS[s.payment_method] || '—')}</td><td class="amount">${money(s.total)}</td><td>${pill('sale', s.status)}</td><td><button class="action" data-sale="${esc(s.id)}">Ver</button></td></tr>`), 'Aún no hay ventas.'),
      `<div class="filters"><input id="sq" placeholder="Buscar venta o cliente…" value="${esc(q)}"><select id="ss"><option value="">Todos</option><option value="awaiting_payment">Pendientes</option><option value="paid">Pagadas</option><option value="cancelled">Anuladas</option></select></div>`);
    $(el, '#ss').value = status;
    $(el, '#sq').addEventListener('input', debounce((e) => { q = e.target.value.trim(); load(); }));
    $(el, '#ss').addEventListener('change', (e) => { status = e.target.value; load(); });
    el.querySelectorAll('[data-sale]').forEach((b) => b.addEventListener('click', () => saleDetail(b.dataset.sale, load)));
  };
  $(el, '#newSale')?.addEventListener('click', () => newSale(load));
  await load();
}

async function newSale(reload) {
  const [prods, custs] = await Promise.all([api('GET', '/products?status=active&limit=500'), api('GET', '/customers?status=active&limit=200')]);
  if (!activeBranches().length) return toast('Crea una sucursal primero', true);
  const key = newKey(); // reused on retry so a double-click or network retry never duplicates the sale
  const line = () => `<div class="line"><select data-p><option value="">Producto…</option>${prods.data.map((p) => `<option value="${esc(p.id)}" data-price="${esc(p.sale_price)}">${esc(p.name)} · ${money(p.sale_price)}${p.track_stock ? ` (stock ${num(p.stock)})` : ''}</option>`).join('')}</select><input data-q type="number" step="0.001" min="0.001" value="1"><input data-d type="number" step="0.01" min="0" placeholder="Desc."><button type="button" data-del aria-label="Quitar">×</button></div>`;
  openForm({
    title: 'Registrar venta', wide: true, submit: 'Registrar venta',
    body: `<div class="row2"><div><label>Sucursal</label><select name="branch_id">${opts(activeBranches(), 'id', 'name')}</select></div><div><label>Medio de pago</label><select name="payment_method">${Object.entries(METHODS).map(([k, v]) => `<option value="${k}">${esc(v)}</option>`).join('')}</select></div></div>
      <label>Cliente (opcional)</label><select name="customer_id"><option value="">Cliente mostrador</option>${opts(custs.data, 'id', 'full_name')}</select>
      <label>Productos</label><div class="lines" id="lines">${line()}</div><button type="button" class="linkbtn" id="addLine">+ Agregar producto</button>
      <label>Referencia externa (opcional)</label><input name="external_ref" maxlength="80" placeholder="N.º de pedido web, etc.">
      <div class="total"><span>Total</span><span id="tot">S/ 0.00</span></div>
      <div class="hint">Efectivo: requiere caja abierta y se marca pagada al instante. Yape/Plin/Transferencia: queda pendiente hasta confirmar el pago (webhook o revisión). Una captura de pantalla nunca confirma un pago por sí sola.</div>`,
    onOpen: (b) => {
      const recalc = () => {
        let t = 0;
        b.querySelectorAll('.line').forEach((l) => { const o = l.querySelector('[data-p]').selectedOptions[0]; const price = Number(o?.dataset.price || 0); t += Math.max(0, price * Number(l.querySelector('[data-q]').value || 0) - Number(l.querySelector('[data-d]').value || 0)); });
        b.querySelector('#tot').textContent = money(t);
      };
      b.addEventListener('input', recalc); b.addEventListener('change', recalc);
      b.querySelector('#addLine').addEventListener('click', () => { b.querySelector('#lines').insertAdjacentHTML('beforeend', line()); });
      b.querySelector('#lines').addEventListener('click', (e) => { if (e.target.matches('[data-del]') && b.querySelectorAll('.line').length > 1) { e.target.closest('.line').remove(); recalc(); } });
    },
    onSubmit: async (v, b) => {
      const items = [...b.querySelectorAll('.line')].map((l) => ({ product_id: l.querySelector('[data-p]').value, quantity: l.querySelector('[data-q]').value, discount: l.querySelector('[data-d]').value || undefined })).filter((i) => i.product_id);
      if (!items.length) throw new Error('Agrega al menos un producto');
      const sale = await api('POST', '/sales', { branch_id: v.branch_id, customer_id: nn(v.customer_id) ?? null, payment_method: v.payment_method, external_ref: nn(v.external_ref), items }, { 'Idempotency-Key': key });
      closeModal(); toast(`Venta ${sale.sale_number} registrada`); reload();
    },
  });
}

async function saleDetail(id, reload) {
  const s = await api('GET', `/sales/${id}`);
  const canPay = s.status === 'awaiting_payment' && can('payments:manual');
  const b = openModal(`<h2>Venta ${esc(s.sale_number)} ${pill('sale', s.status)}</h2>
    <dl class="kv"><dt>Cliente</dt><dd>${esc(s.customer_name || 'Cliente mostrador')}</dd><dt>Cajero</dt><dd>${esc(s.cashier_name || '—')}</dd><dt>Fecha</dt><dd>${fmtDate(s.created_at)}</dd><dt>Medio</dt><dd>${esc(METHODS[s.payment_method] || '—')}</dd>${s.external_ref ? `<dt>Referencia</dt><dd>${esc(s.external_ref)}</dd>` : ''}${s.cancel_reason ? `<dt>Motivo anulación</dt><dd>${esc(s.cancel_reason)}</dd>` : ''}</dl>
    ${table(['Producto', 'Cant.', 'P. unit.', 'Desc.', 'Total'], s.items.map((i) => `<tr><td>${esc(i.name)}</td><td>${num(i.quantity)}</td><td>${money(i.unit_price)}</td><td>${money(i.discount)}</td><td class="amount">${money(i.line_total)}</td></tr>`))}
    <div class="total"><span>Total</span><span>${money(s.total)}</span></div>
    ${s.payments.length ? `<label style="display:block;margin-top:14px;font-size:11px;color:#766783">Pagos asociados</label>${s.payments.map((p) => `<div class="hint">${pill('payment', p.status)} ${money(p.amount)} · ${esc(METHODS[p.provider] || p.provider || '')} · ${esc(REASONS[p.confidence_reason] || p.confidence_reason || '')}</div>`).join('')}` : ''}
    <div class="actions">${s.status === 'awaiting_payment' && can('sales:cancel') ? '<button class="btn danger" id="cancelSale">Anular venta</button>' : ''}${canPay ? '<button class="primary" id="payManual">Registrar pago manual</button>' : ''}</div>`, { wide: true });
  b.querySelector('#cancelSale')?.addEventListener('click', () => openForm({ title: `Anular ${s.sale_number}`, submit: 'Anular', body: '<label>Motivo</label><textarea name="reason" required minlength="3"></textarea><div class="hint">El stock se devuelve con un movimiento compensatorio.</div>',
    onSubmit: async (v) => { await api('POST', `/sales/${id}/cancel`, { reason: v.reason }); closeModal(); toast('Venta anulada'); reload(); } }));
  b.querySelector('#payManual')?.addEventListener('click', () => openForm({ title: `Pago manual ${s.sale_number}`, submit: 'Registrar',
    body: `<label>Medio</label><select name="provider"><option value="yape">Yape</option><option value="plin">Plin</option><option value="transfer">Transferencia</option><option value="card">Tarjeta</option><option value="other">Otro</option></select><label>N.º de operación</label><input name="reference" required minlength="3"><label>Motivo / evidencia</label><textarea name="reason" required minlength="5" placeholder="Ej.: verificado en la app del banco"></textarea><div class="hint">${can('payments:review') ? 'Como revisor, esto confirma el pago y queda auditado.' : 'Quedará en la bandeja de revisión hasta que un revisor lo apruebe.'}</div>`,
    onSubmit: async (v) => { const r = await api('POST', `/sales/${id}/manual-payment`, v); closeModal(); toast(r.outcome === 'confirmed' ? 'Pago confirmado' : 'Enviado a revisión'); reload(); } }));
}

// ============================== Pagos ==============================
async function pagos(el) {
  let status = '', q = '';
  el.innerHTML = head('Finanzas', 'Pagos y movimientos', 'Conciliación de cobros: lo ambiguo pasa siempre por revisión humana.') + '<div id="payBox"></div>';
  const load = async () => {
    const r = await api('GET', `/payments?limit=100${status ? `&status=${status}` : ''}${q ? `&q=${encodeURIComponent(q)}` : ''}`);
    $(el, '#payBox').innerHTML = panel('Historial de operaciones', table(['Operación', 'Medio', 'Fecha', 'Importe', 'Estado', 'Motivo', ''],
      r.data.map((p) => `<tr><td><b>${esc(p.sale_number || p.reference || '—')}</b><span class="subcell">${esc(p.source)}</span></td><td>${esc(METHODS[p.provider] || p.provider || '—')}</td><td>${fmtDate(p.created_at)}</td><td class="amount">${money(p.amount)}</td><td>${pill('payment', p.status)}</td><td><span class="subcell">${esc(p.review_reason || REASONS[p.confidence_reason] || p.confidence_reason || '')}</span></td><td>${p.status === 'needs_review' && can('payments:review') ? `<button class="action" data-rv="${esc(p.id)}">Revisar</button>` : ''}</td></tr>`), 'Sin operaciones.'),
      `<div class="filters"><input id="pq" placeholder="Buscar…" value="${esc(q)}"><select id="ps"><option value="">Todos</option><option value="needs_review">Por revisar</option><option value="confirmed">Confirmados</option><option value="rejected">Rechazados</option></select></div>`);
    $(el, '#ps').value = status;
    $(el, '#pq').addEventListener('input', debounce((e) => { q = e.target.value.trim(); load(); }));
    $(el, '#ps').addEventListener('change', (e) => { status = e.target.value; load(); });
    el.querySelectorAll('[data-rv]').forEach((b) => b.addEventListener('click', () => reviewPayment(r.data.find((p) => p.id === b.dataset.rv), load)));
  };
  await load();
}

async function reviewPayment(p, reload) {
  const sales = (await api('GET', '/sales?status=awaiting_payment&limit=200')).data;
  openForm({ title: 'Revisar pago', wide: true, hideSubmit: true,
    body: `<dl class="kv"><dt>Importe</dt><dd><b>${money(p.amount)}</b></dd><dt>Medio</dt><dd>${esc(METHODS[p.provider] || p.provider || '—')}</dd><dt>Referencia</dt><dd>${esc(p.reference || '—')}</dd><dt>Origen</dt><dd>${esc(p.source)}</dd><dt>Por qué requiere revisión</dt><dd>${esc(REASONS[p.confidence_reason] || p.confidence_reason || '—')}</dd></dl>
    <label>Venta a la que corresponde</label><select name="sale_id"><option value="">Seleccionar…</option>${sales.map((s) => `<option value="${esc(s.id)}"${s.id === p.sale_id ? ' selected' : ''}>${esc(s.sale_number)} · ${money(s.total)} · ${esc(s.customer_name || 'mostrador')}</option>`).join('')}</select>
    <label>Motivo de tu decisión (obligatorio)</label><textarea name="reason" required minlength="5" placeholder="Ej.: importe y operación verificados en el estado de cuenta"></textarea>
    <div class="hint">El importe debe coincidir exactamente con la venta. Tu decisión queda registrada con usuario, hora y motivo.</div>
    <div class="actions"><button type="button" class="btn danger" data-d="reject">Rechazar</button><button type="button" class="primary" data-d="confirm">Confirmar pago</button></div>`,
    onOpen: (b) => b.querySelectorAll('[data-d]').forEach((btn) => btn.addEventListener('click', async () => {
      const err = $(b, '#merr'); err.classList.remove('show');
      const reason = $(b, '[name=reason]').value.trim(); const sale_id = $(b, '[name=sale_id]').value || undefined;
      if (reason.length < 5) { err.textContent = 'Indica el motivo (mín. 5 caracteres)'; err.classList.add('show'); return; }
      btn.disabled = true;
      try { await api('POST', `/payments/${p.id}/resolve`, { decision: btn.dataset.d, reason, sale_id: btn.dataset.d === 'confirm' ? sale_id : undefined }); closeModal(); toast(btn.dataset.d === 'confirm' ? 'Pago confirmado' : 'Pago rechazado'); reload(); }
      catch (ex) { err.textContent = ex.message; err.classList.add('show'); btn.disabled = false; }
    })),
  });
}

// ============================== Inventario ==============================
async function inventario(el) {
  let q = '';
  el.innerHTML = head('Operaciones', 'Inventario', 'Controla productos, existencias y movimientos de stock.', can('products:write') ? '<button class="primary" id="addProduct">+ Nuevo producto</button>' : '') + '<div id="invBox"></div>';
  const load = async () => {
    const [r, mv] = await Promise.all([api('GET', `/products?limit=300${q ? `&q=${encodeURIComponent(q)}` : ''}`), api('GET', '/inventory/movements?limit=15')]);
    const act = r.data.filter((p) => p.status === 'active');
    $(el, '#invBox').innerHTML = `<div class="cards" style="margin-bottom:15px">${card('Productos activos', act.length, 'Catálogo')}${card('Unidades en stock', num(act.reduce((a, p) => a + Number(p.stock), 0)), 'Todas las sucursales')}${card('Stock bajo', act.filter((p) => p.low_stock).length, 'Requiere reposición')}${card('Valor (costo)', money(act.reduce((a, p) => a + Number(p.stock) * Number(p.cost_price), 0)), 'Referencial')}</div>` +
      panel('Catálogo y existencias', table(['Producto', 'SKU', 'Precio', 'Stock', 'Estado', ''], r.data.map((p) => `<tr><td><b>${esc(p.name)}</b>${p.status !== 'active' ? ' <span class="pill gray">Inactivo</span>' : ''}</td><td>${esc(p.sku || '—')}</td><td>${money(p.sale_price)}</td><td>${p.track_stock ? `${num(p.stock)} ${esc(p.unit)}` : 'No controlado'}</td><td>${p.track_stock ? `<span class="${p.low_stock ? 'lowstock' : 'normalstock'}">${p.low_stock ? 'Stock bajo' : 'Disponible'}</span>` : '—'}</td><td>${can('inventory:write') && p.track_stock ? `<button class="action" data-adj="${esc(p.id)}">Ajustar stock</button> ` : ''}${can('products:write') ? `<button class="action" data-edit="${esc(p.id)}">Editar</button>` : ''}</td></tr>`), 'Aún no hay productos.'),
        `<div class="filters"><input id="iq" placeholder="Buscar producto…" value="${esc(q)}"></div>`) +
      `<div style="height:15px"></div>` + panel('Últimos movimientos de stock', table(['Fecha', 'Producto', 'Sucursal', 'Tipo', 'Cant.', 'Motivo'], mv.data.map((m) => `<tr><td>${fmtDate(m.occurred_at)}</td><td>${esc(m.product_name)}</td><td>${esc(m.branch_name)}</td><td>${esc(m.movement_type)}</td><td>${num(m.quantity)}</td><td>${esc(m.reason || '')}</td></tr>`), 'Sin movimientos.'));
    $(el, '#iq').addEventListener('input', debounce((e) => { q = e.target.value.trim(); load(); }));
    el.querySelectorAll('[data-adj]').forEach((b) => b.addEventListener('click', () => adjustStock(r.data.find((p) => p.id === b.dataset.adj), load)));
    el.querySelectorAll('[data-edit]').forEach((b) => b.addEventListener('click', () => editProduct(r.data.find((p) => p.id === b.dataset.edit), load)));
  };
  $(el, '#addProduct')?.addEventListener('click', () => productForm(null, load));
  await load();
}

function productForm(p, reload) {
  const isNew = !p;
  openForm({ title: isNew ? 'Registrar producto' : 'Editar producto', wide: true,
    body: `<label>Nombre</label><input name="name" required minlength="2" value="${esc(p?.name)}"><div class="row2"><div><label>SKU</label><input name="sku" value="${esc(p?.sku)}"></div><div><label>Código de barras</label><input name="barcode" value="${esc(p?.barcode)}"></div></div>
      <div class="row2"><div><label>Precio de venta (S/)</label><input name="sale_price" type="number" min="0" step="0.01" required value="${esc(p?.sale_price)}"></div><div><label>Costo (S/)</label><input name="cost_price" type="number" min="0" step="0.01" value="${esc(p?.cost_price ?? '0')}"></div></div>
      <div class="row2"><div><label>Unidad</label><input name="unit" value="${esc(p?.unit ?? 'unidad')}"></div><div><label>Stock mínimo</label><input name="min_stock" type="number" min="0" step="0.001" value="${esc(p?.min_stock ?? 0)}"></div></div>
      ${isNew ? `<div class="row2"><div><label>Stock inicial</label><input name="initial_stock" type="number" min="0" step="0.001" value="0"></div><div><label>Sucursal</label><select name="branch_id">${opts(activeBranches(), 'id', 'name')}</select></div></div>` : `<label>Estado</label><select name="status"><option value="active"${p.status === 'active' ? ' selected' : ''}>Activo</option><option value="inactive"${p.status !== 'active' ? ' selected' : ''}>Inactivo</option></select>`}
      <div class="hint">Los cambios de precio quedan registrados en la auditoría.</div>`,
    onSubmit: async (v) => {
      const body = { name: v.name, sku: v.sku || null, barcode: v.barcode || null, sale_price: v.sale_price, cost_price: v.cost_price || '0', unit: v.unit || 'unidad', min_stock: v.min_stock || 0 };
      if (isNew) { const init = Number(v.initial_stock || 0); if (init > 0) { body.initial_stock = v.initial_stock; body.branch_id = v.branch_id; } await api('POST', '/products', body); }
      else await api('PATCH', `/products/${p.id}`, { ...body, status: v.status });
      closeModal(); toast(isNew ? 'Producto creado' : 'Producto actualizado'); reload();
    } });
}
const editProduct = (p, reload) => productForm(p, reload);

function adjustStock(p, reload) {
  openForm({ title: `Ajustar stock · ${p.name}`, submit: 'Ajustar',
    body: `<label>Sucursal</label><select name="branch_id">${opts(activeBranches(), 'id', 'name')}</select><label>Cantidad real contada</label><input name="new_quantity" type="number" min="0" step="0.001" required><label>Motivo</label><input name="reason" required minlength="3" placeholder="Ej.: conteo físico, merma, ingreso de proveedor"><div class="hint">Se registra un movimiento compensatorio; el historial nunca se borra.</div>`,
    onSubmit: async (v) => { const r = await api('POST', '/inventory/adjust-to', { branch_id: v.branch_id, product_id: p.id, new_quantity: v.new_quantity, reason: v.reason }); closeModal(); toast(r.changed ? `Stock actualizado: ${num(r.quantity_on_hand)}` : 'Sin cambios'); reload(); } });
}

// ============================== Clientes ==============================
async function clientes(el) {
  let q = '';
  el.innerHTML = head('Relaciones', 'Clientes', 'Administra la cartera de clientes de tu negocio.', can('customers:write') ? '<button class="primary" id="addCustomer">+ Nuevo cliente</button>' : '') + '<div id="cBox"></div>';
  const load = async () => {
    const r = await api('GET', `/customers?limit=200${q ? `&q=${encodeURIComponent(q)}` : ''}`);
    const portalPill = (s) => (s === 'active' ? '<span class="pill ok">Activo</span>' : s ? `<span class="pill pending">${esc(s)}</span>` : '<span class="pill gray">Sin portal</span>');
    $(el, '#cBox').innerHTML = panel('Directorio de clientes', table(['Cliente', 'Documento', 'Contacto', 'Compras', 'Total pagado', 'Portal', ''],
      r.data.map((c) => `<tr><td><b>${esc(c.full_name)}</b>${c.status !== 'active' ? ' <span class="pill gray">Inactivo</span>' : ''}</td><td>${esc(c.document_type ? `${c.document_type.toUpperCase()} ${c.document_number || ''}` : '—')}</td><td>${esc(c.email || c.phone || '—')}</td><td>${c.purchases}</td><td class="amount">${money(c.total_spent)}</td><td>${portalPill(c.portal_status)}</td><td>${can('customers:write') ? `<button class="action" data-inv="${esc(c.id)}">Invitar al portal</button> <button class="action" data-ed="${esc(c.id)}">Editar</button>` : ''}</td></tr>`), 'Aún no hay clientes.'),
      `<div class="filters"><input id="cq" placeholder="Buscar cliente…" value="${esc(q)}"></div>`);
    $(el, '#cq').addEventListener('input', debounce((e) => { q = e.target.value.trim(); load(); }));
    el.querySelectorAll('[data-ed]').forEach((b) => b.addEventListener('click', () => customerForm(r.data.find((c) => c.id === b.dataset.ed), load)));
    el.querySelectorAll('[data-inv]').forEach((b) => b.addEventListener('click', () => inviteCustomer(r.data.find((c) => c.id === b.dataset.inv))));
  };
  $(el, '#addCustomer')?.addEventListener('click', () => customerForm(null, load));
  await load();
}

function customerForm(c, reload) {
  openForm({ title: c ? 'Editar cliente' : 'Registrar cliente',
    body: `<label>Nombre completo</label><input name="full_name" required minlength="2" value="${esc(c?.full_name)}"><div class="row2"><div><label>Tipo de documento</label><select name="document_type"><option value="">—</option>${['dni', 'ruc', 'ce', 'passport', 'other'].map((t) => `<option value="${t}"${c?.document_type === t ? ' selected' : ''}>${t.toUpperCase()}</option>`).join('')}</select></div><div><label>N.º de documento</label><input name="document_number" value="${esc(c?.document_number)}"></div></div><label>Correo</label><input name="email" type="email" value="${esc(c?.email)}"><label>Teléfono</label><input name="phone" value="${esc(c?.phone)}"><label>Notas internas</label><textarea name="notes">${esc(c?.notes)}</textarea>${c ? `<label>Estado</label><select name="status"><option value="active"${c.status === 'active' ? ' selected' : ''}>Activo</option><option value="inactive"${c.status !== 'active' ? ' selected' : ''}>Inactivo</option></select>` : ''}`,
    onSubmit: async (v) => {
      const body = { full_name: v.full_name, document_type: v.document_type || null, document_number: v.document_number || null, email: v.email || null, phone: v.phone || null, notes: v.notes || null };
      if (c) await api('PATCH', `/customers/${c.id}`, { ...body, status: v.status }); else await api('POST', '/customers', body);
      closeModal(); toast(c ? 'Cliente actualizado' : 'Cliente registrado'); reload();
    } });
}

function inviteCustomer(c) {
  openForm({ title: `Invitar a ${c.full_name}`, submit: 'Generar enlace', body: `<label>Correo del cliente</label><input name="email" type="email" required value="${esc(c.email)}"><div class="hint">Se genera un enlace de un solo uso (vence en 7 días) para que el cliente cree su contraseña. Compártelo por WhatsApp o correo.</div>`,
    onSubmit: async (v) => {
      const r = await api('POST', `/customers/${c.id}/portal-invitations`, { email: v.email });
      const link = `${location.origin}${r.activation_path}`;
      openModal(`<h2>Enlace de activación</h2><div class="copyrow"><input readonly value="${esc(link)}" id="lnk"><button class="btn" id="cp" type="button">Copiar</button></div><div class="hint">Válido ${r.expires_in_days} días y de un solo uso. Tus clientes también pueden entrar en <b>${esc(location.origin)}/portal.html</b> con el código de negocio <b>${esc(r.business)}</b>.</div>`);
      document.getElementById('cp').addEventListener('click', () => copyText(link));
    } });
}

// ============================== Caja ==============================
async function caja(el) {
  el.innerHTML = head('Operaciones', 'Caja', 'Apertura, movimientos y cierre con arqueo.') + '<div id="cjBox"></div>';
  const load = async () => {
    const [cur, all] = await Promise.all([api('GET', '/cash-sessions/current'), api('GET', '/cash-sessions')]);
    const open = cur.data;
    const openBranchIds = new Set(open.map((s) => s.branch_id));
    const free = activeBranches().filter((b) => !openBranchIds.has(b.id));
    $(el, '#cjBox').innerHTML = (open.map((s) => `<div class="card" style="margin-bottom:15px"><div class="metric-head">Caja abierta · ${esc(s.branch_name)}</div><div class="metric">${money(s.expected_amount)}</div><div class="trend neutral">Esperado en caja · apertura ${money(s.opening_amount)} · ingresos ${money(s.inflow)} · salidas ${money(s.outflow)}</div><div class="actions" style="justify-content:flex-start"><button class="btn" data-mv="${esc(s.id)}">Registrar movimiento</button><button class="primary" data-cl="${esc(s.id)}" data-exp="${esc(s.expected_amount)}">Cerrar caja</button></div></div>`).join('')) +
      (free.length ? `<div style="margin-bottom:15px"><button class="primary" id="openCash">Abrir caja</button></div>` : '') +
      panel('Historial de cajas', table(['Apertura', 'Sucursal', 'Cajero', 'Esperado', 'Contado', 'Diferencia', 'Estado'], all.data.map((s) => `<tr><td>${fmtDate(s.opened_at)}</td><td>${esc(s.branch_name)}</td><td>${esc(s.cashier_name)}</td><td>${s.expected_amount ? money(s.expected_amount) : '—'}</td><td>${s.closing_amount ? money(s.closing_amount) : '—'}</td><td>${s.difference_amount ? money(s.difference_amount) : '—'}</td><td><span class="pill ${s.status === 'open' ? 'pending' : s.status === 'review' ? 'review' : 'ok'}">${s.status === 'open' ? 'Abierta' : s.status === 'review' ? 'Con diferencia' : 'Cerrada'}</span></td></tr>`), 'Sin cajas registradas.'));
    $(el, '#openCash')?.addEventListener('click', () => openForm({ title: 'Abrir caja', submit: 'Abrir', body: `<label>Sucursal</label><select name="branch_id">${opts(free, 'id', 'name')}</select><label>Monto inicial (S/)</label><input name="opening_amount" type="number" min="0" step="0.01" value="0">`, onSubmit: async (v) => { await api('POST', '/cash-sessions/open', v); closeModal(); toast('Caja abierta'); load(); } }));
    el.querySelectorAll('[data-mv]').forEach((b) => b.addEventListener('click', () => openForm({ title: 'Movimiento de caja', submit: 'Registrar', body: '<label>Tipo</label><select name="kind"><option value="expense">Gasto</option><option value="withdrawal">Retiro</option><option value="deposit">Depósito</option></select><label>Importe (S/)</label><input name="amount" type="number" min="0.01" step="0.01" required><label>Descripción</label><input name="description" required minlength="3">', onSubmit: async (v) => { await api('POST', `/cash-sessions/${b.dataset.mv}/movements`, v); closeModal(); toast('Movimiento registrado'); load(); } })));
    el.querySelectorAll('[data-cl]').forEach((b) => b.addEventListener('click', () => openForm({ title: 'Cerrar caja', submit: 'Cerrar caja', body: `<div class="hint">Esperado en caja: <b>${money(b.dataset.exp)}</b></div><label>Efectivo contado (S/)</label><input name="closing_amount" type="number" min="0" step="0.01" required><label>Nota (opcional)</label><input name="note">`, onSubmit: async (v) => { const r = await api('POST', `/cash-sessions/${b.dataset.cl}/close`, { closing_amount: v.closing_amount, note: nn(v.note) }); closeModal(); toast(Number(r.difference_amount) === 0 ? 'Caja cerrada sin diferencias' : `Caja cerrada con diferencia de ${money(r.difference_amount)}`); load(); } })));
  };
  await load();
}

// ============================== Equipo ==============================
async function equipo(el) {
  el.innerHTML = head('Administración', 'Equipo y permisos', 'Accesos diferenciados por función.', can('team:manage') ? '<button class="primary" id="inviteStaff">+ Invitar persona</button>' : '') + '<div id="tBox"></div>';
  const load = async () => {
    const [m, inv] = await Promise.all([api('GET', '/team/members'), can('team:manage') ? api('GET', '/team/invitations') : { data: [] }]);
    const roles = Object.keys(ROLE_LABEL);
    $(el, '#tBox').innerHTML = panel('Miembros', table(['Persona', 'Correo', 'Rol', 'Último acceso', ''], m.data.map((u) => `<tr><td><b>${esc(u.full_name)}</b>${u.id === state.me.user.id ? ' <span class="pill pending">Tú</span>' : ''}</td><td>${esc(u.email)}</td><td>${can('team:manage') ? `<select data-role="${esc(u.id)}">${roles.map((r) => `<option value="${r}"${u.role === r ? ' selected' : ''}>${esc(ROLE_LABEL[r])}</option>`).join('')}</select>` : esc(ROLE_LABEL[u.role])}</td><td>${fmtDate(u.last_login_at)}</td><td>${can('team:manage') && u.id !== state.me.user.id ? `<button class="btn small danger" data-rm="${esc(u.id)}">Quitar</button>` : ''}</td></tr>`))) +
      (can('team:manage') ? '<div style="height:15px"></div>' + panel('Invitaciones', table(['Correo', 'Rol', 'Estado', 'Vence', ''], inv.data.map((i) => `<tr><td>${esc(i.email)}</td><td>${esc(ROLE_LABEL[i.role])}</td><td>${i.accepted_at ? '<span class="pill ok">Aceptada</span>' : i.revoked_at ? '<span class="pill gray">Revocada</span>' : new Date(i.expires_at) < new Date() ? '<span class="pill gray">Vencida</span>' : '<span class="pill review">Pendiente</span>'}</td><td>${fmtDay(i.expires_at)}</td><td>${!i.accepted_at && !i.revoked_at ? `<button class="btn small danger" data-rev="${esc(i.id)}">Revocar</button>` : ''}</td></tr>`), 'Sin invitaciones.')) : '');
    el.querySelectorAll('[data-role]').forEach((s) => { const prev = s.value; s.addEventListener('change', async () => { try { await api('PATCH', `/team/members/${s.dataset.role}`, { role: s.value }); toast('Rol actualizado'); load(); } catch (e) { toast(e.message, true); s.value = prev; } }); });
    el.querySelectorAll('[data-rm]').forEach((b) => b.addEventListener('click', async () => { if (!confirm('¿Quitar a esta persona del negocio?')) return; try { await api('DELETE', `/team/members/${b.dataset.rm}`); toast('Miembro eliminado'); load(); } catch (e) { toast(e.message, true); } }));
    el.querySelectorAll('[data-rev]').forEach((b) => b.addEventListener('click', async () => { try { await api('DELETE', `/team/invitations/${b.dataset.rev}`); load(); } catch (e) { toast(e.message, true); } }));
  };
  $(el, '#inviteStaff')?.addEventListener('click', () => openForm({ title: 'Invitar persona', submit: 'Generar invitación', body: `<label>Correo</label><input name="email" type="email" required><label>Rol</label><select name="role">${Object.entries(ROLE_LABEL).filter(([k]) => k !== 'owner' && (k !== 'admin' || state.me.role === 'owner')).map(([k, v]) => `<option value="${k}"${k === 'cashier' ? ' selected' : ''}>${esc(v)}</option>`).join('')}</select><div class="hint">Se genera un enlace de un solo uso (7 días). La persona crea su cuenta con ese correo o entra con Google.</div>`,
    onSubmit: async (v) => { const r = await api('POST', '/team/invitations', v); const link = `${location.origin}${r.invite_path}`; openModal(`<h2>Invitación creada</h2><div class="copyrow"><input readonly value="${esc(link)}"><button class="btn" id="cp" type="button">Copiar</button></div><div class="hint">Envíalo a ${esc(r.email)}. No se vuelve a mostrar.</div>`); document.getElementById('cp').addEventListener('click', () => copyText(link)); load(); } }));
  await load();
}

// ============================== Sucursales ==============================
async function sucursales(el) {
  el.innerHTML = head('Administración', 'Sucursales', 'Cada sucursal tiene su propio inventario y cajas.', can('branches:manage') ? '<button class="primary" id="addBranch">+ Nueva sucursal</button>' : '') + '<div id="bBox"></div>';
  const load = async () => {
    state.branches = (await api('GET', '/branches')).data;
    $(el, '#bBox').innerHTML = panel('Sucursales', table(['Nombre', 'Dirección', 'Estado', ''], state.branches.map((b) => `<tr><td><b>${esc(b.name)}</b></td><td>${esc(b.address || '—')}</td><td>${b.status === 'active' ? '<span class="pill ok">Activa</span>' : '<span class="pill gray">Inactiva</span>'}</td><td>${can('branches:manage') ? `<button class="btn small" data-tg="${esc(b.id)}">${b.status === 'active' ? 'Desactivar' : 'Activar'}</button>` : ''}</td></tr>`)));
    el.querySelectorAll('[data-tg]').forEach((b) => b.addEventListener('click', async () => { const br = state.branches.find((x) => x.id === b.dataset.tg); try { await api('PATCH', `/branches/${br.id}`, { status: br.status === 'active' ? 'inactive' : 'active' }); load(); } catch (e) { toast(e.message, true); } }));
  };
  $(el, '#addBranch')?.addEventListener('click', () => openForm({ title: 'Nueva sucursal', body: '<label>Nombre</label><input name="name" required minlength="2"><label>Dirección</label><input name="address">', onSubmit: async (v) => { await api('POST', '/branches', { name: v.name, address: nn(v.address) }); closeModal(); toast('Sucursal creada'); load(); } }));
  await load();
}

// ============================== Integraciones ==============================
async function integraciones(el) {
  el.innerHTML = head('Desarrolladores', 'Integraciones API', 'Webhooks firmados para pasarelas y POS externos.', can('integrations:manage') ? '<button class="primary" id="newKey">+ Nueva credencial</button>' : '') + '<div id="iBox"></div>';
  if (!can('integrations:manage')) { $(el, '#iBox').innerHTML = '<div class="panel">Solo dueños y administradores pueden gestionar integraciones.</div>'; return; }
  const load = async () => {
    const [k, a] = await Promise.all([api('GET', '/integrations/keys'), api('GET', '/integrations/accounts')]);
    const base = location.origin;
    $(el, '#iBox').innerHTML = panel('Credenciales de webhook', table(['Nombre', 'Key ID', 'Estado', 'Último uso', ''], k.data.map((x) => `<tr><td><b>${esc(x.label)}</b></td><td class="mono">${esc(x.id)}</td><td>${x.status === 'active' ? '<span class="pill ok">Activa</span>' : '<span class="pill gray">Revocada</span>'}</td><td>${fmtDate(x.last_used_at)}</td><td>${x.status === 'active' ? `<button class="btn small danger" data-rk="${esc(x.id)}">Revocar</button>` : ''}</td></tr>`), 'Sin credenciales.')) +
      '<div style="height:15px"></div>' + panel('Cuentas receptoras esperadas', table(['Medio', 'Nombre', 'Referencia', 'Estado'], a.data.map((x) => `<tr><td>${esc(x.provider)}</td><td>${esc(x.display_name)}</td><td class="mono">${esc(x.external_account_ref)}</td><td>${esc(x.status)}</td></tr>`), 'Sin cuentas. Si registras cuentas, los pagos de otras cuentas pasarán a revisión.'), '<button class="btn small" id="newAcc">+ Cuenta</button>') +
      `<div style="height:15px"></div><div class="panel"><div class="paneltitle"><h2>Cómo enviar un pago</h2><span>POST ${esc(base)}/api/v1/webhooks/payments</span></div><div class="codebox">${esc(`// Node.js
const body = JSON.stringify({ event_id: "evt_123", status: "succeeded", amount: "50.00", currency: "PEN",
  provider: "yape", reference: "V-00012", account_ref: "<cuenta receptora>" });
const ts = Math.floor(Date.now() / 1000).toString();
const sig = crypto.createHmac("sha256", SECRET).update(ts + "." + body).digest("hex");
await fetch("${base}/api/v1/webhooks/payments", { method: "POST", body, headers: {
  "Content-Type": "application/json", "X-YapeCool-Key-Id": KEY_ID,
  "X-YapeCool-Timestamp": ts, "X-YapeCool-Signature": "sha256=" + sig } });`)}</div><div class="footnote">Idempotente por <b>event_id</b>. Solo se confirma automáticamente con firma válida, referencia inequívoca, importe exacto y venta pendiente; todo lo demás va a revisión.</div></div>`;
    el.querySelectorAll('[data-rk]').forEach((b) => b.addEventListener('click', async () => { if (!confirm('¿Revocar esta credencial? Los envíos con ella serán rechazados.')) return; try { await api('DELETE', `/integrations/keys/${b.dataset.rk}`); load(); } catch (e) { toast(e.message, true); } }));
    $(el, '#newAcc')?.addEventListener('click', () => openForm({ title: 'Cuenta receptora', body: '<label>Medio</label><select name="provider"><option value="yape">Yape</option><option value="plin">Plin</option><option value="bank">Banco</option><option value="gateway">Pasarela</option><option value="other">Otro</option></select><label>Nombre</label><input name="display_name" required><label>Referencia externa (número/ID de cuenta)</label><input name="external_account_ref" required>', onSubmit: async (v) => { await api('POST', '/integrations/accounts', v); closeModal(); load(); } }));
  };
  $(el, '#newKey').addEventListener('click', () => openForm({ title: 'Nueva credencial', submit: 'Crear', body: '<label>Nombre</label><input name="label" required minlength="2" placeholder="Ej.: Pasarela principal">', onSubmit: async (v) => {
    const r = await api('POST', '/integrations/keys', { label: v.label });
    openModal(`<h2>Guarda tu secreto</h2><div class="hint">No se volverá a mostrar.</div><label style="display:block;margin-top:10px;font-size:11px;color:#766783">Key ID</label><div class="copyrow"><input readonly value="${esc(r.key_id)}"><button class="btn" id="c1" type="button">Copiar</button></div><label style="display:block;margin-top:10px;font-size:11px;color:#766783">Secreto</label><div class="copyrow"><input readonly value="${esc(r.secret)}"><button class="btn" id="c2" type="button">Copiar</button></div>`);
    document.getElementById('c1').addEventListener('click', () => copyText(r.key_id)); document.getElementById('c2').addEventListener('click', () => copyText(r.secret)); load();
  } }));
  await load();
}

// ============================== Portal / Dispositivos ==============================
async function portal(el) {
  el.innerHTML = head('Experiencia del cliente', 'Portal de clientes', 'Un espacio privado para consultar compras y pagos.') +
    `<div class="grid2"><div class="panel"><div class="paneltitle"><h2>Cómo funciona</h2></div><div class="methods"><div class="method"><div class="methodicon">01</div><div class="methodname"><b>Invitas desde Clientes</b><small>Genera un enlace de un solo uso para cada cliente.</small></div></div><div class="method"><div class="methodicon">02</div><div class="methodname"><b>El cliente crea su contraseña</b><small>Identidad separada de tu personal.</small></div></div><div class="method"><div class="methodicon">03</div><div class="methodname"><b>Consulta sus compras y pagos</b><small>Solo ve sus propios registros.</small></div></div></div></div>
    <div class="panel"><div class="paneltitle"><h2>Datos de acceso</h2></div><dl class="kv"><dt>Dirección</dt><dd class="mono">${esc(location.origin)}/portal.html</dd><dt>Código de negocio</dt><dd class="mono">${esc(state.me.business.slug)}</dd></dl><div class="footnote">Comparte la dirección y el código con tus clientes invitados.</div></div></div>`;
}
async function dispositivos(el) {
  el.innerHTML = head('Administración', 'Dispositivos', 'Vinculación de celulares (en desarrollo).') + `<div class="panel"><h2 style="font-size:15px">Estado del módulo</h2><p style="font-size:13px;color:#82758e;line-height:1.6">La tabla de dispositivos existe en la base de datos, pero la app móvil y la vinculación aún no están implementadas. Android podrá enviar eventos de notificaciones con consentimiento explícito (evidencia auxiliar que siempre pasa por revisión). iPhone no puede leer notificaciones de otras apps. Ver <code>docs/HANDOFF.md</code>.</p></div>`;
}

// ============================== Configuración ==============================
async function configuracion(el) {
  const me = state.me; const b = me.business;
  const logs = can('audit:read') ? (await api('GET', '/admin/audit?limit=30')).data : [];
  el.innerHTML = head('Preferencias', 'Configuración', 'Tu cuenta, tu negocio y el historial de auditoría.') +
    `<div class="grid2"><div class="panel"><div class="paneltitle"><h2>Negocio</h2></div><dl class="kv"><dt>Nombre</dt><dd>${esc(b.display_name)}</dd><dt>Código</dt><dd class="mono">${esc(b.slug)}</dd><dt>Zona horaria</dt><dd>${esc(b.timezone)}</dd><dt>Moneda</dt><dd>${esc(b.currency)}</dd></dl>${can('settings:manage') ? '<div class="actions" style="justify-content:flex-start"><button class="btn" id="editBiz">Editar negocio</button></div>' : ''}</div>
    <div class="panel"><div class="paneltitle"><h2>Mi cuenta</h2></div><dl class="kv"><dt>Nombre</dt><dd>${esc(me.user.full_name)}</dd><dt>Correo</dt><dd>${esc(me.user.email)}</dd><dt>Rol</dt><dd>${esc(ROLE_LABEL[me.role])}</dd></dl><div class="actions" style="justify-content:flex-start"><button class="btn" id="chPw">Cambiar contraseña</button></div></div></div>
    <div style="height:15px"></div>${can('audit:read') ? panel('Auditoría reciente', table(['Fecha', 'Acción', 'Entidad', 'Usuario', 'Motivo'], logs.map((l) => `<tr><td>${fmtDate(l.created_at)}</td><td class="mono">${esc(l.action)}</td><td>${esc(l.entity_type)}</td><td>${esc(l.actor_name || 'Sistema')}</td><td>${esc(l.reason || '')}</td></tr>`))) : ''}`;
  $(el, '#chPw').addEventListener('click', () => openForm({ title: 'Cambiar contraseña', body: '<label>Contraseña actual</label><input name="current_password" type="password" autocomplete="current-password"><label>Nueva contraseña (mín. 10 caracteres)</label><input name="new_password" type="password" minlength="10" required autocomplete="new-password"><div class="hint">Al cambiarla se cierran tus otras sesiones.</div>', onSubmit: async (v) => { await api('POST', '/auth/change-password', v); closeModal(); toast('Contraseña actualizada'); } }));
  $(el, '#editBiz')?.addEventListener('click', () => openForm({ title: 'Editar negocio', body: `<label>Nombre comercial</label><input name="display_name" required minlength="2" value="${esc(b.display_name)}"><label>Zona horaria</label><input name="timezone" value="${esc(b.timezone)}"><div class="hint">Formato IANA, p. ej. America/Lima.</div>`, onSubmit: async (v) => { const r = await api('PATCH', '/admin/business', { display_name: v.display_name, timezone: v.timezone }); state.me.business = { ...state.me.business, ...r }; closeModal(); toast('Negocio actualizado'); document.dispatchEvent(new CustomEvent('yc:refresh-shell')); configuracion(el); } }));
}

export const VIEWS = [
  { id: 'inicio', label: 'Resumen', icon: '▦', group: 'GENERAL', render: inicio },
  { id: 'ventas', label: 'Ventas', icon: '▤', perm: 'sales:read', render: ventas },
  { id: 'pagos', label: 'Pagos y movimientos', icon: '↔', perm: 'payments:read', render: pagos },
  { id: 'caja', label: 'Caja', icon: '◫', perm: 'cash:use', render: caja },
  { id: 'inventario', label: 'Inventario', icon: '▣', perm: 'products:read', render: inventario },
  { id: 'clientes', label: 'Clientes', icon: '♙', perm: 'customers:read', group: 'RELACIONES', render: clientes },
  { id: 'portal', label: 'Portal de clientes', icon: '◎', perm: 'customers:read', render: portal },
  { id: 'equipo', label: 'Equipo y permisos', icon: '♧', perm: 'team:read', group: 'ADMINISTRACIÓN', render: equipo },
  { id: 'sucursales', label: 'Sucursales', icon: '⌂', perm: 'products:read', render: sucursales },
  { id: 'dispositivos', label: 'Dispositivos', icon: '▢', perm: 'team:manage', render: dispositivos },
  { id: 'integraciones', label: 'Integraciones API', icon: '⌘', perm: 'integrations:manage', render: integraciones },
  { id: 'configuracion', label: 'Configuración', icon: '⚙', render: configuracion },
];
export { ApiError };
