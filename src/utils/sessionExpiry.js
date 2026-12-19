// Expired / invalid admin session handling (Gate 3A, W11.4 observation: the error was unclear).
// The server answers 401 "Access token required" or 403 "Invalid or expired token" for admin routes.

export const SESSION_EXPIRED_KEY = 'sessionExpired';
export const SESSION_EXPIRED_MESSAGE = 'Your admin session has expired or is no longer valid. Please sign in again.';

/**
 * True for an auth rejection of an authenticated request (never for a failed login attempt). That includes a sign-in the
 * account no longer backs: deactivated, or signed in as the owner and no longer the owner (`user` is the stored sign-in).
 */
export const isSessionExpiredError = (error, user) => {
  const res = error && error.response;
  if (!res || (res.status !== 401 && res.status !== 403)) return false;
  const url = String((error.config && error.config.url) || '');
  if (url.includes('/auth/login')) return false;
  const code = res.data && res.data.code;
  if (code === 'ACCOUNT_INACTIVE' || (code === 'OWNER_ONLY' && user && user.role === 'admin')) return true;
  const message = String((res.data && res.data.error) || '');
  return /token/i.test(message);
};

export const markSessionExpired = (storage = window.sessionStorage) => {
  try { storage.setItem(SESSION_EXPIRED_KEY, '1'); } catch { /* storage unavailable */ }
};

/** Reads the flag without clearing it (safe to call from a render/initializer, which React may run twice). */
export const peekSessionExpired = (storage = window.sessionStorage) => {
  try { return storage.getItem(SESSION_EXPIRED_KEY) === '1'; } catch { return false; }
};

/** Reads and clears the flag so the login page shows the notice exactly once. */
export const consumeSessionExpired = (storage = window.sessionStorage) => {
  try {
    const flagged = storage.getItem(SESSION_EXPIRED_KEY) === '1';
    storage.removeItem(SESSION_EXPIRED_KEY);
    return flagged;
  } catch {
    return false;
  }
};
