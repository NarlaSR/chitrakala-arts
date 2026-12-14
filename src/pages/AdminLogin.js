import React, { useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { useAuth } from '../context/AuthContext';
import { peekSessionExpired, consumeSessionExpired, SESSION_EXPIRED_MESSAGE } from '../utils/sessionExpiry';
import '../styles/AdminLogin.css';

const NO_ADMIN_ACCESS = 'This account does not have access to administration.';
const SALES = '/ckk-secure-admin/pos';

const AdminLogin = () => {
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  // Shown once when an expired/invalid session sent the admin back here (see utils/sessionExpiry).
  // The flag is only peeked at here: the login page can mount more than once while the expired session is
  // being cleared (client redirect, then a full reload), so it is cleared when the admin signs in again.
  const [error, setError] = useState(() => (peekSessionExpired() ? SESSION_EXPIRED_MESSAGE : ''));
  const [loading, setLoading] = useState(false);
  const { login, logout, user } = useAuth();
  const navigate = useNavigate();

  // A seller who is signed in and lands here (an owner-only screen sends them) goes back to selling.
  useEffect(() => {
    if (user?.role === 'staff') navigate(SALES, { replace: true });
  }, [user, navigate]);

  const handleSubmit = async (e) => {
    e.preventDefault();
    setError('');
    setLoading(true);

    const result = await login(username, password);
    
    if (result.success && result.user?.role === 'admin') {
      consumeSessionExpired();
      navigate('/ckk-secure-admin/dashboard');
    } else if (result.success && result.user?.role === 'staff') {
      // Sales staff sell; administration is the owner's.
      consumeSessionExpired();
      navigate(SALES);
    } else if (result.success) {
      logout();
      setError(NO_ADMIN_ACCESS);
    } else {
      setError(result.error);
    }
    
    setLoading(false);
  };

  return (
    <div className="admin-login-page">
      <div className="login-container">
        <div className="login-card">
          <h1>Admin Login</h1>
          <p className="login-subtitle">Sign in to manage your art portfolio or take sales</p>
          
          {error && <div className="error-message">{error}</div>}
          
          <form onSubmit={handleSubmit} className="login-form">
            <div className="form-group">
              <label htmlFor="username">Username</label>
              <input
                type="text"
                id="username"
                value={username}
                onChange={(e) => setUsername(e.target.value)}
                required
                autoComplete="username"
              />
            </div>

            <div className="form-group">
              <label htmlFor="password">Password</label>
              <input
                type="password"
                id="password"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                required
                autoComplete="current-password"
              />
            </div>

            <button type="submit" className="login-btn" disabled={loading}>
              {loading ? 'Signing in...' : 'Sign In'}
            </button>
                    </form>
        </div>
      </div>
    </div>
  );
};

export default AdminLogin;
