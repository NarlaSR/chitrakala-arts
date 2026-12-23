// ARCH-POS-01: administration is the owner's. An account's role can change while a screen is open (the app takes the
// current one from the server), so it is checked on every render, for every administration screen. The server is the
// control; this keeps a screen from staying in front of someone it no longer belongs to.
import React from 'react';
import { Navigate, Outlet } from 'react-router-dom';
import { useAuth } from '../context/AuthContext';

export default function OwnerScreens() {
  const { user, loading } = useAuth();
  if (!loading && user && user.role !== 'admin') {
    return <Navigate to={user.role === 'staff' ? '/ckk-secure-admin/pos' : '/ckk-secure-admin'} replace state={{ ownerOnly: true }} />;
  }
  return <Outlet />;
}
