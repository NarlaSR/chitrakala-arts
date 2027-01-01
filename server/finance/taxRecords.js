'use strict';
// ARCH-POS-01 (POS-12): what the owner records about tax: returns filed, money paid to the state, purchases reviewed for use
// tax and adjustments to the tax due. Nothing here sends anything to the state or moves money. A filing is never changed: a
// later version is a new revision. A wrong payment, use tax entry or adjustment is reversed with a reason, and a filing
// recorded by mistake is withdrawn with one: it stays on record and no longer counts.
const crypto = require('node:crypto');
const V = require('../invoicing/validate');
const { toMinor, fromMinor } = require('../invoicing/money');
const { clientRequestId } = require('../sales/input');
const { stable } = require('./capture');
const { signed, out, sum } = require('./amounts');
const tax = require('./taxReport');
const { maskNote, maskText } = require('./redact');
const { dayText } = require('./amounts');

const { invalid, InvError } = V;
const refuse = (status, code, message, extra) => { throw new InvError(status, code, message, extra); };
const rowsOf = async (q, sql, params) => (await q.query(sql, params)).rows;
const first = async (q, sql, params) => (await rowsOf(q, sql, params))[0];
const fingerprint = (value) => crypto.createHash('sha256').update(stable(value)).digest('hex');

const BASES = ['ACCRUAL', 'CASH'];
// Filings that stand, without those withdrawn as recorded by mistake.
const standingFilings = (list) => list.filter((f) => !f.withdrawn_at);
// The basis a first filing of the period beginning `from` is expected to use: that of the period filed before it, else after.
function basisFor(list, from) {
  const firsts = standingFilings(list).filter((f) => f.revision === 1).sort((a, b) => a.period_start.localeCompare(b.period_start));
  const near = firsts.filter((f) => f.period_start < from).pop() || firsts.find((f) => f.period_start > from);
  return near ? near.basis : null;
}
// The basis in use now: that of the latest period filed.
function electedBasis(list) {
  const firsts = standingFilings(list).filter((f) => f.revision === 1).sort((a, b) => a.period_start.localeCompare(b.period_start));
  return firsts.length ? firsts[firsts.length - 1].basis : null;
}
const nextMonth = (day) => new Date(Date.UTC(Number(day.slice(0, 4)), Number(day.slice(5, 7)), 1)).toISOString().slice(0, 10);

// Every ended month from the first record that the business has to report, that no standing filing covers, with its
// worksheet. Past sales already reported elsewhere do not start the list.
function unfiledMonths(data, list, basis, upTo) {
  const days = data.sales.filter((s) => !s.already_reported).map((s) => s.sale_date).filter(Boolean)
    .concat(data.useTax.map((u) => u.use_date), data.adjustments.map((a) => a.day), data.kept.map((k) => k.forfeited_on)).sort();
  // A mistyped year far in the past must not push recent months off the list.
  const oldest = `${Number(data.today.slice(0, 4)) - 50}${data.today.slice(4, 7)}-01`;
  const start = days.length ? [`${days[0].slice(0, 7)}-01`, oldest].sort()[1] : null;
  const months = [];
  const filed = standingFilings(list);
  for (let month = start; month; month = nextMonth(month)) {
    const end = tax.monthEnd(month);
    if (end >= data.today || (upTo && end > upTo)) break;
    if (filed.some((f) => f.period_start <= end && f.period_end >= month)) continue;
    months.push({ period_start: month, period_end: end, now: tax.compute(data, { from: month, to: end, basis }) });
  }
  return months;
}
const SOURCES = ['OUT_OF_STATE', 'GEORGIA_LOWER_RATE', 'INVENTORY_WITHDRAWN'];
const DETERMINATIONS = ['TAXABLE', 'NOT_TAXABLE', 'UNDECIDED'];
const PAID_IN = ['NONE', 'GEORGIA', 'OTHER_STATE', 'FOREIGN'];
const atRate = (minor, rate) => Number((BigInt(minor) * BigInt(Math.round(Number(rate) * 1e6)) * 2n + 1000000n) / 2000000n);

// ─── input ──────────────────────────────────────────────────────────────
const notFuture = (value, today, label) => {
  if (value > today) throw invalid(`${label} cannot be in the future.`, label);
  return value;
};
// A confirmation number is what proves a filing or a payment, so it is kept; a card or a labelled account number typed
// here is not. It needs a letter or a digit, or it could not be told from any other.
const confirmation = (value, label, field) => {
  const text = maskText(V.text(value, label, 100, { required: true }));
  if (!/[\p{L}\p{N}]/u.test(text)) throw invalid(`${label} needs letters or digits.`, field);
  return text;
};
const reasonOf = (value, label, least = 5) => {
  const reason = V.text(value, label, 500, { required: true });
  if (reason.length < least) throw invalid(`${label}: at least ${least} characters.`, label);
  return maskNote(reason);
};

// A tax period is one or more whole calendar months.
function period(query) {
  const from = V.date(query.from, 'From', { required: true });
  const to = V.date(query.to, 'To', { required: true });
  if (from > to) throw invalid('The period ends before it starts.', 'to');
  if (!from.endsWith('-01') || tax.monthEnd(to) !== to) throw invalid('A tax period is whole calendar months: from the 1st of a month to the last day of a month.', 'from');
  return { from, to };
}
const basisOf = (value) => V.oneOf(value, 'Reporting basis', BASES, { required: true });

