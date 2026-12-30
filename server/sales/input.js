'use strict';
// ARCH-POS-01: strict reading of sale requests. The server derives everything it can (titles, list prices, tax rates);
// only what a person decides is taken from the request.
const V = require('../invoicing/validate');
const { usState } = require('./usStates');
const { toMinor, fromMinor } = require('../invoicing/money');
const { chaseChannel } = require('./fees');

// A reason or a piece of evidence has to be readable: invisible characters are not counted, and punctuation alone says
// nothing.
const says = (text, least) => {
  const shown = String(text).replace(/[\p{Default_Ignorable_Code_Point}\p{Cf}\p{Cc}]/gu, '').trim();
  return shown.length >= least && /[\p{L}\p{N}]/u.test(shown);
};

const { InvError, invalid, blank } = V;
const LINE_TYPES = ['UNIT', 'MADE_TO_ORDER', 'CUSTOM', 'DELIVERY'];
const MAX_LINES = 100;

const cents = (value, label, opts) => {
  const s = V.amount(value, label, opts);
  return s === null ? null : toMinor(s);
};
const flag = (value, label) => {
  if (value === undefined || value === null) return false;
  if (typeof value !== 'boolean') throw invalid(`${label} must be true or false.`, label);
  return value;
};

function clientRequestId(value) {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]{8,64}$/.test(value)) {
    throw invalid('client_request_id must be 8 to 64 letters, digits, "-" or "_".', 'client_request_id');
  }
  return value;
}

function line(raw, index, { priceRequired = false } = {}) {
  const label = `Line ${index + 1}`;
  if (!raw || typeof raw !== 'object') throw invalid(`${label} is not a line.`, 'lines');
  const type = V.oneOf(raw.line_type, `${label} type`, LINE_TYPES);
  const out = {
    line_type: type,
    physical_inventory_id: type === 'UNIT' ? V.whole(raw.physical_inventory_id, `${label} piece`, 1, 999999999, { required: true }) : null,
    artwork_id: null,
    artwork_size_id: null,
    title: null,
    quantity: 1,
    unitMinor: cents(raw.unit_price, `${label} price`, { required: priceRequired }),
    discountMinor: cents(raw.discount_amount, `${label} discount`) || 0,
    discountReason: V.text(raw.discount_reason, `${label} discount reason`, 500),
  };
  if (type === 'MADE_TO_ORDER') {
    out.artwork_id = V.text(raw.artwork_id, `${label} artwork`, 50, { required: true });
    out.artwork_size_id = V.whole(raw.artwork_size_id, `${label} size`, 1, 999999999);
  }
  if (type === 'CUSTOM') out.title = V.text(raw.title, `${label} description`, 500, { required: true });
  if (type === 'DELIVERY') out.title = V.text(raw.title, `${label} description`, 500) || 'Delivery';
  if (type === 'CUSTOM' && !blank(raw.artwork_id)) out.artwork_id = V.text(raw.artwork_id, `${label} artwork`, 50);
  if (type === 'MADE_TO_ORDER' || type === 'CUSTOM') out.quantity = V.whole(raw.quantity, `${label} quantity`, 1, 1000) || 1;
  if (out.discountMinor > 0 && !out.discountReason) throw new InvError(400, 'DISCOUNT_REASON_REQUIRED', `${label}: give a reason for the discount.`, { field: 'discount_reason' });
  return out;
}

function lines(value, opts) {
  if (!Array.isArray(value) || value.length === 0) throw invalid('A sale needs at least one line.', 'lines');
  if (value.length > MAX_LINES) throw invalid(`A sale can have at most ${MAX_LINES} lines.`, 'lines');
  const out = value.map((l, i) => line(l, i, opts));
  const units = out.filter((l) => l.physical_inventory_id).map((l) => l.physical_inventory_id);
  if (new Set(units).size !== units.length) throw invalid('The same piece is on the sale twice.', 'lines');
  return out;
}

function customer(value) {
  const c = value && typeof value === 'object' ? value : {};
  const email = V.text(c.email, 'Customer email', 254);
  if (email && !/^[^\s@]+@[^\s@]+$/.test(email)) throw invalid('Customer email is not an email address.', 'email');
  return { name: V.text(c.name, 'Customer name', 255), email, phone: V.text(c.phone, 'Customer phone', 50) };
}

function shipTo(value) {
  const s = value && typeof value === 'object' ? value : {};
  const state = V.text(s.state, 'Delivery state', 2);
  return { state: state ? usState(state.toUpperCase(), 'Delivery state', 'delivery_state') : null, postal: V.text(s.postal, 'Delivery postal code', 12) };
}

