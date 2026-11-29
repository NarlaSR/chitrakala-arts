import React, { createContext, useContext, useState, useEffect, useCallback } from 'react';
import { resolveGeoOverride, currencyForCountry } from '../utils/geoOverride';

const CurrencyContext = createContext();

export const CurrencyProvider = ({ children }) => {
  // Local-testing override (development builds only, see utils/geoOverride): resolved BEFORE the first render so a
  // page opened with ?geo=GB never flashes (or keeps) the default country.
  const [override, setOverride] = useState(() =>
    resolveGeoOverride({ search: window.location.search, storage: window.sessionStorage }));
  const [countryCode, setCountryCode] = useState(override.code || 'US'); // Default to US
  const [currency, setCurrency] = useState(currencyForCountry(override.code || 'US'));
  const [loading, setLoading] = useState(!override.code);

  const detectCountry = useCallback(async () => {
    try {
      // Check cache for instant UI update, but always verify with backend
      const cachedCountry = sessionStorage.getItem('userCountry');
      if (cachedCountry) {
        setCountryCode(cachedCountry);
        setCurrency(currencyForCountry(cachedCountry));
        setLoading(false);
        // Don't return - continue to verify with backend
      }

      // Always call backend API to detect country (verify cache or get fresh)
      const response = await fetch(`${process.env.REACT_APP_API_URL || 'http://localhost:5000'}/api/user/location`);
      if (response.ok) {
        const data = await response.json();
        const detectedCountry = data.country_code || 'US';
        // Only update if not fallback
        if (data.source === 'fallback') {
          console.warn('[Currency] Location API returned fallback. Not updating country/currency.');
          return;
        }
        // Only update if different from cached value
        if (detectedCountry !== cachedCountry) {
          console.log(`[Country Detection] Updating from ${cachedCountry} to ${detectedCountry}`);
          setCountryCode(detectedCountry);
          setCurrency(currencyForCountry(detectedCountry));
          sessionStorage.setItem('userCountry', detectedCountry);
        } else if (!cachedCountry) {
          // First time detection
          setCountryCode(detectedCountry);
          setCurrency(currencyForCountry(detectedCountry));
          sessionStorage.setItem('userCountry', detectedCountry);
        }
      } else {
        // Fallback to US if detection fails and no cache
        if (!cachedCountry) {
          setCountryCode('US');
          setCurrency('USD');
        }
      }
    } catch (error) {
      console.error('Error detecting country:', error);
      // Fallback to US if detection fails and no cache
      const cachedCountry = sessionStorage.getItem('userCountry');
      if (!cachedCountry) {
        setCountryCode('US');
        setCurrency('USD');
      }
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (!override.code) detectCountry();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Called when the address changes inside the app (see GeoSync): a new ?geo= takes effect immediately, and
  // ?geo=auto returns to automatic detection.
  const applyGeoSearch = useCallback((search) => {
    const next = resolveGeoOverride({ search, storage: window.sessionStorage });
    if (!next.changed) return;
    setOverride(next);
    if (next.code) {
      setCountryCode(next.code);
      setCurrency(currencyForCountry(next.code));
      setLoading(false);
    } else {
      detectCountry();
    }
  }, [detectCountry]);

  const value = {
    countryCode,
    currency,
    loading,
    geoOverride: override.code, // null unless a local-testing override is active
    applyGeoSearch,
    setCountryCode: (code) => {
      setCountryCode(code);
      setCurrency(currencyForCountry(code));
      sessionStorage.setItem('userCountry', code);
    }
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