const input = {
  period,
  report: (query) => ({ ...period(query), basis: basisOf(query.basis) }),
  filing: (body, today) => ({
    client_request_id: clientRequestId(body.client_request_id),
    ...period({ from: body.period_start, to: body.period_end }),
    basis: basisOf(body.basis),
    filed_on: notFuture(V.date(body.filed_on, 'Date filed', { required: true }), today, 'Date filed'),
    reported_amount: V.amount(body.reported_amount, 'Amount due on the return', { required: true }),
    vendor_compensation: V.amount(body.vendor_compensation, "Vendor's compensation") || '0.00',
    penalty_interest: V.amount(body.penalty_interest, 'Penalty and interest') || '0.00',
    // A confirmation number is what proves a filing, so it is kept; a card or a labelled account number typed here is not.
    confirmation_reference: confirmation(body.confirmation_reference, 'Confirmation reference', 'confirmation_reference'),
    expected_revision: V.whole(body.expected_revision, 'revision', 0, 9999, { required: true }),
    expected_hash: V.text(body.expected_hash, 'Worksheet', 64, { required: true }),
    amendment_reason: body.amendment_reason ? reasonOf(body.amendment_reason, 'Why it is amended') : null,
    basis_change_reference: V.text(body.basis_change_reference, 'Permission to change basis', 100) || null,
    frequency_reference: V.text(body.frequency_reference, 'Approval of the filing frequency', 100) || null,
    note: body.note ? maskNote(V.text(body.note, 'Note', 500)) : null,
  }),
  bankConfirmation: (body) => ({ client_request_id: clientRequestId(body.client_request_id),
    payment_id: V.whole(body.payment_id, 'Tax payment', 1, 999999999, { required: true }), line_id: V.whole(body.line_id, 'Statement line', 1, 999999999, { required: true }) }),
  payment(body, today) {
    const x = {
      client_request_id: clientRequestId(body.client_request_id),
      ...period({ from: body.period_start, to: body.period_end }),
      paid_on: notFuture(V.date(body.paid_on, 'Date paid', { required: true }), today, 'Date paid'),
      amount: V.amount(body.amount, 'Amount paid', { required: true, positive: true }),
      reference: confirmation(body.reference, 'Payment confirmation', 'reference'),
      note: body.note ? maskNote(V.text(body.note, 'Note', 500)) : null,
    };
    // The whole payment to the state, when this period is only part of it.
    x.total_paid = V.amount(body.total_paid, 'Whole payment', { positive: true }) || x.amount;
    if (toMinor(x.amount) > toMinor(x.total_paid)) throw invalid('The part for this period cannot be more than the whole payment.', 'total_paid');
    if (x.paid_on < x.from) throw invalid('A payment for a period is not dated before the period began.', 'paid_on');
    return x;
  },
  withdrawal(body) {
    if (body.confirm !== true) throw invalid('Confirm that this record was a mistake.', 'confirm');
    return { client_request_id: clientRequestId(body.client_request_id), reason: reasonOf(body.reason, 'Why the record is wrong', 10) };
  },
  reversal: (body) => ({ client_request_id: clientRequestId(body.client_request_id), reason: reasonOf(body.reason, 'Why it is reversed') }),
  adjustment: (body, today) => ({
    client_request_id: clientRequestId(body.client_request_id),
    date: notFuture(V.date(body.date, 'Date it applies to', { required: true }), today, 'Date it applies to'),
    direction: V.oneOf(body.direction, 'Raises or lowers the tax', ['RAISE', 'LOWER']),
    amount: V.amount(body.amount, 'Amount', { required: true, positive: true }),
    reason: reasonOf(body.reason, 'What it is based on', 10),
    // What supports it, and where it belongs: a Georgia county, or said plainly to be tied to none.
    evidence_reference: maskText(V.text(body.evidence_reference, 'Supporting document', 100, { required: true })),
    tax_location_id: body.tax_location_id === 'NONE' ? null : V.whole(body.tax_location_id, 'Jurisdiction', 1, 999999999, { required: true }),
  }),
  useTax(body, today) {
    const determination = V.oneOf(body.determination, 'Your decision', DETERMINATIONS);
    const paidIn = V.oneOf(body.paid_in || 'NONE', 'Tax already paid', PAID_IN);
    const taxable = determination === 'TAXABLE';
    const x = {
      client_request_id: clientRequestId(body.client_request_id),
      source: V.oneOf(body.source, 'What kind of purchase', SOURCES),
      determination,
      determination_note: reasonOf(body.determination_note, 'What the decision is based on', 10),
      purchase_date: notFuture(V.date(body.purchase_date, 'Purchase date', { required: true }), today, 'Purchase date'),
      use_date: notFuture(V.date(body.use_date, 'Date first used in Georgia', { required: true }), today, 'Date first used in Georgia'),
      vendor: maskNote(V.text(body.vendor, 'Seller', 255, { required: true })),
      invoice_reference: V.text(body.invoice_reference, 'Invoice number', 100) || null,
      description: maskNote(V.text(body.description, 'What was bought', 500, { required: true })),
      duplicate_reason: body.duplicate_reason ? reasonOf(body.duplicate_reason, 'Why it is a different purchase') : null,
      finance_entry_id: V.whole(body.finance_entry_id, 'Expense', 1, 999999999) || null,
      purchase_amount: V.amount(body.purchase_amount, 'Purchase price', { required: true, positive: true }),
      taxable_amount: V.amount(body.taxable_amount, 'Taxable amount', { required: taxable }) || '0.00',
      tax_location_id: V.whole(body.tax_location_id, 'Where it is used', 1, 999999999, { required: taxable }) || null,
      paid_in: paidIn,
      paid_state_tax: V.amount(body.paid_state_tax, 'State tax already paid') || '0.00',
      paid_local_tax: V.amount(body.paid_local_tax, 'Local tax already paid') || '0.00',
      reciprocity_evidence: null,
    };
    if (x.use_date < x.purchase_date) throw invalid('It cannot be used before it was bought.', 'use_date');
    if (taxable && !(toMinor(x.taxable_amount) > 0)) throw invalid('Give the amount the tax is worked out on.', 'taxable_amount');
    if (paidIn === 'NONE' && (toMinor(x.paid_state_tax) || toMinor(x.paid_local_tax))) throw invalid('Choose where that tax was paid.', 'paid_in');
    if (body.claim_credit === true) {
      if (paidIn !== 'OTHER_STATE') throw invalid('Only tax paid to another state needs that confirmation.', 'claim_credit');
      x.reciprocity_evidence = reasonOf(body.reciprocity_evidence, 'How you know that state gives the same credit', 20);
    }
    return x;
  },
};

