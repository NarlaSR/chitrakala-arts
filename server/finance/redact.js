'use strict';
// ARCH-POS-01 (POS-11): account, card, routing and taxpayer numbers are cut to their last four digits before anything from a
// statement is stored, shown or logged. Transaction references are needed to reconcile, so a bare number is cut only where
// it is certainly an account: it is the file's own account number, a card number, an IBAN, or a label beside it says so.
const MASK = '****';
const tail = (digits) => `${MASK}${digits.slice(-4)}`;
const digitsOf = (text) => String(text).replace(/\D/g, '');
// Runs of spaces are made one first, so that spacing a number out does not hide it.
const spaced = (text) => String(text || '').replace(/\s+/g, ' ');

function luhn(digits) {
  let sum = 0;
  for (let i = 0; i < digits.length; i += 1) {
    let d = Number(digits[digits.length - 1 - i]);
    if (i % 2) { d *= 2; if (d > 9) d -= 9; }
    sum += d;
  }
  return sum % 10 === 0;
}
const CARD_SHAPES = [/^4(\d{12}|\d{15}|\d{18})$/, /^(5[1-5]\d{14}|2(22[1-9]|2[3-9]\d|[3-6]\d\d|7[01]\d|720)\d{12})$/, /^3[47]\d{13}$/, /^6(011|5\d\d)\d{12,15}$/, /^3(0[0-5]|[68]\d)\d{11}$/];
const isCardNumber = (digits) => CARD_SHAPES.some((p) => p.test(digits)) && luhn(digits);

// A card number may stand beside other digits (a date, a count): every stretch of whole groups is tried.
function cutCards(run) {
  const groups = run.split(/([ ._-]+)/); // group, separator, group, ...
  for (let from = 0; from < groups.length; from += 2) {
    let digits = '';
    for (let to = from; to < groups.length; to += 2) {
      digits += groups[to];
      if (digits.length > 19) break;
      if (digits.length >= 13 && isCardNumber(digits)) {
        groups.splice(from, to - from + 1, tail(digits));
        break;
      }
    }
  }
  return groups.join('');
}

// International account numbers, written solid or in fours.
function isIban(text) {
  const s = text.replace(/ /g, '');
  if (s.length < 15 || s.length > 34) return false;
  let rest = 0;
  for (const c of s.slice(4) + s.slice(0, 4)) for (const d of String(parseInt(c, 36))) rest = (rest * 10 + Number(d)) % 97;
  return rest === 1;
}
const IBAN = /\b[A-Z]{2}\d{2}(?:[A-Z0-9]{11,30}|(?: [A-Z0-9]{4}){2,7}(?: [A-Z0-9]{1,3})?)\b/g;

// Words after a spaced-out IBAN look like more of it, so shorter readings are tried.
function cutIban(found) {
  const groups = found.split(' ');
  for (let n = groups.length; n > 0; n -= 1) {
    const taken = groups.slice(0, n).join('');
    if (isIban(taken)) return [`${MASK}${taken.slice(-4)}`, ...groups.slice(n)].join(' ');
  }
  return found;
}