// An identifier for where the document is filed. Links and paths are refused, so nothing here opens or exposes a file.
function documentRef(value) {
  const ref = V.text(value, 'Exemption document reference', 100, { required: true });
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{2,99}$/.test(ref)) {
    throw invalid('Exemption document reference must be 3 to 100 letters, digits, ".", "-" or "_": the document\'s identifier, not a link or file path.', 'exempt_document_ref');
  }
  return ref;
}

function exemption(body) {
  const exempt = flag(body.tax_exempt, 'tax_exempt');
  return {
    exempt,
    reference: exempt ? V.text(body.exempt_reference, 'Exemption reference', 100, { required: true }) : null,
    document: exempt ? documentRef(body.exempt_document_ref) : null,
  };
}

const locationId = (body, opts) => V.whole(body.tax_location_id, 'Tax location', 1, 999999999, opts);

// A new or edited cart.
function cart(body) {
  return {
    tax_location_id: locationId(body),
    customer: customer(body.customer),
    ship_to: shipTo(body.ship_to),
    exemption: exemption(body),
    lines: lines(body.lines),
  };
}

function newSale(body) {
  return { client_request_id: clientRequestId(body.client_request_id), channel: V.oneOf(body.channel, 'Channel', ['EXHIBITION', 'STORE']), ...cart(body) };
}

// A confirmed website request becoming a sale: what becomes of each requested piece, and where it is sold. The customer,
// the artworks and the quoted prices come from the request itself.
function requestSale(body) {
  if (!Array.isArray(body.items) || !body.items.length || body.items.length > MAX_LINES) throw invalid('List every item of the request.', 'items');
  const items = body.items.map((raw, i) => {
    const label = `Item ${i + 1}`;
    if (!raw || typeof raw !== 'object') throw invalid(`${label} is not an item.`, 'items');
    const unitList = raw.unit_ids === undefined || raw.unit_ids === null ? [] : raw.unit_ids;
    if (!Array.isArray(unitList) || unitList.length > MAX_LINES) throw invalid(`${label}: unit_ids must be a list of piece numbers.`, 'unit_ids');
    const out = {
      item_id: V.whole(raw.item_id, `${label} id`, 1, 999999999, { required: true }),
      include_reserved: flag(raw.include_reserved, 'include_reserved'),
      unit_ids: unitList.map((u) => V.whole(u, `${label} piece`, 1, 999999999, { required: true })),
      made_to_order: V.whole(raw.made_to_order, `${label} made to order`, 0, 999) || 0,
      not_sold: V.whole(raw.not_sold, `${label} not sold`, 0, 999) || 0,
      not_sold_reason: V.text(raw.not_sold_reason, `${label} reason`, 500),
      customer_agreed: flag(raw.customer_agreed, 'customer_agreed'),
      reserved_decision: raw.reserved_decision === undefined || raw.reserved_decision === null ? null : V.oneOf(raw.reserved_decision, `${label} decision on the reserved piece`, ['RELEASE', 'KEEP']),
      priceMinor: cents(raw.unit_price, `${label} price`),
      discountMinor: cents(raw.discount_amount, `${label} discount`) || 0,
      discountReason: V.text(raw.discount_reason, `${label} discount reason`, 500),
    };
    if (out.discountMinor > 0 && !out.discountReason) throw new InvError(400, 'DISCOUNT_REASON_REQUIRED', `${label}: give a reason for the discount.`, { field: 'discount_reason' });
    // Leaving a requested quantity out is the customer's agreement, written down; it is never an assumption.
    if (out.not_sold > 0) {
      if (!out.customer_agreed) throw new InvError(400, 'EXCLUSION_NOT_AGREED', `${label}: confirm that the customer agreed to leave ${out.not_sold} out.`, { field: 'customer_agreed' });
      if (!out.not_sold_reason || out.not_sold_reason.length < 5) throw new InvError(400, 'EXCLUSION_REASON_REQUIRED', `${label}: say why ${out.not_sold} are left out (at least 5 characters).`, { field: 'not_sold_reason' });
    }
    return out;
  });
  if (new Set(items.map((x) => x.item_id)).size !== items.length) throw invalid('An item is listed twice.', 'items');
  const units = items.flatMap((x) => x.unit_ids);
  if (new Set(units).size !== units.length) throw invalid('The same piece is chosen twice.', 'unit_ids');
  return {
    client_request_id: clientRequestId(body.client_request_id),
    tax_location_id: locationId(body, { required: true }),
    ship_to: shipTo(body.ship_to),
    exemption: exemption(body),
    confirm_us_sale: flag(body.confirm_us_sale, 'confirm_us_sale'),
    deliveryMinor: cents(body.delivery_charge, 'Delivery charge'),
    historical: body.historical === undefined || body.historical === null ? null : pastDetails(body.historical),
    items,
  };
}