// ─── bank lines set aside as tax payments, against the payments recorded ───
// Neither creates anything. Rows recorded under one confirmation are one payment to the state. An equal amount near the
// date only suggests which statement line it is: nothing counts as matched until the owner confirms it. What is left
// unconfirmed on either side, or not allocated to a period, is reported.
const BANK_DAYS = 7; // a line this near is suggested as the likely one
const BANK_LIMIT = 31; // and one further off than this is not offered (the database refuses it too)
const KEY = (column) => `upper(regexp_replace(${column}, '[^[:alnum:]]', '', 'g'))`;
// A confirmation is the same however it is punctuated: only its letters and digits count.
const reference = (value) => String(value).replace(/[^\p{L}\p{N}]/gu, '').toUpperCase();
const apart = (a, b) => Math.abs(Date.parse(a) - Date.parse(b)) / 86400000;

async function bankCheck(q) {
  const lines = (await rowsOf(q,
    `SELECT b.id AS line_id, b.txn_date::text AS date, b.description, sum(i.amount) AS amount
       FROM bank_matches m JOIN bank_match_items i ON i.match_id = m.id JOIN bank_transactions b ON b.id = i.bank_transaction_id
      WHERE m.kind = 'NO_RECORD' AND m.classification = 'TAX_PAYMENT' AND m.reversed_at IS NULL
      GROUP BY b.id, b.txn_date, b.description ORDER BY b.txn_date, b.id`, [])).map((l) => ({ ...l, minor: Math.abs(signed(l.amount)) }));
  const parts = await rowsOf(q,
    `SELECT id, ${KEY('reference')} AS key, reference, paid_on::text AS paid_on, amount, total_paid, period_start::text AS period_start, period_end::text AS period_end
       FROM tax_payments WHERE reversed_at IS NULL ORDER BY paid_on, id`, []);
  const confirmed = await rowsOf(q,
    'SELECT id, bank_transaction_id, reference_key, paid_on::text AS paid_on, total_paid FROM tax_bank_confirmations WHERE reversed_at IS NULL ORDER BY id', []);
  const payments = new Map();
  for (const p of parts) {
    const whole = payments.get(p.key) || { key: p.key, reference: p.reference, paid_on: p.paid_on, total: signed(p.total_paid), allocated: 0, parts: [], confirmation: null, suggestions: [] };
    whole.allocated += signed(p.amount);
    whole.parts.push({ id: p.id, period_start: p.period_start, period_end: p.period_end, amount: p.amount });
    payments.set(p.key, whole);
  }
  const used = new Set();
  for (const c of confirmed) {
    const whole = payments.get(c.reference_key);
    const line = lines.find((l) => l.line_id === c.bank_transaction_id);
    if (!whole || !line || whole.paid_on !== c.paid_on || whole.total !== signed(c.total_paid) || line.minor !== whole.total) continue;
    whole.confirmation = { id: c.id, line_id: line.line_id, date: line.date, description: line.description };
    used.add(line.line_id);
  }
  const free = lines.filter((l) => !used.has(l.line_id));
  const unconfirmed = [...payments.values()].filter((p) => !p.confirmation);
  for (const whole of unconfirmed) {
    whole.suggestions = free.filter((l) => l.minor === whole.total && apart(l.date, whole.paid_on) <= BANK_LIMIT)
      .map((l) => ({ line_id: l.line_id, date: l.date, description: l.description, days: apart(l.date, whole.paid_on), suggested: apart(l.date, whole.paid_on) <= BANK_DAYS }))
      .sort((a, b) => a.days - b.days || a.line_id - b.line_id);
  }
  return {
    payments,
    unconfirmed_payments: unconfirmed,
    unconfirmed_lines: free.map((l) => ({ line_id: l.line_id, date: l.date, description: l.description, amount: out(l.minor),
      suggested: unconfirmed.some((p) => p.suggestions.some((s) => s.line_id === l.line_id)) })),
    unallocated: [...payments.values()].filter((p) => p.allocated < p.total),
  };
}

