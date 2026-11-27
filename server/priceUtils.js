/**
 * Pricing Utilities
 * Functions for currency conversion, psychological rounding, and price calculations
 */

/**
 * Apply psychological rounding to USD prices
 * Rounds to nearest 9, 49, or 99 ending
 * Examples:
 * - 132 → 149
 * - 181 → 199
 * - 725 → 749
 * - 1250 → 1299
 * 
 * @param {number} price - The price to round
 * @returns {number} - The psychologically rounded price
 */
function psychologicalRound(price) {
  // NOTE (Gate 3A, decision D2 pending): despite the name and the examples above, the persisted
  // behaviour is — and has always been — plain rounding to the nearest whole dollar. The admin
  // preview now mirrors this exact behaviour. Any change of rounding POLICY (e.g. 9/49/99 endings)
  // is a business decision and must not be made here silently.
  return Math.round(price);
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
 * Calculate USD price from INR price
 * Formula: USD = (INR / FX_RATE) * MULTIPLIER
 * Then apply psychological rounding
 * 
 * @param {number} priceInr - Price in INR
 * @param {number} fxRate - Exchange rate (INR to USD)
 * @param {number} multiplier - International multiplier
 * @returns {number} - Calculated USD price with psychological rounding
 */
function calculateUsdPrice(priceInr, fxRate, multiplier) {
  if (!priceInr || !fxRate || !multiplier) {
    return 0;
  }
  
  const rawUsd = (priceInr / fxRate) * multiplier;
  return psychologicalRound(rawUsd);
}

/**
 * Get price for a specific country
 * Returns price object with value, symbol, and currency code
 * 
 * @param {object} artwork - Artwork object with price_inr and price_usd
 * @param {string} countryCode - ISO country code (e.g., 'IN', 'US')
 * @param {number} markupMultiplier - Markup multiplier for non-IN/US countries (default: 1.15)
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
  
  if (countryCode === 'US') {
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
  isInrPriceUnchanged,
  calculateUsdPrice,
  getPriceForCountry,
  formatPrice
};