// What makes a request a sale that already happened: its real date, the tax actually collected and each payment with its
// own date. Read the same way as the owner's existing past-sale entry.
function pastDetails(raw) {
  if (typeof raw !== 'object') throw invalid('The past sale details could not be read. Reload the page and enter them again.', 'historical');
  if (typeof raw.already_reported !== 'boolean') throw invalid('Choose whether this sale was already included in a filed tax return.', 'already_reported');
  return {
    sale_date: V.date(raw.sale_date, 'Sale date', { required: true }),
    already_reported: raw.already_reported,
    fulfilmentConfirmed: flag(raw.fulfilment_confirmed, 'fulfilment_confirmed'),
    stateTaxMinor: cents(raw.state_tax, 'State tax collected', { required: true }),
    localTaxMinor: cents(raw.local_tax, 'Local tax collected', { required: true }),
    payments: pastPayments(raw.payments),
  };
}

// Said once: closing what is left of a partly sold request.
function closeRequest(body) {
  return { note: V.text(body.note, 'Note', 500, { required: true }) };
}

function pastPayments(list) {
  if (!Array.isArray(list) || list.length > 20) throw invalid('List the payments received (at most 20).', 'payments');
  return list.map((p, i) => {
    const label = `Payment ${i + 1}`;
    const method = V.oneOf(p && p.method, `${label} method`, ['CASH', 'ZELLE', 'CHASE']);
    return {
      method,
      chase_channel: chaseChannel(method, p.chase_channel), // a past sale may not show how the card was taken
      amountMinor: cents(p.amount, `${label} amount`, { required: true, positive: true }),
      reference: V.text(p.reference, `${label} reference`, 100, { required: method !== 'CASH' }),
      received_date: V.date(p.received_date, `${label} date`),
    };
  });
}

// A sale that already happened: the money and tax are what was actually charged and collected.
function historicalSale(body) {
  if (typeof body.already_reported !== 'boolean') throw invalid('Choose whether this sale was already included in a filed tax return.', 'already_reported');
  const payments = pastPayments(body.payments);
  return {
    client_request_id: clientRequestId(body.client_request_id),
    sale_date: V.date(body.sale_date, 'Sale date', { required: true }),
    already_reported: body.already_reported,
    tax_location_id: locationId(body),
    stateTaxMinor: cents(body.state_tax, 'State tax collected', { required: true }),
    localTaxMinor: cents(body.local_tax, 'Local tax collected', { required: true }),
    customer: customer(body.customer),
    ship_to: shipTo(body.ship_to),
    exemption: exemption(body),
    lines: lines(body.lines, { priceRequired: true }),
    payments,
  };
}

// Money received, and money sent back. A reference is only asked for where the method has one.
function moneyEntry(body) {
  const id = clientRequestId(body.client_request_id);
  if (id.length > 56) throw invalid('client_request_id must be at most 56 characters for a payment.', 'client_request_id');
  const method = V.oneOf(body.method, 'Payment method', ['CASH', 'ZELLE', 'CHASE']);
  return {
    client_request_id: id,
    method,
    amountMinor: cents(body.amount, 'Amount', { required: true, positive: true }),
    reference: method === 'CASH' ? null : V.text(body.reference, 'Reference', 100),
    note: V.text(body.note, 'Note', 1000),
  };
}
// cash_tendered is what the customer handed over when change was given back; amount is what was kept.
function payment(body) {
  const entry = moneyEntry(body);
  const tendered = cents(body.cash_tendered, 'Cash handed over');
  if (tendered !== null && entry.method !== 'CASH') throw invalid('Cash handed over is only for cash payments.', 'cash_tendered');
  if (tendered !== null && tendered < entry.amountMinor) throw invalid('Cash handed over cannot be less than the amount kept.', 'cash_tendered');
  const evidence = V.text(body.duplicate_evidence, 'Evidence', 1000);
  if (evidence && !says(evidence, 10)) throw invalid('Enter what shows this is a separate payment (at least 10 characters).', 'duplicate_evidence');
  return {
    ...entry,
    chase_channel: chaseChannel(entry.method, body.chase_channel, { required: true }),
    changeMinor: tendered === null ? 0 : tendered - entry.amountMinor,
    received_date: V.date(body.received_date, 'Date received'),
    // Required: what the screen had seen when this was typed, so a late or out-of-date request is never recorded.
    entries_seen: V.whole(body.entries_seen, 'entries_seen', 0, 999999, { required: true }),
    recordExcess: flag(body.record_excess_as_overpayment, 'record_excess_as_overpayment'),
    evidence,
  };
}

