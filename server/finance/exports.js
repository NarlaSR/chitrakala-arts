'use strict';
// ARCH-POS-01 (POS-12): owner-only CSV files for an accountant. They hold no customer columns and no bank statement text,
// and a customer's recorded name, telephone number or e-mail address typed into free text is taken out. Every row says whether its figures were provisional. A file of a recorded filing comes from the kept
// snapshot and never changes; every other file shows the records as they are now. Artwork titles, SKUs and seller names
// are kept as written; a title typed for a custom line is free text.
const reportModule = require('./report');
const tax = require('./taxReport');
const { signed, out, sum } = require('./amounts');
const { maskText, maskNote } = require('./redact');
const { BUSINESS_TIME_ZONE } = require('../sales/repository');
const { InvError } = require('../invoicing/validate');

const rowsOf = async (q, sql, params) => (await q.query(sql, params)).rows;
const DAY = (column) => `(${column} AT TIME ZONE '${BUSINESS_TIME_ZONE}')::date::text`;

// A spreadsheet runs a cell that begins like a formula, also in its full-width forms. Such text gets a leading apostrophe.
// A plain number, negative or not, stays a number.
const NUMBER = /^-?\d+(\.\d+)?$/;
const FORMULA = /^(\s*[=+\-@＝＋－＠]|[\t\r\n])/;
function cell(value) {
  if (value === null || value === undefined) return '';
  let text = String(value);
  if (!NUMBER.test(text) && FORMULA.test(text)) text = `'${text}`;
  return `"${text.replace(/\r\n|\r|\n/g, ' ').replace(/"/g, '""')}"`;
}
const csv = (columns, rows) => `﻿${[columns.map(cell).join(','), ...rows.map((r) => columns.map((c) => cell(r[c])).join(','))].join('\r\n')}\r\n`;

