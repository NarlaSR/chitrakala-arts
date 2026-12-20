// ARCH-POS-01 (POS-6): what the sales screens share.
import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Link, NavLink, useNavigate } from 'react-router-dom';
import { useAuth } from '../../context/AuthContext';
import '../../styles/Pos.css';

export const POS = '/ckk-secure-admin/pos';
export const CART_KEY = 'posCart';

export const toCents = (value) => Math.round(Number(value || 0) * 100);
export const money = (value) => `$${Number(value || 0).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
export const centsToText = (cents) => (cents / 100).toFixed(2);
export const methodName = { CASH: 'Cash', ZELLE: 'Zelle', CHASE: 'Chase' };
// How Chase takes a card. Each has its own processing fee rate.
export const chaseChannelName = { TAP_TO_PAY: 'Tap to Pay', CARD_READER: 'Card reader', PAYMENT_LINK: 'Payment link', MANUAL_ENTRY: 'Manual entry' };
export const methodLabel = (entry) => [methodName[entry.method], chaseChannelName[entry.chase_channel]].filter(Boolean).join(' · ');
export const statusName = { DRAFT: 'Draft', OPEN: 'Held', COMPLETED: 'Completed', CANCELLED: 'Cancelled', REFUNDED: 'Refunded' };
export const nextStepName = {
  OWNER_DUPLICATE_APPROVAL: 'Waiting for the owner: possible duplicate payment',
  OWNER_TAX_DECISION: 'Waiting for the owner: the tax rate changed',
  HOLD_OR_CANCEL: 'Not reserved yet: open it to hold the pieces, or cancel',
  COLLECT_PAYMENT: 'Collect the rest',
  VERIFY_PAYMENT: 'Verify the payment',
  COMPLETE: 'Complete the sale',
  RETURN_MONEY: 'Money to return (owner)',
  CANCEL_KEPT_DEPOSIT: 'Deposit kept: cancel the sale',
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
  if (!error.response || (error.response.status >= 500 && !(error.response.data && error.response.data.code))) return { code: 'NO_ANSWER', message: 'No answer from the server, so this may or may not have been saved. Check the connection, then check what is recorded before trying again.' };
  const data = error.response.data || {};
  return { ...data, code: data.code, message: data.error || 'The request failed. Nothing was changed.' };
};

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
    if (!loading && !allowed) navigate(user?.role === 'staff' ? POS : '/ckk-secure-admin', { replace: true });
  }, [loading, allowed, user, navigate]);
  return { ready: !loading && allowed, owner, user };
}

export function PosShell({ title, children }) {
  const { user, logout } = useAuth();
  const navigate = useNavigate();
  const owner = user?.role === 'admin';
  const signOut = () => {
    try { window.sessionStorage.removeItem(CART_KEY); } catch { /* storage unavailable */ }
    logout();
    navigate('/ckk-secure-admin');
  };
  return (
    <div className="pos-page">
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
      {children}
    </div>
  );
}

export const Notice = ({ kind = 'error', children }) => (children ? <div className={`pos-notice ${kind}`} role={kind === 'error' ? 'alert' : 'status'}>{children}</div> : null);
