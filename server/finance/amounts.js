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

module.exports = { signed, out, sum };