// An e-mail address or a written-out telephone number does not leave in a file. A bare run of ten digits in a reference
// is often a transaction identity, so it is removed only when it is a telephone number recorded for a customer. A name is
// removed only when it is a customer's recorded name of two words or more.
const EMAIL = /[^\s@,;<>"']+@[^\s@,;<>"']+\.[A-Za-z]{2,}/g;
const PHONE = /(\+\d[\d ().-]{7,}\d)|((\(\d{3}\)\s?|\b\d{3}[ .-])\d{3}[ .-]\d{4}\b)/g;
const contactless = (value) => value.replace(EMAIL, '[e-mail removed]').replace(PHONE, '[phone removed]');
const literal = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
async function privacy(q) {
  const found = await rowsOf(q,
    `SELECT customer_name AS name, customer_phone AS phone FROM sales WHERE customer_name IS NOT NULL OR customer_phone IS NOT NULL
      UNION SELECT customer_name, customer_phone FROM order_requests`, []);
  const phones = [...new Set(found.map((r) => String(r.phone || '').replace(/\D/g, '').slice(-10)).filter((d) => d.length >= 7))];
  const names = [...new Set(found.map((r) => String(r.name || '').trim().replace(/\s+/g, ' ')).filter((n) => n.length >= 5 && n.includes(' ')))]
    .sort((a, b) => b.length - a.length);
  const known = (text, withNames = true) => {
    let out = text;
    for (const d of phones) out = out.replace(new RegExp(`(?<!\\d)(?:\\+?1[ .()-]*)?${d.split('').join('[ .()-]*')}(?!\\d)`, 'g'), '[phone removed]');
    for (const n of withNames ? names : []) out = out.replace(new RegExp(`(?<![\\p{L}\\p{N}])${literal(n).replace(/ /g, '\\s+')}(?![\\p{L}\\p{N}])`, 'giu'), '[name removed]');
    return out;
  };
  return {
    words: (value) => (value ? maskNote(known(contactless(value))) : value),
    // An artwork title, a SKU and a seller's name are the business's own records and may well be a person's name.
    title: (value) => (value ? maskNote(known(contactless(value), false)) : value),
    ref: (value) => (value ? maskText(known(contactless(value))) : value),
  };
}

const SHEETS = {
  async sales(q, x) {
    const data = await tax.load(q);
    const figures = tax.compute(data, x);
    const columns = ['entry_id', 'entry_type', 'sale_id', 'sale_date', 'date', 'recorded_on', 'jurisdiction', 'county_code', 'state_rate', 'local_rate', 'gross', 'discount',
      'delivery', 'exempt', 'taxable', 'state_tax', 'local_tax', 'tax', 'currency', 'counted_in_tax'];
    const row = (i, counted) => ({ ...i, entry_id: i.key, entry_type: i.type, date: i.on, jurisdiction: i.scope, currency: 'USD', counted_in_tax: counted });
    const sold = figures.items.filter((i) => ['SALE', 'CORRECTION', 'TAX_HELD', 'REFUND', 'REVERSED_SALE_REFUND'].includes(i.type));
    return {
      columns,
      rows: [...sold.map((i) => row(i, i.scope === 'OUTSIDE' ? 'NO: outside Georgia' : 'YES')),
        ...figures.left_out.late_refunds.map((i) => row(i, 'NO: returned after 90 days')),
        ...figures.left_out.already_reported.map((i) => row(i, 'NO: already reported'))],
      status: figures.status,
    };
  },

  async payments(q, x, say, kinds = ['PAYMENT', 'OVERPAYMENT']) {
    const found = await rowsOf(q,
      `SELECT 'P-' || p.id AS entry_id, p.sale_id, p.kind, p.method, p.chase_channel, p.amount, p.status, p.reference, p.fee_amount, p.fee_estimated,
              ${DAY('p.received_at')} AS date, ${DAY('p.created_at')} AS recorded_on, ${DAY('p.verified_at')} AS verified_on, ${DAY('p.voided_at')} AS voided_on,
              'P-' || p.refunds_payment_id AS refunds_entry, p.refund_tax_amount AS tax_in_refund, p.for_return
         FROM payments p WHERE p.kind = ANY($3) AND (p.received_at AT TIME ZONE '${BUSINESS_TIME_ZONE}')::date BETWEEN $1 AND $2 ORDER BY p.id`, [x.from, x.to, kinds]);
    return {
      columns: ['entry_id', 'sale_id', 'kind', 'method', 'chase_channel', 'date', 'recorded_on', 'verified_on', 'voided_on', 'status', 'amount', 'amount_counted', 'currency',
        'reference', 'fee_actual', 'fee_estimated', ...(kinds.includes('REFUND') ? ['refunds_entry', 'tax_in_refund', 'for_return'] : [])],
      // A voided entry keeps its amount and counts for nothing: the counted column adds up to the screens.
      rows: found.map((r) => ({ ...r, currency: 'USD', reference: say.ref(r.reference), fee_actual: r.fee_amount, amount_counted: r.status === 'VOID' ? '0.00' : r.amount })),
      status: found.some((r) => r.status === 'RECORDED') ? 'PROVISIONAL' : 'COMPLETE',
    };
  },
  refunds: (q, x, say) => SHEETS.payments(q, x, say, ['REFUND']),

  // Every purchase reviewed for use tax, dated by first use. The counted columns add up to the worksheet.
  async 'use-tax'(q, x, say) {
    const found = await rowsOf(q,
      `SELECT 'U-' || u.id AS entry_id, u.source, u.determination, u.determination_note, u.purchase_date::text AS purchase_date, u.use_date::text AS date,
              ${DAY('u.created_at')} AS recorded_on, u.vendor, u.invoice_reference, u.description, 'E-' || u.finance_entry_id AS expense_entry,
              u.purchase_amount, u.taxable_amount, u.county_code, u.state_rate, u.local_rate, u.paid_in, u.paid_state_tax, u.paid_local_tax,
              u.reciprocity_evidence, u.state_tax, u.local_tax, ${DAY('u.reversed_at')} AS reversed_on, u.reversal_reason,
              EXISTS (SELECT 1 FROM finance_entries r WHERE r.reverses_id = u.finance_entry_id) AS expense_reversed
         FROM use_tax_items u WHERE u.use_date BETWEEN $1 AND $2 ORDER BY u.use_date, u.id`, [x.from, x.to]);
    return {
      columns: ['entry_id', 'date', 'recorded_on', 'purchase_date', 'source', 'determination', 'determination_note', 'vendor', 'invoice_reference', 'description',
        'expense_entry', 'purchase_amount', 'taxable_amount', 'county_code', 'state_rate', 'local_rate', 'paid_in', 'paid_state_tax', 'paid_local_tax',
        'reciprocity_evidence', 'state_tax', 'local_tax', 'state_tax_counted', 'local_tax_counted', 'currency', 'counted_in_tax', 'reversed_on', 'reversal_reason'],
      rows: found.map((r) => {
        const counted = !r.reversed_on && r.determination === 'TAXABLE';
        return { ...r, vendor: say.title(r.vendor), description: say.words(r.description), determination_note: say.words(r.determination_note),
          invoice_reference: say.ref(r.invoice_reference), reciprocity_evidence: say.words(r.reciprocity_evidence), reversal_reason: say.words(r.reversal_reason),
          state_tax_counted: counted ? r.state_tax : '0.00', local_tax_counted: counted ? r.local_tax : '0.00', currency: 'USD',
          counted_in_tax: counted ? 'YES' : r.reversed_on ? 'NO: reversed' : r.determination === 'UNDECIDED' ? 'NO: not decided' : 'NO: no use tax due' };
      }),
      status: found.some((r) => !r.reversed_on && (r.determination === 'UNDECIDED' || r.expense_reversed)) ? 'PROVISIONAL' : 'COMPLETE',
    };
  },

  // The owner's adjustments with what supports each, and the entries that reversed them.
  async 'tax-adjustments'(q, x, say) {
    const found = await rowsOf(q,
      `SELECT 'A-' || e.id AS entry_id, e.entry_date::text AS date, ${DAY('e.created_at')} AS recorded_on, e.amount, e.county_code, e.evidence_reference,
              e.description AS reason, 'A-' || e.reverses_id AS reverses_entry,
              e.reverses_id IS NULL AND NOT EXISTS (SELECT 1 FROM finance_entries r WHERE r.reverses_id = e.id) AS counts
         FROM finance_entries e WHERE e.kind = 'TAX_ADJUSTMENT' AND e.entry_date BETWEEN $1 AND $2 ORDER BY e.entry_date, e.id`, [x.from, x.to]);
    return {
      columns: ['entry_id', 'date', 'recorded_on', 'amount', 'amount_counted', 'currency', 'county_code', 'evidence_reference', 'reason', 'reverses_entry'],
      rows: found.map((r) => ({ ...r, amount_counted: r.counts ? r.amount : '0.00', currency: 'USD', evidence_reference: say.ref(r.evidence_reference),
        reason: say.words(r.reason) })),
      status: 'RECORDED',
    };
  },

  // Kept deposits with the owner's tax review of each. The application works out no tax on them.
  async 'deposit-tax'(q, x, say) {
    const figures = tax.compute(await tax.load(q), x);
    const counted = new Map(figures.items.filter((i) => i.type === 'KEPT_DEPOSIT').map((i) => [i.key, i.tax]));
    const found = await rowsOf(q,
      `SELECT f.id, f.sale_id, f.forfeited_on::text AS date, f.amount AS amount_kept, f.terms, s.county_code, f.tax_review, f.tax_adjustment AS tax_noted,
              f.tax_review_note AS review_note, ${DAY('f.tax_reviewed_at')} AS reviewed_on, ${DAY('v.created_at')} AS reversed_on,
              t.tax_adjustment AS tax_noted_on_reversal, t.note AS reversal_review_note
         FROM deposit_forfeitures f JOIN sales s ON s.id = f.sale_id
         LEFT JOIN deposit_forfeiture_reversals v ON v.forfeiture_id = f.id LEFT JOIN deposit_reversal_tax_reviews t ON t.reversal_id = v.id
        WHERE f.forfeited_on BETWEEN $1 AND $2 ORDER BY f.forfeited_on, f.id`, [x.from, x.to]);
    return {
      columns: ['entry_id', 'sale_id', 'date', 'amount_kept', 'terms', 'county_code', 'tax_review', 'tax_noted', 'tax_counted', 'currency', 'reviewed_on',
        'review_note', 'reversed_on', 'tax_noted_on_reversal', 'reversal_review_note'],
      rows: found.map((r) => ({ ...r, entry_id: `K-${r.id}`, currency: 'USD', review_note: say.words(r.review_note), reversal_review_note: say.words(r.reversal_review_note),
        tax_noted: r.tax_review === 'PENDING' ? 'UNKNOWN' : r.tax_noted, tax_counted: counted.get(`kept:${r.id}`) || '0.00' })),
      // How tax applies to a kept deposit has not been verified.
      status: found.length ? 'PROVISIONAL' : 'COMPLETE',
    };
  },

  async expenses(q, x, say) {
    const found = await rowsOf(q,
      `SELECT 'E-' || e.id AS entry_id, e.entry_date::text AS date, ${DAY('e.created_at')} AS recorded_on, e.nature, e.category, e.description, e.vendor,
              e.reference, e.paid_from, e.original_amount, e.original_currency, e.amount AS usd_amount, e.fx_rate, e.fx_date::text AS fx_date, e.fx_source,
              'E-' || e.reverses_id AS reverses_entry
         FROM finance_entries e WHERE e.kind = 'EXPENSE' AND e.entry_date BETWEEN $1 AND $2 ORDER BY e.id`, [x.from, x.to]);
    return {
      columns: ['entry_id', 'date', 'recorded_on', 'nature', 'category', 'description', 'vendor', 'reference', 'paid_from', 'original_amount',
        'original_currency', 'usd_amount', 'fx_rate', 'fx_date', 'fx_source', 'reverses_entry'],
      // An unknown dollar amount is said to be unknown, never left to look like nothing.
      rows: found.map((r) => ({ ...r, description: say.words(r.description), vendor: say.title(r.vendor), reference: say.ref(r.reference), fx_source: say.words(r.fx_source),
        usd_amount: r.usd_amount === null ? 'UNKNOWN' : r.usd_amount })),
      status: found.some((r) => r.usd_amount === null) ? 'PROVISIONAL' : 'COMPLETE',
    };
  },

  // Cost of goods sold by sale line, exactly as the profit report counts it for these dates: what was sold, less the cost
  // of pieces that came back in them (a negative row dated by the return).
  async cogs(q, x, say) {
    const counted = await reportModule.lineCosts(q, x);
    const adjustments = await rowsOf(q,
      `SELECT sale_line_id, count(*)::int AS n, max(${DAY('created_at')}) AS last FROM finance_entries WHERE kind = 'COST_ADJUSTMENT' GROUP BY sale_line_id`, []);
    const report = await reportModule.build(q, reportModule.filters({ from: x.from, to: x.to }));
    const rows = [...counted.values()].filter((l) => l.line_type !== 'DELIVERY').sort((a, b) => a.sale_id - b.sale_id || a.line_id - b.line_id).map((l) => {
      const adjusted = adjustments.find((a) => a.sale_line_id === l.line_id);
      return { entry_id: `L-${l.line_id}`, sale_id: l.sale_id, date: l.sold ? l.sale_date : l.returned_on, sale_date: l.sale_date, returned_on: l.returned_on,
        movement: l.sold ? (l.returned_on ? 'SOLD_AND_RETURNED' : 'SOLD') : 'RETURNED', line_type: l.line_type,
        // A custom line's title was typed for that sale; the other titles are the artwork's own.
        title: l.line_type === 'CUSTOM' ? say.words(l.title) : say.title(l.title), sku: say.title(l.sku),
        cost_status: l.cost_status, cogs: l.missing ? 'UNKNOWN' : out(l.cogs), currency: 'USD',
        cost_adjustments: adjusted ? adjusted.n : 0, last_adjusted_on: adjusted ? adjusted.last : null };
    });
    return {
      columns: ['entry_id', 'sale_id', 'date', 'sale_date', 'returned_on', 'movement', 'line_type', 'title', 'sku', 'cost_status', 'cogs', 'currency',
        'cost_adjustments', 'last_adjusted_on'],
      rows,
      status: report.sales.missing_cost_lines || Number(report.sales.cogs_estimated) ? 'PROVISIONAL' : 'COMPLETE',
    };
  },

  async 'tax-liabilities'(q, x) {
    const figures = tax.compute(await tax.load(q), x);
    return { ...liabilityRows(figures), status: figures.status };
  },

  async filings(q, x, say) {
    const found = await rowsOf(q,
      `SELECT 'TF-' || f.id AS entry_id, 'FILING' AS entry_type, f.period_start::text AS period_start, f.period_end::text AS period_end, f.revision, f.basis,
              f.filed_on::text AS date, ${DAY('f.created_at')} AS recorded_on, f.reported_amount AS amount, f.vendor_compensation, f.penalty_interest,
              f.confirmation_reference AS reference, f.frequency_reference, coalesce(f.withdrawal_reason, f.amendment_reason) AS reason, ${DAY('f.withdrawn_at')} AS reversed_on
         FROM tax_filings f WHERE f.period_start <= $2 AND f.period_end >= $1
       UNION ALL
       SELECT 'TP-' || p.id, 'PAYMENT', p.period_start::text, p.period_end::text, NULL, NULL, p.paid_on::text, ${DAY('p.created_at')}, p.amount, NULL, NULL,
              p.reference, NULL, p.reversal_reason, ${DAY('p.reversed_at')}
         FROM tax_payments p WHERE p.period_start <= $2 AND p.period_end >= $1
       ORDER BY 3, 2, 1`, [x.from, x.to]);
    // Only the latest standing return of a period and the payments not reversed count.
    const latest = new Map();
    for (const r of found.filter((f) => f.entry_type === 'FILING' && !f.reversed_on)) {
      const key = `${r.period_start}|${r.period_end}`;
      if (!latest.has(key) || latest.get(key).revision < r.revision) latest.set(key, r);
    }
    const counts = (r) => (r.entry_type === 'PAYMENT' ? !r.reversed_on : latest.get(`${r.period_start}|${r.period_end}`) === r);
    return {
      columns: ['entry_id', 'entry_type', 'period_start', 'period_end', 'revision', 'basis', 'date', 'recorded_on', 'amount', 'amount_counted', 'currency', 'vendor_compensation',
        'penalty_interest', 'reference', 'frequency_reference', 'reason', 'reversed_on'],
      rows: found.map((r) => ({ ...r, amount_counted: counts(r) ? r.amount : '0.00', currency: 'USD', reference: say.ref(r.reference),
        frequency_reference: say.ref(r.frequency_reference), reason: say.words(r.reason) })),
      status: 'RECORDED',
    };
  },

  async reconciliation(q, x, books) {
    const b = await books(q, x);
    const rows = [];
    const add = (section, item, amount) => rows.push({ section, item, amount: amount === null ? 'UNKNOWN' : amount, currency: 'USD' });
    for (const [k, v] of Object.entries(b.profit)) rows.push({ section: 'PROFIT', item: k, amount: v, currency: /lines|payments_without_fee/.test(k) ? '' : 'USD' });
    for (const [k, v] of Object.entries(b.tax)) if (k !== 'filed') add('TAX', k, v);
    for (const k of ['received', 'returned', 'tax_paid']) add('MONEY', k, b.money[k]);
    for (const r of b.money.not_expenses) add('NOT_AN_EXPENSE', r.nature, r.amount);
    for (const r of b.money.set_aside) add('SET_ASIDE_ON_STATEMENTS', r.classification, r.total);
    for (const [k, v] of Object.entries(b.bridge)) add('TIE_TO_PROFIT', k, v);
    for (const [k, v] of Object.entries(b.tax_bridge)) add('TIE_TAX_TO_RECORDS', k, v);
    const e = b.events;
    add('IN_THE_PERIOD', 'past_sales_total', e.past_sales.total);
    add('IN_THE_PERIOD', 'returns_and_allowances', e.returns_and_allowances);
    add('IN_THE_PERIOD', 'reversed_sales', e.reversed_sales);
    add('IN_THE_PERIOD', 'chargebacks_recorded', e.chargebacks_recorded.total);
    add('IN_THE_PERIOD', 'kept_deposits', e.kept_deposits.amount);
    add('IN_THE_PERIOD', 'costs_recorded_after_period', e.costs_recorded_after_period);
    for (const s of e.reopened_sales) add('IN_THE_PERIOD', `reopened sale ${s.sale_id} (${s.status}), left out`, s.total);
    for (const r of b.money_differences) add('MONEY_DIFFERENCE', `sale ${r.sale_id}`, r.difference);
    for (const l of b.tax_bank.unrecorded_lines) add('TAX_BANK_DIFFERENCE', `statement line of ${l.date} with no tax payment recorded`, l.amount);
    for (const p of b.tax_bank.unmatched_payments) add('TAX_BANK_DIFFERENCE', `tax payment of ${p.paid_on} with no matching statement line`, p.amount);
    for (const reason of b.reasons) rows.push({ section: 'UNRESOLVED', item: reason, amount: '', currency: '' });
    return { columns: ['section', 'item', 'amount', 'currency'], rows, status: b.status === 'FINAL' ? 'COMPLETE' : 'PROVISIONAL' };
  },
};

// The worksheet as rows: one per county and rate, the use tax lines, then the totals.
function liabilityRows(figures) {
  const rows = figures.jurisdictions.map((j) => ({ row_type: j.scope === 'OUTSIDE' ? 'OUTSIDE_GEORGIA' : 'COUNTY', state: j.state, county_code: j.county_code,
    state_rate: j.state_rate, local_rate: j.local_rate, locations: j.locations.join('; '), exempt_sales: j.exempt_sales, taxable_sales: j.taxable_sales,
    tax_charged: j.tax_charged, tax_deducted: j.tax_deducted, tax_collected: j.tax_collected, local_tax_computed: j.local_tax_computed }));
  for (const u of figures.use_tax_lines) {
    rows.push({ row_type: `USE_TAX_${u.reason_code}`, county_code: u.county_code, state_tax: u.state_tax, local_tax: u.local_tax });
  }
  for (const [item, amount] of Object.entries(figures.summary)) rows.push({ row_type: 'TOTAL', item, amount });
  return {
    columns: ['row_type', 'item', 'amount', 'state', 'county_code', 'state_rate', 'local_rate', 'locations', 'exempt_sales', 'taxable_sales', 'tax_charged',
      'tax_deducted', 'tax_collected', 'local_tax_computed', 'state_tax', 'local_tax'],
    rows,
  };
}

const NAMES = Object.keys(SHEETS);

function createExports(records, booksOn) {
  // Every row carries the period, the basis and whether the figures were provisional when the file was made. A sheet that
  // has a column of the same name (the basis each return was filed on) keeps its own, so no header appears twice.
  const wrap = (made, x, source) => {
    const stamp = { period_from: x.from, period_to: x.to, basis: x.basis, figures: source, figures_status: made.status };
    const columns = [...made.columns, ...Object.keys(stamp).filter((c) => !made.columns.includes(c))];
    return csv(columns, made.rows.map((r) => ({ ...stamp, ...r })));
  };
  async function live(name, x) {
    const made = await records.snapshot(async (q) => SHEETS[name](q, x, name === 'reconciliation' ? booksOn : await privacy(q)));
    return { body: wrap(made, x, 'LIVE'), filename: `chitrakala-${name}-${x.from}-to-${x.to}-${made.status === 'PROVISIONAL' ? 'PROVISIONAL' : 'current'}.csv` };
  }
  // The figures exactly as they were kept when the return was recorded.
  async function filed(id, sheet) {
    const f = await records.filing(id);
    const made = sheet === 'sales'
      ? { columns: ['entry_id', 'entry_type', 'sale_id', 'sale_date', 'date', 'recorded_on', 'jurisdiction', 'county_code', 'state_rate', 'local_rate', 'gross', 'discount', 'delivery', 'exempt',
        'taxable', 'state_tax', 'local_tax', 'tax', 'currency'],
        rows: f.figures.items.map((i) => ({ ...i, entry_id: i.key, entry_type: i.type, date: i.on, jurisdiction: i.scope, currency: 'USD' })) }
      : liabilityRows(f.figures);
    const x = { from: f.period_start, to: f.period_end, basis: f.basis };
    const gone = f.withdrawn_at ? '-WITHDRAWN' : '';
    return {
      body: wrap({ ...made, status: f.figures.status }, x, `FILED revision ${f.revision}${f.withdrawn_at ? ', record withdrawn as a mistake' : ''}`),
      filename: `chitrakala-filed-${sheet === 'sales' ? 'entries' : 'liabilities'}-${f.period_start}-to-${f.period_end}-revision-${f.revision}${gone}.csv`,
    };
  }
  return { live, filed };
}

module.exports = { createExports, csv, cell, NAMES, InvError };
