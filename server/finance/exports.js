'use strict';
// ARCH-POS-01 (POS-12, POS-13): owner-only CSV files for an accountant. They hold no customer columns, no bank statement text
// and nothing the owner types as a sentence: no description, note, reason or custom-line title, since a name or a number
// cannot be told reliably from the other words there. Each row carries its entry number, by which the words are read in the
// application. What is typed and still leaves is a seller's name, a place of sale's name and transaction references, cleaned as below. Every row
// says whether its figures were provisional. A file of a recorded filing takes its figures from the kept snapshot, which never
// changes (names are cleaned as in every file); every other file shows the records as they are now.
const reportModule = require('./report');
const tax = require('./taxReport');
const { signed, out, sum } = require('./amounts');
const { maskText } = require('./redact');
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

// What identifies a person does not leave in a file: e-mail addresses and handles, written-out telephone numbers, numbers
// recorded for a customer, and recorded customers' names in the forms they get typed (a word of the name, the words run
// together, initials with a surname, a plural after "the"). A two-letter word of a name goes only beside another part of
// it, and a single letter never alone, or "A Cut Above Framing" would lose its words. A bare run of ten digits in a reference is often a transaction identity, so it is
// removed only when it is a recorded telephone number. In a reference a word of letters stays only when it is one of the
// words of a payment, and a number or code stays as written apart from a recorded name in it. A seller's name keeps its
// other words. A name nobody recorded, a nickname or a misspelling cannot be recognised.
const TRANSACTION_WORDS = new Set(['ref', 'reference', 'conf', 'confirmation', 'inv', 'invoice', 'zelle', 'chase', 'check', 'cheque', 'chk', 'ach', 'wire', 'txn', 'trn',
  'transaction', 'id', 'no', 'num', 'number', 'order', 'batch', 'payment', 'paid', 'pay', 'tax', 'deposit', 'dor', 'ga', 'gtc', 'credit', 'memo', 'notice', 'receipt', 'auth',
  'code', 'pos', 'card', 'visa', 'mastercard', 'cash', 'bank', 'transfer', 'web', 'online', 'confirm', 'approval', 'seq', 'trace', 'sale', 'sales', 'use', 'of', 'the', 'ck', 'pmt', 'quickpay', 'georgia', 'to']);
