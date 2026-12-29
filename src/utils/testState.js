// Local testing only: ?resetTestState=1 clears the synthetic browser state (request list, last confirmation) and then
// continues normally. It exists only in development builds. Nothing here affects prices: the access location is simulated
// on the development server (src/setupProxy.js), never by the address bar.
export const RESET_PARAM = 'resetTestState';
// Everything that makes a test browser "dirty" (never touches the admin login in localStorage).
export const TEST_STATE_KEYS = ['orderRequestCart', 'orderRequestConfirmation', 'sessionExpired'];

export const shouldResetTestState = (search, enabled = process.env.NODE_ENV !== 'production') =>
  enabled && new URLSearchParams(search || '').has(RESET_PARAM);

export const clearTestState = (storage) => {
  for (const key of TEST_STATE_KEYS) { try { storage.removeItem(key); } catch { /* storage unavailable */ } }
};

/** The address without the one-shot reset parameter. */
export const withoutResetParam = (search) => {
  const p = new URLSearchParams(search || ''); p.delete(RESET_PARAM);
  const s = p.toString();
  return s ? `?${s}` : '';
};
