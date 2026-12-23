'use strict';
// ARCH-POS-01 (POS-10): what each piece of a shipment cost, in US dollars. Pure; nothing is read or written here.
//
//   landed cost = actual supplier cost of the line + the shipment expenses already allocated to it (ARCH-INV-11)
//
// Only the supplier purchase cost entered per line and allocated expenses are used. Invoices, declared customs values and
// internal pricing valuations are never read. An unknown figure stays unknown: the line is INCOMPLETE and only the part
// that is known is reported, never as the cost.
//
// Exactness: each component (the supplier cost, then each expense) is converted to cents ONCE as a total, shared over the
// lines in proportion to their original amounts, and each line is shared over its pieces in piece-id order. The pieces
// therefore add up to the converted components to the cent.
const { toMinor, fromMinor, toUsdMinor } = require('../invoicing/money');
const { distribute, perSetSplit } = require('../invoicing/allocation');

const sizeKey = (artworkId, sizeId) => `${artworkId}|${sizeId === null || sizeId === undefined ? '' : sizeId}`;
const label = (category) => category.toLowerCase().replace(/_/g, ' ');

// Why a rupee amount has no dollar amount yet, saying what the shipment already holds and what is still to be given. The
// shipment can hold a rate and a payment date; it never holds where the rate is from.
function rateMissing(c) {
  const what = c.name.toLowerCase();
  if (!c.known_rate) return `No exchange rate, date and source for the ${what}.`;
  const held = `a rate of ${Number(c.known_rate)} rupees for $1${c.paid_on ? ` and a payment date of ${c.paid_on}` : ''}`;
  return `The ${what} has no dollar amount yet: the shipment holds ${held}, but ${c.paid_on ? 'where the rate is from is' : 'the rate date and where the rate is from are'} not recorded.`;
}

// The components of a shipment's cost in their original currencies, with the minor units each line carries.
function components(view) {
  const lineIds = new Set(view.lines.map((l) => l.shipment_item_id));
  const list = [];
  const purchase = view.lines.filter((l) => l.purchase_unit_cost !== null && l.purchase_unit_cost !== undefined);
  if (purchase.length) {
    list.push({ key: 'PURCHASE', expense_id: null, name: 'Supplier purchase cost', currency: view.costing.purchase_currency || 'INR',
      amounts: new Map(purchase.map((l) => [l.shipment_item_id, toMinor(l.purchase_unit_cost) * l.quantity])),
      known_rate: view.costing.purchase_inr_per_usd || null, paid_on: null });
  }
  const blocking = [];
  for (const e of view.expenses) {
    if (e.status !== 'ACTIVE' || e.category === 'SUPPLIER_PURCHASE' || e.treatment === 'INCLUDED_IN_SUPPLIER_PRICE') continue;
    const name = `${label(e.category)}${e.description ? ` (${e.description})` : ''}`;
    if (e.treatment === 'UNCONFIRMED') { blocking.push(`It is not confirmed whether the supplier price already includes the ${name} expense.`); continue; }
    if (e.state !== 'ALLOCATED') {
      blocking.push(e.state === 'STALE' ? `The allocation of the ${name} expense is out of date.` : `The ${name} expense is not fully allocated to the artworks.`);
    }
    // A partial allocation is known money; a stale one is not relied on.
    if (e.allocation && e.state !== 'STALE' && e.allocation.currency === e.currency) {
      list.push({ key: `EXPENSE:${e.id}`, expense_id: e.id, name: label(e.category), category: e.category, currency: e.currency,
        amounts: new Map(e.allocation.lines.filter((r) => lineIds.has(r.shipment_item_id)).map((r) => [r.shipment_item_id, toMinor(r.amount)])),
        known_rate: e.inr_per_usd || null, paid_on: e.payment_date || null });
    }
  }
  return { list, blocking };
}

/**
 * view:        what GET shipment costing returns ({ costing, lines, expenses (with state), summary: { warnings } })
 * units:       the shipment's physical pieces [{ id, artwork_id, artwork_size_id, status }]
 * declaration: { rates: { PURCHASE|EXPENSE:<id>: { rate, date, source } }, all_costs_recorded, estimated, estimate_note }
 */
