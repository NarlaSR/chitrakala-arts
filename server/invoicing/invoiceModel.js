'use strict';
// ARCH-INV-11: the content of a supplier commercial invoice (pure; no database).
//
// Values on an invoice are what was actually agreed with the supplier. Nothing here reads catalogue, tiered or quoted
// selling prices; a line value is either the supplier purchase cost recorded on the shipment line or what the admin types.
const V = require('./validate');
const { toMinor, fromMinor } = require('./money');
const { unprintable } = require('./pdf');

const PARTIES = ['seller', 'buyer', 'consignee', 'ship_to', 'importer_of_record'];
const CHARGES = ['packaging', 'shipping', 'insurance', 'other'];
const MAX_LINES = 200;
// The two business names named in the ARCH-INV-11 specification. Addresses, tax ids and people are never built in; they
// are configured in the invoice settings or typed on the invoice.
const DEFAULT_SELLER = { name: 'Chitrakala Sanskriti', trade_name: null, address_lines: [], country: 'India', tax_id: null, contact: null };
const DEFAULT_BUYER = { name: 'Sainar Ventures Group LLC', trade_name: 'Sainar Chitrakala Ventures', address_lines: [], country: null, tax_id: null, contact: null };
const DEPARTED = ['SHIPPED', 'IN_TRANSIT', 'CUSTOMS', 'DELIVERED', 'CLOSED'];

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

function cleanParty(input, label) {
  if (input === null || input === undefined) return null;
  if (!isObject(input)) throw V.invalid(`${label} must be a party record.`, label);
  const lines = input.address_lines === undefined || input.address_lines === null ? [] : input.address_lines;
  if (!Array.isArray(lines) || lines.length > 6) throw V.invalid(`${label} address can have at most 6 lines.`, label);
  const party = {
    name: V.text(input.name, `${label} name`, 200),
    trade_name: V.text(input.trade_name, `${label} trading name`, 200),
    address_lines: lines.map((l) => V.text(l, `${label} address line`, 200)).filter(Boolean),
    country: V.text(input.country, `${label} country`, 100),
    tax_id: V.text(input.tax_id, `${label} tax id`, 100),
    contact: V.text(input.contact, `${label} contact`, 200),
  };
  const empty = !party.name && !party.trade_name && !party.address_lines.length && !party.country && !party.tax_id && !party.contact;
  return empty ? null : party;
}

function cleanSignatory(input) {
  if (!isObject(input)) return null;
  const s = {
    name: V.text(input.name, 'Signatory name', 200),
    title: V.text(input.title, 'Signatory title', 200),
    date: V.date(input.date, 'Signature date'),
  };
  return s.name || s.title || s.date ? s : null;
}

function cleanHeader(input) {
  if (!isObject(input)) throw V.invalid('Invoice details are missing.', 'header');
  const shipment = isObject(input.shipment) ? input.shipment : {};
  const charges = isObject(input.charges) ? input.charges : {};
  const header = {};
  for (const p of PARTIES) header[p] = cleanParty(input[p], p.replace(/_/g, ' '));
  header.shipment = {
    reference: V.text(shipment.reference, 'Shipment reference', 100),
    carrier: V.text(shipment.carrier, 'Carrier', 100),
    tracking: V.text(shipment.tracking, 'Tracking / AWB', 255),
    shipment_date: V.date(shipment.shipment_date, 'Shipment date'),
    delivery_date: V.date(shipment.delivery_date, 'Delivery date'),
    origin: V.text(shipment.origin, 'Origin', 255),
    destination: V.text(shipment.destination, 'Destination', 255),
  };
  header.payment_terms = V.text(input.payment_terms, 'Payment terms', 500);
  header.charges = Object.fromEntries(CHARGES.map((c) => [c, V.amount(charges[c], `${c} charge`)]));
  header.other_charges_label = V.text(input.other_charges_label, 'Other charges label', 100);
  header.notes = V.text(input.notes, 'Notes', 2000);
  header.signatory = cleanSignatory(input.signatory);
  header.presentation = V.oneOf(input.presentation || 'ITEMIZED', 'Presentation', ['ITEMIZED', 'AGGREGATED']);
  header.aggregate_description = V.text(input.aggregate_description, 'Summary description', 500);
  return header;
}

