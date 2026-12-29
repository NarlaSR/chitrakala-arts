// Local-testing overrides for the customer's pricing country and the synthetic browser state.
//
//   ?geo=GB            pretend to be a customer in that country (two letters) — kept for the browser session
//   ?geo=auto          clear the override and go back to the visitor's own choice
//   ?resetTestState=1  clear the synthetic browser state (request cart, last confirmation, remembered country,
//                      geo override, expired-session notice) and then continue normally
//
// These exist ONLY in development builds (NODE_ENV !== 'production'). A production build ignores them completely:
// a real customer must never be able to choose their own pricing country from the address bar, because the
// country decides the currency and the quoted price (approved decision D1 / D1-Q).

export const GEO_STORAGE_KEY = 'geoOverride';
export const RESET_PARAM = 'resetTestState';
// Everything that makes a test browser "dirty" (never touches the admin login in localStorage).
export const TEST_STATE_KEYS = ['orderRequestCart', 'orderRequestConfirmation', 'userCountry', 'pricingCountry', GEO_STORAGE_KEY, 'sessionExpired'];

export const isTestOverrideEnabled = () => process.env.NODE_ENV !== 'production';

/** 'IN' -> INR, every other country -> USD (the policy D1 currencies). */
export const currencyForCountry = (code) => (code === 'IN' ? 'INR' : 'USD');

/** Human description of what a country's customers see (used by the test-mode banner). */
export const describePricingCountry = (code) => {
  if (code === 'IN') return 'India: INR';
  if (code === 'US') return 'United States: USD';
  return 'International: USD + 15%';
};

/** Reads the `geo` query value: { kind: 'set', code } | { kind: 'clear' } | { kind: 'none' } (absent or invalid). */
export const parseGeoParam = (search) => {
  const raw = new URLSearchParams(search || '').get('geo');
  if (raw === null) return { kind: 'none' };
  const v = raw.trim();
  if (v === '' || v.toLowerCase() === 'auto') return { kind: 'clear' };
  if (/^[A-Za-z]{2}$/.test(v)) return { kind: 'set', code: v.toUpperCase() };
  return { kind: 'none' };
};

/**
 * Works out the active override from the URL and the session, and persists it.
 * @returns {{ code: string|null, source: 'url'|'session'|null, changed: boolean }}
 */
export const resolveGeoOverride = ({ search, storage, enabled = isTestOverrideEnabled() }) => {
  if (!enabled) return { code: null, source: null, changed: false };
  const stored = (() => { try { return storage.getItem(GEO_STORAGE_KEY); } catch { return null; } })();
  const param = parseGeoParam(search);
  if (param.kind === 'set') {
    try { storage.setItem(GEO_STORAGE_KEY, param.code); } catch { /* storage unavailable */ }
    return { code: param.code, source: 'url', changed: param.code !== stored };
  }
  if (param.kind === 'clear') {
    try { storage.removeItem(GEO_STORAGE_KEY); } catch { /* storage unavailable */ }
    return { code: null, source: null, changed: stored !== null };
  }
  return stored ? { code: stored, source: 'session', changed: false } : { code: null, source: null, changed: false };
};

export const shouldResetTestState = (search, enabled = isTestOverrideEnabled()) =>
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
