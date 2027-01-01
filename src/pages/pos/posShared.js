// ARCH-POS-01 (POS-6): what the sales screens share.
import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Link, NavLink, useLocation, useNavigate } from 'react-router-dom';
import { useAuth } from '../../context/AuthContext';
import { useFieldErrors } from '../../utils/fieldErrors';
import { salesAPI } from '../../services/api';
import '../../styles/Pos.css';

export const POS = '/ckk-secure-admin/pos';
export const CART_KEY = 'posCart';

export const toCents = (value) => Math.round(Number(value || 0) * 100);
export const money = (value) => `$${Number(value || 0).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
export const centsToText = (cents) => (cents / 100).toFixed(2);
/** A business date (YYYY-MM-DD) as the receipt writes it: Dec 30, 2026. */
export const dayText = (value) => (value ? new Date(`${String(value).slice(0, 10)}T12:00:00Z`).toLocaleDateString('en-US', { dateStyle: 'medium', timeZone: 'UTC' }) : '');
// Only the two places where the server puts a date into a reason: a date the owner typed in a description is left as typed.
export const datesInWords = (text) => String(text).replace(/\b(first dated |payment date of )(\d{4}-\d{2}-\d{2})\b/g, (m, lead, d) => lead + dayText(d));
export const methodName = { CASH: 'Cash', ZELLE: 'Zelle', CHASE: 'Chase' };
// How Chase takes a card. Each has its own processing fee rate.
export const chaseChannelName = { TAP_TO_PAY: 'Tap to Pay', CARD_READER: 'Card reader', PAYMENT_LINK: 'Payment link', MANUAL_ENTRY: 'Manually keyed' };
export const methodLabel = (entry) => [methodName[entry.method], chaseChannelName[entry.chase_channel]].filter(Boolean).join(' · ');
export const statusName = { DRAFT: 'Draft', OPEN: 'Held', COMPLETED: 'Completed', CANCELLED: 'Cancelled', REFUNDED: 'Refunded' };
export const nextStepName = {
  OWNER_DUPLICATE_APPROVAL: 'Waiting for the owner: possible duplicate payment',
  OWNER_TAX_DECISION: 'Waiting for the owner: the tax rate changed',
  HOLD_OR_CANCEL: 'Not reserved yet: open it to hold the pieces, or cancel',
  COLLECT_PAYMENT: 'Collect the rest',
  VERIFY_PAYMENT: 'Confirm the payment was received',
  COMPLETE: 'Complete the sale',
  RETURN_MONEY: 'Money to return (owner)',
  CANCEL_KEPT_DEPOSIT: 'Deposit retained: cancel the sale',
};

// The country a website request's connection came from, in words. "ZZ" is stored when the location was not confirmed.
export const countryName = (code) => {
  if (!code || code === 'ZZ') return null;
  try { return new Intl.DisplayNames(['en'], { type: 'region' }).of(code); } catch { return code; }
};

// Unique per action, so a repeated tap or a retry after a lost connection is recognised by the server.
export const newRequestId = () => `pos-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`;

export function requestIdFor(ref, body) {
  const signature = JSON.stringify(body);
  if (!ref.current || ref.current.signature !== signature) ref.current = { signature, id: newRequestId() };
  return ref.current.id;
}

export const failure = (error) => {
  // A gateway error without a code of ours says nothing about whether the server did the work.
  if (!error.response || (error.response.status >= 500 && !(error.response.data && error.response.data.code))) {
    // Reading saves nothing, so it is not spoken of as if it might have.
    const message = error.config?.method === 'get' ? 'No answer from the server. Check the connection, then try again.'
      : 'No answer from the server, so this may or may not have been saved. Check the connection, then check what is recorded before trying again.';
    return { code: 'NO_ANSWER', message };
  }
  const data = error.response.data || {};
  return { ...data, code: data.code, message: data.error || 'The request failed. Nothing was changed.' };
};

// Money: a server error is no proof that nothing was saved, so it is checked like a lost answer.
export const uncertain = (problem) => problem.code === 'NO_ANSWER' || problem.code === 'SERVER_ERROR';

/** Brings what a click produced into view and puts the focus on it, so that it is seen and read out. */
export const reveal = (node) => {
  if (!node) return;
  const box = node.getBoundingClientRect();
  if (box.top < 0 || box.bottom > window.innerHeight) node.scrollIntoView?.({ block: box.height > window.innerHeight ? 'start' : 'center' });
  node.focus({ preventScroll: true });
};

/** The result of a click, shown beside where it was made. `watch` changes when there is something new to read. */
export function Outcome({ kind = 'success', label, lead, watch, children }) {
  const box = useRef(null);
  useEffect(() => { reveal(box.current); }, [watch]);
  return (
    <section ref={box} tabIndex={-1} className={`pos-notice pos-outcome ${kind}`} aria-label={label}>
      <div role={kind === 'error' || kind === 'warning' ? 'alert' : 'status'}>
        {lead && <strong className="pos-lead">{lead}</strong>}
        {children}
      </div>
    </section>
  );
}

// Which system this screen records into, told from the server address it was built with. Only the two known hosted
// addresses are named; anything else is shown as it is, never assumed to be a test.
export function recordingInto(address = process.env.REACT_APP_API_URL || 'http://localhost:5000') {
  let host = String(address);
  try { host = new URL(address).hostname; } catch { /* shown as written */ }
  if (host === 'chitrakalaarts-production.up.railway.app') return { live: true, text: 'LIVE shop: real records.', host };
  if (host === 'chitrakalaarts-staging.up.railway.app') return { live: false, text: 'STAGING (test system): not the live shop.', host };
  if (host === 'localhost' || host === '127.0.0.1') return { live: false, text: 'LOCAL test copy: not the live shop.', host };
  return { live: false, text: 'Server not recognised: check before turning anything on.', host };
}

/** One action at a time: a second tap while the first is running does nothing. */
export function useAction() {
  const running = useRef(false);
  const [busy, setBusy] = useState(false);
  const run = useCallback(async (work) => {
    if (running.current) return undefined;
    running.current = true;
    setBusy(true);
    try { return await work(); } finally { running.current = false; setBusy(false); }
  }, []);
  return [busy, run];
}

/** Signed in as the owner or a seller; anyone else goes to the sign-in page. */
export function useRequireSeller({ ownerOnly = false } = {}) {
  const { user, loading } = useAuth();
  const navigate = useNavigate();
  const owner = user?.role === 'admin';
  const allowed = !!user && (owner || (!ownerOnly && user.role === 'staff'));
  useEffect(() => {
    if (!loading && !allowed) navigate(user?.role === 'staff' ? POS : '/ckk-secure-admin', { replace: true, state: { ownerOnly: true } });
  }, [loading, allowed, user, navigate]);
  return { ready: !loading && allowed, owner, user };
}

// Said on every sales and accounts screen while the server refuses to save (POS_RECORDING is not on), before anything is
// typed in. If the server cannot say, nothing is claimed: a refused save says so itself.
function RecordingOff() {
  const [off, setOff] = useState(false);
  useEffect(() => {
    let current = true;
    Promise.resolve()
      .then(() => salesAPI.recording())
      .then((answer) => { if (current) setOff(answer?.recording === 'off'); })
      .catch(() => {});
    return () => { current = false; };
  }, []);
  return off ? <Notice kind="warning">Recording is switched off. You can look at records, but nothing can be saved.</Notice> : null;
}

export function PosShell({ title, children }) {
  const { user, logout } = useAuth();
  const navigate = useNavigate();
  const owner = user?.role === 'admin';
  const fields = useFieldErrors();
  const turnedAway = useLocation().state?.ownerOnly && !owner; // sent here from a screen that is the owner's
  const signOut = () => {
    try { window.sessionStorage.removeItem(CART_KEY); } catch { /* storage unavailable */ }
    logout();
    navigate('/ckk-secure-admin');
  };
  return (
    <div className="pos-page" ref={fields}>
      <nav className="pos-nav">
        <NavLink end to={POS}>New sale</NavLink>
        <NavLink to={`${POS}/sales`}>Sales</NavLink>
        <NavLink to={`${POS}/requests`}>Requests</NavLink>
        {owner && <NavLink to={`${POS}/owner`}>Owner</NavLink>}
        {owner && <NavLink to={`${POS}/finance`}>Profit</NavLink>}
        {owner && <Link to="/ckk-secure-admin/dashboard">Dashboard</Link>}
        <button type="button" className="pos-link" onClick={signOut}>Sign out</button>
      </nav>
      <h1>{title}</h1>
      <RecordingOff />
      {turnedAway && <Notice kind="info">That screen is for the owner only, so you are on this one instead.</Notice>}
      {children}
    </div>
  );
}

export const Notice = ({ kind = 'error', children }) => (children ? <div className={`pos-notice ${kind}`} role={kind === 'error' ? 'alert' : 'status'}>{children}</div> : null);