// A word, with its accents, vowel signs and inner apostrophes, and the form two spellings of it are compared in:
// "O'Brien" is "obrien", and "Nair's" is "nair".
const WORD = /\p{L}[\p{L}\p{M}]*(?:['’]\p{L}[\p{L}\p{M}]*)*/gu;
const fold = (text) => String(text || '').normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase().replace(/['’]s$/, '').replace(/['’]/g, '');
// The number of a document series, such as ART-2026-001: its letters are a series name, also when a customer is called that.
const SERIES = /^\p{Lu}{2,5}[-/]?(19|20)\d\d[-/]\d{2,}$/u;
const letters = (text) => (String(text || '').match(WORD) || []).map(fold);
// An address ends in a domain of letters, whatever its numbers, or without one has letters on both sides of the @
// ("2@15.00" and "INV@1042" are neither). A handle starts in lower case.
const EMAIL = /(?:[^\s@,;<>"']+@[^\s@,;<>"']*\.\p{L}{2,}|[^\s@,;<>"']*\p{L}[^\s@,;<>"']*@\p{L}[^\s@,;<>"']*)/gu;
const HANDLE = /(?<![^\s(:])@\p{Ll}[\p{L}\p{N}._-]+/gu;
const PHONE = /(\+\d[\d ().-]{7,}\d)|((\(\d{3}\)\s?|\b\d{3}[ .-])\d{3}[ .-]\d{4}\b)/g;
const contactless = (value) => value.replace(EMAIL, '[email removed]').replace(HANDLE, '[email removed]').replace(PHONE, '[phone removed]');
const PLACEHOLDER = /(\[[a-z -]+ removed\])/;
const outsidePlaceholders = (text, change) => text.split(PLACEHOLDER).map((part, i) => (i % 2 ? part : change(part))).join('');
// Addresses a business shares: their first part says nothing about a person.
const GENERIC_MAILBOXES = new Set(['contact', 'orders', 'office', 'support', 'studio', 'gallery', 'billing', 'accounts']);

// The forms of one recorded name. "short" holds two-letter words, which are too like a code to act on in a reference.
function nameForms(words, long, short) {
  for (const w of words) {
    if (w.length >= 3) long.add(w);
    else if (w.length === 2) short.add(w);
  }
  if (words.length < 2) return;
  const last = words[words.length - 1];
  const joined = [words.join(''), words.slice(0, -1).map((w) => w[0]).join('') + last];
  for (const a of words) {
    for (const b of words) {
      if (a === b) continue;
      joined.push(a + b);
      if (b.length >= 3) joined.push(a[0] + b);
      if (a.length >= 3) joined.push(a + b[0]);
    }
  }
  for (const form of joined) if (form.length >= 4) long.add(form);
}

async function privacy(q) {
  const found = await rowsOf(q,
    `SELECT customer_name AS name, customer_phone AS phone, customer_email AS email FROM sales
       WHERE customer_name IS NOT NULL OR customer_phone IS NOT NULL OR customer_email IS NOT NULL
      UNION SELECT customer_name, customer_phone, customer_email FROM order_requests`, []);
  const phones = [...new Set(found.map((r) => String(r.phone || '').replace(/\D/g, '').slice(-10)).filter((d) => d.length >= 7))];
  const names = found.map((r) => letters(r.name)).filter((w) => w.length);
  const long = new Set();
  const short = new Set();
  for (const words of names) nameForms(words, long, short);
  // Two two-letter words side by side that are a name ("Li Wu") go together, as neither goes by itself.
  const pairs = new Set();
  // A plural stands for a family only by its surname: "Michaels" the shop is not a customer called Michael.
  const families = new Set();
  for (const words of names) {
    families.add(words[words.length - 1]);
    for (let i = 1; i < words.length; i += 1) {
      const [a, b] = [words[i - 1], words[i]];
      if (a.length === 2 && b.length === 2) pairs.add(`${a} ${b}`).add(`${b} ${a}`);
    }
  }
  const shortNames = (text) => {
    let out = '';
    let done = 0;
    // Every two-letter word is tried with the one after it, so "of Li Wu" is not read as "of Li" and then "Wu".
    for (const m of text.matchAll(/(?<![\p{L}\p{M}])(\p{L}{2})(?=([ .,_-]+)(\p{L}{2})(?![\p{L}\p{M}]))/gu)) {
      if (m.index >= done && pairs.has(`${fold(m[1])} ${fold(m[3])}`)) {
        out += `${text.slice(done, m.index)}[name removed]`;
        done = m.index + m[1].length + m[2].length + m[3].length;
      }
    }
    return out + text.slice(done);
  };
  // The first part of a customer's e-mail address, as it might be typed without the rest.
  const mailboxes = new Set(found.map((r) => fold(String(r.email || '').split('@')[0]).replace(/[^\p{L}\p{N}]/gu, ''))
    .filter((m) => m.length >= 6 && /\p{L}/u.test(m) && !GENERIC_MAILBOXES.has(m) && !TRANSACTION_WORDS.has(m)));
  const isMailbox = (token) => mailboxes.has(fold(token).replace(/[^\p{L}\p{N}]/gu, ''));
  const noContact = (value) => {
    let text = contactless(String(value));
    for (const d of phones) {
      text = text.replace(new RegExp(`(?<!\\d)(?:\\+?1[ .()-]*)?${d.split('').join('[ .()-]*')}(?!\\d)`, 'g'), '[phone removed]');
      // The number without its area code, when it is written out as a telephone number.
      if (d.length === 10) text = text.replace(new RegExp(`(?<!\\d)${d.slice(3, 6)}[ .-]${d.slice(6)}(?!\\d)`, 'g'), '[phone removed]');
    }
    return text;
  };

  // Words run together by capitals ("ZoePriyaZelle"): a customer's part of four letters or more goes, and with it the
  // shorter parts of a name beside it.
  const camel = (run) => {
    const parts = run.split(/(?=\p{Lu}[\p{Ll}\p{M}])/u);
    const named = (p) => /^\p{Lu}/u.test(p) && !TRANSACTION_WORDS.has(fold(p)) && (long.has(fold(p)) || short.has(fold(p)));
    const hit = parts.map((p) => p.length >= 4 && named(p) && long.has(fold(p)));
    for (let more = true; more;) {
      more = false;
      parts.forEach((p, i) => {
        if (!hit[i] && (hit[i - 1] || hit[i + 1]) && named(p)) { hit[i] = true; more = true; }
      });
    }
    return parts.map((p, i) => (hit[i] ? '[name removed]' : p)).join('').replace(/(?:\[name removed\])+/g, '[name removed]');
  };
  // A word of a seller's or a location's name that is a customer's.
  const nameIn = (run) => {
    const f = fold(run);
    if (TRANSACTION_WORDS.has(f)) return run;
    return long.has(f) ? '[name removed]' : camel(run);
  };
  const shortPart = (run) => (short.has(fold(run)) ? '[name removed]' : run);
  const person = (value) => {
    const own = letters(value);
    // The field is one customer's name and nothing else, whatever its words are, or "the" and its plural.
    if (own.some((w) => w.length > 1) && names.some((n) => own.every((w) => n.includes(w)))) return '[name removed]';
    const family = own.filter((w) => w !== 'the');
    if (family.length === 1 && family[0].endsWith('s') && families.has(family[0].slice(0, -1))) return String(value).replace(/\p{L}+['’]?s\b/u, '[name removed]');
    const cleaned = String(value).replace(/\S+/g, (token) => (isMailbox(token) ? '[name removed]' : token));
    const replaced = outsidePlaceholders(noContact(cleaned), (part) => part.replace(WORD, nameIn)
      .replace(/\b([Tt]he\s+)(\p{L}+)s\b/gu, (all, the, stem) => (families.has(fold(stem)) ? `${the}[name removed]` : all)));
    // Short words go outwards from a removed one, so "de la Cruz" goes whole.
    let out = outsidePlaceholders(replaced, shortNames);
    for (let before = null; before !== out;) {
      before = out;
      out = out.replace(/(\p{L}+)(?=[ .,_-]+\[name removed\])/gu, shortPart).replace(/(?<=\[name removed\][ .,_-]+)(\p{L}+)/gu, shortPart);
    }
    return out.replace(/\[name removed\](?:[ .,_-]*\[name removed\])+/g, '[name removed]')
      // An initial left beside a removed name says whose it was.
      .replace(/(?<![\p{L}\p{N}])(?:\p{Lu}(?:\.\s*|\s+))+(?=\[name removed\])/gu, '')
      .replace(/(\[name removed\]),?(?:\s+\p{Lu}\b\.?)+/gu, '$1');
  };

  const word = (token) => {
    if (isMailbox(token)) return '[name removed]';
    if (!/\d/.test(token)) return letters(token).every((w) => TRANSACTION_WORDS.has(w)) ? token : '[text removed]';
    // In a code, a short name that happens to stand between digits stays: cutting it would spoil the transaction's
    // identity. It goes when it is long, stands apart, or is the only word beside a number, as typed by hand.
    const byHand = (token.match(WORD) || []).length === 1;
    if (SERIES.test(token)) return token;
    return token.replace(WORD, (run, at) => {
      const f = fold(run);
      if (TRANSACTION_WORDS.has(f)) return run;
      if (!long.has(f)) return camel(run);
      const apart = !/\p{N}/u.test((token[at - 1] || '') + (token[at + run.length] || ''));
      return apart || run.length >= 5 || (byHand && run.length >= 4) ? '[name removed]' : run;
    });
  };
  return {
    // An artwork title and a SKU come from the catalogue and the inventory, and may well be a person's name.
    title: (value) => (value ? maskText(noContact(value)) : value),
    seller: (value) => (value ? maskText(person(value)).replace(/\+?\d(?:[ ().-]*\d){6,}/g, '[number removed]') : value),
    // The name of a place of sale is typed by the owner and can be somebody's home.
    place: (value) => (value ? maskText(person(value)) : value),
    ref(value) {
      if (!value) return value;
      const paired = outsidePlaceholders(maskText(noContact(value)), shortNames);
      return outsidePlaceholders(paired, (part) => part.replace(/\S+/g, word))
        .replace(/\[text removed\](?:\s+\[text removed\])+/g, '[text removed]');
    },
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
      `SELECT 'U-' || u.id AS entry_id, u.source, u.determination, u.purchase_date::text AS purchase_date, u.use_date::text AS date,
              ${DAY('u.created_at')} AS recorded_on, u.vendor, u.invoice_reference, 'E-' || u.finance_entry_id AS expense_entry,
              u.purchase_amount, u.taxable_amount, u.county_code, u.state_rate, u.local_rate, u.paid_in, u.paid_state_tax, u.paid_local_tax,
              CASE WHEN u.reciprocity_evidence IS NULL THEN 'NO' ELSE 'YES' END AS other_state_credit_claimed, u.state_tax, u.local_tax,
              ${DAY('u.reversed_at')} AS reversed_on,
              EXISTS (SELECT 1 FROM finance_entries r WHERE r.reverses_id = u.finance_entry_id) AS expense_reversed
         FROM use_tax_items u WHERE u.use_date BETWEEN $1 AND $2 ORDER BY u.use_date, u.id`, [x.from, x.to]);
    return {
      columns: ['entry_id', 'date', 'recorded_on', 'purchase_date', 'source', 'determination', 'vendor', 'invoice_reference',
        'expense_entry', 'purchase_amount', 'taxable_amount', 'county_code', 'state_rate', 'local_rate', 'paid_in', 'paid_state_tax', 'paid_local_tax',
        'other_state_credit_claimed', 'state_tax', 'local_tax', 'state_tax_counted', 'local_tax_counted', 'currency', 'counted_in_tax', 'reversed_on'],
      rows: found.map((r) => {
        const counted = !r.reversed_on && r.determination === 'TAXABLE';
        // Not yet decided is unknown, not nothing.
        const open = !r.reversed_on && r.determination === 'UNDECIDED';
        return { ...r, ...(open ? { state_tax: 'UNKNOWN', local_tax: 'UNKNOWN' } : {}), vendor: say.seller(r.vendor), invoice_reference: say.ref(r.invoice_reference),
          state_tax_counted: counted ? r.state_tax : '0.00', local_tax_counted: counted ? r.local_tax : '0.00', currency: 'USD',
          counted_in_tax: counted ? 'YES' : r.reversed_on ? 'NO: reversed' : r.determination === 'UNDECIDED' ? 'NO: not decided' : 'NO: no use tax due' };
      }),
      status: found.some((r) => !r.reversed_on && (r.determination === 'UNDECIDED' || r.expense_reversed)) ? 'PROVISIONAL' : 'COMPLETE',
    };
  },

  // The owner's adjustments with the document that supports each, and the entries that reversed them.
  async 'tax-adjustments'(q, x, say) {
    const found = await rowsOf(q,
      `SELECT 'A-' || e.id AS entry_id, e.entry_date::text AS date, ${DAY('e.created_at')} AS recorded_on, e.amount, e.county_code, e.evidence_reference,
              'A-' || e.reverses_id AS reverses_entry,
              e.reverses_id IS NULL AND NOT EXISTS (SELECT 1 FROM finance_entries r WHERE r.reverses_id = e.id) AS counts
         FROM finance_entries e WHERE e.kind = 'TAX_ADJUSTMENT' AND e.entry_date BETWEEN $1 AND $2 ORDER BY e.entry_date, e.id`, [x.from, x.to]);
    return {
      columns: ['entry_id', 'date', 'recorded_on', 'amount', 'amount_counted', 'currency', 'county_code', 'evidence_reference', 'reverses_entry'],
      rows: found.map((r) => ({ ...r, amount_counted: r.counts ? r.amount : '0.00', currency: 'USD', evidence_reference: say.ref(r.evidence_reference) })),
      status: 'RECORDED',
    };
  },

  // Kept deposits with the owner's tax review of each. The application works out no tax on them.
  async 'deposit-tax'(q, x) {
    const figures = tax.compute(await tax.load(q), x);
    const counted = new Map(figures.items.filter((i) => i.type === 'KEPT_DEPOSIT').map((i) => [i.key, i.tax]));
    const found = await rowsOf(q,
      `SELECT f.id, f.sale_id, f.forfeited_on::text AS date, f.amount AS amount_kept, f.terms, s.county_code, f.tax_review, f.tax_adjustment AS tax_noted,
              ${DAY('f.tax_reviewed_at')} AS reviewed_on, ${DAY('v.created_at')} AS reversed_on, t.tax_adjustment AS tax_noted_on_reversal
         FROM deposit_forfeitures f JOIN sales s ON s.id = f.sale_id
         LEFT JOIN deposit_forfeiture_reversals v ON v.forfeiture_id = f.id LEFT JOIN deposit_reversal_tax_reviews t ON t.reversal_id = v.id
        WHERE f.forfeited_on BETWEEN $1 AND $2 ORDER BY f.forfeited_on, f.id`, [x.from, x.to]);
    return {
      columns: ['entry_id', 'sale_id', 'date', 'amount_kept', 'terms', 'county_code', 'tax_review', 'tax_noted', 'tax_counted', 'currency', 'reviewed_on',
        'reversed_on', 'tax_noted_on_reversal'],
      rows: found.map((r) => ({ ...r, entry_id: `K-${r.id}`, currency: 'USD',
        tax_noted: r.tax_review === 'PENDING' ? 'UNKNOWN' : r.tax_noted, tax_counted: counted.get(`kept:${r.id}`) || '0.00' })),
      // How tax applies to a kept deposit has not been verified.
      status: found.length ? 'PROVISIONAL' : 'COMPLETE',
    };
  },

  async expenses(q, x, say) {
    const found = await rowsOf(q,
      `SELECT 'E-' || e.id AS entry_id, e.entry_date::text AS date, ${DAY('e.created_at')} AS recorded_on, e.nature,
              CASE WHEN e.nature = 'OWNER_FUNDING' THEN 'IN' ELSE 'OUT' END AS money_direction, e.category, e.vendor,
              e.reference, e.paid_from, e.original_amount, e.original_currency, e.amount AS usd_amount, e.fx_rate, e.fx_date::text AS fx_date,
              'E-' || e.reverses_id AS reverses_entry
         FROM finance_entries e WHERE e.kind = 'EXPENSE' AND e.entry_date BETWEEN $1 AND $2 ORDER BY e.id`, [x.from, x.to]);
    return {
      columns: ['entry_id', 'date', 'recorded_on', 'nature', 'money_direction', 'category', 'vendor', 'reference', 'paid_from', 'original_amount',
        'original_currency', 'usd_amount', 'fx_rate', 'fx_date', 'reverses_entry'],
      // An unknown dollar amount is said to be unknown, never left to look like nothing.
      rows: found.map((r) => ({ ...r, vendor: say.seller(r.vendor), reference: say.ref(r.reference),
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
        // A custom line's title was typed for that sale, so it does not leave; the other titles are the artwork's own.
        title: l.line_type === 'CUSTOM' ? 'Custom item' : say.title(l.title), sku: say.title(l.sku),
        cost_status: l.cost_status, cogs: l.missing ? 'UNKNOWN' : out(l.cogs), currency: 'USD',
        cost_adjustments: adjusted ? adjusted.n : 0, last_adjusted_on: adjusted ? adjusted.last : null };
    });
    return {
      columns: ['entry_id', 'sale_id', 'date', 'sale_date', 'returned_on', 'movement', 'line_type', 'title', 'sku', 'cost_status', 'cogs', 'currency',
        'cost_adjustments', 'last_adjusted_on'],
      rows,
      status: report.sales.missing_cost_lines || report.sales.estimated_cost_lines ? 'PROVISIONAL' : 'COMPLETE',
    };
  },

  async 'tax-liabilities'(q, x, say) {
    const figures = tax.compute(await tax.load(q), x);
    return { ...liabilityRows(figures, say, { live: true }), status: figures.status };
  },

  async filings(q, x, say) {
    const found = await rowsOf(q,
      `SELECT 'TF-' || f.id AS entry_id, 'FILING' AS entry_type, f.period_start::text AS period_start, f.period_end::text AS period_end, f.revision, f.basis,
              f.filed_on::text AS date, ${DAY('f.created_at')} AS recorded_on, f.reported_amount AS amount, f.vendor_compensation, f.penalty_interest,
              f.confirmation_reference AS reference, f.frequency_reference, ${DAY('f.withdrawn_at')} AS reversed_on, NULL::numeric AS payment_total
         FROM tax_filings f WHERE f.period_start <= $2 AND f.period_end >= $1
       UNION ALL
       SELECT 'TP-' || p.id, 'PAYMENT', p.period_start::text, p.period_end::text, NULL, NULL, p.paid_on::text, ${DAY('p.created_at')}, p.amount, NULL, NULL,
              p.reference, NULL, ${DAY('p.reversed_at')}, p.total_paid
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
        'penalty_interest', 'reference', 'frequency_reference', 'payment_total', 'reversed_on'],
      rows: found.map((r) => ({ ...r, amount_counted: counts(r) ? r.amount : '0.00', currency: 'USD', reference: say.ref(r.reference),
        frequency_reference: say.ref(r.frequency_reference) })),
      status: 'RECORDED',
    };
  },

  async reconciliation(q, x, books) {
    const b = await books(q, x);
    const say = await privacy(q);
    const rows = [];
    const add = (section, item, amount) => rows.push({ section, item, amount: amount === null ? 'UNKNOWN' : amount, currency: 'USD' });
    // As on the screen: when not one sold work has a cost, the cost of goods and the profit are unknown, not zero.
    const scope = b.profit_scope;
    const noProfit = b.profit.missing_cost_lines > 0 && !scope.costed_lines;
    // The same for a figure none of which is known. Where part is known, that part is given and the reasons say what is not.
    const noFees = b.profit.payments_without_fee > 0 && !scope.payments_with_known_fee;
    const noLosses = scope.losses_without_cost > 0 && !scope.losses_with_cost;
    // F-20, F-22: operating expenses that are all in rupees without a rate, and use tax on purchases not yet decided.
    const noExpenses = scope.operating_without_rate > 0 && !scope.operating_categories;
    const noUseTax = (amount) => scope.use_tax_undecided > 0 && !Number(amount);
    const noCancelled = b.cancelled_shipments.some((s) => s.without_rate > 0) && b.cancelled_shipments.every((s) => !Number(s.paid) && !Number(s.recovered));
    const unknown = (k) => (noProfit && /^(cogs|cogs_estimated|(gross|operating|overall)_profit)$/.test(k))
      || (noFees && /^processing_fees(_estimated)?$/.test(k)) || (noLosses && k === 'inventory_losses') || (noCancelled && k === 'cancelled_shipment_costs')
      || (noExpenses && k === 'expenses') || (k === 'use_tax' && noUseTax(b.profit.use_tax));
    for (const [k, v] of Object.entries(b.profit)) {
      rows.push({ section: 'PROFIT', item: k, amount: unknown(k) ? 'UNKNOWN' : v, currency: /lines|payments_without_fee/.test(k) ? '' : 'USD' });
    }
    // open_month is for the screen; the file keeps its rows. A number of months is not an amount of money.
    for (const [k, v] of Object.entries(b.tax)) {
      if (k === 'filed' || k === 'open_month' || k === 'unfiled_undecided') continue;
      if (k === 'unfiled_months') rows.push({ section: 'TAX', item: k, amount: v, currency: '' });
      else {
        // A zero that leaves out an undecided purchase is unknown; a non-zero figure is the known part and is kept.
        const waiting = (k === 'unfiled_estimate' || k === 'outstanding_total') && b.tax.unfiled_undecided && !Number(v);
        add('TAX', k, waiting || ((k === 'use_tax' || k === 'estimated_due') && noUseTax(v)) ? null : v);
      }
    }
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
    for (const s of b.cancelled_shipments) {
      const none = s.without_rate > 0 && !Number(s.paid) && !Number(s.recovered);
      const net = `${Number(s.not_recovered) < 0 ? 'net recovery (negative amount)' : none && s.recovered_without_rate && !s.paid_without_rate ? 'net recovery' : 'net loss'}${s.without_rate > 0 && !none ? ' (known amounts only)' : ''}`;
      add('CANCELLED_SHIPMENT', `shipment #${s.shipment_id} ${say.ref(s.reference) || ''}, cancelled ${s.cancelled_on}, ${net}`, none ? null : s.not_recovered);
    }
    for (const s of b.cancelled_shipments) {
      if (Number(s.exchange_gain)) add('CANCELLED_SHIPMENT', `shipment #${s.shipment_id}: exchange gain, not counted (accounting not decided)`, s.exchange_gain);
    }
    for (const s of b.cancelled_shipment_changes) rows.push({ section: 'CANCELLED_SHIPMENT', item: `shipment #${s.shipment_id}: ${s.changes} cost entry(ies) made or changed after these dates, last on ${s.last_changed_on}`, amount: '', currency: '' });
    for (const s of e.reopened_sales) add('IN_THE_PERIOD', `reopened sale ${s.sale_id} (${s.status}), left out`, s.total);
    for (const r of b.money_differences) add('MONEY_DIFFERENCE', `sale ${r.sale_id}`, r.difference);
    for (const l of b.tax_bank.unconfirmed_lines) add('TAX_BANK_DIFFERENCE', `statement line of ${l.date} not matched to a tax payment`, l.amount);
    for (const p of b.tax_bank.unconfirmed_payments) add('TAX_BANK_DIFFERENCE', `tax payment of ${p.paid_on} not matched to a statement line`, p.amount);
    for (const p of b.tax_bank.unallocated) add('TAX_NOT_ALLOCATED', `part of the tax payment of ${p.paid_on} recorded against no period`, p.unallocated);
    for (const reason of b.reasons) rows.push({ section: 'UNRESOLVED', item: reason, amount: '', currency: '' });
    return { columns: ['section', 'item', 'amount', 'currency'], rows, status: b.status === 'FINAL' ? 'COMPLETE' : 'PROVISIONAL' };
  },
};

// The worksheet as rows: one per county and rate, the use tax lines, then the totals.
function liabilityRows(figures, say, { live = false } = {}) {
  const rows = figures.jurisdictions.map((j) => ({ row_type: j.scope === 'OUTSIDE' ? 'OUTSIDE_GEORGIA' : 'COUNTY', state: j.state, county_code: j.county_code,
    state_rate: j.state_rate, local_rate: j.local_rate, locations: j.locations.map(say.place).join('; '), exempt_sales: j.exempt_sales, taxable_sales: j.taxable_sales,
    tax_charged: j.tax_charged, tax_deducted: j.tax_deducted, tax_collected: j.tax_collected, local_tax_computed: j.local_tax_computed }));
  for (const u of figures.use_tax_lines) {
    rows.push({ row_type: `USE_TAX_${u.reason_code}`, county_code: u.county_code, state_tax: u.state_tax, local_tax: u.local_tax });
  }
  // In the worksheet as it stands now, use tax that is only waiting for a decision is unknown, not 0.00. A filed
  // worksheet is given as it was filed.
  const waiting = live && (figures.unresolved || []).some((u) => u.type === 'UNDECIDED_PURCHASE');
  const open = (item) => waiting && ['use_tax_state', 'use_tax_local', 'estimated_due'].includes(item);
  for (const [item, amount] of Object.entries(figures.summary)) rows.push({ row_type: 'TOTAL', item, amount: open(item) && !Number(amount) ? 'UNKNOWN' : amount });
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
  // The figures exactly as they were kept when the return was recorded. A location's name is cleaned as in every file.
  async function filed(id, sheet) {
    const f = await records.filing(id);
    const say = await records.snapshot(privacy);
    const made = sheet === 'sales'
      ? { columns: ['entry_id', 'entry_type', 'sale_id', 'sale_date', 'date', 'recorded_on', 'jurisdiction', 'county_code', 'state_rate', 'local_rate', 'gross', 'discount', 'delivery', 'exempt',
        'taxable', 'state_tax', 'local_tax', 'tax', 'currency'],
        rows: f.figures.items.map((i) => ({ ...i, entry_id: i.key, entry_type: i.type, date: i.on, jurisdiction: i.scope, currency: 'USD' })) }
      : liabilityRows(f.figures, say);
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
