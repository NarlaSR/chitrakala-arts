'use strict';
// ARCH-INV-11: shipment expense allocation. Pure functions (no database).
//
// A "line" is one shipment manifest line:
//   { itemId, quantity (complete saleable artworks/sets), componentsPerSet|null, weight|null, weightUnit|null,
//     purchaseMinor|null (supplier purchase value of the whole line) }
// The result of every method adds up EXACTLY to the amount being allocated (largest-remainder rounding, ties broken by
// line order), so a re-run with the same inputs gives the same paise.

const METHODS = ['PIECES', 'WEIGHT', 'UNITS', 'VALUE', 'MANUAL'];
// nanograms in one thousandth of each unit (weights carry 3 decimals), so mixed units compare exactly.
const NANOGRAMS_PER_MILLI_UNIT = { kg: 1000000000n, g: 1000000n, lb: 453592370n };

// Splits `total` minor units in proportion to `bases` (BigInt, not all zero).
function distribute(total, bases) {
  const sum = bases.reduce((a, b) => a + b, 0n);
  if (sum <= 0n) throw new Error('distribute needs a positive basis');
  const T = BigInt(total);
  const parts = bases.map((b, i) => ({ i, q: (T * b) / sum, r: (T * b) % sum }));
  let left = T - parts.reduce((a, p) => a + p.q, 0n);
  const order = [...parts].sort((a, b) => (a.r === b.r ? a.i - b.i : a.r > b.r ? -1 : 1));
  for (const p of order) {
    if (left <= 0n) break;
    p.q += 1n;
    left -= 1n;
  }
  return parts.map((p) => Number(p.q));
}

// How `lineMinor` splits over the line's `quantity` sets: [{ amountMinor, sets }], largest first, summing exactly.
function perSetSplit(lineMinor, quantity) {
  const base = Math.floor(lineMinor / quantity);
  const extra = lineMinor - base * quantity;
  const out = [];
  if (extra > 0) out.push({ amountMinor: base + 1, sets: extra });
  if (quantity - extra > 0) out.push({ amountMinor: base, sets: quantity - extra });
  return out;
}

function milliUnits(weight) {
  const m = /^(\d{1,9})(?:\.(\d{1,3})0*)?$/.exec(String(weight).trim());
  return m ? BigInt(m[1]) * 1000n + BigInt((m[2] || '').padEnd(3, '0')) : null;
}

// The basis of one line for a method, or null when the information it needs has not been recorded.
function basisOf(method, line) {
  if (method === 'UNITS') return BigInt(line.quantity);
  if (method === 'PIECES') return line.componentsPerSet ? BigInt(line.quantity) * BigInt(line.componentsPerSet) : null;
  if (method === 'VALUE') return line.purchaseMinor === null || line.purchaseMinor === undefined ? null : BigInt(line.purchaseMinor);
  if (method === 'WEIGHT') {
    if (line.weight === null || line.weight === undefined || !NANOGRAMS_PER_MILLI_UNIT[line.weightUnit]) return null;
    const w = milliUnits(line.weight);
    return w && w > 0n ? w * NANOGRAMS_PER_MILLI_UNIT[line.weightUnit] : null;
  }
  return null;
}

// Human-readable / stored form of a basis: pieces, units, purchase value, or grams.
function basisValue(method, basis) {
  if (basis === null) return null;
  if (method === 'VALUE') return Number(basis) / 100;
  if (method === 'WEIGHT') return Number(basis / 1000000n) / 1000;
  return Number(basis);
}

const MISSING = {
  PIECES: { code: 'MISSING_COMPONENTS', message: 'Record the number of physical pieces per artwork/set for every line first.' },
  WEIGHT: { code: 'MISSING_WEIGHT', message: 'Weight-based allocation needs a packed weight for every line it applies to.' },
  VALUE: { code: 'MISSING_PURCHASE_VALUE', message: 'Value-based allocation needs the supplier purchase cost for every line it applies to.' },
};