// `manifest` = the shipment's lines; an invoice line may point at one of them or stand alone (for example an aggregated
// line while the grouping of a historical shipment is still being established).
function cleanLines(input, manifest) {
  if (!Array.isArray(input)) throw V.invalid('Invoice lines are missing.', 'lines');
  if (input.length > MAX_LINES) throw V.invalid(`An invoice can have at most ${MAX_LINES} lines.`, 'lines');
  const items = new Map(manifest.map((m) => [m.shipment_item_id, m]));
  return input.map((l, i) => {
    const at = `Line ${i + 1}`;
    if (!isObject(l)) throw V.invalid(`${at} is not a line.`, 'lines');
    let item = null;
    if (!V.blank(l.shipment_item_id)) {
      item = items.get(V.id(l.shipment_item_id, `${at} shipment line`));
      if (!item) throw V.invalid(`${at} refers to a line that is not on this shipment.`, 'lines');
    }
    const quantity = V.whole(l.quantity, `${at} quantity`, 1, 100000);
    const perSet = V.whole(l.components_per_set, `${at} pieces per set`, 1, 1000);
    const typedPieces = V.whole(l.total_components, `${at} total pieces`, 1, 10000000);
    const unit = V.amount(l.unit_value, `${at} unit value`);
    const lineTotal = quantity && unit !== null ? toMinor(unit) * quantity : null;
    if (lineTotal !== null && toMinor(fromMinor(lineTotal)) === null) throw V.invalid(`${at} amount is too large.`, 'lines');
    return {
      line_no: i + 1,
      shipment_item_id: item ? item.shipment_item_id : null,
      artwork_id: item ? item.artwork_id : null,
      sku: V.text(l.sku, `${at} SKU`, 100),
      description: V.text(l.description, `${at} description`, 500) || '',
      size_label: V.text(l.size_label, `${at} size`, 255),
      quantity,
      components_per_set: perSet,
      total_components: perSet && quantity ? perSet * quantity : typedPieces,
      unit_value: unit,
      line_total: lineTotal === null ? null : fromMinor(lineTotal),
      unresolved: l.unresolved === true,
      unresolved_note: V.text(l.unresolved_note, `${at} open question`, 1000),
    };
  });
}

function totalsOf(header, lines) {
  const complete = lines.length > 0 && lines.every((l) => l.line_total !== null && l.line_total !== undefined);
  const merchandise = lines.reduce((a, l) => a + (l.line_total === null || l.line_total === undefined ? 0 : toMinor(l.line_total)), 0);
  const charges = Object.fromEntries(CHARGES.map((c) => [c, header.charges?.[c] ?? null]));
  const chargeTotal = CHARGES.reduce((a, c) => a + (charges[c] === null ? 0 : toMinor(charges[c])), 0);
  const sets = lines.every((l) => l.quantity) ? lines.reduce((a, l) => a + l.quantity, 0) : null;
  const pieces = lines.every((l) => l.total_components) ? lines.reduce((a, l) => a + l.total_components, 0) : null;
  return {
    merchandise: fromMinor(merchandise),
    charges,
    total: complete ? fromMinor(merchandise + chargeTotal) : null,
    sets: lines.length ? sets : null,
    pieces: lines.length ? pieces : null,
  };
}

const allStrings = (value, out = []) => {
  if (typeof value === 'string') out.push(value);
  else if (value && typeof value === 'object') Object.values(value).forEach((v) => allStrings(v, out));
  return out;
};

/**
 * What stops an invoice being issued (blockers) and what the admin must look at and acknowledge (warnings).
 * invoice: { invoice_number, issue_date, currency, header, revision_type, supplier_approval_reference }
 */
