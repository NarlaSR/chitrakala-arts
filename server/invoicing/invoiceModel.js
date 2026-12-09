'use strict';
// ARCH-INV-11: the content of a supplier commercial invoice (pure; no database).
//
// Values on an invoice are what was actually agreed with the supplier. Nothing here reads catalogue, tiered or quoted
// selling prices; a line value is either the supplier purchase cost recorded on the shipment line or what the admin types.
const crypto = require('crypto');
const V = require('./validate');
const { toMinor, fromMinor } = require('./money');
const { componentsBasis, setCondition } = require('./landedCost');
const { unprintable, codePoint } = require('./pdf');
const { isCountry } = require('./countries');

const PARTIES = ['seller', 'buyer', 'consignee', 'ship_to', 'importer_of_record'];
const CHARGES = ['packaging', 'shipping', 'insurance', 'other'];
const MAX_LINES = 200;
// The two business names named in the ARCH-INV-11 specification. Addresses, tax ids and people are never built in; they
// are configured in the invoice settings or typed on the invoice.
const DEFAULT_SELLER = { name: 'Chitrakala Sanskriti', trade_name: null, address_lines: [], country: 'India', tax_id: null, contact: null };
const DEFAULT_BUYER = { name: 'Sainar Ventures Group LLC', trade_name: 'Sainar Chitrakala Ventures', address_lines: [], country: null, tax_id: null, contact: null };
const DEPARTED = ['SHIPPED', 'IN_TRANSIT', 'CUSTOMS', 'DELIVERED', 'CLOSED'];
const ISSUER_TYPES = ['BUYER_PREPARED', 'SUPPLIER_AUTHORIZED'];
const INTENDED_USES = ['INTERNAL_RECORD', 'CUSTOMS'];
const INCOTERMS = ['EXW', 'FCA', 'CPT', 'CIP', 'DAP', 'DPU', 'DDP', 'FAS', 'FOB', 'CFR', 'CIF']; // Incoterms 2020

// An HS / HTS classification as written by the supplier or customs broker: 6 to 10 digits, dots or spaces allowed.
// It is never derived from the artwork category.
function hsCode(value, label) {
  const s = V.text(value, label, 20);
  if (s === null) return null;
  const digits = s.replace(/[.\s]/g, '');
  if (!/^\d{6,10}$/.test(digits) || !/^[\d.\s]+$/.test(s)) throw V.invalid(`${label} must have 6 to 10 digits (dots allowed), as given by the supplier or customs broker.`, label);
  return s;
}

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
  header.packages = V.whole(input.packages, 'Number of shipping packages', 1, 100000);
  header.gross_weight = V.weight(input.gross_weight, 'Gross weight');
  header.gross_weight_unit = header.gross_weight ? V.oneOf(input.gross_weight_unit, 'Gross weight unit', ['kg', 'lb']) : null;
  header.incoterms = V.oneOf(input.incoterms, 'Delivery terms (Incoterms)', INCOTERMS, { required: false });
  header.incoterms_place = V.text(input.incoterms_place, 'Delivery terms place', 100);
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
      hs_code: hsCode(l.hs_code, `${at} HS / HTS code`),
      country_of_origin: V.text(l.country_of_origin, `${at} country of origin`, 100),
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

// Every piece of text an invoice can put on its PDF, with the words that tell the admin where to correct it.
const words = (key) => String(key).replace(/_/g, ' ');
function printedText(invoice, lines, notes) {
  const out = [];
  const walk = (value, where) => {
    if (typeof value === 'string') out.push([where, value]);
    else if (value && typeof value === 'object') {
      Object.entries(value).forEach(([k, v]) => walk(v, Array.isArray(value) ? where : `${where} ${words(k)}`.trim()));
    }
  };
  walk(invoice.header || {}, '');
  out.push(['invoice number', invoice.invoice_number], ['supplier approval reference', invoice.supplier_approval_reference]);
  // A single summary line replaces the individual lines on the PDF.
  if (invoice.header?.presentation !== 'AGGREGATED') {
    lines.forEach((l, i) => {
      for (const k of ['description', 'sku', 'size_label', 'hs_code', 'country_of_origin']) out.push([`${words(k === 'size_label' ? 'size' : k)} on line ${i + 1}`, l[k]]);
      if (l.unresolved) out.push([`open question on line ${i + 1}`, l.unresolved_note]);
    });
  }
  for (const n of notes) out.push(['condition note (packing record, section 2)', `${n.description} ${n.text}`]);
  return out;
}

