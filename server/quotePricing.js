'use strict';
// Approved decisions D1 / D1-Q: the customer's displayed price (the "quote"), computed authoritatively on the server.
// Pure — no database access. The frontend mirrors internationalUsd / the unit-quote rule (parity-tested).
//
//   India (IN)            -> INR price
//   United States (US)    -> USD price
//   every other country   -> USD price x 1.15, rounded to the nearest cent ONCE (no further psychological rounding)
//
// The quote is derived from the stored base prices (INR, and the persisted-or-legacy USD price of the exact size);
// a price the client claims is never trusted — a client-displayed amount is only compared with the server's.
// This is an inquiry website: a quote is not a charge and no payment is taken.

const INTERNATIONAL_MARKUP_PERCENT = 115; // 15% markup, in whole percent points over 100

const QUOTE_BASIS = Object.freeze({ INR_BASE: 'INR_BASE', USD_BASE: 'USD_BASE', USD_INTL_15: 'USD_INTL_15' });

/** Two-letter upper-case country code, or null when it is missing/invalid. */
function normalizeCountryCode(raw) {
  if (typeof raw !== 'string') return null;
  const v = raw.trim().toUpperCase();
  return /^[A-Z]{2}$/.test(v) ? v : null;
}

const toCents = (v) => Math.round(Number(v) * 100);
const fromCents = (c) => c / 100;

/** Base USD -> international USD: +15%, rounded to the nearest cent exactly once (integer arithmetic). */
function internationalUsd(usd) {
  return fromCents(Math.round((toCents(usd) * INTERNATIONAL_MARKUP_PERCENT) / 100));
}

function quoteBasisFor(countryCode) {
  if (countryCode === 'IN') return QUOTE_BASIS.INR_BASE;
  if (countryCode === 'US') return QUOTE_BASIS.USD_BASE;
  return QUOTE_BASIS.USD_INTL_15;
}

const hasPrice = (v) => v !== null && v !== undefined && v !== '' && Number.isFinite(Number(v)) && Number(v) > 0;

/**
 * Unit quote for one priced line.
 * @returns {{ currency: 'INR'|'USD', unit_price: number, basis: string, country_code: string } | null}
 *          null when the price needed for that country is missing ("Price on request").
 */
function computeUnitQuote(countryCode, { priceInr, priceUsd }) {
  const cc = normalizeCountryCode(countryCode);
  if (!cc) return null;
  const basis = quoteBasisFor(cc);
  if (basis === QUOTE_BASIS.INR_BASE) {
    return hasPrice(priceInr) ? { currency: 'INR', unit_price: fromCents(toCents(priceInr)), basis, country_code: cc } : null;
  }
  if (!hasPrice(priceUsd)) return null;
  const unit = basis === QUOTE_BASIS.USD_BASE ? fromCents(toCents(priceUsd)) : internationalUsd(priceUsd);
  return { currency: 'USD', unit_price: unit, basis, country_code: cc };
}

/** quantity x unit price, in whole cents (no floating-point drift). */
function lineTotal(unitPrice, quantity) {
  return fromCents(toCents(unitPrice) * Number(quantity));
}

/**
 * Request-level total: the sum of the line totals when every line is quoted in the same currency;
 * otherwise null (a mixed or partly unquoted request has no single total).
 */
function requestQuote(lines) {
  if (!Array.isArray(lines) || lines.length === 0) return null;
  if (lines.some((l) => !l)) return null;
  const currency = lines[0].currency;
  if (lines.some((l) => l.currency !== currency)) return null;
  const cents = lines.reduce((sum, l) => sum + toCents(l.line_total), 0);
  return { currency, total: fromCents(cents), country_code: lines[0].country_code };
}

module.exports = {
  INTERNATIONAL_MARKUP_PERCENT, QUOTE_BASIS, normalizeCountryCode, internationalUsd, quoteBasisFor,
  computeUnitQuote, lineTotal, requestQuote,
};