// ─── repository ─────────────────────────────────────────────────────────
function createTaxRecords(core, pool) {
  const { transaction } = core;
  const audit = (q, entity, action, id, actor, details) => q.query(
    'INSERT INTO sales_audit (action, sale_id, entity, entity_id, details, created_by) VALUES ($1, NULL, $2, $3, $4, $5)',
    [action, entity, String(id), JSON.stringify(details), actor.username]);

  async function snapshot(work) {
    const client = await pool.connect();
    try {
      await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
      const result = await work(client);
      await client.query('COMMIT');
      return result;
    } catch (error) {
      await client.query('ROLLBACK').catch(() => {});
      throw error;
    } finally {
      client.release();
    }
  }

  async function repeated(q, table, x, hash) {
    const found = await first(q, `SELECT id, request_hash FROM ${table} WHERE client_request_id = $1`, [x.client_request_id]);
    if (!found) return null;
    if (found.request_hash !== hash) refuse(409, 'IDEMPOTENCY_CONFLICT', 'That request id was already used for something different.');
    return { created: false, id: found.id };
  }

  const FILING = `f.id, f.period_start::text AS period_start, f.period_end::text AS period_end, f.revision, f.basis, f.filed_on::text AS filed_on,
    f.confirmation_reference, f.reported_amount, f.vendor_compensation, f.penalty_interest, f.amendment_reason, f.basis_change_reference, f.frequency_reference, f.note,
    f.figures_hash, f.created_at, f.created_by, f.withdrawn_at, f.withdrawn_by, f.withdrawal_reason`;
  const filings = (q) => rowsOf(q, `SELECT ${FILING}, f.figures FROM tax_filings f ORDER BY f.period_start, f.revision, f.id`, []);
  const payments = (q) => rowsOf(q,
    `SELECT id, period_start::text AS period_start, period_end::text AS period_end, paid_on::text AS paid_on, amount, total_paid, reference,
            ${KEY('reference')} AS key, note, reversed_at, reversal_reason, created_at, created_by FROM tax_payments ORDER BY paid_on, id`, []);
  const same = (a, b) => a.period_start === b.period_start && a.period_end === b.period_end;

  // Where a filed period stands: what its latest return showed against what has been paid.
  function standing(data, filed, paid) {
    const latest = filed[filed.length - 1];
    const paidTotal = sum(paid.filter((p) => !p.reversed_at), (p) => signed(p.amount));
    const reported = signed(latest.reported_amount);
    const outstanding = reported - paidTotal;
    const now = tax.compute(data, { from: latest.period_start, to: latest.period_end, basis: latest.basis });
    const changes = tax.difference(latest.figures, now);
    const change = signed(now.summary.estimated_due) - signed(latest.figures.summary.estimated_due);
    return {
      period_start: latest.period_start, period_end: latest.period_end, due_on: tax.dueDate(latest.period_end), due_next_weekday: tax.weekendRoll(tax.dueDate(latest.period_end)), filed: true,
      revision: latest.revision, filing_id: latest.id, basis: latest.basis, filed_on: latest.filed_on,
      reported_amount: latest.reported_amount, paid: out(paidTotal), outstanding: out(outstanding),
      status: outstanding < 0 ? 'OVERPAID' : outstanding === 0 ? (reported === 0 ? 'NOTHING_DUE' : 'PAID') : paidTotal ? 'PARTLY_PAID' : 'UNPAID',
      changed_since_filing: changes.filter((c) => c.change !== 'RESOLVED').length, estimate_change: out(change), estimate_now: now.summary.estimated_due, undecided_now: tax.undecidedPurchases(now),
    };
  }

  // Every month since the first record that has ended, filed or not.
  async function periods(basis) {
    return snapshot(async (q) => {
      const data = await tax.load(q);
      const all = standingFilings(await filings(q));
      const paid = await payments(q);
      const list = [];
      const keys = new Map();
      for (const f of all) keys.set(`${f.period_start}|${f.period_end}`, [...(keys.get(`${f.period_start}|${f.period_end}`) || []), f]);
      for (const filed of keys.values()) list.push(standing(data, filed, paid.filter((p) => same(p, filed[0]))));
      const elected = electedBasis(all);
      const use = elected || basis;
      for (const { period_start: month, period_end: end, now } of unfiledMonths(data, all, use)) {
        list.push({ period_start: month, period_end: end, due_on: tax.dueDate(end), due_next_weekday: tax.weekendRoll(tax.dueDate(end)), filed: false, basis: use, status: 'NOT_FILED',
          estimate_now: now.summary.estimated_due, undecided: tax.undecidedPurchases(now), provisional: now.status === 'PROVISIONAL', overdue: tax.weekendRoll(tax.dueDate(end)) < data.today });
      }
      list.sort((a, b) => b.period_start.localeCompare(a.period_start));
      return { periods: list, elected_basis: elected, today: data.today };
    });
  }

  // The worksheet of a period, with its filings, payments and what changed since the last filing.
  async function view(q, x) {
    const data = await tax.load(q);
    const figures = tax.compute(data, x);
    const all = await filings(q);
    const recorded = all.filter((f) => f.period_start === x.from && f.period_end === x.to);
    const filed = standingFilings(recorded);
    const paid = (await payments(q)).filter((p) => p.period_start === x.from && p.period_end === x.to);
    const latest = filed[filed.length - 1];
    let changes = [];
    let filedBasisNow = null;
    if (latest) {
      filedBasisNow = latest.basis === x.basis ? figures : tax.compute(data, { from: x.from, to: x.to, basis: latest.basis });
      changes = await tax.whenRemoved(q, tax.difference(latest.figures, filedBasisNow));
    }
    const bank = await bankCheck(q);
    return {
      ...figures,
      figures_hash: tax.figuresHash(figures),
      today: data.today,
      elected_basis: electedBasis(all),
      expected_basis: latest ? latest.basis : basisFor(all, x.from),
      overlaps: standingFilings(all).filter((f) => !(f.period_start === x.from && f.period_end === x.to) && f.period_start <= x.to && f.period_end >= x.from)
        .map((f) => ({ period_start: f.period_start, period_end: f.period_end, revision: f.revision })),
      filings: recorded.map(({ figures: kept, ...f }) => ({ ...f, estimate_when_filed: kept.summary.estimated_due, undecided_when_filed: tax.undecidedPurchases(kept), status_when_filed: kept.status })),
      payments: paid.map(({ key, ...p }) => {
        const whole = p.reversed_at ? null : bank.payments.get(key);
        return { ...p, confirmation: whole ? whole.confirmation : null, suggestions: whole ? whole.suggestions : [],
          unallocated: whole ? out(whole.total - whole.allocated) : null };
      }),
      unconfirmed_bank_lines: bank.unconfirmed_lines,
      standing: latest ? standing(data, filed, paid) : null,
      changes,
    };
  }
  const report = (x) => snapshot((q) => view(q, x));

  async function filing(id) {
    return snapshot(async (q) => {
      const found = await first(q, `SELECT ${FILING}, f.figures FROM tax_filings f WHERE f.id = $1`, [id]);
      if (!found) refuse(404, 'FILING_NOT_FOUND', 'No such filing.');
      return found;
    });
  }

  async function file(x, actor) {
    const hash = fingerprint({ ...x, client_request_id: null, expected_hash: null, expected_revision: null });
    return transaction(async (c) => {
      // Filings are recorded one at a time; taken before the first read, so the figures are one consistent picture.
      await c.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ');
      await c.query('LOCK TABLE tax_filings IN SHARE ROW EXCLUSIVE MODE');
      const again = await repeated(c, 'tax_filings', x, hash);
      if (again) return again;
      const data = await tax.load(c);
      if (x.to >= data.today) refuse(409, 'PERIOD_NOT_ENDED', 'This period has not ended, so no return for it can have been filed.');
      if (x.filed_on <= x.to) refuse(400, 'FILED_TOO_EARLY', 'A return is filed after its period ends.');
      const all = standingFilings(await filings(c));
      const filed = all.filter((f) => f.period_start === x.from && f.period_end === x.to);
      const revision = filed.length ? filed[filed.length - 1].revision : 0;
      if (all.some((f) => !(f.period_start === x.from && f.period_end === x.to) && f.period_start <= x.to && f.period_end >= x.from)) {
        refuse(409, 'PERIOD_OVERLAPS', 'Part of this period is already in another filing. Amend that one instead.');
      }
      if (revision !== x.expected_revision) {
        refuse(409, 'ALREADY_FILED', revision ? 'A filing of this period is already recorded. Look at it, and record an amendment if the return was amended.'
          : 'There is no filing of this period to amend.', { revision });
      }
      if (revision && !x.amendment_reason) refuse(400, 'REASON_REQUIRED', 'Enter the reason the return was amended.', { field: 'amendment_reason' });
      if (!revision && x.amendment_reason) refuse(400, 'INVALID_INPUT', 'The first filing of a period is not an amendment.', { field: 'amendment_reason' });
      if (revision && x.basis !== filed[filed.length - 1].basis) {
        refuse(409, 'BASIS_OF_AMENDMENT', `An amended return uses the ${filed[filed.length - 1].basis.toLowerCase()} basis of the return it amends.`);
      }
      const expected = revision ? null : basisFor(all, x.from);
      if (expected && expected !== x.basis && !x.basis_change_reference) {
        refuse(409, 'BASIS_CHANGE', `Returns were filed on the ${expected.toLowerCase()} basis. Changing it needs written permission from the Department of Revenue: give its reference.`);
      }
      if (tax.monthsIn(x.from, x.to) > 1 && !x.frequency_reference) {
        refuse(409, 'FREQUENCY_APPROVAL', 'Returns are monthly unless the Department of Revenue approved another frequency in writing. Give the reference of that approval.');
      }
      const reused = all.find((f) => !(f.period_start === x.from && f.period_end === x.to) && reference(f.confirmation_reference) === reference(x.confirmation_reference));
      if (reused) refuse(409, 'DUPLICATE_CONFIRMATION', `That confirmation is already recorded for the return of ${dayText(reused.period_start)} to ${dayText(reused.period_end)}.`);
      const figures = tax.compute(data, x);
      if (tax.figuresHash(figures) !== x.expected_hash) {
        refuse(409, 'WORKSHEET_CHANGED', 'The figures of this period changed since they were shown. Look at them again before recording the filing.');
      }
      const { id } = await first(c,
        `INSERT INTO tax_filings (period_start, period_end, revision, figures, filed_on, confirmation_reference, basis, reported_amount,
                                  vendor_compensation, penalty_interest, amendment_reason, basis_change_reference, frequency_reference, note,
                                  figures_hash, client_request_id, request_hash, created_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18) RETURNING id`,
        [x.from, x.to, revision + 1, JSON.stringify(figures), x.filed_on, x.confirmation_reference, x.basis, x.reported_amount, x.vendor_compensation,
          x.penalty_interest, x.amendment_reason, x.basis_change_reference, x.frequency_reference, x.note, x.expected_hash, x.client_request_id, hash, actor.username]);
      await audit(c, 'tax_filing', revision ? 'TAX_RETURN_AMENDED' : 'TAX_RETURN_RECORDED', id, actor, {
        period_start: x.from, period_end: x.to, revision: revision + 1, reported_amount: x.reported_amount, reason: x.amendment_reason });
      return { created: true, id };
    });
  }

  async function pay(x, actor) {
    const hash = fingerprint({ ...x, client_request_id: null });
    return transaction(async (c) => {
      await c.query('LOCK TABLE tax_payments IN SHARE ROW EXCLUSIVE MODE');
      const again = await repeated(c, 'tax_payments', x, hash);
      if (again) return again;
      if (!await first(c, 'SELECT 1 FROM tax_filings WHERE period_start = $1 AND period_end = $2 AND withdrawn_at IS NULL LIMIT 1', [x.from, x.to])) {
        refuse(409, 'NOT_FILED', 'Record the filing of this period first, then the payment.');
      }
      // Rows under one confirmation are parts of one payment: one per period, the same date and whole amount, never more
      // than was paid.
      const same = await rowsOf(c,
        `SELECT period_start::text AS period_start, period_end::text AS period_end, paid_on::text AS paid_on, amount, total_paid FROM tax_payments
          WHERE reversed_at IS NULL AND ${KEY('reference')} = ${KEY('$1::text')} ORDER BY id`, [x.reference]);
      if (same.some((p) => p.period_start === x.from && p.period_end === x.to)) {
        refuse(409, 'DUPLICATE_TAX_PAYMENT', 'That payment is already recorded for this period.');
      }
      if (same.length) {
        const [other] = same;
        if (signed(other.total_paid) !== toMinor(x.total_paid) || other.paid_on !== x.paid_on) {
          refuse(409, 'CONFIRMATION_REUSED', `That confirmation is recorded for the period ${dayText(other.period_start)} to ${dayText(other.period_end)}, as part of a payment of $${other.total_paid} on ${dayText(other.paid_on)}. If that same payment also paid this period, give that date and that amount as the whole payment.`, { field: 'total_paid' });
        }
        const taken = sum(same, (p) => signed(p.amount));
        if (taken + toMinor(x.amount) > toMinor(x.total_paid)) {
          refuse(409, 'PAYMENT_ALLOCATED', `Of the $${x.total_paid} paid, $${out(taken)} is already recorded for other periods, which leaves $${out(toMinor(x.total_paid) - taken)}.`, { field: 'amount' });
        }
      }
      const { id } = await first(c,
        `INSERT INTO tax_payments (period_start, period_end, paid_on, amount, total_paid, reference, note, client_request_id, request_hash, created_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) RETURNING id`,
        [x.from, x.to, x.paid_on, x.amount, x.total_paid, x.reference, x.note, x.client_request_id, hash, actor.username]);
      await audit(c, 'tax_payment', 'TAX_PAYMENT_RECORDED', id, actor, { period_start: x.from, period_end: x.to, amount: x.amount, total_paid: x.total_paid });
      return { created: true, id };
    });
  }

  // A filing recorded by mistake (wrong period, basis or figure typed, or nothing was in fact filed). Only the latest of a
  // period, and the only one not while payments stand against it. It stays on record and no longer counts.
  async function withdraw(id, x, actor) {
    return transaction(async (c) => {
      await c.query('LOCK TABLE tax_filings, tax_payments IN SHARE ROW EXCLUSIVE MODE');
      const found = await first(c, `SELECT ${FILING} FROM tax_filings f WHERE f.id = $1`, [id]);
      if (!found) refuse(404, 'FILING_NOT_FOUND', 'No such filing.');
      if (found.withdrawn_at) {
        if (found.withdrawal_reason === x.reason) return { created: false, id };
        refuse(409, 'ALREADY_REVERSED', 'This filing record is already withdrawn.');
      }
      const same$ = [found.period_start, found.period_end];
      if (await first(c, 'SELECT 1 FROM tax_filings WHERE period_start = $1 AND period_end = $2 AND revision > $3 AND withdrawn_at IS NULL', [...same$, found.revision])) {
        refuse(409, 'LATER_REVISION', 'A later amendment of this period is recorded. Withdraw that one first.');
      }
      if (found.revision === 1 && await first(c, 'SELECT 1 FROM tax_payments WHERE period_start = $1 AND period_end = $2 AND reversed_at IS NULL LIMIT 1', same$)) {
        refuse(409, 'PAYMENTS_STAND', 'Tax payments are recorded against this period. Reverse those entries first; record them again against the right filing.');
      }
      await c.query('UPDATE tax_filings SET withdrawn_at = now(), withdrawn_by = $2, withdrawal_reason = $3 WHERE id = $1', [id, actor.username, x.reason]);
      await audit(c, 'tax_filing', 'TAX_RETURN_WITHDRAWN', id, actor, { reason: x.reason, revision: found.revision, period_start: found.period_start, period_end: found.period_end });
      return { created: true, id };
    });
  }

  // Reversal of a payment or a use tax entry: once. Sent again with the same words, it finds what it did.
  async function reverseRow(table, entity, action, id, x, actor) {
    return transaction(async (c) => {
      const row = await first(c, `SELECT id, reversed_at, reversal_reason FROM ${table} WHERE id = $1 FOR UPDATE`, [id]);
      if (!row) refuse(404, 'NOT_FOUND', 'No such entry.');
      if (row.reversed_at) {
        if (row.reversal_reason === x.reason) return { created: false, id };
        refuse(409, 'ALREADY_REVERSED', 'This entry is already reversed.');
      }
      await c.query(`UPDATE ${table} SET reversed_at = now(), reversed_by = $2, reversal_reason = $3 WHERE id = $1`, [id, actor.username, x.reason]);
      await audit(c, entity, action, id, actor, { reason: x.reason });
      return { created: true, id };
    });
  }
  const reversePayment = (id, x, actor) => reverseRow('tax_payments', 'tax_payment', 'TAX_PAYMENT_REVERSED', id, x, actor);
  const removeConfirmation = (id, x, actor) => reverseRow('tax_bank_confirmations', 'tax_bank_confirmation', 'TAX_BANK_CONFIRMATION_REMOVED', id, x, actor);

  // The owner's word that a statement line is this payment. Only a line that could be it can be chosen.
  async function confirmBank(x, actor) {
    const hash = fingerprint({ ...x, client_request_id: null });
    return transaction(async (c) => {
      // Only the payments are held: an unmatch takes back confirmations itself, and the database waits on the match.
      await c.query('LOCK TABLE tax_payments IN SHARE ROW EXCLUSIVE MODE');
      const again = await repeated(c, 'tax_bank_confirmations', x, hash);
      if (again) return again;
      const part = await first(c, `SELECT ${KEY('reference')} AS key, reversed_at FROM tax_payments WHERE id = $1`, [x.payment_id]);
      if (!part) refuse(404, 'NOT_FOUND', 'No such tax payment.');
      if (part.reversed_at) refuse(409, 'ALREADY_REVERSED', 'That payment entry is reversed.');
      const whole = (await bankCheck(c)).payments.get(part.key);
      if (whole.confirmation) {
        if (whole.confirmation.line_id === x.line_id) return { created: false, id: whole.confirmation.id };
        refuse(409, 'ALREADY_CONFIRMED', `This payment is already confirmed with the statement line of ${dayText(whole.confirmation.date)}. Take that back first.`);
      }
      if (!whole.suggestions.some((s) => s.line_id === x.line_id)) {
        refuse(409, 'NOT_THIS_PAYMENT', 'That statement line is not classified as a tax payment of this whole amount within a month of it, or it already stands for another payment.');
      }
      const { id } = await first(c,
        `INSERT INTO tax_bank_confirmations (bank_transaction_id, reference_key, paid_on, total_paid, client_request_id, request_hash, created_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id`,
        [x.line_id, part.key, whole.paid_on, out(whole.total), x.client_request_id, hash, actor.username]);
      await audit(c, 'tax_bank_confirmation', 'TAX_BANK_CONFIRMED', id, actor, { line_id: x.line_id, payment_id: x.payment_id, total_paid: out(whole.total), paid_on: whole.paid_on });
      return { created: true, id };
    });
  }
  const reverseUseTax = (id, x, actor) => reverseRow('use_tax_items', 'use_tax', 'USE_TAX_REVERSED', id, x, actor);

  async function addUseTax(x, actor) {
    const hash = fingerprint({ ...x, client_request_id: null });
    try {
      return await transaction(async (c) => {
        await c.query('SELECT pg_advisory_xact_lock(hashtext($1))', ['pos12-use-tax']);
        const again = await repeated(c, 'use_tax_items', x, hash);
        if (again) return again;
        if (x.finance_entry_id) {
          const e = await first(c, `SELECT kind, reverses_id, EXISTS (SELECT 1 FROM finance_entries r WHERE r.reverses_id = e.id) AS reversed
                                      FROM finance_entries e WHERE e.id = $1`, [x.finance_entry_id]);
          if (!e || e.kind !== 'EXPENSE' || e.reverses_id || e.reversed) refuse(409, 'EXPENSE_NOT_AVAILABLE', 'That expense is not there to link to.');
          if (await first(c, 'SELECT 1 FROM use_tax_items WHERE finance_entry_id = $1 AND reversed_at IS NULL', [x.finance_entry_id])) {
            refuse(409, 'DUPLICATE_USE_TAX', 'Use tax is already recorded for that expense.');
          }
        }
        if (x.invoice_reference && await first(c,
          `SELECT 1 FROM use_tax_items WHERE reversed_at IS NULL AND lower(btrim(vendor)) = lower(btrim($1::text))
             AND upper(regexp_replace(invoice_reference, '\\s', '', 'g')) = upper(regexp_replace($2::text, '\\s', '', 'g'))`, [x.vendor, x.invoice_reference])) {
          refuse(409, 'DUPLICATE_USE_TAX', 'That invoice of that seller is already recorded.');
        }
        if (!x.duplicate_reason && await first(c,
          `SELECT 1 FROM use_tax_items WHERE reversed_at IS NULL AND lower(btrim(vendor)) = lower(btrim($1::text)) AND purchase_date = $2 AND purchase_amount = $3`,
          [x.vendor, x.purchase_date, x.purchase_amount])) {
          refuse(409, 'POSSIBLE_DUPLICATE', 'A purchase from this seller, of this amount, on this date is already recorded. If it is a different one, say why.', { field: 'duplicate_reason' });
        }
        let rate = null;
        let state = null;
        let local = null;
        if (x.determination === 'TAXABLE') {
          const place = await first(c, 'SELECT state, county_code FROM tax_locations WHERE id = $1', [x.tax_location_id]);
          if (!place || place.state !== 'GA' || !place.county_code) refuse(409, 'NOT_A_GEORGIA_COUNTY', 'Choose a Georgia location with a county code: that is where the use tax belongs.');
          rate = await first(c,
            `SELECT id, state_rate, local_rate FROM tax_rates WHERE tax_location_id = $1 AND effective_from <= $2 AND (effective_to IS NULL OR effective_to >= $2)
              ORDER BY effective_from DESC LIMIT 1`, [x.tax_location_id, x.use_date]);
          if (!rate) refuse(409, 'NO_RATE', 'No tax rate is set for that location on the date of first use. Add it under tax setup first.');
          const base = toMinor(x.taxable_amount);
          const paidState = x.paid_in === 'GEORGIA' || (x.paid_in === 'OTHER_STATE' && x.reciprocity_evidence) ? toMinor(x.paid_state_tax) : 0;
          const paidLocal = x.paid_in === 'GEORGIA' ? toMinor(x.paid_local_tax) : 0;
          state = fromMinor(Math.max(atRate(base, rate.state_rate) - paidState, 0));
          local = fromMinor(Math.max(atRate(base, rate.local_rate) - paidLocal, 0));
          rate.county_code = place.county_code;
        }
        const { id } = await first(c,
          `INSERT INTO use_tax_items (client_request_id, request_hash, source, determination, determination_note, purchase_date, use_date, vendor,
              invoice_reference, description, duplicate_reason, finance_entry_id, purchase_amount, taxable_amount, tax_location_id, county_code,
              state_rate, local_rate, tax_rate_id, paid_in, paid_state_tax, paid_local_tax, reciprocity_evidence, state_tax, local_tax, created_by)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,$25,$26) RETURNING id`,
          [x.client_request_id, hash, x.source, x.determination, x.determination_note, x.purchase_date, x.use_date, x.vendor, x.invoice_reference,
            x.description, x.duplicate_reason, x.finance_entry_id, x.purchase_amount, x.taxable_amount, x.tax_location_id, rate ? rate.county_code : null,
            rate ? rate.state_rate : null, rate ? rate.local_rate : null, rate ? rate.id : null, x.paid_in, x.paid_state_tax, x.paid_local_tax,
            x.reciprocity_evidence, state, local, actor.username]);
        await audit(c, 'use_tax', 'USE_TAX_RECORDED', id, actor, { determination: x.determination, state_tax: state, local_tax: local });
        return { created: true, id };
      });
    } catch (error) {
      if (error.code === '23505' && /^uq_use_tax_(expense|invoice)$/.test(String(error.constraint))) refuse(409, 'DUPLICATE_USE_TAX', 'Use tax is already recorded for that purchase.');
      throw error;
    }
  }

  const useTaxList = (x) => rowsOf(pool,
    `SELECT u.id, u.source, u.determination, u.determination_note, u.purchase_date::text AS purchase_date, u.use_date::text AS use_date, u.vendor,
            u.invoice_reference, u.description, u.finance_entry_id, u.purchase_amount, u.taxable_amount, u.county_code, u.state_rate, u.local_rate,
            u.paid_in, u.paid_state_tax, u.paid_local_tax, u.reciprocity_evidence, u.state_tax, u.local_tax, u.reversed_at, u.reversal_reason,
            u.created_at, u.created_by, t.name AS location_name
       FROM use_tax_items u LEFT JOIN tax_locations t ON t.id = u.tax_location_id WHERE u.use_date BETWEEN $1 AND $2 ORDER BY u.use_date, u.id`, [x.from, x.to]);

  // An adjustment the owner decides on (a notice, a credit memorandum). Kept with the other money entries, reversed like them.
  async function adjust(x, actor) {
    const amount = x.direction === 'LOWER' ? `-${x.amount}` : x.amount;
    const hash = fingerprint({ ...x, client_request_id: null });
    return transaction(async (c) => {
      await c.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`pos12-adjustment:${x.client_request_id}`]);
      const again = await repeated(c, 'finance_entries', x, hash);
      if (again) return again;
      let county = null;
      if (x.tax_location_id) {
        const place = await first(c, 'SELECT state, county_code FROM tax_locations WHERE id = $1', [x.tax_location_id]);
        if (!place || place.state !== 'GA' || !place.county_code) refuse(409, 'NOT_A_GEORGIA_COUNTY', 'Choose a Georgia location with a county code, or say the adjustment is tied to no county.');
        county = place.county_code;
      }
      const { id } = await first(c,
        `INSERT INTO finance_entries (kind, entry_date, amount, description, evidence_reference, tax_location_id, county_code, client_request_id, request_hash, created_by)
         VALUES ('TAX_ADJUSTMENT', $1, $2, $3, $4, $5, $6, $7, $8, $9) RETURNING id`,
        [x.date, amount, x.reason, x.evidence_reference, x.tax_location_id, county, x.client_request_id, hash, actor.username]);
      await audit(c, 'tax_adjustment', 'TAX_ADJUSTMENT_RECORDED', id, actor, { date: x.date, amount, reason: x.reason, evidence: x.evidence_reference, county_code: county });
      return { created: true, id };
    });
  }

  async function reverseAdjustment(id, x, actor) {
    const hash = fingerprint({ reverse: id, reason: x.reason });
    return transaction(async (c) => {
      const original = await first(c, "SELECT id, reverses_id FROM finance_entries WHERE id = $1 AND kind = 'TAX_ADJUSTMENT' FOR UPDATE", [id]);
      if (!original) refuse(404, 'NOT_FOUND', 'No such adjustment.');
      const again = await repeated(c, 'finance_entries', x, hash);
      if (again) return again;
      if (original.reverses_id) refuse(409, 'IS_REVERSAL', 'A reversing entry is not itself reversed.');
      if (await first(c, 'SELECT 1 FROM finance_entries WHERE reverses_id = $1', [id])) refuse(409, 'ALREADY_REVERSED', 'This entry is already reversed.');
      const made = await first(c,
        `INSERT INTO finance_entries (kind, entry_date, amount, description, evidence_reference, tax_location_id, county_code, reverses_id, client_request_id, request_hash, created_by)
         SELECT kind, entry_date, -amount, $2, evidence_reference, tax_location_id, county_code, id, $3, $4, $5 FROM finance_entries WHERE id = $1 RETURNING id`,
        [id, x.reason, x.client_request_id, hash, actor.username]);
      await audit(c, 'tax_adjustment', 'TAX_ADJUSTMENT_REVERSED', id, actor, { reason: x.reason });
      return { created: true, id: made.id };
    });
  }

  const adjustments = (x) => rowsOf(pool,
    `SELECT e.id, e.entry_date::text AS date, e.amount, e.description AS reason, e.evidence_reference, e.county_code, t.name AS location_name,
            e.created_at, e.created_by, r.id AS reversed_by_id, r.description AS reversal_reason
       FROM finance_entries e LEFT JOIN finance_entries r ON r.reverses_id = e.id LEFT JOIN tax_locations t ON t.id = e.tax_location_id
      WHERE e.kind = 'TAX_ADJUSTMENT' AND e.reverses_id IS NULL AND e.entry_date BETWEEN $1 AND $2 ORDER BY e.entry_date, e.id`, [x.from, x.to]);

  // Expenses that may be linked to a use tax entry, and the Georgia locations it may belong to.
  const useTaxChoices = async () => ({
    expenses: await rowsOf(pool,
      `SELECT e.id, e.entry_date::text AS date, e.description, e.vendor, e.amount, e.nature FROM finance_entries e
        WHERE e.kind = 'EXPENSE' AND e.reverses_id IS NULL AND e.amount IS NOT NULL AND e.nature IN ('OPERATING', 'INVENTORY_PURCHASE')
          AND NOT EXISTS (SELECT 1 FROM finance_entries r WHERE r.reverses_id = e.id)
          AND NOT EXISTS (SELECT 1 FROM use_tax_items u WHERE u.finance_entry_id = e.id AND u.reversed_at IS NULL)
        ORDER BY e.entry_date DESC, e.id DESC LIMIT 300`, []),
    locations: await rowsOf(pool, "SELECT id, name, county_code FROM tax_locations WHERE state = 'GA' AND county_code IS NOT NULL ORDER BY name", []),
  });

  return { periods, report, filing, file, withdraw, pay, reversePayment, confirmBank, removeConfirmation, addUseTax, reverseUseTax, useTaxList, useTaxChoices, adjust, reverseAdjustment, adjustments, snapshot, filings, payments, standing };
}

module.exports = { createTaxRecords, input, BASES, standingFilings, unfiledMonths, electedBasis, bankCheck };
