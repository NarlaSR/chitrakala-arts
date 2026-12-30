import { withholdAmounts } from './typedAmounts';

/**
 * Frontend price utility functions for displaying currency prices
 * Matches backend pricing logic for consistency
 */

/** Country codes given the United States price (the US and its territories). Same list as server/quotePricing.js. */
export const US_PRICED_COUNTRIES = ['US', 'PR', 'GU', 'VI', 'AS', 'MP', 'UM'];
const paysUsPrice = (countryCode) => US_PRICED_COUNTRIES.includes(countryCode);

/** International display markup (every country except India, the US and its territories), in percent over 100 (115 = +15%). Existing policy D1. */
export const INTERNATIONAL_MARKUP_PERCENT = 115;

/**
 * Base USD -> the international customer's USD price: +15%, rounded to the nearest cent EXACTLY ONCE, in whole
 * cents (no floating-point drift, no further psychological rounding). Identical to server/quotePricing.js
 * internationalUsd (parity-tested), so what the customer sees is what the server quotes.
 */
export const internationalUsd = (usd) =>
  Math.round((Math.round(Number(usd) * 100) * INTERNATIONAL_MARKUP_PERCENT) / 100) / 100;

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
  // No country chosen yet (D-11): no market is assumed. India is inquiry-only (2026-12-27): no public amount, and never a
  // rupee amount. In both cases there is no price to show.
  if (!countryCode || countryCode === 'IN') return { price: null, currency: null };

  // United States and its territories USD, every other country USD + 15% (rounded to the cent once).
  // A price that does not exist is "Price on request" (null) — never another currency.
  const priceUsd = artwork.price_usd;
  const hasUsd = priceUsd !== null && priceUsd !== undefined && Number(priceUsd) > 0;

  if (paysUsPrice(countryCode)) return { price: hasUsd ? Number(priceUsd) : null, currency: 'USD' };
  return { price: hasUsd ? internationalUsd(priceUsd) : null, currency: 'USD' };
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
  if (!countryCode || countryCode === 'IN' || !sizes || !Array.isArray(sizes) || sizes.length <= 1) return null;

  // USD (US) or other countries (+15%, rounded to the cent once) — no INR fallback for a USD customer
  const usdPrices = sizes.map(s => Number(s.price_usd)).filter(p => !isNaN(p) && p > 0);
  if (!usdPrices.length) return null;
  const minUsd = Math.min(...usdPrices);
  return { price: paysUsPrice(countryCode) ? minUsd : internationalUsd(minUsd), currency: 'USD' };
};

/**
 * The price a listing card shows (decision D-7): an artwork with sizes is priced by its sizes, exactly as on the
 * artwork page, in the request list and in the saved quote; the artwork's own price applies only when it has no sizes.
 * Display only: no stored price is changed.
 * @returns {{ amount: number, currency: 'INR'|'USD', from: boolean } | null} null = "Price on request";
 *          `from` is true when there are several sizes and the amount is the lowest.
 */
