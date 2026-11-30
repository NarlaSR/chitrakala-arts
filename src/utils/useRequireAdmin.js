import { useEffect } from 'react';
import { useNavigate } from 'react-router-dom';
import { useAuth } from '../context/AuthContext';

/**
 * Sends a visitor who is not signed in as an administrator back to the admin login page.
 * Every admin screen must call this (the API refuses unauthenticated requests anyway, but the screen itself
 * must not be shown, and must not sit there showing errors).
 */
export const useRequireAdmin = () => {
  const { isAdmin, loading } = useAuth();
  const navigate = useNavigate();
  useEffect(() => {
    if (!loading && !isAdmin()) navigate('/ckk-secure-admin', { replace: true });
  }, [loading, isAdmin, navigate]);
};

export default useRequireAdmin;
