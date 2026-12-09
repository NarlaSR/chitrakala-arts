'use strict';
// ARCH-INV-11: landed cost per complete saleable artwork/set. Pure and reproducible: nothing here is stored; it is
// recomputed from the manifest, line details, expenses and their current allocations.
//
//   landed cost = supplier purchase cost + allocated freight + allocated packaging, insurance, customs, brokerage, other
//
// Rules that prevent counting money twice or inventing it:
//   * a SUPPLIER_PURCHASE expense is the CONTROL TOTAL of what was paid to the supplier; the per-line purchase costs are
//     what enters landed cost, and the two are compared;
//   * only expenses marked SEPARATE are added; INCLUDED_IN_SUPPLIER_PRICE is already inside the purchase cost;
//     UNCONFIRMED is not counted and keeps the summary incomplete;
//   * original currencies are never overwritten; USD is a derived reporting value, absent when a rate is missing.
const { toMinor, fromMinor, toUsdMinor, CURRENCIES } = require('./money');
const { distribute, perSetSplit, basisOf, basisValue } = require('./allocation');

const ALLOCATABLE = (e) => e.status === 'ACTIVE' && e.category !== 'SUPPLIER_PURCHASE' && e.treatment === 'SEPARATE';
const money = (byCurrency) => Object.fromEntries(CURRENCIES.filter((c) => byCurrency[c] !== undefined).map((c) => [c, fromMinor(byCurrency[c])]));
const addTo = (byCurrency, currency, minor) => { byCurrency[currency] = (byCurrency[currency] || 0) + minor; };

// Lines as the allocation engine wants them.
function engineLines(lines) {
  return lines.map((l) => ({
    itemId: l.shipment_item_id,
    quantity: l.quantity,
    componentsPerSet: l.components_per_set,
    weight: l.packed_weight,
    weightUnit: l.weight_unit,
    purchaseMinor: l.purchase_unit_cost === null || l.purchase_unit_cost === undefined ? null : toMinor(l.purchase_unit_cost) * l.quantity,
  }));
}

// What the admin confirmed when verifying the physical pieces: every line, its quantity, its pieces per set and, when any
// are recorded, its incomplete sets and missing or damaged pieces and, when inventory recorded damage after arrival but before
// the unit was first made available (B5), the latest such damage record. Any later change makes the stored basis differ, so
// the verification lapses and has to be given again. Lines with nothing of this keep the earlier form, so their stored
// verification stays valid. Damage recorded later, in storage, is not part of the basis: it says nothing about the shipment.
const componentsBasis = (lines) => [...lines].sort((a, b) => a.shipment_item_id - b.shipment_item_id)
  .map((l) => `${l.shipment_item_id}:${l.quantity}:${l.components_per_set || ''}`
    + (l.incomplete_sets > 0 || l.missing_components > 0 ? `:${l.incomplete_sets || 0}:${l.missing_components || 0}` : '')
    + (l.receipt_damage_units > 0 ? `:r${l.receipt_damage_units}-${l.receipt_damage_marker || 0}` : '')).join(',');

// The four quantities of a shipment, kept apart (never equated or overwritten).
function quantityFacts(lines, costing) {
  const recorded = lines.length > 0 && lines.every((l) => l.components_per_set);
  const components = lines.reduce((a, l) => a + (l.components_per_set ? l.quantity * l.components_per_set : 0), 0);
  return {
    saleable_sets: lines.reduce((a, l) => a + l.quantity, 0),
    incomplete_sets: lines.reduce((a, l) => a + (l.incomplete_sets || 0), 0),
    missing_components: lines.reduce((a, l) => a + (l.missing_components || 0), 0),
    // What inventory says today (information only: storage damage after arrival says nothing about the shipment) ...
    damaged_units: lines.reduce((a, l) => a + (l.damaged_units || 0), 0),
    // ... and the units damaged after arrival and before they were first made available: the condition they were shipped in
    // is not established by inventory records and has to be verified explicitly.
    receipt_damage_units: lines.reduce((a, l) => a + (l.receipt_damage_units || 0), 0),
    components: recorded ? components : null,
    components_recorded_so_far: components,
    components_recorded: recorded,
    components_verified: recorded && !!costing.components_verified_basis && costing.components_verified_basis === componentsBasis(lines),
    components_verified_by: costing.components_verified_by || null,
    components_verified_at: costing.components_verified_at || null,
    declared_merchandise_quantity: costing.declared_merchandise_quantity || null,
    package_count: costing.package_count || null,
  };
}