function computeShipment({ view, units, declaration }) {
  const rates = declaration.rates || {};
  const { list, blocking } = components(view);
  const perLine = new Map(view.lines.map((l) => [l.shipment_item_id, { known: 0, parts: [], missing: [] }]));
  const summary = [];
  for (const c of list) {
    const entries = [...c.amounts.entries()].filter(([, minor]) => minor > 0).sort((a, b) => a[0] - b[0]);
    const total = entries.reduce((a, [, minor]) => a + minor, 0);
    const rate = c.currency === 'INR' ? rates[c.key] || null : null;
    const usd = total === 0 ? 0 : toUsdMinor(total, c.currency, rate && rate.date && rate.source ? rate.rate : null);
    if (usd === null) {
      for (const [itemId] of entries) perLine.get(itemId).missing.push(rateMissing(c));
    } else if (usd > 0) {
      const shares = distribute(usd, entries.map(([, minor]) => BigInt(minor)));
      entries.forEach(([itemId, minor], i) => {
        const line = perLine.get(itemId);
        line.known += shares[i];
        line.parts.push({ key: c.key, name: c.name, currency: c.currency, original: fromMinor(minor), usd: fromMinor(shares[i]),
          ...(rate ? { rate: String(rate.rate), rate_date: rate.date, rate_source: rate.source } : {}) });
      });
    }
    summary.push({ key: c.key, expense_id: c.expense_id, name: c.name, currency: c.currency, original: fromMinor(total),
      usd: usd === null ? null : fromMinor(usd), needs_rate: c.currency === 'INR' && total > 0,
      known_rate: c.known_rate, paid_on: c.paid_on, rate: rate ? String(rate.rate) : null, rate_date: rate ? rate.date : null, rate_source: rate ? rate.source : null });
  }

  const estimates = [];
  if (declaration.estimated) estimates.push(declaration.estimate_note ? `Marked as an estimate: ${declaration.estimate_note}` : 'Marked as an estimate.');
  if (!declaration.all_costs_recorded) estimates.push('Not confirmed that every cost of this shipment is recorded.');
  for (const w of view.summary.warnings) {
    if (w.code === 'PURCHASE_TOTAL_MISMATCH' || w.code === 'PURCHASE_CURRENCY_DIFFERS') estimates.push(w.message);
  }

  const sameKind = new Map();
  for (const l of view.lines) sameKind.set(sizeKey(l.artwork_id, l.artwork_size_id), (sameKind.get(sizeKey(l.artwork_id, l.artwork_size_id)) || 0) + 1);
  const ordered = [...units].sort((a, b) => a.id - b.id);
  const assigned = new Set();
  const pieces = [];
  const lines = view.lines.map((l) => {
    const p = perLine.get(l.shipment_item_id);
    const reasons = [...blocking];
    if (l.purchase_unit_cost === null || l.purchase_unit_cost === undefined) reasons.push('No supplier purchase cost is recorded for this line.');
    reasons.push(...p.missing);
    if (l.incomplete_sets > 0 || l.missing_components > 0) reasons.push('Incomplete or missing pieces are recorded on this line, so no cost per piece is shown.');
    const ambiguous = sameKind.get(sizeKey(l.artwork_id, l.artwork_size_id)) > 1;
    if (ambiguous) reasons.push('Two shipment lines have the same artwork and size, so a piece cannot be matched to one of them.');
    const status = reasons.length ? 'INCOMPLETE' : estimates.length ? 'ESTIMATED' : 'COMPLETE';
    const shares = perSetSplit(p.known, l.quantity).flatMap((s) => Array(s.sets).fill(s.amountMinor));
    const mine = ambiguous ? [] : ordered.filter((u) => sizeKey(u.artwork_id, u.artwork_size_id) === sizeKey(l.artwork_id, l.artwork_size_id));
    mine.forEach((u, i) => {
      assigned.add(u.id);
      const beyond = i >= l.quantity;
      const unitStatus = beyond ? 'INCOMPLETE' : status;
      const known = beyond ? 0 : shares[i];
      pieces.push({
        unit_id: u.id, shipment_item_id: l.shipment_item_id, title: l.title, size_label: l.size_label, unit_status: u.status,
        cost_status: unitStatus, amount: unitStatus === 'INCOMPLETE' ? null : fromMinor(known), known_amount: fromMinor(known),
        reasons: beyond ? ['There are more pieces than the shipment line lists.'] : unitStatus === 'ESTIMATED' ? estimates : reasons,
        // What this piece's cost is made of, in the shares the line was split into.
        parts: beyond ? [] : p.parts,
      });
    });
    return {
      shipment_item_id: l.shipment_item_id, title: l.title, size_label: l.size_label, quantity: l.quantity,
      cost_status: status, total: status === 'INCOMPLETE' ? null : fromMinor(p.known), known_total: fromMinor(p.known),
      reasons: status === 'INCOMPLETE' ? reasons : status === 'ESTIMATED' ? estimates : [], parts: p.parts,
      pieces: Math.min(mine.length, l.quantity), pieces_without_record: Math.max(l.quantity - mine.length, 0),
    };
  });
  // A piece of this shipment that matches no line: it can be given a cost of its own.
  const unmatched = ordered.filter((u) => !assigned.has(u.id)).map((u) => u.id);
  const known = lines.reduce((a, l) => a + toMinor(l.known_total), 0);
  return { components: summary, lines, pieces, unmatched_units: unmatched, known_total: fromMinor(known) };
}

module.exports = { computeShipment, components, sizeKey };
