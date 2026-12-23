// ARCH-POS-14: two administration screens of last resort. Neither shows or fetches anything protected.
import React from 'react';
import { Link, Outlet } from 'react-router-dom';
import { useAuth } from '../context/AuthContext';
import '../styles/Pos.css';

/** Until the server has confirmed a saved sign-in, no administration screen is shown or asks for anything. */
export default function VerifiedAdmin() {
  const { checking, unverified, retrying, retry, logout } = useAuth();
  if (checking) return <div className="pos-page"><p role="status">Checking your sign-in…</p></div>;
  if (!unverified) return <Outlet />;
  return (
    <div className="pos-page">
      <h1>Cannot check your sign-in</h1>
      <p className="pos-notice warning" role="alert">No answer from the server. You are still signed in on this device, but nothing can be shown or recorded until the server answers. Check the connection.</p>
      <div className="pos-row">
        <button type="button" className="pos-button primary" disabled={retrying} onClick={retry}>{retrying ? 'Checking…' : 'Try again'}</button>
        <button type="button" className="pos-link" onClick={logout}>Sign out</button>
      </div>
    </div>
  );
}

/** An administration address that does not exist: said so, with a way back. */
export function AdminNotFound() {
  const { user } = useAuth();
  const [to, label] = !user ? ['/ckk-secure-admin', 'Sign in'] : user.role === 'admin' ? ['/ckk-secure-admin/dashboard', 'Back to the dashboard'] : ['/ckk-secure-admin/pos', 'Back to New sale'];
  return (
    <div className="pos-page">
      <h1>Page not found</h1>
      <p>There is no administration page at this address.</p>
      <Link className="pos-button primary" to={to}>{label}</Link>
    </div>
  );
}