// Complete, incomplete-or-damaged and not-verified sets of a shipment: three different states that add up to its sets.
// A set counts as complete only when the piece counts are verified and the packing record does not say it is incomplete
// or damaged. The current inventory status is not proof of the condition at shipment (B5).
function setCondition(lines, costing) {
  const q = quantityFacts(lines, costing);
  const affected = Math.min(q.saleable_sets, q.incomplete_sets);
  return {
    verified: q.components_verified,
    sets: q.saleable_sets,
    complete: q.components_verified ? q.saleable_sets - affected : 0,
    incomplete_or_damaged: affected,
    not_verified: q.components_verified ? 0 : q.saleable_sets - affected,
    damaged_in_inventory: q.damaged_units,
    damaged_at_receipt: q.receipt_damage_units,
    pieces_missing_or_damaged: q.missing_components,
  };
}

// Why a saved allocation no longer matches the shipment (empty list = still current).
function stalenessReasons(expense, run, lines) {
  const reasons = [];
  const byId = new Map(engineLines(lines).map((l) => [l.itemId, l]));
  if (toMinor(run.expense_amount) !== toMinor(expense.amount) || run.currency !== expense.currency) reasons.push('the expense amount or currency changed');
  const covered = new Set(run.lines.map((r) => r.shipment_item_id));
  if (lines.some((l) => !covered.has(l.shipment_item_id) && l.item_created_at && run.created_at && new Date(l.item_created_at) > new Date(run.created_at))) reasons.push('a line was added to the shipment');
  for (const r of run.lines) {
    const line = byId.get(r.shipment_item_id);
    if (!line) { reasons.push('an allocated line is no longer on the shipment'); continue; }
    if (line.quantity !== r.quantity) { reasons.push('a line quantity changed'); continue; }
    if (run.method !== 'MANUAL' && !r.is_override) {
      const now = basisValue(run.method, basisOf(run.method, line));
      if (now === null || Math.abs(now - Number(r.basis)) > 0.0005) reasons.push('the allocation inputs of a line changed');
    }
  }
  return [...new Set(reasons)];
}

function expenseStatus(expense, lines) {
  if (expense.status === 'VOID') return { state: 'VOID', reasons: [] };
  if (expense.category === 'SUPPLIER_PURCHASE') return { state: 'CONTROL_TOTAL', reasons: [] };
  if (expense.treatment === 'INCLUDED_IN_SUPPLIER_PRICE') return { state: 'INCLUDED_IN_PRICE', reasons: [] };
  if (expense.treatment === 'UNCONFIRMED') return { state: 'UNCONFIRMED', reasons: [] };
  const run = expense.allocation;
  if (!run) return { state: 'NOT_ALLOCATED', reasons: [] };
  const reasons = stalenessReasons(expense, run, lines);
  if (reasons.length) return { state: 'STALE', reasons };
  return { state: toMinor(run.allocated_amount) === toMinor(expense.amount) ? 'ALLOCATED' : 'PARTIAL', reasons: [] };
}

/**
 * lines:    [{ shipment_item_id, title, sku, size_label, quantity, components_per_set, packed_weight, weight_unit,
 *              purchase_unit_cost, incomplete_sets, missing_components, item_created_at }]
 * costing:  { purchase_currency, purchase_inr_per_usd, declared_merchandise_quantity, package_count, components_verified_basis, ... }
 * expenses: [{ id, category, amount, currency, treatment, inr_per_usd, status,
 *              allocation: { method, expense_amount, currency, allocated_amount, created_at, lines: [...] } | null }]
 */
