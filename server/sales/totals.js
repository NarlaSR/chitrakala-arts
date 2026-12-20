'use strict';
// ARCH-POS-01: sale arithmetic. Pure functions on integer cents; no floating point decides an amount.
const { distribute } = require('../invoicing/allocation');

const RATE_SCALE = 1000000n; // rates are NUMERIC(7,6) fractions

// "0.040000" -> 40000n
function rateParts(value) {
  const m = /^(\d)(?:\.(\d{1,6}))?$/.exec(String(value));
  if (!m) throw new Error(`not a tax rate: ${value}`);
  return BigInt(m[1]) * RATE_SCALE + BigInt((m[2] || '').padEnd(6, '0'));
}
const apply = (cents, parts) => Number((BigInt(cents) * parts + RATE_SCALE / 2n) / RATE_SCALE); // half up

const net = (l) => l.quantity * l.unitMinor - l.discountMinor;

// Spreads the sale's tax over its taxable lines (largest remainder), so the lines add up to the total exactly.
function spread(lines, taxMinor) {
  const bases = lines.map((l) => (l.taxable ? BigInt(net(l)) : 0n));
  if (taxMinor === 0) return lines.map(() => 0);
  return distribute(taxMinor, bases);
}

function totals(lines, { taxMinor, stateTaxMinor, exempt }) {
  const sum = (f) => lines.reduce((a, l) => a + f(l), 0);
  const subtotal = sum((l) => l.quantity * l.unitMinor);
  const discount = sum((l) => l.discountMinor);
  const taxable = exempt ? 0 : sum((l) => (l.taxable ? net(l) : 0));
  const perLine = spread(lines, taxMinor);
  return {
    lines: lines.map((l, i) => ({ ...l, netMinor: net(l), taxMinor: perLine[i] })),
    subtotal, discount, taxable, stateTax: stateTaxMinor, localTax: taxMinor - stateTaxMinor, tax: taxMinor,
    total: subtotal - discount + taxMinor,
  };
}

// Tax from rates: rounded once on the taxable total; the state part is rounded on its own and local is the rest.
function taxedByRate(lines, { stateRate, localRate, exempt }) {
  const taxable = exempt ? 0 : lines.reduce((a, l) => a + (l.taxable ? net(l) : 0), 0);
  const state = rateParts(stateRate);
  const tax = apply(taxable, state + rateParts(localRate));
  return totals(lines, { taxMinor: tax, stateTaxMinor: Math.min(apply(taxable, state), tax), exempt });
}

module.exports = { totals, taxedByRate, net, rateParts };
