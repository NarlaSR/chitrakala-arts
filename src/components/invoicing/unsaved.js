// Unsaved typing on the invoicing card: forms keep what was typed when other records are reloaded, and leaving the page
// asks first. (The app uses BrowserRouter, which has no navigation blocker, so push/replace and Back are guarded here.)
import { useState, useEffect, useRef, useContext, useCallback } from 'react';
import { UNSAFE_NavigationContext } from 'react-router-dom';

export const LEAVE_MESSAGE = 'There are unsaved changes in Invoices and Landed Cost. Leave and discard them?';

const open = new Set();
export const hasUnsaved = () => open.size > 0;
export const confirmDiscard = (message = LEAVE_MESSAGE) => window.confirm(message);
// Asks once. After "yes" nothing is considered unsaved any more, so the page change that follows does not ask again.
export const confirmLeave = () => {
  if (!hasUnsaved()) return true;
  if (!confirmDiscard()) return false;
  open.clear();
  return true;
};

// A form reports whether it holds unsaved typing.
export function useUnsaved(dirty) {
  const token = useRef({});
  useEffect(() => {
    if (!dirty) return undefined;
    const mine = token.current;
    open.add(mine);
    return () => { open.delete(mine); };
  }, [dirty]);
}

// Installed once by the card: warns on reload/close, on links and buttons that change page, and on Back/Forward.
export function useLeaveWarning() {
  const navigator = useContext(UNSAFE_NavigationContext)?.navigator;
  useEffect(() => {
    const beforeUnload = (e) => {
      if (!hasUnsaved()) return;
      e.preventDefault();
      e.returnValue = '';
    };
    let index = window.history.state?.idx;
    let restoring = false;
    const popState = (e) => {
      const next = e.state?.idx;
      if (restoring) {
        restoring = false;
        e.stopImmediatePropagation();
        return;
      }
      if (hasUnsaved() && typeof index === 'number' && typeof next === 'number' && next !== index && !confirmDiscard()) {
        restoring = true;
        e.stopImmediatePropagation(); // the router never sees the move
        window.history.go(index - next);
        return;
      }
      index = next;
    };
    window.addEventListener('beforeunload', beforeUnload);
    window.addEventListener('popstate', popState, true);
    const originals = {};
    const guard = (method) => (...args) => {
      if (!confirmLeave()) return;
      originals[method].apply(navigator, args);
      index = window.history.state?.idx;
    };
    if (navigator) {
      for (const method of ['push', 'replace']) {
        originals[method] = navigator[method];
        navigator[method] = guard(method);
      }
    }
    return () => {
      window.removeEventListener('beforeunload', beforeUnload);
      window.removeEventListener('popstate', popState, true);
      if (navigator) Object.assign(navigator, originals);
    };
  }, [navigator]);
}

/**
 * A form over one saved record. A reload replaces the form only while nothing has been typed. A form with unsaved typing
 * keeps its values and its original version, so a save over a record that changed elsewhere is still refused.
 */
export function useRecordForm(record, toForm, stampOf = (r) => r) {
  const stamp = stampOf(record);
  const [state, setState] = useState(() => ({ stamp, form: toForm(record), dirty: false }));
  if (state.stamp !== stamp) setState(state.dirty ? { ...state, stamp } : { stamp, form: toForm(record), dirty: false });
  useUnsaved(state.dirty);

  const edit = useCallback((patch) => setState((s) => ({ ...s, dirty: true, form: { ...s.form, ...(typeof patch === 'function' ? patch(s.form) : patch) } })), []);
  // Adjusts the form without counting as typing (for example clearing a tick that no longer applies).
  const adjust = useCallback((patch) => setState((s) => ({ ...s, form: { ...s.form, ...patch } })), []);
  // After a successful save of `submitted`: the form is clean unless more was typed meanwhile.
  const saved = useCallback((submitted, patch = {}) => setState((s) => ({ ...s, dirty: s.form !== submitted, form: { ...s.form, ...patch } })), []);
  const discard = () => setState({ stamp, form: toForm(record), dirty: false });
  return { form: state.form, dirty: state.dirty, edit, adjust, saved, discard };
}