// The owner's answer on a possible duplicate.
const decision = (body) => ({
  note: V.text(body.note, 'Note', 1000, { required: true }),
  recordExcess: flag(body.record_excess_as_overpayment, 'record_excess_as_overpayment'),
});

function fees(body) {
  const fee = (value, label) => {
    const cents_ = cents(value, label);
    if (cents_ !== null && cents_ < 0) throw invalid(`${label} cannot be negative.`, label);
    return cents_ === null ? null : fromMinor(cents_);
  };
  const out = { estimated: fee(body.fee_estimated, 'Estimated fee'), actual: fee(body.fee_actual, 'Actual fee') };
  if (out.estimated === null && out.actual === null) throw invalid('Enter the estimated fee, the actual fee, or both.', 'fee_estimated');
  return out;
}

// POS-9. Money sent back: what was sent, how, the day it really went, and why. The entry count is what the screen had seen.
const reasonText = (value, label = 'Reason') => {
  const t = V.text(value, label, 1000, { required: true });
  if (!says(t, 5)) throw invalid(`${label}: say a little more (at least 5 characters).`, label);
  return t;
};
function refundEntry(body) {
  return {
    ...moneyEntry(body),
    reason: reasonText(body.reason, 'Reason for the refund'),
    refunded_date: V.date(body.refunded_date, 'Date the money was returned'),
    entries_seen: V.whole(body.entries_seen, 'entries_seen', 0, 999999, { required: true }),
    override: flag(body.override_non_refundable, 'override_non_refundable'),
    // Money goes back by the method it came by; another method is the owner's recorded exception, with its reason.
    methodException: body.method_exception === undefined || body.method_exception === null || body.method_exception === '' ? null : reasonText(body.method_exception, 'Reason for returning it another way'),
  };
}

// Voiding an entry: the reason, and for money returned by mistake the evidence and the owner's confirmation that no money moved.
function voidRequest(body) {
  const evidence = V.text(body.evidence, 'Evidence', 1000) || null;
  if (evidence && !says(evidence, 10)) throw invalid('Enter what shows that no money moved (at least 10 characters).', 'evidence');
  return { reason: V.text(body.reason, 'Reason', 1000, { required: true }), evidence, confirmedNoMoneyMoved: body.confirm_no_money_moved === true };
}

// A return or a kept deposit entered by mistake: the reason, what shows it was a mistake, and the owner's confirmation.
function reversal(body) {
  if (body.confirm !== true) throw invalid('Confirm that this was entered by mistake.', 'confirm');
  const evidence = reasonText(body.evidence, 'What shows it was a mistake');
  if (!says(evidence, 10)) throw invalid('Enter what shows it was a mistake (at least 10 characters).', 'evidence');
  return {
    client_request_id: clientRequestId(body.client_request_id),
    reason: reasonText(body.reason, 'Reason'),
    evidence,
    entries_seen: V.whole(body.entries_seen, 'entries_seen', 0, 999999, { required: true }),
  };
}

// A return, an allowance (part of the price given back, goods kept) or the reversal of a whole sale entered wrongly.
function returnRequest(body, { forPreview = false } = {}) {
  const kind = V.oneOf(body.kind || 'RETURN', 'Kind', ['RETURN', 'ALLOWANCE', 'CORRECTION']);
  const raw = Array.isArray(body.items) ? body.items : [];
  if (raw.length > MAX_LINES) throw invalid('Too many lines.', 'items');
  const items = kind === 'CORRECTION' ? [] : raw.map((item, i) => {
    const label = `Item ${i + 1}`;
    if (!item || typeof item !== 'object') throw invalid(`${label} is not valid.`, 'items');
    const line_id = V.id(item.line_id, `${label} line`);
    if (kind === 'ALLOWANCE') return { line_id, amount: cents(item.amount, `${label} amount`, { required: true, positive: true }) };
    return { line_id, quantity: V.whole(item.quantity === undefined ? 1 : item.quantity, `${label} quantity`, 1, 100000, { required: true }) };
  });
  if (kind !== 'CORRECTION' && !items.length) throw invalid('Choose at least one line.', 'items');
  const out = { kind, items, returned_on: V.date(body.returned_on, 'Date of the return') };
  if (forPreview) return out;
  return {
    ...out,
    client_request_id: clientRequestId(body.client_request_id),
    reason: reasonText(body.reason, 'Reason for the return'),
    entries_seen: V.whole(body.entries_seen, 'entries_seen', 0, 999999, { required: true }),
    confirm: body.confirm === true,
  };
}

