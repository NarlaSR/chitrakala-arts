'use strict';
// ARCH-POS-01 (POS-11): reading a statement file. No database here. The owner says which column is which; nothing about a
// bank's or processor's format is assumed. A row that cannot be read for certain is reported, never guessed.
const crypto = require('node:crypto');
const V = require('../invoicing/validate');
const { fromMinor } = require('../invoicing/money');
const R = require('./redact');

const { InvError, invalid } = V;
const MAX_CHARS = 2000000;
const MAX_ROWS = 5000;
const DATE_FORMATS = ['MDY', 'YMD', 'DMY'];
const TYPES = ['SALE', 'REFUND', 'CHARGEBACK', 'FEE', 'ADJUSTMENT', 'IGNORE'];
const sha = (value) => crypto.createHash('sha256').update(typeof value === 'string' ? value : JSON.stringify(value)).digest('hex');
const refuse = (code, message) => { throw new InvError(400, code, message); };

// RFC 4180: quoted fields may hold commas, quotes ("") and line breaks.
function parseCsv(text) {
  if (typeof text !== 'string' || !text.trim()) refuse('FILE_EMPTY', 'The file is empty.');
  if (text.length > MAX_CHARS) refuse('FILE_TOO_LARGE', 'The file is too large. Export a shorter period.');
  if (text.includes('\u0000') || text.includes('�')) refuse('NOT_TEXT', 'This is not a readable CSV text file. Export it as CSV (UTF-8).');
  const source = text.charCodeAt(0) === 0xFEFF ? text.slice(1) : text;
  const records = [];
  let record = [];
  let field = '';
  let quoted = false;
  let wasQuoted = false;
  const endField = () => { record.push(field); field = ''; wasQuoted = false; };
  const endRecord = () => {
    endField();
    if (record.length > 1 || record[0].trim() !== '') records.push(record);
    record = [];
  };
  for (let i = 0; i < source.length; i += 1) {
    const c = source[i];
    if (quoted) {
      if (c !== '"') { field += c; continue; }
      if (source[i + 1] === '"') { field += '"'; i += 1; continue; }
      quoted = false;
      const next = source[i + 1];
      if (next !== undefined && next !== ',' && next !== '\r' && next !== '\n') refuse('CSV_MALFORMED', `Line ${records.length + 1}: text follows a closing quote.`);
      continue;
    }
    if (c === '"' && field === '' && !wasQuoted) { quoted = true; wasQuoted = true; continue; }
    if (c === ',') { endField(); continue; }
    if (c === '\r') { if (source[i + 1] === '\n') i += 1; endRecord(); continue; }
    if (c === '\n') { endRecord(); continue; }
    field += c;
  }
  if (quoted) refuse('CSV_MALFORMED', 'A quoted field is never closed, so the file cannot be read.');
  if (field !== '' || record.length || wasQuoted) endRecord();
  if (records.length < 2) refuse('FILE_EMPTY', 'The file has a heading row only, or nothing.');
  if (records.length - 1 > MAX_ROWS) refuse('FILE_TOO_LARGE', `The file has more than ${MAX_ROWS} rows. Export a shorter period.`);
  const header = records[0].map((h) => h.trim());
  while (header.length && header[header.length - 1] === '') header.pop();
  if (!header.length || header.some((h) => h === '')) refuse('HEADER_UNREADABLE', 'The first row must name every column.');
  if (new Set(header.map((h) => h.toLowerCase())).size !== header.length) refuse('HEADER_REPEATED', 'Two columns have the same name, so they cannot be told apart.');
  const rows = records.slice(1).map((cells, index) => {
    const extra = cells.slice(header.length).some((c) => c.trim() !== '');
    const short = cells.length < header.length;
    const values = {};
    header.forEach((name, i) => { values[name] = (cells[i] === undefined ? '' : cells[i]).trim(); });
    return { row: index + 2, values, problem: extra ? 'This row has more values than there are columns.' : short ? 'This row has fewer values than there are columns.' : null };
  });
  return { header, rows };
}