// { amountMinor, method, lines, itemIds?: [..] (subset), overrides?: { itemId: minor }, manual?: { itemId: minor } }
// -> { ok, errors: [{code, message, itemIds?}], lines: [{itemId, basis, amountMinor, isOverride}], allocatedMinor, unallocatedMinor }
function allocate({ amountMinor, method, lines, itemIds = null, overrides = {}, manual = {} }) {
  const fail = (code, message, ids) => ({ ok: false, errors: [{ code, message, ...(ids ? { itemIds: ids } : {}) }], lines: [], allocatedMinor: 0, unallocatedMinor: amountMinor });
  if (!METHODS.includes(method)) return fail('UNKNOWN_METHOD', 'Unknown allocation method.');
  if (!Number.isInteger(amountMinor) || amountMinor <= 0) return fail('INVALID_AMOUNT', 'The amount to allocate must be greater than zero.');

  const ordered = [...lines].sort((a, b) => a.itemId - b.itemId);
  let applicable = ordered;
  if (Array.isArray(itemIds)) {
    const want = new Set(itemIds.map(Number));
    applicable = ordered.filter((l) => want.has(l.itemId));
    if (applicable.length !== want.size) return fail('UNKNOWN_LINE', 'A selected line is not on this shipment.');
  }
  if (!applicable.length) return fail('NO_LINES', 'There is no shipment line to allocate this expense to.');

  const fixed = method === 'MANUAL' ? manual : overrides;
  const byId = new Map(applicable.map((l) => [l.itemId, l]));
  for (const [k, v] of Object.entries(fixed || {})) {
    if (!byId.has(Number(k))) return fail('UNKNOWN_LINE', 'An amount was entered for a line this allocation does not apply to.');
    if (!Number.isInteger(v) || v < 0) return fail('INVALID_AMOUNT', 'Allocated amounts must be zero or more, with at most two decimals.');
  }
  const fixedTotal = Object.values(fixed || {}).reduce((a, b) => a + b, 0);
  if (fixedTotal > amountMinor) return fail('OVER_ALLOCATED', 'The entered amounts add up to more than the expense.');

  const result = (rows) => {
    const allocatedMinor = rows.reduce((a, r) => a + r.amountMinor, 0);
    return { ok: true, errors: [], lines: rows, allocatedMinor, unallocatedMinor: amountMinor - allocatedMinor };
  };
  const has = (l) => fixed && Object.prototype.hasOwnProperty.call(fixed, String(l.itemId));

  if (method === 'MANUAL') {
    return result(applicable.map((l) => ({ itemId: l.itemId, basis: null, amountMinor: has(l) ? fixed[String(l.itemId)] : 0, isOverride: has(l) })));
  }

  const rest = applicable.filter((l) => !has(l));
  const bases = rest.map((l) => basisOf(method, l));
  const missing = rest.filter((l, i) => bases[i] === null).map((l) => l.itemId);
  if (missing.length) return fail(MISSING[method].code, MISSING[method].message, missing);
  const remaining = amountMinor - fixedTotal;
  let shares = rest.map(() => 0);
  if (rest.length && remaining > 0) {
    if (bases.every((b) => b === 0n)) return fail('ZERO_BASIS', 'All the lines have a zero basis for this method; choose another method or enter amounts manually.');
    shares = distribute(remaining, bases);
  }
  const shareOf = new Map(rest.map((l, i) => [l.itemId, { amount: shares[i], basis: bases[i] }]));
  return result(applicable.map((l) => (has(l)
    ? { itemId: l.itemId, basis: basisValue(method, basisOf(method, l)), amountMinor: fixed[String(l.itemId)], isOverride: true }
    : { itemId: l.itemId, basis: basisValue(method, shareOf.get(l.itemId).basis), amountMinor: shareOf.get(l.itemId).amount, isOverride: false })));
}

module.exports = { METHODS, allocate, distribute, perSetSplit, basisOf, basisValue };
