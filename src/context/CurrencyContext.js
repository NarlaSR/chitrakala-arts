import React, { createContext, useContext, useState, useCallback } from 'react';
import { resolveGeoOverride, currencyForCountry } from '../utils/geoOverride';

const CurrencyContext = createContext();

// ARCH-POS-14 (D-11): the pricing country is the one the visitor chooses. Nothing is detected from their address, and no
// country is assumed: until one is chosen, no price is shown and no request can be sent.
export const PRICING_COUNTRY_KEY = 'pricingCountry';
const remembered = () => {
  try {
    const code = window.localStorage.getItem(PRICING_COUNTRY_KEY);
    return /^[A-Z]{2}$/.test(code || '') ? code : null;
  } catch { return null; }
};

export const CurrencyProvider = ({ children }) => {
  // Local-testing override (development builds only, see utils/geoOverride): resolved BEFORE the first render so a
  // page opened with ?geo=GB never flashes (or keeps) another country.
  const [override, setOverride] = useState(() =>
    resolveGeoOverride({ search: window.location.search, storage: window.sessionStorage }));
  const [chosen, setChosen] = useState(remembered);
  const countryCode = override.code || chosen;

  const setCountryCode = useCallback((code) => {
    setChosen(code);
    try {
      if (code) window.localStorage.setItem(PRICING_COUNTRY_KEY, code);
      else window.localStorage.removeItem(PRICING_COUNTRY_KEY);
    } catch { /* storage unavailable: the choice lasts while the page is open */ }
  }, []);

  // Called when the address changes inside the app (see GeoSync): a new ?geo= takes effect immediately, and
  // ?geo=auto returns to the visitor's own choice.
  const applyGeoSearch = useCallback((search) => {
    const next = resolveGeoOverride({ search, storage: window.sessionStorage });
    if (next.changed) setOverride(next);
  }, []);

  const value = {
    countryCode,
    currency: countryCode ? currencyForCountry(countryCode) : null,
    geoOverride: override.code, // null unless a local-testing override is active
    applyGeoSearch,
    setCountryCode,
  };

  return (
    <CurrencyContext.Provider value={value}>
      {children}
    </CurrencyContext.Provider>
  );
};

export const useCurrency = () => {
  const context = useContext(CurrencyContext);
  if (!context) {
    throw new Error('useCurrency must be used within a CurrencyProvider');
  }
  return context;
};