// A starting suggestion from the column names; the owner confirms every choice.
function suggestMapping(header, source) {
  const find = (...patterns) => {
    for (const p of patterns) { const hit = header.find((h) => p.test(h)); if (hit) return hit; }
    return '';
  };
  const debit = find(/^debit/i, /withdrawal/i, /money out/i);
  const credit = find(/^credit/i, /deposit amount/i, /money in/i);
  const mapping = {
    date: find(/^transaction date$/i, /^date$/i, /posting date/i, /date/i, /^posted$/i),
    description: find(/description/i, /memo/i, /details/i, /name/i),
    amount: source === 'CHASE' ? find(/gross/i, /^amount$/i, /amount/i) : find(/^amount$/i, /amount/i),
    reference: find(/transaction ?id/i, /reference/i, /^ref$/i, /confirmation/i, /check/i),
    account: find(/^account/i),
  };
  if (debit && credit) Object.assign(mapping, { amount: '', debit, credit });
  if (source === 'CHASE') Object.assign(mapping, { fee: find(/fee/i), net: find(/^net/i, /net amount/i), type: find(/^type$/i, /transaction type/i, /^kind$/i), batch: find(/batch/i, /deposit id/i, /payout/i) });
  return mapping;
}

// Words for money taken back in a dispute (the database says the same: pos01_dispute).
// "back" may run on into another word; the short "bk" must end there, or "CHARGE BKLYN" would be a dispute.
const DISPUTE = /(?:charge|chg)[\s_-]*(?:back|bks?(?![a-z]))|dispute/i;
// A kind of row that is the fee alone: it says fee and does not say "and fee".
const feeOnlyKind = (value) => /\bfees?\b/i.test(value) && !/\band\b|&|\+|\bwith\b|\bincl|\bplus\b/i.test(value);
// A kind of row that is a payout or a total: leaving it out needs no explanation.
const payoutKind = (value) => /^\s*(?:(?:daily|batch|net|card|bank)\s+)?(?:payouts?|deposits?|settlements?|funding|totals?|summary|batch)(?:\s+(?:total|summary))?\s*$/i.test(value);

const TYPE_GUESS = [[/revers/i, 'ADJUSTMENT'], [DISPUTE, 'CHARGEBACK'], [/refund|return|credit memo/i, 'REFUND'], [/fee/i, 'FEE'], [/deposit|payout|funding|settlement|total/i, 'IGNORE'],
  [/adjust/i, 'ADJUSTMENT'], [/sale|payment|purchase|charge|capture/i, 'SALE']];
const guessType = (value) => (TYPE_GUESS.find(([p]) => p.test(value)) || [])[1] || '';

const COLUMN_KEYS = ['date', 'description', 'amount', 'debit', 'credit', 'reference', 'account', 'posted', 'currency', 'fee', 'net', 'type', 'batch'];

function mappingInput(raw, header, source) {
  const given = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const mapping = {};
  for (const key of COLUMN_KEYS) {
    const name = given[key];
    if (name === undefined || name === null || name === '') continue;
    if (!header.includes(name)) throw invalid(`The column chosen for ${key} is not in this file.`, key);
    mapping[key] = name;
  }
  mapping.date_format = V.oneOf(given.date_format, 'How dates are written', DATE_FORMATS);
  if (!mapping.date) throw invalid('Choose the date column.', 'date');
  if (!mapping.description) throw invalid('Choose the description column.', 'description');
  if (mapping.debit || mapping.credit) {
    if (!mapping.debit || !mapping.credit || mapping.amount) throw invalid('Choose either one amount column, or both the money-out and money-in columns.', 'amount');
  } else if (!mapping.amount) throw invalid('Choose the amount column.', 'amount');
  if (mapping.debit) mapping.debit_sign = V.oneOf(given.debit_sign || 'POSITIVE', 'How money out is written', ['POSITIVE', 'NEGATIVE']);
  if (source === 'BANK') {
    for (const key of ['fee', 'net', 'type', 'batch']) if (mapping[key]) throw invalid('A bank statement has no fee, net, type or batch column here.', key);
    return mapping;
  }
  if (mapping.debit) throw invalid('A card processing report has one gross amount column.', 'amount');
  if (mapping.fee) mapping.fee_sign = V.oneOf(given.fee_sign, 'How a charged fee is written', ['POSITIVE', 'NEGATIVE']);
  if (mapping.type) {
    const types = given.types && typeof given.types === 'object' && !Array.isArray(given.types) ? given.types : {};
    if (Object.keys(types).length > 100) throw invalid('Too many kinds of row.', 'types');
    mapping.types = {};
    for (const key of Object.keys(types).sort()) {
      mapping.types[key] = V.oneOf(types[key], `What "${key}" means`, TYPES);
      // Money taken back in a dispute is never read as something that needs no explaining.
      if (guessType(key) === 'CHARGEBACK' && mapping.types[key] !== 'CHARGEBACK' && !(mapping.types[key] === 'FEE' && feeOnlyKind(key))) {
        throw invalid(`"${key}" rows are disputed money: name them a chargeback.`, 'types');
      }
    }
    mapping.refund_sign = V.oneOf(given.refund_sign || 'NEGATIVE', 'How a refund is written', ['POSITIVE', 'NEGATIVE']);
    mapping.fee_row_sign = V.oneOf(given.fee_row_sign || mapping.refund_sign, 'How a fee row is written', ['POSITIVE', 'NEGATIVE']);
  }
  return mapping;
}

