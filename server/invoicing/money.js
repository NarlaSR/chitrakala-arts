'use strict';
// ARCH-INV-11: money is handled as integer minor units (paise / cents). No floating-point arithmetic decides an amount.
const CURRENCIES = ['INR', 'USD'];
const MAX_MINOR = 99999999999999; // NUMERIC(14,2) is wider than anything this business records
const RATE_SCALE = 1000000n; // exchange rates carry 6 decimals

// "1234", "1234.5", "1234.50" or the equivalent number -> 123450. Anything else (negative, 3 decimals, text) -> null.
function toMinor(value) {
  if (value === null || value === undefined) return null;
  const s = typeof value === 'number' ? (Number.isFinite(value) ? String(value) : '') : String(value).trim();
  const m = /^(\d{1,12})(?:\.(\d{1,2})0*)?$/.exec(s);
  if (!m) return null;
  const minor = Number(m[1]) * 100 + Number((m[2] || '').padEnd(2, '0'));
  return minor <= MAX_MINOR ? minor : null;
}

function fromMinor(minor) {
  if (minor === null || minor === undefined) return null;
  const sign = minor < 0 ? '-' : '';
  const abs = Math.abs(minor);
  return `${sign}${Math.floor(abs / 100)}.${String(abs % 100).padStart(2, '0')}`;
}

// An exchange rate is always "INR for 1 USD", positive, at most 6 decimals. Returns the scaled BigInt or null.
function toRate(value) {
  if (value === null || value === undefined || value === '') return null;
  const m = /^(\d{1,7})(?:\.(\d{1,6})0*)?$/.exec(String(value).trim());
  if (!m) return null;
  const scaled = BigInt(m[1]) * RATE_SCALE + BigInt((m[2] || '').padEnd(6, '0'));
  return scaled > 0n ? scaled : null;
}

// Converts an amount in `currency` to USD cents (rounding half up). Returns null when a rate is needed and missing.
function toUsdMinor(minor, currency, rateValue) {
  if (currency === 'USD') return minor;
  const rate = toRate(rateValue);
  if (rate === null) return null;
  return Number((BigInt(minor) * RATE_SCALE + rate / 2n) / rate);
}

module.exports = { CURRENCIES, toMinor, fromMinor, toRate, toUsdMinor };
