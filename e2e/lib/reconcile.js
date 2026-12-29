'use strict';
// ARCH-POS-14: the comparison behind the cross-report reconciliation check. Pure: no database, browser or network, so its
// own tests (server/tests/arch_pos14_reconcile.test.js) can feed it deliberately broken captures.
//
// source   what the records say, worked out apart from the application's report code (e2e/lib/reconcileSource.js)
// surface  what one screen, API response or file says
//
// A finding is either CAPTURE (the surfaces were not taken from the same build, data, dates or basis, so their figures
// cannot be judged) or REPORT (a surface disagrees with the records). Amounts are whole cents.

const UNKNOWN = 'UNKNOWN';

// "$1,234.50", "−$1.60", "-220.00" and "0.00" to cents. "Unknown" and "UNKNOWN" stay unknown, never zero.
// Anything else (an empty cell, "Unavailable", a missing element) is returned as written, so it can never pass as a number.
function toCents(text) {
  if (text === null || text === undefined) return null;
  const raw = String(text).trim();
  if (/^unknown$/i.test(raw)) return UNKNOWN;
  const match = /^([-−])?\$?(\d{1,3}(?:,\d{3})*|\d+)(?:\.(\d{1,2}))?$/.exec(raw);
  if (!match) return raw === '' ? null : raw;
  const value = Number(match[2].replace(/,/g, '')) * 100 + Number((match[3] || '').padEnd(2, '0'));
  return match[1] && value !== 0 ? -value : value;
}

/** A CSV file as the application writes it (quoted cells, doubled quotes, CRLF, optional byte order mark) to objects. */
function parseCsv(text) {
  const rows = [];
  let row = [];
  let cell = '';
  let quoted = false;
  const body = String(text).replace(/^﻿/, '');
  for (let i = 0; i < body.length; i += 1) {
    const c = body[i];
    if (quoted) {
      if (c === '"' && body[i + 1] === '"') { cell += '"'; i += 1; } else if (c === '"') quoted = false; else cell += c;
    } else if (c === '"') quoted = true;
    else if (c === ',') { row.push(cell); cell = ''; } else if (c === '\n') { row.push(cell); rows.push(row); row = []; cell = ''; } else if (c !== '\r') cell += c;
  }
  if (cell !== '' || row.length) { row.push(cell); rows.push(row); }
  if (!rows.length) return [];
  const [head, ...rest] = rows;
  return rest.map((r) => {
    if (r.length !== head.length) throw new Error(`a CSV row has ${r.length} cells where the header has ${head.length}`);
    return Object.fromEntries(head.map((h, i) => [h, r[i]]));
  });
}

// A figure in the records is a plain number (a count, or cents with nothing unknown about it), or
// { cents, known, missing }: the sum of what is known and how many entries are behind each side. The API states the known
// sum and reports what is missing beside it. A screen or a file must not show that sum when nothing at all is known.
function expected(figure, kind) {
  if (figure === null || typeof figure !== 'object') return figure;
  if (kind === 'json') return figure.cents;
  return figure.missing > 0 && figure.known === 0 ? UNKNOWN : figure.cents;
}

const CAPTURE_KEYS = ['snapshot', 'build', 'from', 'to', 'basis', 'timeZone'];

// What each listed record has to say. A record with a field left out is not a match, however well the rest agrees.
const RECORD_FIELDS = {
  payments: ['sale_id', 'cents', 'date', 'status', 'fee'],
  refunds: ['sale_id', 'cents', 'date', 'status', 'fee'],
  fees_unknown: ['sale_id', 'cents', 'date'],
  held: ['cents'],
  kept: ['cents', 'review'],
  sales: ['cents', 'tax', 'scope'],
  expenses: ['cents', 'date', 'nature'],
  cost_lines: ['sale_id', 'cents', 'status'],
  use_tax_items: ['cents', 'determination'],
};

// Adds amounts read from an answer or a file. A value that is not there stays not there: it is never counted as nothing.
// Unknown entries are left out of the sum, and a sum of nothing but unknowns is unknown.
function sumShown(values) {
  if (values.some((v) => v !== UNKNOWN && typeof v !== 'number')) return undefined;
  const known = values.filter((v) => v !== UNKNOWN);
  return values.length && !known.length ? UNKNOWN : known.reduce((a, b) => a + b, 0);
}

// Retentions are listed one by one, and a sale can have several. Both sides are added up by sale and tax review, so that
// two are not taken for a repeated record and a dropped one changes the total.
function bySale(records) {
  const found = new Map();
  for (const r of records) {
    const id = `${r.id}-${r.review}`;
    found.set(id, { id, cents: found.has(id) ? sumShown([found.get(id).cents, r.cents]) : r.cents, review: r.review });
  }
  return [...found.values()];
}

/** The column names of a file, for one that lists nothing. */
function csvHeader(text) {
  const line = String(text).replace(/^\uFEFF/, '').split(/\r?\n/)[0];
  return Object.values(parseCsv(`${line}\n${line}\n`)[0] || {});
}