// "-1,234.50", "$12.00", "(12.00)", "12.00-". Anything else, including a comma used as the decimal mark, is refused.
function readAmount(text) {
  let s = String(text).trim();
  if (s === '') return null;
  let negative = false;
  let signs = 0;
  if (/^\(.*\)$/.test(s)) { negative = true; signs += 1; s = s.slice(1, -1).trim(); }
  if (s.startsWith('-') || s.startsWith('+')) { if (s[0] === '-') negative = true; signs += 1; s = s.slice(1).trim(); }
  if (s.startsWith('$')) s = s.slice(1).trim();
  if (s.startsWith('-') || s.startsWith('+')) { if (s[0] === '-') negative = true; signs += 1; s = s.slice(1).trim(); }
  if (s.endsWith('-')) { negative = true; signs += 1; s = s.slice(0, -1).trim(); }
  if (signs > 1) return NaN;
  const m = /^(\d{1,3}(?:,\d{3}){0,3}|\d{1,10})?(?:\.(\d{1,2})0*)?$/.exec(s);
  if (!m || (m[1] === undefined && m[2] === undefined)) return NaN;
  const minor = Number((m[1] || '0').replace(/,/g, '')) * 100 + Number((m[2] || '').padEnd(2, '0'));
  if (minor > 999999999999) return NaN;
  return negative && minor ? -minor : minor;
}

// The day as written. A time after it is ignored: the file's own date is the date.
function readDate(text, format) {
  const s = String(text).trim().replace(/(?:[ T]\d{1,2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?: ?[AP]M)?(?: ?(?:Z|[A-Z]{2,4}|[+-]\d{2}:?\d{2}))?)$/i, '');
  let y; let m; let d;
  if (format === 'YMD') {
    const x = /^(\d{4})[-/](\d{1,2})[-/](\d{1,2})$/.exec(s);
    if (x) [, y, m, d] = x.map(Number);
  } else {
    const x = /^(\d{1,2})[-/](\d{1,2})[-/](\d{4})$/.exec(s);
    if (x) [y, m, d] = format === 'MDY' ? [Number(x[3]), Number(x[1]), Number(x[2])] : [Number(x[3]), Number(x[2]), Number(x[1])];
  }
  if (!y) return null;
  const date = new Date(Date.UTC(y, m - 1, d));
  if (date.getUTCFullYear() !== y || date.getUTCMonth() !== m - 1 || date.getUTCDate() !== d) return null;
  return date.toISOString().slice(0, 10);
}

const plain = (s) => String(s || '').replace(/\s+/g, ' ').trim();
const normalReference = (s) => String(s || '').replace(/\s/g, '').toUpperCase();

const MONEY_KEYS = ['amount', 'debit', 'credit', 'fee', 'net'];