const DATE_LIKE = /^(19|20)\d\d[-/ ._]?(0[1-9]|1[0-2])[-/ ._]?(0[1-9]|[12]\d|3[01])$/;
// Money with cents and a written-out date are never account numbers: the broad rules below leave them as they are.
const FIGURE = /((?<![\d.-])(?:\d{1,9}\.\d{2}|(?:19|20)\d\d-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01]))(?!\d|[.-]\d))/;
const beside = (text, mask) => String(text).split(FIGURE).map((part, i) => (i % 2 ? part : mask(part))).join('');
const LABEL = /\b(acct|account|a\/c|checking|chk(?!\s*#)|sav|savings|card|routing|aba|rtn|iban|ending(?: in)?|(?:transfer|xfer|wire) (?:to|from))((?:\s|_|#|:|\.|=|-|\*|•|x{2,}|no\b|num\b|number\b|transit\b|is\b|acct\b|account\b|chk\b|sav\b|card\b|ending\b|in\b)*)(\d(?:[ _-]?\d){4,})(?!\d|\.\d)/gi;

// The parts every field gets: the file's own account numbers, card numbers, IBANs and taxpayer numbers.
function certain(text, own = []) {
  let out = spaced(text);
  for (const number of own) {
    const digits = digitsOf(number);
    if (digits.length >= 5) out = out.replace(new RegExp(digits.split('').join('[ _-]*'), 'g'), tail(digits));
  }
  out = out.replace(IBAN, cutIban);
  out = out.replace(/\d(?:[ ._-]*\d){12,}/g, cutCards);
  return out.replace(/(?<!\d)\d{3}-\d{2}-(\d{4})(?!\d)/g, `***-**-$1`);
}

// A description, reference or batch id: also a number that a label beside it calls an account.
const maskText = (text, own) => certain(text, own).replace(LABEL, (whole, label, between, number) => (DATE_LIKE.test(number) ? whole : `${label}${between}${tail(digitsOf(number))}`));

// Where no number is an identifier but a date or an amount may stand: a value echoed back in an error.
const maskEvery = (text) => beside(spaced(text), (part) => part.replace(/\d(?:[ ._-]{0,3}\d){4,}/g, (found) => (DATE_LIKE.test(found) ? found : tail(digitsOf(found)))));

// An account column holds account numbers only, also one that reads like a date.
const maskAccount = (text) => spaced(text).replace(/\d(?:[ ._-]{0,3}\d){4,}/g, (found) => tail(digitsOf(found)));

// Words the owner types (reasons and notes): labelled accounts and any long run of digits.
const maskNote = (text) => (text ? beside(maskText(text), (part) => part.replace(/\d(?:[ ._-]{0,3}\d){6,}/g, (found) => (DATE_LIKE.test(found) ? found : tail(digitsOf(found))))) : text);

// Until the real export formats are checked, a long number left after masking cannot be told from an account number, so
// the file is refused. The one exception is a payment reference already recorded here (verified), standing on its own.
// Year first, month first or day first, with one kind of separator. Dates are set apart before numbers are looked for.
const WHOLE_DATE = /(?<!\d)(?:(?:19|20)\d\d([-. ]?)(?:0[1-9]|1[0-2])\1(?:0[1-9]|[12]\d|3[01])|(?:0?[1-9]|[12]\d|3[01])([-. ])(?:0?[1-9]|[12]\d|3[01])\2(?:19|20)\d\d)(?!\d)/g;
function holdsUnverified(text, verified = []) {
  let out = spaced(text).toUpperCase();
  for (const reference of verified) {
    const literal = reference.toUpperCase().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    out = out.replace(new RegExp(`(?<![0-9A-Z])${literal}(?![0-9A-Z])`, 'g'), '|');
  }
  return out.split(FIGURE).some((part, i) => !(i % 2) && /\d(?:[ ._-]{0,3}\d){6,}/.test(part.replace(WHOLE_DATE, '|')));
}

// A file name: a date in it is set apart first, so that it is not read as part of a number beside it.
const DATE_IN_NAME = /((?<!\d)(?:19|20)\d\d[-_ .]?(?:0[1-9]|1[0-2])[-_ .]?(?:0[1-9]|[12]\d|3[01])(?!\d))/;
const maskFileName = (text, own) => certain(text, own).split(DATE_IN_NAME)
  .map((part, i) => (i % 2 ? part : part.replace(/\d(?:[ ._-]?\d){4,}/g, (found) => tail(digitsOf(found))))).join('');

const holdsFullNumber = (text) => /\d(?:[ ._-]{0,3}\d){4,}/.test(spaced(text));

module.exports = { maskText, maskEvery, maskAccount, maskFileName, maskNote, holdsFullNumber, holdsUnverified, isCardNumber };