function unprintableMessage(fields) {
  const found = [];
  for (const [where, value] of fields) {
    const bad = unprintable([value]);
    if (bad.length) found.push(`${where}: ${bad.slice(0, 6).map((c) => `${c} (${codePoint(c)})`).join(' ')}`);
  }
  if (!found.length) return null;
  return `These characters cannot be printed on the PDF and would be lost, so the invoice cannot be issued. ${found.slice(0, 8).join('; ')}${found.length > 8 ? `; and ${found.length - 8} more field(s)` : ''}. The PDF prints Latin, Greek and Cyrillic letters, Devanagari (Hindi) and the rupee sign: rewrite those fields.`;
}

// Who stands behind an invoice. A revision's issuer follows from its type: an internal correction is the buyer's,
// an amendment is the supplier's.
function readIssuer(body, invoice) {
  const revisionType = invoice.revision > 0 ? (body.revision_type ?? invoice.revision_type) : null;
  const issuerType = invoice.revision > 0
    ? (revisionType === 'SUPPLIER_AMENDMENT' ? 'SUPPLIER_AUTHORIZED' : 'BUYER_PREPARED')
    : V.oneOf(body.issuer_type ?? invoice.issuer_type ?? 'BUYER_PREPARED', 'Who issues this invoice', ISSUER_TYPES);
  return {
    issuer_type: issuerType,
    intended_use: V.oneOf(body.intended_use ?? invoice.intended_use ?? 'INTERNAL_RECORD', 'Intended use', INTENDED_USES),
  };
}

// The customs details an invoice lacks (empty list = complete).
function missingCustomsDetails(h, lines) {
  const missing = [];
  const noHs = lines.map((l, i) => (l.hs_code ? null : i + 1)).filter(Boolean);
  const noOrigin = lines.map((l, i) => (l.country_of_origin ? null : i + 1)).filter(Boolean);
  if (noHs.length) missing.push(`HS / HTS code on line ${noHs.join(', ')}`);
  if (noOrigin.length) missing.push(`country of origin on line ${noOrigin.join(', ')}`);
  if (!h.packages) missing.push('number of shipping packages');
  if (!h.gross_weight) missing.push('gross weight');
  if (!h.incoterms) missing.push('delivery terms (Incoterms)');
  return missing;
}

// Shipment lines are named as the costing screen lists them, so the admin knows which ones to correct.
const lineName = (manifest, i) => `shipment line ${i + 1} (${[manifest[i].title, manifest[i].size_label].filter(Boolean).join(', ')})`;
const lineNames = (manifest, indexes) => indexes.map((i) => lineName(manifest, i)).join('; ');
const indexesWhere = (list, test) => list.map((x, i) => (test(x, i) ? i : null)).filter((i) => i !== null);

// An invoice line whose pieces do not follow from the shipment line it points at.
function piecesDiffer(line, item) {
  if (!item || !item.components_per_set || !line.quantity) return false;
  if (line.components_per_set && line.components_per_set !== item.components_per_set) return true;
  return !!line.total_components && line.total_components !== item.components_per_set * line.quantity;
}

/**
 * What the invoice may say about the condition of the goods it lists. "COMPLETE" is claimed only when the piece counts are
 * verified, nothing on the invoiced shipment lines is incomplete or damaged, and the invoice lines agree with them.
 * `key` changes whenever the underlying records change, so an acknowledgement cannot be applied to different facts.
 */
