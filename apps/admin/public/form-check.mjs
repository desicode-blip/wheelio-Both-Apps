// 14 Dec 2026 (Aman): "If there is any input field that is missing, highlight that in red.
// Rather than just showing an error message. And all the mandatory input fields should be
// marked with a *".
// Shared by every admin form: star the required labels, and on save mark each missing or wrong
// field in red with its own message under it, then scroll to and focus the first one.

/** The box around one field: a .field label, a place field or a .check row. */
const boxOf = el => el?.closest?.('.field, .place-field, .check, .vehicle-row, .package-picker, fieldset') ?? el;

/** Adds a red * after a field's label text (once). */
export function star(el) {
  const box = boxOf(el);
  if (!box || box.querySelector(':scope > .req, :scope > label > .req, :scope > legend > .req')) return el;
  const label = box.matches('label') ? box : box.querySelector(':scope > label, :scope > legend, :scope > strong');
  const mark = document.createElement('span');
  mark.className = 'req'; mark.setAttribute('aria-hidden', 'true'); mark.textContent = ' *';
  if (label) {
    const first = [...label.childNodes].find(n => n.nodeType === 3 && n.textContent.trim());
    if (first) first.after(mark); else label.prepend(mark);
  }
  box.querySelector('input, select, textarea')?.setAttribute('aria-required', 'true');
  return el;
}

/** Removes every red mark inside a form. */
export function clearMarks(root) {
  root.querySelectorAll('.invalid').forEach(b => b.classList.remove('invalid'));
  root.querySelectorAll('.error-text.inline').forEach(e => e.remove());
  root.querySelectorAll('[aria-invalid]').forEach(e => e.removeAttribute('aria-invalid'));
}

/** Marks one field red with a message under it. */
export function mark(el, message) {
  const box = boxOf(el);
  if (!box) return;
  box.classList.add('invalid');
  const input = el.matches?.('input, select, textarea') ? el : box.querySelector('input, select, textarea');
  input?.setAttribute('aria-invalid', 'true');
  box.querySelector(':scope > .error-text.inline')?.remove();
  const note = document.createElement('small');
  note.className = 'error-text inline'; note.setAttribute('role', 'alert'); note.textContent = message;
  box.append(note);
  // The mark goes away as soon as the field is changed.
  const clear = () => { box.classList.remove('invalid'); note.remove(); input?.removeAttribute('aria-invalid'); };
  box.addEventListener('input', clear, {once: true});
  box.addEventListener('change', clear, {once: true});
}

/**
 * checks: [{el, ok, message}]. Marks every failed field, scrolls to the first and focuses it.
 * Returns true when all pass.
 */
export function checkForm(root, checks) {
  clearMarks(root);
  const failed = checks.filter(c => !c.ok);
  for (const c of failed) mark(c.el, c.message);
  if (failed.length) {
    const first = boxOf(failed[0].el);
    first?.scrollIntoView?.({behavior: 'smooth', block: 'center'});
    const focus = failed[0].el.matches?.('input, select, textarea, button') ? failed[0].el : first?.querySelector('input, select, textarea, button');
    focus?.focus?.({preventScroll: true});
  }
  return !failed.length;
}

/** A server refusal ("Check the name.") marked on the matching field when one is known. */
export function markServerError(root, message, fields) {
  const m = String(message ?? '').toLowerCase();
  const hit = Object.entries(fields).find(([words]) => words.split('|').some(w => m.includes(w)));
  if (hit?.[1]) { mark(hit[1], message); boxOf(hit[1])?.scrollIntoView?.({behavior: 'smooth', block: 'center'}); return true; }
  return false;
}
