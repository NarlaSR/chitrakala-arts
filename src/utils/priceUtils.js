/**
 * Frontend price utility functions for displaying currency prices
 * Matches backend pricing logic for consistency
 */

/**
 * Format price with appropriate currency symbol
 * @param {number} price - The price amount
 * @param {string} currency - 'INR' or 'USD'
 * @returns {string} Formatted price string
 */
export const formatPrice = (price, currency = 'INR') => {
  if (!price || isNaN(price)) return currency === 'INR' ? '₹0' : '$0';
  
  const amount = Number(price).toFixed(2);
  
  if (currency === 'INR') {
    return `₹${Number(amount).toLocaleString('en-IN')}`;
  } else {
    return `$${amount}`;
  }
};

/**
 * Get the appropriate price and currency for a given country code
 * @param {object} artwork - Artwork object with price_inr and price_usd
 * @param {string} countryCode - Two-letter country code (e.g., 'IN', 'US')
 * @returns {object} { price, currency } object
 */
export const getPriceForCountry = (artwork, countryCode) => {
  if (!artwork) {
    return { price: 0, currency: 'INR' };
  }
  
  // Prioritize price_inr and price_usd from database (post-migration)
  const priceInr = artwork.price_inr || artwork.price;
  const priceUsd = artwork.price_usd;
  
  // India: Show INR
  if (countryCode === 'IN') {
    return {
      price: priceInr,
      currency: 'INR'
    };
  }
  
  // USA: Show USD
  if (countryCode === 'US') {
    return {
      price: priceUsd || priceInr, // Fallback shouldn't be needed now, but keep it safe
      currency: 'USD'
    };
  }
  
  // Other countries: Show USD with 15% markup
  if (priceUsd) {
    return {
      price: priceUsd * INTERNATIONAL_MARKUP,
      currency: 'USD'
    };
  }
  
  // Fallback to INR if no USD price available
  return {
    price: priceInr,
    currency: 'INR'
  };
};

/**
 * Get formatted price display for a country
 * @param {object} artwork - Artwork object
 * @param {string} countryCode - Two-letter country code
 * @returns {string} Formatted price string
 */
export const getFormattedPriceForCountry = (artwork, countryCode) => {
  const { price, currency } = getPriceForCountry(artwork, countryCode);
  return formatPrice(price, currency);
};

/**
 * Get the minimum starting price for a multi-size artwork based on country.
 * Returns null if artwork has 0 or 1 sizes (use regular price instead).
 * @param {object} artwork - Artwork object with sizes array
 * @param {string} countryCode - Two-letter country code
 * @returns {{ price: number, currency: string } | null}
 */
export const getStartingPriceForCountry = (artwork, countryCode) => {
  const sizes = artwork.sizes;
  if (!sizes || !Array.isArray(sizes) || sizes.length <= 1) return null;

  if (countryCode === 'IN') {
    const prices = sizes.map(s => Number(s.price)).filter(p => !isNaN(p) && p > 0);
    if (!prices.length) return null;
    return { price: Math.min(...prices), currency: 'INR' };
  }

  // USD (US) or other countries (15% markup)
  const usdPrices = sizes.map(s => Number(s.price_usd)).filter(p => !isNaN(p) && p > 0);
  if (usdPrices.length) {
    const minUsd = Math.min(...usdPrices);
    return { price: countryCode === 'US' ? minUsd : minUsd * INTERNATIONAL_MARKUP, currency: 'USD' };
  }

  // Fallback to INR
  const prices = sizes.map(s => Number(s.price)).filter(p => !isNaN(p) && p > 0);
  return prices.length ? { price: Math.min(...prices), currency: 'INR' } : null;
};

/**
 * Get price range for artworks with multiple sizes
 * @param {array} sizes - Array of size/price objects
 * @param {string} currency - 'INR' or 'USD'
 * @returns {string} Formatted price range string
 */
export const getPriceRange = (sizes, currency = 'INR') => {
  if (!sizes || !Array.isArray(sizes) || sizes.length === 0) {
    return formatPrice(0, currency);
  }
  
  if (sizes.length === 1) {
    return formatPrice(sizes[0].price, currency);
  }
  
  const prices = sizes.map(s => Number(s.price)).filter(p => !isNaN(p));
  const minPrice = Math.min(...prices);
  const maxPrice = Math.max(...prices);
  
  if (minPrice === maxPrice) {
    return formatPrice(minPrice, currency);
  }
  
  return `${formatPrice(minPrice, currency)} - ${formatPrice(maxPrice, currency)}`;
};

// ─── Gate 3A remediation helpers ─────────────────────────────────────────────

/** International (non-IN, non-US) display markup applied to USD prices. Existing policy; unchanged. */
export const INTERNATIONAL_MARKUP = 1.15;

