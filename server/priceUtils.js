const { paysUsPrice } = require('./quotePricing');

/**
 * Pricing Utilities
 * Functions for currency conversion, psychological rounding, and price calculations
 */

/**
 * LEGACY rounding: plain rounding to the nearest whole dollar. This is how every USD price stored or
 * derived before decision D2 (revised, 2026-11-28) was produced. It is kept ONLY for values that are
 * derived at read time and cannot be persisted without a schema change (size-variant USD prices and a
 * missing artwork USD), so the existing catalog is never repriced automatically.
 */
function psychologicalRound(price) {
  return Math.round(price);
}

/**
 * Tiered psychological USD price (approved decision D2, revised 2026-11-28).
 * Input: the calculated USD value `raw` = (INR / FX) x multiplier. Output: the selling price.
 *
 *   raw <  $100  -> next price ending in .99      (44.30 -> 44.99, 79.00 -> 79.99)
 *   $100 - $499  -> next whole dollar ending in 9 (100 -> 109, 140 -> 149, 395 -> 399)
 *   raw >= $500  -> next multiple of $50          (500 -> 500, 501 -> 550, 1210 -> 1250)
 *
 * Rules (all deterministic, cent-exact):
 *  - Always rounds UP: the result is never below the calculated USD value (so it never undercuts
 *    the computed price; the data model has no separate minimum selling price, see docs).
 *  - Monotonic: a larger input never gives a smaller price.
 *  - A tier whose candidate would reach the next tier's range hands over to that tier, so there are
 *    no decreases and no oddities at the boundaries: 99.99 -> 99.99, 100 -> 109, 499.01 -> 500.
 *  - $50 is the chosen premium increment (a convention for owner review).
 * Applied ONLY to newly created prices and explicitly edited INR prices (never to stored USD).
 */
function tieredUsdPrice(raw) {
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
}

/**
 * True when `incomingInr` equals the artwork's stored INR price and a USD price is already stored.
 * Used by the artwork update route so that re-saving an artwork without changing its INR price keeps
 * the stored USD / fx_rate_used / multiplier_used snapshot instead of repricing at current settings.
 */
function isInrPriceUnchanged(existingArtwork, incomingInr) {
  if (!existingArtwork || !Number.isFinite(incomingInr)) return false;
  const storedInr = existingArtwork.price_inr ?? existingArtwork.price;
  if (storedInr === null || storedInr === undefined || storedInr === '') return false;
  const storedUsd = existingArtwork.price_usd;
  if (storedUsd === null || storedUsd === undefined || Number(storedUsd) <= 0) return false;
  return Math.abs(Number(storedInr) - incomingInr) < 0.005;
}

/**
 * Calculated (unrounded) USD value: (INR / FX_RATE) x MULTIPLIER. Returns 0 for missing inputs.
 */
function rawUsdValue(priceInr, fxRate, multiplier) {
  if (!priceInr || !fxRate || !multiplier) return 0;
  return (priceInr / fxRate) * multiplier;
}

/**
 * AUTHORITATIVE USD selling price for a NEW or explicitly EDITED INR price (decision D2, tiered).
 * The admin preview in the frontend mirrors this function (parity-tested).
 *
 * @param {number} priceInr - Price in INR
 * @param {number} fxRate - Exchange rate (INR per USD)
 * @param {number} multiplier - International multiplier
 * @returns {number} - tiered USD price (0 when an input is missing)
 */
function calculateUsdPrice(priceInr, fxRate, multiplier) {
  return tieredUsdPrice(rawUsdValue(priceInr, fxRate, multiplier));
}

/**
 * LEGACY whole-dollar USD value, used only where a USD price is DERIVED at read time and cannot be
 * stored (size variants have no USD column; artworks with no stored USD). Keeps existing prices
 * stable until a stored size USD is approved (see docs: decision D2 limitation).
 */
function calculateLegacyUsdPrice(priceInr, fxRate, multiplier) {
  const raw = rawUsdValue(priceInr, fxRate, multiplier);
  return raw ? psychologicalRound(raw) : 0;
}

/**
 * Get price for a specific country
 * Returns price object with value, symbol, and currency code
 * 
 * @param {object} artwork - Artwork object with price_inr and price_usd
 * @param {string} countryCode - ISO country code (e.g., 'IN', 'US')
 * @param {number} markupMultiplier - Markup multiplier for countries other than India, the US and its territories (default: 1.15)
 * @returns {object} - { value, symbol, code }
 */
function getPriceForCountry(artwork, countryCode, markupMultiplier = 1.15) {
  if (countryCode === 'IN') {
    return {
      value: artwork.price_inr || artwork.price || 0,
      symbol: '₹',
      code: 'INR'
    };
  }
  
  if (paysUsPrice(countryCode)) {
    return {
      value: artwork.price_usd || 0,
      symbol: '$',
      code: 'USD'
    };
  }
  
  // For other countries, apply markup to USD price
  const baseUsd = artwork.price_usd || 0;
  const markedUpPrice = psychologicalRound(baseUsd * markupMultiplier);
  
  return {
    value: markedUpPrice,
    symbol: '$',
    code: 'USD'
  };
}

/**
 * Format price with currency symbol
 * 
 * @param {number} price - Price value
 * @param {string} symbol - Currency symbol
 * @returns {string} - Formatted price string
 */
function formatPrice(price, symbol) {
  if (!price) return `${symbol}0`;
  return `${symbol}${price.toLocaleString()}`;
}

module.exports = {
  psychologicalRound,
  tieredUsdPrice,
  rawUsdValue,
  isInrPriceUnchanged,
  calculateUsdPrice,
  calculateLegacyUsdPrice,
  getPriceForCountry,
  formatPrice
};