function conditionOf(lines, manifest, costing) {
  const verified = setCondition(manifest, costing).verified;
  const items = new Map(manifest.map((m) => [m.shipment_item_id, m]));
  const invoiced = new Map();
  for (const l of lines) if (items.has(l.shipment_item_id)) invoiced.set(l.shipment_item_id, (invoiced.get(l.shipment_item_id) || 0) + (l.quantity || 0));

  const notes = [];
  let affectedSets = 0;
  let missingPieces = 0;
  let exact = true; // the invoiced quantities are exactly those of the affected shipment lines
  let flagged = false;
  for (const [id, quantity] of invoiced) {
    const m = items.get(id);
    const incomplete = m.incomplete_sets || 0;
    const missing = m.missing_components || 0;
    // B5: damage recorded in inventory after arrival does not show the condition when shipped. Until the packing record has
    // been verified again, the PDF says so instead of claiming the sets are complete.
    const unknown = !verified && (m.receipt_damage_units || 0) > 0;
    if (!incomplete && !missing && !unknown) continue;
    if (incomplete || missing) {
      flagged = true;
      if (quantity !== m.quantity) exact = false;
      affectedSets += incomplete;
      missingPieces += missing;
    }
    const index = lines.findIndex((l) => l.shipment_item_id === id);
    const parts = [];
    // B4: missing pieces were never shipped and damaged pieces were; the packing record counts them together, so the PDF
    // never states either number as shipped.
    if (incomplete || missing) parts.push(`${incomplete} of ${m.quantity} artwork(s)/set(s) incomplete or damaged; ${missing} piece(s) recorded as missing or damaged. The record does not show how many of those pieces were shipped damaged and how many were not shipped.`);
    if (m.condition_note) parts.push(m.condition_note);
    if (unknown) parts.push('Inventory recorded damage after arrival; the condition when shipped has not been verified.');
    notes.push({ line_no: index + 1, description: lines[index].description || m.title || '', text: parts.join(' ') });
  }
  const comparable = lines.length > 0 && lines.every((l) => items.has(l.shipment_item_id) && l.quantity && !piecesDiffer(l, items.get(l.shipment_item_id)))
    && [...invoiced].every(([id, quantity]) => quantity <= items.get(id).quantity);
  const completeness = flagged ? 'INCOMPLETE' : verified && comparable ? 'COMPLETE' : 'NOT_VERIFIED';
  const facts = [verified, componentsBasis(manifest), manifest.map((m) => [m.shipment_item_id, m.condition_note || ''])];
  return {
    completeness,
    verified,
    counts: flagged && exact && comparable ? { sets_incomplete_or_damaged: affectedSets, pieces_missing_or_damaged: missingPieces } : null,
    notes,
    key: crypto.createHash('sha256').update(JSON.stringify(facts)).digest('hex'),
  };
}