/**
 * Price label for ONE priced line (a size variant, or an artwork without sizes) for a given country.
 * Single source of truth shared by the artwork page (size list and size selector), the request cart
 * modal and the request confirmation page, so a customer sees the same amount and currency everywhere.
 *
 *   IN        -> INR price
 *   US        -> USD price
 *   otherwise -> USD price x INTERNATIONAL_MARKUP
 * A sized line never falls back to the other currency (a missing price reads "Price on request").
 * An unsized line keeps the long-standing behaviour of getPriceForCountry (including its fallbacks).
 *
 * Display only: it never changes any stored/snapshotted price.
 *
 * @param {{inr: number|string|null, usd: number|string|null, sized: boolean}} line
 * @param {string} countryCode
 * @returns {string}
 */
export const getLinePriceLabel = ({ inr, usd, sized }, countryCode) => {
  const toNum = (v) => (v === null || v === undefined || v === '' ? null : Number(v));
  const inrN = toNum(inr);
  const usdN = toNum(usd);
  if (sized) {
    if (countryCode === 'IN') return inrN != null ? formatPrice(inrN, 'INR') : 'Price on request';
    if (usdN == null) return 'Price on request';
    return formatPrice(countryCode === 'US' ? usdN : usdN * INTERNATIONAL_MARKUP, 'USD');
  }
  const { price, currency } = getPriceForCountry({ price_inr: inrN, price_usd: usdN }, countryCode);
  return price != null && price !== 0 ? formatPrice(price, currency) : 'Price on request';
};

/** Label for an item in the request cart (display copy of the public price). */
export const getCartItemPriceLabel = (item, countryCode) =>
  getLinePriceLabel(
    { inr: item.price_inr, usd: item.price_usd, sized: item.artwork_size_id != null },
    countryCode
  );

/** Label for a confirmation line, from the order's stored price snapshot (never recalculated). */
export const getSnapshotPriceLabel = (item, countryCode) =>
  getLinePriceLabel(
    { inr: item.snapshot_price_inr, usd: item.snapshot_price_usd, sized: item.artwork_size_id != null },
    countryCode
  );

// ─── Admin USD preview (must equal what the server persists) ─────────────────

/**
 * Tiered psychological USD price — a line-for-line mirror of server/priceUtils.js tieredUsdPrice
 * (approved decision D2, revised 2026-11-28; a jest parity test compares the two over every cent).
 *   raw < $100 -> next .99 | $100-$499 -> next whole dollar ending in 9 | >= $500 -> next multiple of $50
 * Always rounds up (never below the calculated value) and is monotonic.
 */
export const tieredUsdPrice = (raw) => {
  if (!Number.isFinite(raw) || raw <= 0) return 0;
  const cents = Math.round(raw * 100);
  if (cents < 10000) {
    const k = Math.max(0, Math.ceil((cents - 99) / 100));
    const candidate = k * 100 + 99;
    if (candidate < 10000) return candidate / 100;
  }
  const dollars = Math.ceil(cents / 100);
  if (cents < 50000) {
    const nine = dollars + ((9 - (dollars % 10)) + 10) % 10;
    if (nine < 500) return nine;
  }
  return Math.ceil(dollars / 50) * 50;
};

/** USD selling price for a new or explicitly edited INR price — equals server calculateUsdPrice. */
export const calculateUsdPrice = (inrPrice, fxRate, multiplier) => {
  if (!inrPrice || !fxRate || !multiplier) return 0;
  return tieredUsdPrice((Number(inrPrice) / Number(fxRate)) * Number(multiplier));
};

/** Mirror of the server rule: re-saving an artwork with an unchanged INR price keeps its stored USD. */
export const isInrPriceUnchanged = (existingArtwork, incomingInr) => {
  if (!existingArtwork || !Number.isFinite(Number(incomingInr)) || incomingInr === '' || incomingInr === null) return false;
  const storedInr = existingArtwork.price_inr ?? existingArtwork.price;
  if (storedInr === null || storedInr === undefined || storedInr === '') return false;
  const storedUsd = existingArtwork.price_usd;
  if (storedUsd === null || storedUsd === undefined || Number(storedUsd) <= 0) return false;
  return Math.abs(Number(storedInr) - Number(incomingInr)) < 0.005;
};

/**
 * What the admin form should show for the artwork's USD price if saved now.
 * @returns {{usd: number, source: 'stored'|'calculated'|'none'}}
 */
export const previewUsdForSave = ({ existingArtwork, priceInr, fxRate, multiplier }) => {
  if (priceInr === '' || priceInr === null || priceInr === undefined || !Number(priceInr)) {
    return { usd: 0, source: 'none' };
  }
  if (isInrPriceUnchanged(existingArtwork, priceInr)) {
    return { usd: Number(existingArtwork.price_usd), source: 'stored' };
  }
  return { usd: calculateUsdPrice(priceInr, fxRate, multiplier), source: 'calculated' };
};
