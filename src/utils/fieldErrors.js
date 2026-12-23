// ARCH-POS-14: a required or invalid field says so beside itself, and the first one gets the focus. What was typed stays.
// It listens to the browser's own validation, so it covers every form inside the element it is given to.
import { useCallback, useRef } from 'react';

const isField = (el) => ['INPUT', 'SELECT', 'TEXTAREA'].includes(el.tagName);
const words = (el) => (el.validity.valueMissing ? (el.type === 'checkbox' ? 'Tick this to go on.' : 'Required.') : el.validationMessage);
let made = 0;

const clear = (el) => {
  if (!el.fieldNote) return;
  el.fieldNote.remove();
  el.fieldNote = null;
  el.removeAttribute('aria-invalid');
  el.removeAttribute('aria-describedby');
};

const mark = (el) => {
  if (!el.fieldNote || !el.fieldNote.isConnected) {
    const note = document.createElement('small');
    made += 1;
    note.id = `field-error-${made}`;
    note.className = 'field-error';
    note.setAttribute('aria-hidden', 'true'); // read through aria-describedby, not as part of the field's name
    (el.closest('label') || el.parentNode).appendChild(note);
    el.fieldNote = note;
    el.setAttribute('aria-describedby', note.id);
  }
  el.setAttribute('aria-invalid', 'true');
  el.fieldNote.textContent = words(el);
};

export function useFieldErrors() {
  const undo = useRef(null);
  return useCallback((node) => {
    if (undo.current) { undo.current(); undo.current = null; }
    if (!node) return;
    const invalid = (e) => {
      const el = e.target;
      if (!isField(el)) return;
      e.preventDefault(); // said beside the field instead of in the browser's passing bubble
      mark(el);
      const first = el.form && Array.prototype.find.call(el.form.elements, (x) => isField(x) && x.willValidate && !x.validity.valid);
      if (first === el) {
        el.scrollIntoView?.({ block: 'center' });
        el.focus({ preventScroll: true });
      }
    };
    const typed = (e) => {
      const el = e.target;
      if (!isField(el)) return;
      el.fieldTouched = true;
      if (el.fieldNote) { if (el.validity.valid) clear(el); else mark(el); }
    };
    // After a short wait, so that the line appearing does not move a button out from under the finger that is on it.
    const left = (e) => {
      const el = e.target;
      if (!isField(el) || !el.fieldTouched) return;
      const had = el.value; // if it has changed by then, the screen changed it, not the person
      setTimeout(() => { if (el.isConnected && el.willValidate && el.value === had && !el.validity.valid && document.activeElement !== el) mark(el); }, 250);
    };
    const submitted = (e) => Array.prototype.forEach.call(e.target.elements || [], (el) => { if (isField(el)) { el.fieldTouched = false; clear(el); } });
    node.addEventListener('invalid', invalid, true);
    node.addEventListener('input', typed, true);
    node.addEventListener('change', typed, true);
    node.addEventListener('focusout', left, true);
    node.addEventListener('submit', submitted, true);
    undo.current = () => {
      node.removeEventListener('invalid', invalid, true);
      node.removeEventListener('input', typed, true);
      node.removeEventListener('change', typed, true);
      node.removeEventListener('focusout', left, true);
      node.removeEventListener('submit', submitted, true);
    };
  }, []);
}