// D2 / D4: what the shipment's piece, damage and set records allow. For customs use anything unresolved or inconsistent
// blocks issue; for an internal record it is a warning the administrator must acknowledge. Documented incomplete or damaged
// sets do not block: the goods stay on the invoice and the PDF states their condition.
function checkSets({ customs, lines, manifest, costing, block, warn, notice }) {
  const strict = customs ? block : warn;
  const facts = setCondition(manifest, costing);
  // B5: only the packing record describes the condition at shipment. Damage that inventory recorded after arrival (before
  // the unit was first made available) does not, so it requires an explicit verification; later storage damage is ignored.
  const receipt = indexesWhere(manifest, (m) => (m.receipt_damage_units || 0) > 0);
  if (manifest.length && !facts.verified) {
    const blank = indexesWhere(manifest, (m) => !m.components_per_set);
    const why = blank.length ? `the number of pieces is not recorded on ${lineNames(manifest, blank)}`
      : costing.components_verified_basis ? 'quantities, piece counts or damage records changed after they were verified'
        : 'the piece counts have not been confirmed against the packing list';
    const unknown = receipt.length ? ` Inventory recorded damage after arrival on ${lineNames(manifest, receipt)}. That does not show the condition when shipped: check the packing record and confirm it again.` : '';
    strict('SETS_NOT_VERIFIED', `Sets not verified: ${why}.${unknown} ${customs ? 'Record and verify them in section 2 before issuing for customs use.' : 'The invoice will not state that the sets are complete.'}`);
  } else if (receipt.length) {
    notice('RECEIPT_DAMAGE_RECORDED', `Inventory recorded damage after arrival on ${lineNames(manifest, receipt)}. The invoice states the condition of the verified packing record, not the current inventory status.`);
  }
  const inconsistent = indexesWhere(manifest, (m) => (m.missing_components || 0) < (m.incomplete_sets || 0) || ((m.missing_components || 0) > 0 && !m.incomplete_sets) || ((m.incomplete_sets || 0) > 0 && !m.condition_note));
  if (inconsistent.length) strict('SET_RECORD_INCONSISTENT', `Incomplete or damaged sets are not fully described on ${lineNames(manifest, inconsistent)}: record how many pieces are missing or damaged (at least one per affected set) and describe the condition.`);
  const affected = indexesWhere(manifest, (m) => (m.incomplete_sets || 0) > 0 || (m.missing_components || 0) > 0);
  if (affected.length) {
    const each = affected.map((i) => `${lineName(manifest, i)}: ${manifest[i].incomplete_sets || 0} of ${manifest[i].quantity} set(s) incomplete or damaged, ${manifest[i].missing_components || 0} piece(s) recorded as missing or damaged`);
    if (customs) {
      // B4: a missing piece was not shipped and a damaged one was, but the packing record counts them together. A customs
      // invoice cannot say which, so it is blocked until the record can keep them apart.
      block('SET_CONDITION_NOT_SEPARABLE', `The packing record counts missing and damaged pieces together, so it cannot show which pieces were shipped damaged and which were not shipped: ${each.join('; ')}. A customs invoice cannot state the goods accurately until they are recorded separately. Do not change the record only to get past this check. An internal record can still be issued, with the condition stated and acknowledged.`);
    } else {
      warn('SETS_INCOMPLETE', `Not all sets are complete (${facts.verified ? `${facts.complete} of ${facts.sets} verified complete` : 'completeness not verified'}). Affected: ${each.join('; ')}. The record does not show which of those pieces were shipped damaged and which were not shipped. The goods stay on the invoice and the PDF states their condition.`);
    }
  }
  const items = new Map(manifest.map((m) => [m.shipment_item_id, m]));
  const differ = indexesWhere(lines, (l) => piecesDiffer(l, items.get(l.shipment_item_id)));
  if (differ.length) strict('INVOICE_PIECES_DIFFER', `The pieces on invoice line ${differ.map((i) => i + 1).join(', ')} differ from the shipment record. Correct the invoice line or the shipment's piece count.`);
}

/**
 * What stops an invoice being issued (blockers), what the admin must look at and acknowledge (warnings), and what is
 * only pointed out (notices: no acknowledgement needed, e.g. customs details missing on an internal record).
 * invoice: { invoice_number, issue_date, currency, header, revision, revision_type, supplier_approval_reference, issuer_type, intended_use }
 */