// The only columns kept are the ones the owner named, with account and card numbers cut to their last four digits. A
// running balance, a cardholder or any other column of the file is not stored or sent back.
function keptColumns(values, mapping, own) {
  const kept = {};
  for (const key of COLUMN_KEYS) {
    const name = mapping[key];
    if (!name) continue;
    const value = values[name] || '';
    // A column name can hold an account number too.
    const label = R.maskText(name);
    if (key === 'account') kept[label] = R.maskAccount(value);
    // Words where a figure belongs: any number in them is cut.
    else if (MONEY_KEYS.includes(key) && Number.isNaN(readAmount(value))) kept[label] = R.maskEvery(value);
    else kept[label] = R.maskText(value, own);
  }
  return kept;
}

// One row of the file -> one transaction, or why not. Returns { row, raw, error | ignored | transaction }. own: every
// account number the file names, so that none of them is kept inside another column.
function readRow(r, mapping, source, today, own = []) {
  const at = (key) => (mapping[key] ? r.values[mapping[key]] : '');
  const raw = keptColumns(r.values, mapping, own);
  const fail = (error) => ({ row: r.row, raw, error: R.maskEvery(error) });
  if (r.problem) return fail(r.problem);

  let type = null;
  if (source === 'CHASE' && mapping.type) {
    const value = at('type');
    if (!value) return fail('The kind of row is blank.');
    type = mapping.types[value];
    if (!type) return fail(`Choose what the row type “${value}” means.`);
    if (type === 'IGNORE') return { row: r.row, raw, kind: value, ignored: R.maskEvery(`Left out: "${value}" rows are not transactions.`) };
  }

  const date = readDate(at('date'), mapping.date_format);
  if (!date) return fail(`The date "${at('date')}" is not a ${mapping.date_format === 'YMD' ? 'year-month-day' : mapping.date_format === 'MDY' ? 'month/day/year' : 'day/month/year'} date.`);
  if (date < '2000-01-01') return fail('The date is before 2000.');
  if (date > today) return fail('The date is in the future. Check how dates are written in this file.');
  if (mapping.posted && at('posted')) {
    const posted = readDate(at('posted'), mapping.date_format);
    if (!posted) return fail('The posting date cannot be read.');
    const days = (Date.parse(posted) - Date.parse(date)) / 86400000;
    if (days < 0 || days > 60) return fail('The posting date and the transaction date do not agree.');
  }
  if (mapping.currency && at('currency') && !/^usd$/i.test(at('currency'))) return fail(`Only US dollar rows are recorded; this one is in ${at('currency')}.`);

  let amount;
  if (mapping.debit) {
    const out = readAmount(at('debit'));
    const into = readAmount(at('credit'));
    if (Number.isNaN(out) || Number.isNaN(into)) return fail('An amount cannot be read.');
    if (out && into) return fail('Both money out and money in are filled.');
    if (!out && !into) return fail('No amount.');
    // A figure with the other sign is something being undone; it is not turned round silently.
    if (into < 0) return fail('The money-in column holds a negative amount.');
    if (out && (out < 0) !== (mapping.debit_sign === 'NEGATIVE')) return fail('The money-out amount has the other sign from how money out is written here.');
    amount = out ? -Math.abs(out) : Math.abs(into);
  } else {
    amount = readAmount(at('amount'));
    if (Number.isNaN(amount)) return fail(`The amount "${at('amount')}" cannot be read.`);
  }

  let fee = null;
  if (source === 'CHASE') {
    if (mapping.fee && at('fee') !== '') {
      fee = readAmount(at('fee'));
      if (Number.isNaN(fee) || fee === null) return fail(`The fee "${at('fee')}" cannot be read.`);
      if (mapping.fee_sign === 'NEGATIVE' && fee) fee = -fee;
    }
    if (!type) type = amount !== null && amount < 0 ? 'REFUND' : 'SALE';
    // How this file writes money taken back from the account. With separate money-out and money-in columns it is settled.
    const positiveOut = !mapping.debit && mapping.refund_sign === 'POSITIVE';
    if (type === 'FEE') {
      // The whole row is the fee: it is taken once, from whichever column holds it. A fee given back is not turned into one paid.
      if (!amount && !fee) return fail('No amount.');
      if (amount && fee && Math.abs(amount) !== Math.abs(fee)) return fail('A fee row has two different amounts.');
      const positiveRows = !mapping.debit && (mapping.fee_row_sign || mapping.refund_sign) === 'POSITIVE';
      const given = amount ? (amount > 0) !== positiveRows : fee < 0;
      if (given) return fail('A fee row has the other sign from how fee rows are written here. If it is a fee given back, name its kind as an adjustment.');
      amount = -Math.abs(amount || fee);
      fee = null;
    }
    // A chargeback or adjustment of nothing but its fee is recorded as that fee.
    const feeOnly = (type === 'CHARGEBACK' || type === 'ADJUSTMENT') && !amount && !!fee;
    if (!amount && !feeOnly) return fail('No amount.');
    if (type === 'ADJUSTMENT' && positiveOut) amount = -amount || 0;
    if (type === 'SALE') {
      if (amount < 0) return fail('A sale row has a negative amount.');
      if (fee !== null && (fee < 0 || fee > amount)) return fail('The fee of a sale must be zero or more, and no more than the sale.');
    }
    if ((type === 'REFUND' || type === 'CHARGEBACK') && amount) {
      if (mapping.type && (amount > 0) !== positiveOut) {
        return fail(`A ${type.toLowerCase()} row has a ${amount > 0 ? 'positive' : 'negative'} amount, unlike how refunds are written here. If it undoes an earlier one, name its kind as an adjustment.`);
      }
      amount = -Math.abs(amount);
    }
    if (mapping.net && at('net') !== '') {
      const net = readAmount(at('net'));
      if (Number.isNaN(net) || net === null) return fail(`The net "${at('net')}" cannot be read.`);
      const expected = amount - (fee || 0);
      const same = positiveOut && type !== 'SALE' ? Math.abs(net) === Math.abs(expected) : net === expected;
      if (!same) return fail(`The net does not equal the amount less the fee (${fromMinor(expected)}).`);
    }
  }
  if (!amount && !(source === 'CHASE' && fee && (type === 'CHARGEBACK' || type === 'ADJUSTMENT'))) return fail('No amount.');

  const description = plain(R.maskText(at('description'), own));
  const reference = plain(R.maskText(at('reference'), own));
  const batch = plain(R.maskText(at('batch'), own));
  if (reference.length > 100 || batch.length > 100) return fail('A reference is longer than 100 characters.');
  const transaction = {
    date, amount, fee, type: source === 'CHASE' ? type : null, description: description.slice(0, 500), reference: reference || null, batch: batch || null,
    account_last4: plain(at('account')).replace(/\D/g, '').slice(-4) || null,
  };
  // A fee on a chargeback or an adjustment belongs to no payment, so it is a line of its own: it is then recorded as a
  // cost once instead of disappearing into the line it came with. It is an adjustment, so that the same fee given back
  // later can cancel it.
  if ((type === 'CHARGEBACK' || type === 'ADJUSTMENT') && fee) {
    const split = { ...transaction, amount: -fee, fee: null, type: 'ADJUSTMENT', description: `${FEE_ON}${description}`.slice(0, 500) };
    if (!amount) return { row: r.row, raw, transaction: split };
    return { row: r.row, raw, transaction: { ...transaction, fee: null }, feeTransaction: split };
  }
  return { row: r.row, raw, transaction };
}

// What makes two rows the same transaction. The fee is left out: a row that brings a fee to a line recorded without one is
// reported, not counted as a second transaction.
// How the line split off a row for its fee is named.
const FEE_ON = 'Fee on: ';
const isFeeOn = (description) => String(description || '').startsWith(FEE_ON);
// An account is told apart by its source and the last four digits of its number, never by the name it is given.
const identity = (source, last4, t) => JSON.stringify([source, String(last4).toUpperCase(), t.date, t.amount, t.type || '', normalReference(t.reference), plain(t.description).toUpperCase()]);

module.exports = { DISPUTE, payoutKind, isFeeOn, parseCsv, suggestMapping, mappingInput, guessType, readAmount, readDate, readRow, identity, normalReference, plain, sha, TYPES, DATE_FORMATS, MAX_CHARS, MAX_ROWS };