function computeLandedCost({ lines, costing, expenses }) {
  const warnings = [];
  const warn = (code, message) => warnings.push({ code, message });
  const currency = costing.purchase_currency || 'INR';

  const perLine = new Map(lines.map((l) => [l.shipment_item_id, {
    purchase: l.purchase_unit_cost === null || l.purchase_unit_cost === undefined ? null : toMinor(l.purchase_unit_cost) * l.quantity,
    freight: {}, other: {}, usd: 0, usdMissing: false, categories: {},
  }]));

  // purchase cost in USD: converted once as a total, then shared back so the lines add up to it exactly
  const withPurchase = lines.filter((l) => perLine.get(l.shipment_item_id).purchase !== null);
  const purchaseTotal = withPurchase.reduce((a, l) => a + perLine.get(l.shipment_item_id).purchase, 0);
  if (purchaseTotal > 0) {
    const usd = toUsdMinor(purchaseTotal, currency, costing.purchase_inr_per_usd);
    if (usd === null) {
      warn('MISSING_RATE', 'Enter the exchange rate for the supplier purchase cost to see USD values.');
      for (const l of withPurchase) perLine.get(l.shipment_item_id).usdMissing = true;
    } else {
      const shares = distribute(usd, withPurchase.map((l) => BigInt(perLine.get(l.shipment_item_id).purchase)));
      withPurchase.forEach((l, i) => { perLine.get(l.shipment_item_id).usd += shares[i]; });
    }
  }

  const expenseViews = [];
  const totals = { purchase: {}, freight: {}, other: {} };
  if (purchaseTotal > 0 || withPurchase.length) addTo(totals.purchase, currency, purchaseTotal);
  let unallocatedAny = false;

  for (const e of expenses) {
    const status = expenseStatus(e, lines);
    const amount = toMinor(e.amount);
    let allocated = 0;
    // An allocation is counted only in the currency it was made in, and only while that is still the expense's currency:
    // an amount is never re-read as another currency.
    if (ALLOCATABLE(e) && e.allocation && e.allocation.currency === e.currency) {
      const rows = e.allocation.lines.filter((r) => perLine.has(r.shipment_item_id));
      allocated = rows.reduce((a, r) => a + toMinor(r.amount), 0);
      const bucket = e.category === 'FREIGHT' ? 'freight' : 'other';
      const cur = e.allocation.currency;
      for (const r of rows) {
        const p = perLine.get(r.shipment_item_id);
        addTo(p[bucket], cur, toMinor(r.amount));
        addTo(p.categories[e.category] || (p.categories[e.category] = {}), cur, toMinor(r.amount));
      }
      addTo(totals[bucket], cur, allocated);
      if (allocated > 0) {
        const usd = toUsdMinor(allocated, e.currency, e.inr_per_usd);
        const paid = rows.filter((r) => toMinor(r.amount) > 0);
        if (usd === null) {
          warn('MISSING_RATE', `Enter the exchange rate on the ${e.category.toLowerCase().replace(/_/g, ' ')} expense to see USD values.`);
          for (const r of paid) perLine.get(r.shipment_item_id).usdMissing = true;
        } else {
          const shares = distribute(usd, paid.map((r) => BigInt(toMinor(r.amount))));
          paid.forEach((r, i) => { perLine.get(r.shipment_item_id).usd += shares[i]; });
        }
      }
    }
    if (ALLOCATABLE(e) && (status.state !== 'ALLOCATED')) unallocatedAny = true;
    expenseViews.push({
      id: e.id, state: status.state, reasons: status.reasons,
      allocated: ALLOCATABLE(e) ? fromMinor(allocated) : null,
      unallocated: ALLOCATABLE(e) ? fromMinor(amount - allocated) : null,
    });
  }

  // reconciliation warnings
  const active = expenses.filter((e) => e.status === 'ACTIVE');
  if (lines.some((l) => !l.components_per_set)) warn('GROUPING_UNRESOLVED', 'The number of physical pieces per artwork/set is not recorded for every line.');
  if (withPurchase.length < lines.length) warn('MISSING_PURCHASE_VALUES', 'The supplier purchase cost is missing on one or more lines.');
  if (!lines.length) warn('NO_LINES', 'The shipment has no artwork lines.');
  if (unallocatedAny) warn('EXPENSES_NOT_RECONCILED', 'One or more expenses are not fully allocated, or their allocation is out of date.');
  if (active.some((e) => e.category !== 'SUPPLIER_PURCHASE' && e.treatment === 'UNCONFIRMED')) warn('TREATMENT_UNCONFIRMED', 'For some expenses it is not confirmed whether the supplier price already includes them. They are not counted yet.');
  const control = active.filter((e) => e.category === 'SUPPLIER_PURCHASE');
  if (control.length) {
    if (control.some((e) => e.currency !== currency)) warn('PURCHASE_CURRENCY_DIFFERS', `A supplier payment is recorded in another currency than the line purchase costs (${currency}); compare them by hand.`);
    else {
      const paid = control.reduce((a, e) => a + toMinor(e.amount), 0);
      if (paid !== purchaseTotal) warn('PURCHASE_TOTAL_MISMATCH', `Line purchase costs add up to ${currency} ${fromMinor(purchaseTotal)}, but the recorded supplier payment is ${currency} ${fromMinor(paid)}.`);
    }
  }
  const q = quantityFacts(lines, costing);
  if (q.components_recorded && !q.components_verified) {
    warn('COMPONENTS_NOT_VERIFIED', costing.components_verified_basis
      ? 'The physical pieces or quantities changed after they were verified. Check them against the packing list and confirm again.'
      : 'The physical piece counts have not been confirmed as verified against the packing list.');
  }
  if (q.declared_merchandise_quantity && q.components !== null && q.declared_merchandise_quantity !== q.components) {
    warn('DECLARED_QUANTITY_DIFFERS', `Documentation exception: the shipment documents declare ${q.declared_merchandise_quantity} merchandise pieces; the ${q.components_verified ? 'verified' : 'recorded'} physical pieces are ${q.components}. This is not treated as missing inventory; record the explanation for review.`);
  }
  if (lines.some((l) => l.incomplete_sets > 0 || l.missing_components > 0)) warn('INCOMPLETE_SETS', 'Incomplete or damaged sets are recorded. They are not complete saleable artworks, and no cost per set is shown for their lines until resolved.');
  if (q.receipt_damage_units > 0 && !q.components_verified) {
    warn('RECEIPT_DAMAGE_UNVERIFIED', `Inventory recorded ${q.receipt_damage_units} unit(s) damaged after arrival, before they were made available. That does not show their condition when shipped: check the packing record and confirm it again.`);
  }

  let usdTotal = 0; let usdMissing = false;
  const out = lines.map((l) => {
    const p = perLine.get(l.shipment_item_id);
    const total = {};
    if (p.purchase !== null) addTo(total, currency, p.purchase);
    for (const bucket of [p.freight, p.other]) for (const [c, v] of Object.entries(bucket)) addTo(total, c, v);
    if (p.usdMissing) usdMissing = true; else usdTotal += p.usd;
    const split = (minor) => perSetSplit(minor, l.quantity).map((s) => ({ amount: fromMinor(s.amountMinor), sets: s.sets }));
    const splitBy = (byCurrency) => Object.fromEntries(Object.entries(byCurrency).map(([c, v]) => [c, split(v)]));
    const complete = p.purchase !== null;
    // A cost per set is shown only when every set on the line is a complete saleable artwork. The line total (the money
    // actually spent) is always shown.
    const incomplete = (l.incomplete_sets || 0) > 0 || (l.missing_components || 0) > 0;
    const withheld = incomplete ? `${l.incomplete_sets || 0} incomplete set(s) on this line` : null;
    return {
      shipment_item_id: l.shipment_item_id,
      title: l.title, sku: l.sku, size_label: l.size_label, quantity: l.quantity,
      purchase_currency: currency,
      purchase_unit_cost: l.purchase_unit_cost === null || l.purchase_unit_cost === undefined ? null : fromMinor(toMinor(l.purchase_unit_cost)),
      purchase_total: p.purchase === null ? null : fromMinor(p.purchase),
      allocated_freight: money(p.freight),
      allocated_other: money(p.other),
      allocated_by_category: Object.fromEntries(Object.entries(p.categories).map(([k, v]) => [k, money(v)])),
      line_total: money(total),
      per_set: withheld ? null : { freight: splitBy(p.freight), other: splitBy(p.other), total: splitBy(total) },
      per_set_withheld: withheld,
      line_total_usd: p.usdMissing || !complete ? null : fromMinor(p.usd),
      per_set_usd: p.usdMissing || !complete || withheld ? null : split(p.usd),
      complete,
    };
  });

  const shipmentTotal = {};
  for (const bucket of [totals.purchase, totals.freight, totals.other]) for (const [c, v] of Object.entries(bucket)) addTo(shipmentTotal, c, v);
  const financialBlocking = new Set(['NO_LINES', 'MISSING_PURCHASE_VALUES', 'EXPENSES_NOT_RECONCILED', 'TREATMENT_UNCONFIRMED', 'PURCHASE_TOTAL_MISMATCH', 'PURCHASE_CURRENCY_DIFFERS']);
  const unique = [...new Map(warnings.map((w) => [`${w.code}|${w.message}`, w])).values()];
  // Three separate questions; the shipment is reconciled only when all three are.
  const statuses = {
    financial: unique.some((w) => financialBlocking.has(w.code)) ? 'INCOMPLETE' : 'RECONCILED',
    quantities: !q.components_recorded || !q.components_verified ? 'INCOMPLETE'
      : q.declared_merchandise_quantity && q.declared_merchandise_quantity !== q.components ? 'EXCEPTION' : 'RECONCILED',
    // Blank or unverified piece counts are "not verified", never "complete".
    sets: q.incomplete_sets > 0 || q.missing_components > 0 ? 'INCOMPLETE' : q.components_verified ? 'COMPLETE' : 'NOT_VERIFIED',
  };
  const reconciled = statuses.financial === 'RECONCILED' && statuses.quantities === 'RECONCILED' && statuses.sets === 'COMPLETE';
  return {
    lines: out,
    quantities: q,
    set_condition: setCondition(lines, costing),
    statuses,
    totals: {
      purchase: money(totals.purchase), freight: money(totals.freight), other: money(totals.other), landed: money(shipmentTotal),
      landed_usd: usdMissing || !lines.length || withPurchase.length < lines.length ? null : fromMinor(usdTotal),
    },
    expenses: expenseViews,
    status: reconciled ? 'RECONCILED' : 'INCOMPLETE',
    warnings: unique,
  };
}

module.exports = { computeLandedCost, engineLines, expenseStatus, componentsBasis, quantityFacts, setCondition, ALLOCATABLE };