function checkInvoice({ invoice, lines, shipment, manifest, costing, expenses, today, customsElsewhere = null }) {
  const blockers = [];
  const warnings = [];
  const notices = [];
  const block = (code, message) => blockers.push({ code, message });
  const warn = (code, message) => warnings.push({ code, message });
  const notice = (code, message) => notices.push({ code, message });
  const h = invoice.header || {};
  const totals = totalsOf(h, lines);

  const customs = invoice.intended_use === 'CUSTOMS';
  if (customs && invoice.issuer_type !== 'SUPPLIER_AUTHORIZED') block('CUSTOMS_NEEDS_SUPPLIER_AUTHORIZATION', "An invoice for customs use must be issued with the supplier's authorization. A buyer-prepared record is for internal use only.");
  if (!invoice.revision && invoice.issuer_type === 'SUPPLIER_AUTHORIZED' && !invoice.supplier_approval_reference) block('MISSING_SUPPLIER_AUTHORIZATION', "Enter the reference of the supplier's authorization (for example their signed invoice or approval e-mail).");
  // B2: one customs invoice lifecycle per shipment. A series that has issued a customs version owns it for good, so a second
  // customs invoice cannot be started with an "additional invoice" reason; the first is corrected by revision.
  if (customs && customsElsewhere) {
    block('CUSTOMS_INVOICE_ALREADY_EXISTS', `This shipment already has a customs invoice (number ${customsElsewhere.invoice_number}, ${String(customsElsewhere.status).toLowerCase()}). Only one customs invoice is allowed per shipment: correct that one with a revision. This invoice can be issued as an internal record instead.`);
  }
  const missing = missingCustomsDetails(h, lines);
  if (missing.length && customs) block('CUSTOMS_DETAILS_MISSING', `Needed for customs use: ${missing.join('; ')}.`);
  else if (missing.length) notices.push({ code: 'CUSTOMS_DETAILS_MISSING', message: `Not complete for customs use (fine for an internal record): ${missing.join('; ')}.` });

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
  const condition = conditionOf(lines, manifest, costing);
  const unprintableText = unprintableMessage(printedText(invoice, lines, condition.notes));
  if (unprintableText) block('UNPRINTABLE_CHARACTERS', unprintableText);
  // Customs needs a country, not free text.
  const badOrigin = customs ? indexesWhere(lines, (l) => l.country_of_origin && !isCountry(l.country_of_origin)) : [];
  if (badOrigin.length) block('ORIGIN_NOT_RECOGNISED', `Country of origin is not a recognised country on ${badOrigin.map((i) => `line ${i + 1} ("${lines[i].country_of_origin}")`).join(', ')}. For customs use enter the country's English name (for example India) or its two-letter ISO code.`);
  if (shipment.status === 'CANCELLED') block('SHIPMENT_CANCELLED', 'This shipment is cancelled.');

  if (invoice.issue_date && today && invoice.issue_date > today) warn('ISSUE_DATE_IN_FUTURE', 'The issue date is in the future.');
  const strict = customs ? block : warn;
  checkSets({ customs, lines, manifest, costing, block, warn, notice });
  if (lines.length && totals.pieces === null) strict('PIECES_NOT_STATED', 'The number of physical pieces is not stated on every line.');
  if (costing.declared_merchandise_quantity && totals.pieces !== null && totals.pieces !== costing.declared_merchandise_quantity) {
    const message = `Documentation exception: the invoice shows ${totals.pieces} physical pieces; the shipment documents declare ${costing.declared_merchandise_quantity} merchandise pieces.`;
    // For customs use an unexplained difference is unresolved; an explained one is reviewed and acknowledged.
    if (customs && !costing.quantity_exception_note) block('DECLARED_QUANTITY_DIFFERS', `${message} Record the explanation in section 2 before issuing for customs use.`);
    else warn('DECLARED_QUANTITY_DIFFERS', message);
  }
  if (h.packages && costing.package_count && h.packages !== costing.package_count) {
    warn('PACKAGES_DIFFER', `The invoice states ${h.packages} shipping package(s); the shipment records ${costing.package_count}.`);
  }
  // B1: the invoice must match the shipment's manifest exactly: nothing missing, nothing extra, no other quantity. A line
  // that points at an item no longer on the shipment (removed after the draft was saved) is extra, like a free-standing one.
  const onShipment = new Set(manifest.map((m) => m.shipment_item_id));
  const invoiced = new Map();
  for (const l of lines) if (onShipment.has(l.shipment_item_id)) invoiced.set(l.shipment_item_id, (invoiced.get(l.shipment_item_id) || 0) + (l.quantity || 0));
  const extra = indexesWhere(lines, (l) => !onShipment.has(l.shipment_item_id));
  const where = indexesWhere(manifest, (m) => (invoiced.get(m.shipment_item_id) || 0) !== m.quantity);
  if (lines.length && (where.length || extra.length)) {
    const parts = [];
    if (where.length) parts.push(`lines or quantities that differ: ${lineNames(manifest, where)}`);
    if (extra.length) parts.push(`invoice line ${extra.map((i) => i + 1).join(', ')} ${extra.length > 1 ? 'are' : 'is'} not on the shipment`);
    strict('QUANTITY_DIFFERS_FROM_SHIPMENT', `The invoice differs from the shipment manifest (${parts.join('; ')}).${customs ? ' A customs invoice must list exactly the shipment\'s verified items and quantities.' : ''}`);
  }
  const paid = expenses.filter((e) => e.status === 'ACTIVE' && e.category === 'SUPPLIER_PURCHASE' && e.currency === invoice.currency);
  if (paid.length) {
    const sum = paid.reduce((a, e) => a + toMinor(e.amount), 0);
    if (sum !== toMinor(totals.merchandise)) warn('DIFFERS_FROM_SUPPLIER_PAYMENT', `Merchandise value is ${invoice.currency} ${totals.merchandise}; the recorded supplier payment is ${invoice.currency} ${fromMinor(sum)}.`);
  }
  if (h.charges?.shipping && toMinor(h.charges.shipping) > 0 && expenses.some((e) => e.status === 'ACTIVE' && e.category === 'FREIGHT' && e.treatment === 'SEPARATE')) {
    warn('SHIPPING_ON_INVOICE_AND_EXPENSE', 'This invoice charges shipping and a separate freight payment is also recorded. Check that freight is not counted twice.');
  }
  const unique = (list) => [...new Map(list.map((x) => [`${x.code}|${x.message}`, x])).values()];
  return { blockers: unique(blockers), warnings: unique(warnings), notices: unique(notices), totals, condition, set_condition: { ...setCondition(manifest, costing), key: condition.key } };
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
    // Only what is recorded for the shipment is offered. Incoterms, HS codes and origin are never assumed.
    packages: costing.package_count || null,
    gross_weight: costing.gross_weight === null || costing.gross_weight === undefined ? null : String(costing.gross_weight).replace(/(\.\d*?)0+$/, '$1').replace(/\.$/, ''),
    gross_weight_unit: costing.gross_weight ? costing.gross_weight_unit : null,
    incoterms: null,
    incoterms_place: null,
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
      hs_code: null,
      country_of_origin: null,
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

/**
 * B3: how much of the shipment an invoice covers, counted from the invoice lines that point at shipment lines.
 * FULL (exactly the shipment), PARTIAL (less, every line matched), NOT_ESTABLISHED (less, and some invoice lines match no
 * shipment line, so the rest cannot be attributed) or DIFFERS (all of it, but also lines or quantities the shipment does not have).
 */
function coverageOf(lines, manifest) {
  const items = new Map(manifest.map((m) => [m.shipment_item_id, m]));
  const invoiced = new Map();
  let unmatched = 0;
  for (const l of lines) {
    if (items.has(l.shipment_item_id)) invoiced.set(l.shipment_item_id, (invoiced.get(l.shipment_item_id) || 0) + (l.quantity || 0));
    else unmatched += 1;
  }
  let setsCovered = 0;
  let setsExtra = 0;
  let linesFull = 0;
  let linesPart = 0;
  for (const m of manifest) {
    const n = invoiced.get(m.shipment_item_id) || 0;
    setsCovered += Math.min(n, m.quantity);
    setsExtra += Math.max(0, n - m.quantity);
    if (n >= m.quantity) linesFull += 1;
    else if (n > 0) linesPart += 1;
  }
  const setsTotal = manifest.reduce((a, m) => a + m.quantity, 0);
  const state = manifest.length > 0 && setsCovered === setsTotal && !unmatched && !setsExtra ? 'FULL'
    : setsCovered < setsTotal ? (unmatched ? 'NOT_ESTABLISHED' : 'PARTIAL') : 'DIFFERS';
  return { state, lines_total: manifest.length, lines_full: linesFull, lines_part: linesPart, sets_total: setsTotal, sets_covered: setsCovered, sets_extra: setsExtra, unmatched_lines: unmatched };
}

// "INV  7 " and "inv 7" are the same invoice number.
const numberKey = (n) => String(n).trim().replace(/\s+/g, ' ').toLowerCase();

module.exports = {
  PARTIES, CHARGES, DEPARTED, DEFAULT_SELLER, DEFAULT_BUYER, ISSUER_TYPES, INTENDED_USES, INCOTERMS,
  cleanParty, cleanSignatory, cleanHeader, cleanLines, totalsOf, checkInvoice, conditionOf, coverageOf, readIssuer, missingCustomsDetails, prefill, numberKey,
};