function compareRecords(found, surface, name, records, source) {
  const truth = new Map(source.map((r) => [String(r.id), r]));
  const seen = new Set();
  for (const record of records) {
    const id = String(record.id);
    if (seen.has(id)) found('REPORT', 'DUPLICATE_RECORD', surface, `${name} ${id}`, 'once', 'more than once');
    seen.add(id);
    const real = truth.get(id);
    if (!real) { found('REPORT', 'EXTRA_RECORD', surface, `${name} ${id}`, 'not in the records', 'listed'); continue; }
    for (const field of RECORD_FIELDS[name] || Object.keys(real)) {
      if (field !== 'id' && (record[field] === undefined || record[field] === null)) found('REPORT', 'MISSING_FIELD', surface, `${name} ${id} ${field}`, real[field], 'not stated');
    }
    for (const [field, value] of Object.entries(record)) {
      if (field === 'id' || value === undefined || value === null) continue;
      if (!(field in real)) found('REPORT', 'UNCHECKABLE_FIELD', surface, `${name} ${id} ${field}`, 'a value from the records', value);
      else if (String(real[field]) !== String(value)) found('REPORT', 'RECORD_MISMATCH', surface, `${name} ${id} ${field}`, real[field], value);
    }
  }
  for (const id of truth.keys()) if (!seen.has(id)) found('REPORT', 'MISSING_RECORD', surface, `${name} ${id}`, 'listed', 'missing');
}

/**
 * @param source    { snapshot, build, from, to, basis, timeZone, figures: {}, records: { name: [] }, ties: [{ name, left, right }] }
 * @param surfaces  [{ name, kind: 'screen'|'json'|'file', snapshot, build, from, to, basis, timeZone, figures: {}, records: {},
 *                     requires: [figure keys], requiresRecords: [record names] }]
 * @param names     every surface that has to be there: a list of names, or { name: { figures: [], records: [] } } to fix
 *                  what each must show, whatever the surface itself says it requires
 * @returns         findings; an empty list is the only pass
 */
function reconcile(source, surfaces, names = []) {
  const findings = [];
  const found = (cls, code, surface, key, want, got) => findings.push({ class: cls, code, surface, key, expected: want, found: got });
  const present = new Set(surfaces.map((s) => s.name));
  const fixed = Array.isArray(names) ? {} : names;
  for (const name of Array.isArray(names) ? names : Object.keys(names)) if (!present.has(name)) found('CAPTURE', 'MISSING_SURFACE', name, '', 'captured', 'not captured');
  for (const tie of source.ties || []) if (tie.left !== tie.right) found('REPORT', 'UNEXPLAINED_DIFFERENCE', 'records', tie.name, tie.left, tie.right);
  for (const s of surfaces) {
    // A surface must say what it was taken from. One it cannot state (a file names no time zone) is listed in notStated.
    for (const key of CAPTURE_KEYS) {
      if ((s.notStated || []).includes(key)) continue;
      if (s[key] !== source[key]) found('CAPTURE', `${key.toUpperCase()}_MISMATCH`, s.name, key, source[key], s[key] === undefined ? 'not stated' : s[key]);
    }
    const requires = [...new Set([...(fixed[s.name]?.figures || []), ...(s.requires || [])])];
    const requiresRecords = [...new Set([...(fixed[s.name]?.records || []), ...(s.requiresRecords || [])])];
    if (!requires.length && !requiresRecords.length) found('CAPTURE', 'NOTHING_REQUIRED', s.name, '', 'something to compare', 'nothing');
    for (const key of requires) if (s.figures?.[key] === undefined || s.figures[key] === null) found('REPORT', 'MISSING_VALUE', s.name, key, expected(source.figures[key], s.kind), 'not shown');
    for (const [key, value] of Object.entries(s.figures || {})) {
      if (value === undefined || value === null) continue;
      if (!(key in source.figures)) { found('REPORT', 'UNCHECKABLE_VALUE', s.name, key, 'a figure from the records', value); continue; }
      const want = expected(source.figures[key], s.kind);
      if (value !== want) found('REPORT', 'VALUE_MISMATCH', s.name, key, want, value);
    }
    for (const name of requiresRecords) if (!s.records?.[name]) found('REPORT', 'MISSING_VALUE', s.name, name, 'a list of records', 'not shown');
    for (const [name, records] of Object.entries(s.records || {})) {
      if (!source.records[name]) { found('REPORT', 'UNCHECKABLE_VALUE', s.name, name, 'records to compare with', `${records.length} listed`); continue; }
      compareRecords(found, s.name, name, records, source.records[name]);
    }
  }
  return findings;
}

const describeFindings = (findings) => findings.map((f) => `${f.class} ${f.code} · ${f.surface} · ${f.key}: expected ${f.expected}, found ${f.found}`).join('\n');

module.exports = { UNKNOWN, RECORD_FIELDS, toCents, sumShown, bySale, parseCsv, csvHeader, expected, reconcile, describeFindings };