function checkInvoice({ invoice, lines, shipment, manifest, costing, expenses, today }) {
  const blockers = [];
  const warnings = [];
  const block = (code, message) => blockers.push({ code, message });
  const warn = (code, message) => warnings.push({ code, message });
  const h = invoice.header || {};
  const totals = totalsOf(h, lines);

  if (!invoice.invoice_number) block('MISSING_NUMBER', 'Enter the invoice number.');
  if (!invoice.issue_date) block('MISSING_ISSUE_DATE', 'Enter the actual issue date.');
  if (!h.seller?.name) block('MISSING_SELLER', 'Enter the supplier / exporter.');
  if (!h.buyer?.name) block('MISSING_BUYER', 'Enter the buyer / bill-to party.');
  if (!lines.length) block('NO_LINES', 'Add at least one invoice line.');
  lines.forEach((l, i) => {
    const missing = [!l.description && 'description', !l.quantity && 'quantity', (l.unit_value === null || l.unit_value === undefined) && 'unit value'].filter(Boolean);
    if (missing.length) block('LINE_INCOMPLETE', `Line ${i + 1} needs: ${missing.join(', ')}.`);
    if (l.unresolved) block('LINE_UNRESOLVED', `Line ${i + 1} is marked unresolved: confirm the details and clear the mark.`);
  });
  if (h.presentation === 'AGGREGATED' && !h.aggregate_description) block('MISSING_SUMMARY_DESCRIPTION', 'Enter the description for the single summary line.');
  if (invoice.revision_type === 'SUPPLIER_AMENDMENT' && !invoice.supplier_approval_reference) block('MISSING_SUPPLIER_APPROVAL', "A supplier amendment needs the supplier's approval reference.");
  const bad = unprintable([...allStrings(h), ...lines.flatMap((l) => [l.description, l.sku, l.size_label]), invoice.invoice_number, invoice.supplier_approval_reference]);
  if (bad.length) block('UNPRINTABLE_CHARACTERS', `These characters cannot be printed on the PDF: ${bad.slice(0, 10).join(' ')}. Write amounts as INR and use English letters.`);
  if (shipment.status === 'CANCELLED') block('SHIPMENT_CANCELLED', 'This shipment is cancelled.');

  if (invoice.issue_date && today && invoice.issue_date > today) warn('ISSUE_DATE_IN_FUTURE', 'The issue date is in the future.');
  if (lines.length && totals.pieces === null) warn('PIECES_NOT_STATED', 'The number of physical pieces is not stated on every line.');
  if (costing.documented_component_count && totals.pieces !== null && totals.pieces !== costing.documented_component_count) {
    warn('PIECE_COUNT_MISMATCH', `The invoice shows ${totals.pieces} physical pieces; the shipment documents state ${costing.documented_component_count}.`);
  }
  const invoiced = new Map();
  for (const l of lines) if (l.shipment_item_id) invoiced.set(l.shipment_item_id, (invoiced.get(l.shipment_item_id) || 0) + (l.quantity || 0));
  const differs = manifest.some((m) => (invoiced.get(m.shipment_item_id) || 0) !== m.quantity) || lines.some((l) => !l.shipment_item_id);
  if (lines.length && differs) warn('QUANTITY_DIFFERS_FROM_SHIPMENT', 'The invoice lines or quantities differ from the shipment manifest.');
  const paid = expenses.filter((e) => e.status === 'ACTIVE' && e.category === 'SUPPLIER_PURCHASE' && e.currency === invoice.currency);
  if (paid.length) {
    const sum = paid.reduce((a, e) => a + toMinor(e.amount), 0);
    if (sum !== toMinor(totals.merchandise)) warn('DIFFERS_FROM_SUPPLIER_PAYMENT', `Merchandise value is ${invoice.currency} ${totals.merchandise}; the recorded supplier payment is ${invoice.currency} ${fromMinor(sum)}.`);
  }
  if (h.charges?.shipping && toMinor(h.charges.shipping) > 0 && expenses.some((e) => e.status === 'ACTIVE' && e.category === 'FREIGHT' && e.treatment === 'SEPARATE')) {
    warn('SHIPPING_ON_INVOICE_AND_EXPENSE', 'This invoice charges shipping and a separate freight payment is also recorded. Check that freight is not counted twice.');
  }
  const unique = (list) => [...new Map(list.map((x) => [`${x.code}|${x.message}`, x])).values()];
  return { blockers: unique(blockers), warnings: unique(warnings), totals };
}

const mergeParty = (configured, fallback) => (configured && configured.name ? { ...fallback, ...configured } : fallback);

// The starting point of a new draft. Everything stays editable and never writes back to the shipment.
function prefill({ settings, shipment, manifest, costing, currency }) {
  const header = {
    seller: mergeParty(settings.seller, DEFAULT_SELLER),
    buyer: mergeParty(settings.buyer, DEFAULT_BUYER),
    consignee: null,
    ship_to: settings.ship_to || null,
    importer_of_record: null,
    shipment: {
      reference: shipment.reference_number || null,
      carrier: shipment.carrier || null,
      tracking: shipment.tracking_number || null,
      shipment_date: shipment.shipped_date || null,
      delivery_date: shipment.delivered_date || null,
      origin: shipment.source_location || null,
      destination: shipment.destination_location || null,
    },
    payment_terms: settings.payment_terms || null,
    charges: Object.fromEntries(CHARGES.map((c) => [c, null])),
    other_charges_label: null,
    notes: null,
    signatory: settings.signatory ? { ...settings.signatory, date: null } : null,
    presentation: 'ITEMIZED',
    aggregate_description: null,
  };
  // A recorded purchase cost is offered only when the invoice is in the same currency; it is never converted or guessed.
  const lines = manifest.map((m, i) => {
    const unit = currency === costing.purchase_currency && m.purchase_unit_cost !== null && m.purchase_unit_cost !== undefined ? m.purchase_unit_cost : null;
    const pieces = m.components_per_set || null;
    return {
      line_no: i + 1,
      shipment_item_id: m.shipment_item_id,
      artwork_id: m.artwork_id,
      sku: m.sku || null,
      description: pieces > 1 ? `${m.title} (set of ${pieces} pieces)` : m.title || '',
      size_label: m.size_label || null,
      quantity: m.quantity,
      components_per_set: pieces,
      total_components: pieces ? pieces * m.quantity : null,
      unit_value: unit,
      line_total: unit === null ? null : fromMinor(toMinor(unit) * m.quantity),
      unresolved: !pieces,
      unresolved_note: pieces ? null : 'Number of pieces per set not recorded.',
    };
  });
  return { header, lines };
}

// "INV  7 " and "inv 7" are the same invoice number.
const numberKey = (n) => String(n).trim().replace(/\s+/g, ' ').toLowerCase();

module.exports = { PARTIES, CHARGES, DEPARTED, DEFAULT_SELLER, DEFAULT_BUYER, cleanParty, cleanSignatory, cleanHeader, cleanLines, totalsOf, checkInvoice, prefill, numberKey };