export const getListingPrice = (artwork, countryCode) => {
  const sizes = Array.isArray(artwork?.sizes) ? artwork.sizes : [];
  if (!sizes.length) {
    const { price, currency } = getPriceForCountry(artwork, countryCode);
    return Number(price) > 0 ? { amount: Number(price), currency, from: false } : null;
  }
  const priced = sizes.map((s) => getLinePrice({ inr: s.price, usd: s.price_usd }, countryCode)).filter(Boolean);
  if (!priced.length) return null;
  const lowest = priced.reduce((a, b) => (b.amount < a.amount ? b : a));
  return { ...lowest, from: sizes.length > 1 };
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

/** Same value as INTERNATIONAL_MARKUP_PERCENT / 100 (kept for readability; the arithmetic uses whole cents). */
export const INTERNATIONAL_MARKUP = INTERNATIONAL_MARKUP_PERCENT / 100;

const toNum = (v) => (v === null || v === undefined || v === '' ? null : Number(v));

/**
 * The customer's unit price for ONE priced line (a size variant, or an artwork without sizes), as a number
 * and a currency — the single source of truth (decisions D1 / D1-Q) for the artwork page, size selector, request
 * modal, request total and confirmation, and it is exactly what the server quotes.
 *
 *   IN -> INR | US and its territories -> USD | otherwise -> USD + 15% rounded to the cent once. A missing price is null.
 *
 * @returns {{ amount: number, currency: 'INR'|'USD' } | null}
 */
export const getLinePrice = ({ inr, usd }, countryCode) => {
  const { price, currency } = getPriceForCountry({ price_inr: toNum(inr), price_usd: toNum(usd) }, countryCode);
  if (price === null || price === undefined || !(Number(price) > 0)) return null;
  return { amount: Number(price), currency };
};

/**
 * Price label for one line, e.g. "$96.60" or "₹4,000"; "Price on request" when there is no price.
 * (The `sized` flag is accepted for backwards compatibility; the rule is the same for every line.)
 * Display only: it never changes any stored/snapshotted price.
 */
export const CONTACT_FOR_PRICING_LABEL = 'Contact us for pricing';
export const CHECKING_PRICE_LABEL = 'Checking price…';

/**
 * The words that replace an amount, or null when the record's amounts can be shown to this visitor.
 * The server decides what it sends (server/publicPricing.js); this only words it, and shows an amount only when the record
 * was answered for the location the visitor has now.
 * @param {{ status: string, showsAmounts: boolean, countryCode: string|null }} access from useCurrency()
 */
export const priceNotice = (access, record) => {
  if (access.status !== 'ready') return CHECKING_PRICE_LABEL;
  if (!access.showsAmounts) return CONTACT_FOR_PRICING_LABEL;
  if (record?.public_pricing === 'shown' && record.pricing_for === access.countryCode) return null;
  return record?.public_pricing === 'inquiry' ? CONTACT_FOR_PRICING_LABEL : CHECKING_PRICE_LABEL;
};

// Text that was loaded or saved before the location changed gets the same treatment the server gives what it sends now.
export const maskAmounts = (text) => (typeof text === 'string' ? withholdAmounts(text, true) : text);

/** A record's text as it may be read now: as sent when the record is current for a priced location, otherwise masked. */
export const readableText = (access, record, text) =>
  (access.status === 'ready' && access.showsAmounts && record?.pricing_for === access.countryCode ? text : maskAmounts(text));

export const getLinePriceLabel = (line, countryCode) => {
  if (!countryCode || countryCode === 'IN') return CONTACT_FOR_PRICING_LABEL;
  const p = getLinePrice(line, countryCode);
  return p ? formatPrice(p.amount, p.currency) : 'Price on request';
};

/**
 * Request total for the cart: sum of unit price x quantity in whole cents; null unless every line has a price in
 * the same currency (a partly unpriced request has no total).
 * @returns {{ amount: number, currency: string } | null}
 */
export const getCartTotal = (items, countryCode) => {
  if (!Array.isArray(items) || items.length === 0) return null;
  let cents = 0; let currency = null;
  for (const item of items) {
    const p = getLinePrice({ inr: item.price_inr, usd: item.price_usd }, countryCode);
    if (!p || (currency && p.currency !== currency)) return null;
    currency = p.currency;
    cents += Math.round(p.amount * 100) * (Number(item.quantity) || 1);
  }
  return { amount: cents / 100, currency };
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

// ─── D1-Q: the exact quote stored with an order request ──────────────────────

/** The quote the server stored for a confirmation line, or null for a historical line without one. */
export const getStoredQuote = (item) => {
  if (!item || item.quoted_unit_price === null || item.quoted_unit_price === undefined) return null;
  return {
    currency: item.quoted_currency,
    unitPrice: Number(item.quoted_unit_price),
    lineTotal: Number(item.quoted_line_total),
    quantity: Number(item.quantity) || 1,
    countryCode: item.quote_country_code || null,
    basis: item.quote_basis || null,
  };
};

/** Label of a stored quote line: "$96.60", or "$96.60 × 2 = $193.20" when the quantity is more than one. */
export const getStoredQuoteLabel = (item) => {
  const q = getStoredQuote(item);
  if (!q) return null;
  const unit = formatPrice(q.unitPrice, q.currency);
  return q.quantity > 1 ? `${unit} × ${q.quantity} = ${formatPrice(q.lineTotal, q.currency)}` : unit;
};

/** The per-line payload the request modal sends so the server can compare the price shown with its own. */
export const getDisplayedPricePayload = (item, countryCode) => {
  const p = getLinePrice({ inr: item.price_inr, usd: item.price_usd }, countryCode);
  if (p) return { displayed_unit_price: p.amount, displayed_currency: p.currency };
  // With a priced country chosen and no price to show, say so: a price added since is then not quoted unseen.
  return countryCode && countryCode !== 'IN' ? { displayed_unit_price: null } : {};
};

/** A repricing larger than this (percent, up or down) is called out to the administrator. Same value as the server's bulk check. */
export const MATERIAL_REPRICE_PERCENT = 5;

/**
 * What a USD change means to the administrator (FIX-06): the published price before, the price after, the percentage,
 * and whether the change comes from a changed pricing setting rather than from the INR price alone.
 *  - previousUsd   what is published today (null when there is none)
 *  - changePercent signed, one decimal; null when there is nothing to compare
 *  - material      the change exceeds MATERIAL_REPRICE_PERCENT
 *  - settingsDriven the new price differs materially from what the SAME new INR price would have given with the
 *                  fx rate / multiplier the artwork was originally priced at (so part of the change is the settings)
 */
export const describeUsdChange = ({ previousUsd, newUsd, priceInr, snapshotFx, snapshotMultiplier }) => {
  const prev = previousUsd === null || previousUsd === undefined || Number(previousUsd) <= 0 ? null : Number(previousUsd);
  const next = Number(newUsd);
  if (prev === null || !Number.isFinite(next) || next <= 0) {
    return { previousUsd: prev, changePercent: null, material: false, settingsDriven: false };
  }
  const changePercent = Math.round(((next - prev) / prev) * 1000) / 10;
  const material = Math.abs(changePercent) > MATERIAL_REPRICE_PERCENT;
  let settingsDriven = false;
  if (material && Number(snapshotFx) > 0 && Number(snapshotMultiplier) > 0 && Number(priceInr) > 0) {
    const atOriginalSettings = calculateUsdPrice(priceInr, snapshotFx, snapshotMultiplier);
    settingsDriven = atOriginalSettings > 0 && Math.abs((next - atOriginalSettings) / atOriginalSettings) * 100 > MATERIAL_REPRICE_PERCENT;
  }
  return { previousUsd: prev, changePercent, material, settingsDriven };
};

export const formatUsdChange = (change) =>
  change && change.changePercent !== null ? `${change.changePercent > 0 ? '+' : ''}${change.changePercent}%` : '';

/** Admin preview of a size's USD price: the stored/published price when its INR is unchanged, otherwise the tiers. */
export const previewSizeUsd = ({ existingSize, priceInr, fxRate, multiplier }) => {
  if (priceInr === '' || priceInr === null || priceInr === undefined || !Number(priceInr)) return { usd: 0, source: 'none' };
  if (existingSize && existingSize.price_usd != null && Math.abs(Number(existingSize.price) - Number(priceInr)) < 0.005) {
    return { usd: Number(existingSize.price_usd), source: existingSize.price_usd_stored ? 'stored' : 'legacy' };
  }
  return { usd: calculateUsdPrice(priceInr, fxRate, multiplier), source: 'calculated' };
};

/**
 * The two price cells of the administrator's artwork list. Same rule as the public listing (decision D-7): sizes price an
 * artwork that has them. A blank price is never shown as zero.
 * @returns {{ inr: string, usd: string }}
 */
export const getAdminListPrices = (artwork) => {
  const sizes = Array.isArray(artwork?.sizes) ? artwork.sizes : [];
  const amounts = (values) => values.map(Number).filter((n) => Number.isFinite(n) && n > 0);
  const inr = amounts(sizes.length ? sizes.map((s) => s.price) : [artwork?.price_inr ?? artwork?.price]);
  const usd = amounts(sizes.length ? sizes.map((s) => s.price_usd) : [artwork?.price_usd]);
  const range = (list, show) => {
    const low = Math.min(...list);
    const high = Math.max(...list);
    return low === high ? show(low) : `${show(low)} – ${show(high)}`;
  };
  return {
    inr: inr.length ? range(inr, (n) => `₹${n.toLocaleString('en-IN')}`) : 'Price on request',
    usd: usd.length ? range(usd, (n) => `$${n.toFixed(2)}`) : (inr.length ? 'Not set' : 'Price on request'),
  };
};
