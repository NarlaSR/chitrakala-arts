'use strict';
// ARCH-POS-01 (POS-10): signed cents. Stored adjustments and reversals are negative; invoicing/money.js reads only
// amounts that are zero or more. No floating point decides an amount.
const { toMinor, fromMinor } = require('../invoicing/money');

function signed(value) {
  if (value === null || value === undefined) return null;
  const text = String(value).trim();
  if (!text.startsWith('-')) return toMinor(text);
  const minor = toMinor(text.slice(1));
  return minor === null ? null : -minor;
}
const out = (minor) => (minor === null || minor === undefined ? null : fromMinor(minor));
const sum = (list, pick) => list.reduce((total, item) => total + pick(item), 0);

// A stored date (2026-12-30) as the screens write it (Dec 30, 2026). Files for the accountant keep the stored form.
const dayText = (value) => (value ? new Date(`${String(value).slice(0, 10)}T12:00:00Z`).toLocaleDateString('en-US', { dateStyle: 'medium', timeZone: 'UTC' }) : '');

module.exports = { dayText, signed, out, sum };
