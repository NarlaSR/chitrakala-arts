import React, { createContext, useState, useContext, useEffect, useRef } from 'react';
import { authAPI } from '../services/api';

const AuthContext = createContext(null);

export const AuthProvider = ({ children }) => {
  const [user, setUser] = useState(null);
  const [loading, setLoading] = useState(true);
  // A saved sign-in the server could not be asked about: kept, but no administration screen is shown until it answers.
  const [unverified, setUnverified] = useState(false);
  const [retrying, setRetrying] = useState(false);
  // True from the first render while a saved sign-in is still being asked about: nothing protected is drawn meanwhile.
  const [checking, setChecking] = useState(() => !!(localStorage.getItem('authToken') && localStorage.getItem('user')));
  const asking = useRef(false);

  // Asks the server whether the saved sign-in still stands, and takes the account's role as it is now.
  const verify = (token) => {
    asking.current = true;
    return Promise.resolve(authAPI.verify()).then((data) => {
      if (data && data.user && localStorage.getItem('authToken') === token) {
        localStorage.setItem('user', JSON.stringify(data.user));
        setUser(data.user);
      }
      setUnverified(false);
    }).catch((error) => {
      const status = error?.response?.status;
      // Refused is not the same as unreachable: only a refusal ends the sign-in.
      if (status === 401 || status === 403) logout();
      else if (localStorage.getItem('authToken') === token) setUnverified(true);
    }).finally(() => { asking.current = false; });
  };

  const retry = () => {
    const token = localStorage.getItem('authToken');
    if (!token) { logout(); return; }
    if (asking.current) return;
    setRetrying(true);
    verify(token).finally(() => setRetrying(false));
  };

  useEffect(() => {
    // Check if user is logged in on mount
    const token = localStorage.getItem('authToken');
    const savedUser = localStorage.getItem('user');
    
    if (token && savedUser) {
      setUser(JSON.parse(savedUser));
      verify(token).finally(() => setChecking(false));
    }
    setLoading(false);
    // Asked once, when the app opens.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const login = async (username, password) => {
    try {
      const data = await authAPI.login(username, password);
      localStorage.setItem('authToken', data.token);
      localStorage.setItem('user', JSON.stringify(data.user));
      setUser(data.user);
      setUnverified(false);
      return { success: true, user: data.user };
    } catch (error) {
      return {
        success: false,
        error: error.response?.data?.error || 'Login failed'
      };
    }
  };

  const logout = () => {
    authAPI.logout();
    setUser(null);
    setUnverified(false);
  };

  const isAuthenticated = () => {
    return !!user;
  };

  const isAdmin = () => {
    return user?.role === 'admin';
  };

  return (
    <AuthContext.Provider value={{ user, login, logout, isAuthenticated, isAdmin, loading, checking, unverified, retrying, retry }}>
      {children}
    </AuthContext.Provider>
  );
};

export const useAuth = () => {
  const context = useContext(AuthContext);
  if (!context) {
    throw new Error('useAuth must be used within an AuthProvider');
  }
  return context;
};
