'use strict';
// ARCH-INV-11: strict input reading. Every problem is an InvError (HTTP 4xx) with a code the screen can act on.
const { toMinor, fromMinor, toRate, CURRENCIES } = require('./money');

class InvError extends Error {
  constructor(status, code, message, extra = {}) {
    super(message);
    this.status = status;
    this.code = code;
    this.extra = extra;
  }
}
const invalid = (message, field) => new InvError(400, 'INVALID_INPUT', message, field ? { field } : {});
const blank = (v) => v === undefined || v === null || (typeof v === 'string' && v.trim() === '');

function text(value, label, max, { required = false } = {}) {
  if (blank(value)) {
    if (required) throw invalid(`${label} is required.`, label);
    return null;
  }
  if (typeof value !== 'string') throw invalid(`${label} must be text.`, label);
  const out = value.replace(/\r\n/g, '\n').trim();
  if (out.length > max) throw invalid(`${label} is longer than ${max} characters.`, label);
  return out;
}

function oneOf(value, label, allowed, { required = true } = {}) {
  if (blank(value)) {
    if (required) throw invalid(`${label} is required.`, label);
    return null;
  }
  if (!allowed.includes(value)) throw invalid(`${label} must be one of: ${allowed.join(', ')}.`, label);
  return value;
}

// Whole number in [min, max]; digit strings are accepted because form fields send text.
function whole(value, label, min, max, { required = false } = {}) {
  if (blank(value)) {
    if (required) throw invalid(`${label} is required.`, label);
    return null;
  }
  const n = typeof value === 'number' ? value : /^\d{1,9}$/.test(String(value).trim()) ? Number(value) : NaN;
  if (!Number.isInteger(n) || n < min || n > max) throw invalid(`${label} must be a whole number from ${min} to ${max}.`, label);
  return n;
}

function amount(value, label, { required = false, positive = false } = {}) {
  if (blank(value)) {
    if (required) throw invalid(`${label} is required.`, label);
    return null;
  }
  const minor = toMinor(value);
  if (minor === null || (positive && minor <= 0)) {
    throw invalid(`${label} must be ${positive ? 'greater than zero' : 'zero or more'}, with at most two decimals and no commas or symbols.`, label);
  }
  return fromMinor(minor);
}

function currency(value, label = 'Currency', opts) {
  return oneOf(value, label, CURRENCIES, opts);
}

function rate(value, label = 'Exchange rate (INR for 1 USD)') {
  if (blank(value)) return null;
  if (toRate(value) === null) throw invalid(`${label} must be a positive number with at most six decimals.`, label);
  return String(value).trim();
}

function weight(value, label = 'Packed weight') {
  if (blank(value)) return null;
  const s = String(value).trim();
  if (!/^\d{1,9}(\.\d{1,3})?$/.test(s) || !(Number(s) > 0)) throw invalid(`${label} must be greater than zero, with at most three decimals.`, label);
  return s;
}

function date(value, label, { required = false } = {}) {
  if (blank(value)) {
    if (required) throw invalid(`${label} is required.`, label);
    return null;
  }
  const s = String(value).trim();
  const d = /^\d{4}-\d{2}-\d{2}$/.test(s) ? new Date(`${s}T00:00:00Z`) : null;
  if (!d || Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== s) throw invalid(`${label} must be a real date (YYYY-MM-DD).`, label);
  return s;
}

// A record id from a URL or body.
function id(value, label = 'id') {
  const n = typeof value === 'number' ? value : /^\d{1,9}$/.test(String(value)) ? Number(value) : NaN;
  if (!Number.isInteger(n) || n <= 0) throw invalid(`Invalid ${label}.`, label);
  return n;
}

// The version the caller last saw. A mismatch means someone else (or another tab) changed the record.
function assertVersion(sent, current) {
  const n = sent === null || sent === undefined || sent === '' ? null : Number(sent);
  if (n !== current) {
    throw new InvError(409, 'STALE_VERSION', 'This record was changed since you opened it. Reload and review it before saving again.', { current_version: current });
  }
}

module.exports = { InvError, invalid, blank, text, oneOf, whole, amount, currency, rate, weight, date, id, assertVersion };
