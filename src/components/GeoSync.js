import React, { useEffect } from 'react';
import { useLocation } from 'react-router-dom';
import { useCurrency } from '../context/CurrencyContext';
import { describePricingCountry } from '../utils/geoOverride';

// Keeps the customer's pricing country in step with the address (local testing only): opening or navigating to
// a URL with ?geo=GB switches the whole site to that country immediately, not only on a full page load.
// Renders nothing, except a small test-mode pill while an override is active, so it is always obvious which
// pricing country a screenshot was taken for. Both behaviours are inert in a production build.
export const GeoSync = () => {
  const { search } = useLocation();
  const { applyGeoSearch, geoOverride, countryCode } = useCurrency();

  useEffect(() => { applyGeoSearch(search); }, [search, applyGeoSearch]);

  if (!geoOverride) return null;
  return (
    <div className="geo-test-pill" data-testid="geo-test-pill" role="status">
      Test mode · pricing country <strong>{countryCode}</strong> ({describePricingCountry(countryCode)}) · add <code>?geo=auto</code> to clear
    </div>
  );
};

export default GeoSync;
