import { esc } from './common.js';

export const state = { me: null, branches: [] };
export const can = (p) => !!state.me?.permissions.includes(p);

const modal = document.getElementById('modal');
const box = document.getElementById('modalbox');
export function closeModal() { modal.classList.remove('open'); modal.setAttribute('aria-hidden', 'true'); box.innerHTML = ''; }
modal.addEventListener('mousedown', (e) => { if (e.target === modal) closeModal(); });
document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && modal.classList.contains('open')) closeModal(); });

export function openModal(html, { wide = false } = {}) {
  box.className = 'modalbox' + (wide ? ' wide' : '');
  box.innerHTML = `<button class="close" type="button" data-close aria-label="Cerrar">×</button>${html}`;
  box.querySelector('[data-close]').addEventListener('click', closeModal);
  modal.classList.add('open'); modal.setAttribute('aria-hidden', 'false');
  const first = box.querySelector('input,select,textarea'); if (first) first.focus();
  return box;
}

/** Generic form modal. onSubmit(values, box) may throw: the message is shown inline. */
export function openForm({ title, body, submit = 'Guardar', wide = false, onSubmit, onOpen, hideSubmit = false }) {
  const b = openModal(`<h2>${esc(title)}</h2><form id="mform" novalidate>${body}<div class="errbox" id="merr"></div>
    <div class="actions"><button type="button" class="btn" data-close2>Cancelar</button>${hideSubmit ? '' : `<button class="primary" type="submit">${esc(submit)}</button>`}</div></form>`, { wide });
  b.querySelector('[data-close2]').addEventListener('click', closeModal);
  const form = b.querySelector('#mform'); const err = b.querySelector('#merr');
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    err.classList.remove('show');
    const btn = form.querySelector('button[type=submit]'); if (btn) btn.disabled = true;
    try {
      const values = Object.fromEntries([...new FormData(form).entries()].map(([k, v]) => [k, typeof v === 'string' ? v.trim() : v]));
      await onSubmit(values, b);
    } catch (ex) { err.textContent = ex.message || 'Ocurrió un error'; err.classList.add('show'); if (btn) btn.disabled = false; }
  });
  if (onOpen) onOpen(b);
  return b;
}

export const opts = (rows, val, label, selected) => rows.map((r) => `<option value="${esc(r[val])}"${r[val] === selected ? ' selected' : ''}>${esc(typeof label === 'function' ? label(r) : r[label])}</option>`).join('');
export const nn = (v) => (v === '' || v === undefined ? undefined : v);