// A deposit the owner keeps. The owner says so twice: the amount, and the confirmation.
function forfeiture(body) {
  const id = clientRequestId(body.client_request_id);
  if (body.confirm !== true) throw invalid('Confirm that you are retaining this money.', 'confirm');
  return {
    client_request_id: id,
    amountMinor: cents(body.amount, 'Amount retained', { required: true, positive: true }),
    reason: reasonText(body.reason, 'Reason for retaining the deposit'),
    forfeited_on: V.date(body.forfeited_on, 'Date'),
    entries_seen: V.whole(body.entries_seen, 'entries_seen', 0, 999999, { required: true }),
    override: flag(body.override_terms, 'override_terms'),
    agreement: customerAgreement(body.customer_agreement),
  };
}
// ARCH-POS-14 (D-1): the customer's agreement to the amount the owner retains, where non-refundable terms were not agreed
// before the money was paid. The date, how they agreed, the amount, and their words or where the evidence is.
const AGREEMENT_CHANNELS = ['IN_PERSON', 'PHONE', 'TEXT_MESSAGE', 'EMAIL', 'SIGNED_NOTE', 'OTHER'];
function customerAgreement(value) {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'object' || Array.isArray(value)) throw invalid('Enter the customer’s agreement.', 'customer_agreement');
  const words = V.text(value.words, 'What the customer said', 1000) || null;
  const reference = V.text(value.evidence_reference, 'Where the evidence is', 500) || null;
  if (words && !says(words, 10)) throw invalid('What the customer said: enter at least 10 characters.', 'words');
  if (reference && !says(reference, 10)) throw invalid('Where the evidence is: enter at least 10 characters.', 'evidence_reference');
  if (!words && !reference) throw invalid('Enter what the customer said, or where the evidence of their agreement is.', 'words');
  return {
    agreed_on: V.date(value.agreed_on, 'Date the customer agreed', { required: true }),
    channel: V.oneOf(value.channel, 'How the customer agreed', AGREEMENT_CHANNELS),
    amountMinor: cents(value.amount, 'Amount the customer agreed to', { required: true, positive: true }),
    words,
    evidence_reference: reference,
  };
}
// What shows that the customer agreed, where the agreement was made after they had paid; and what supports keeping money
// that nothing says is non-refundable.
function supporting(value) {
  const evidence = V.text(value, 'Evidence', 1000) || null;
  if (evidence && !says(evidence, 10)) throw invalid('Evidence: say what shows or supports this (at least 10 characters).', 'evidence');
  return evidence;
}
function depositTerms(body) {
  const terms = body.terms === 'NONE' || body.terms === null ? null : V.oneOf(body.terms, 'Terms', ['REFUNDABLE', 'NON_REFUNDABLE']);
  const note = terms ? V.text(body.note, 'What the customer was told', 500, { required: true }) : null;
  if (terms && !says(note, 2)) throw invalid('What the customer was told needs words or numbers.', 'note');
  return {
    terms,
    note,
    // The day the customer agreed, and the owner's confirmation that they did: needed to change terms or record them late.
    agreedOn: V.date(body.agreed_on, 'Day the customer agreed'),
    confirmed: body.confirm_customer_agreed === true,
    evidence: supporting(body.evidence),
    entries_seen: V.whole(body.entries_seen, 'entries_seen', 0, 999999, { required: true }),
  };
}
function taxReview(body) {
  return { note: reasonText(body.note, 'What was decided'), adjustmentMinor: cents(body.tax_adjustment, 'Tax adjustment', { positive: false }) };
}
// A corrected receipt: the English wording that replaces what was confirmed, and why.
function receiptCorrection(body) {
  const wording = Array.isArray(body.wording) ? body.wording : [];
  return {
    reason: reasonText(body.reason, 'Reason for the correction'),
    wording: wording.map((w) => ({ original: String((w && w.original) || ''), english: String((w && w.english) || '') })),
    confirmed: body.confirmed === true,
  };
}

module.exports = { newSale, cart, requestSale, closeRequest, historicalSale, locationId, clientRequestId, payment, moneyReturned: refundEntry, fees, decision,
  returnRequest, forfeiture, depositTerms, taxReview, receiptCorrection, voidRequest, reversal };
