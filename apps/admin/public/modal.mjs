// 14 Dec 2026: one pop-up window for admin forms (Add customer, Add Captain), so a form opens
// where the admin is instead of moving them to another page. Escape or the ✕ closes it.
let open = null, last = null;
const esc = e => { if (e.key === 'Escape' && open && !open.dataset.busy) closeModal(); };
export function closeModal() {
  if (!open) return;
  const was = open; open = null;
  was.remove(); document.removeEventListener('keydown', esc);
  was._onClose?.(); last?.focus?.();
}
export function openModal({title, sub = '', body, wide = false, onClose}) {
  closeModal(); last = document.activeElement;
  const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text !== undefined) e.textContent = text; return e; };
  const shut = el('button'); shut.type = 'button'; shut.setAttribute('aria-label', 'Close'); shut.textContent = '✕'; shut.onclick = () => { if (!wrap.dataset.busy) closeModal(); };
  const head = el('div', 'drawer-head'), titles = el('div'), h2 = el('h2', null, title);
  h2.id = 'modal-title-' + Date.now(); h2.style.margin = '0';
  titles.append(h2); if (sub) { const p = el('p', 'muted', sub); p.style.margin = '4px 0 0'; titles.append(p); }
  head.append(titles, shut);
  const panel = el('div', 'modal' + (wide ? ' wide' : '')); panel.setAttribute('role', 'dialog'); panel.setAttribute('aria-modal', 'true'); panel.setAttribute('aria-labelledby', h2.id);
  panel.append(head, body);
  const wrap = el('div', 'modal-wrap'); wrap.append(panel);
  wrap.addEventListener('click', e => { if (e.target === wrap && !wrap.dataset.busy) closeModal(); });
  wrap._onClose = onClose;
  open = wrap; document.body.append(wrap); document.addEventListener('keydown', esc);
  wrap.querySelector('input:not([type=hidden]):not([type=checkbox]):not([type=file])')?.focus();
  return wrap;
}
export const modalOpen = () => !!open;
