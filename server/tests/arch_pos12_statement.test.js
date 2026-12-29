'use strict';
// ARCH-POS-01 (POS-11): reading statement files, without a database. Every row and column name is invented.
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const S = require('../finance/bankStatement');
const { allocate, shareFees } = require('../finance/bankMatches');
const R = require('../finance/redact');
const { explains } = require('../finance/lineRules');

const TODAY = '2026-03-31';
const code = (fn, expected) => assert.throws(fn, (e) => e.code === expected, expected);
const row = (values, mapping, source = 'CHASE') => S.readRow({ row: 2, values, problem: null }, { date: 'd', description: 'x', amount: 'a', date_format: 'YMD', ...mapping }, source, TODAY);
const card = { fee: 'f', net: 'n', type: 't', fee_sign: 'POSITIVE', types: { S: 'SALE', R: 'REFUND', C: 'CHARGEBACK', F: 'FEE', A: 'ADJUSTMENT', D: 'IGNORE' } };

describe('POS-11: reading a statement file', () => {
  it('reads quoted fields, doubled quotes, line breaks inside quotes, a byte order mark and either line ending', () => {
    const { header, rows } = S.parseCsv('﻿Date,What,Amount\r\n"2026-01-02","a, ""b""\nc",5\n\n2026-01-03,d,6\n');
    assert.deepEqual(header, ['Date', 'What', 'Amount']);
    assert.deepEqual(rows.map((r) => r.values.What), ['a, "b"\nc', 'd']);
    assert.deepEqual(rows.map((r) => r.row), [2, 3]);
  });

  it('refuses a file it cannot be certain about, and marks rows with the wrong number of values', () => {
    code(() => S.parseCsv(''), 'FILE_EMPTY');
    code(() => S.parseCsv('a,b'), 'FILE_EMPTY');
    code(() => S.parseCsv('a,b\n"x"y,1'), 'CSV_MALFORMED');
    code(() => S.parseCsv('a,b\n"x,1'), 'CSV_MALFORMED');
    code(() => S.parseCsv('a,,b\n1,2,3'), 'HEADER_UNREADABLE');
    code(() => S.parseCsv('a,A\n1,2'), 'HEADER_REPEATED');
    code(() => S.parseCsv(`a\n${'x'.repeat(S.MAX_CHARS)}`), 'FILE_TOO_LARGE');
    const { rows } = S.parseCsv('a,b\n1\n1,2,3\n1,2,');
    assert.deepEqual(rows.map((r) => r.problem !== null), [true, true, false]);
  });

  it('reads amounts exactly and refuses anything doubtful', () => {
    for (const [text, minor] of [['1', 100], ['1.5', 150], ['-1.05', -105], ['(2.00)', -200], ['2.00-', -200], ['$1,234.56', 123456], ['-$3', -300], ['$-3', -300],
      ['+4.10', 410], ['.5', 50], ['0.00', 0], ['12.3400', 1234], ['', null]]) {
      assert.equal(S.readAmount(text), minor, text);
    }
    for (const text of ['1,5', '1.234', '1 000', '--1', '(-1)', 'abc', '1e3', '12,34.00', '€5', '99999999999']) assert.ok(Number.isNaN(S.readAmount(text)), text);
  });

  it('reads a date only in the order the owner named, and only if it exists', () => {
    assert.equal(S.readDate('03/04/2026', 'MDY'), '2026-03-04');
    assert.equal(S.readDate('03/04/2026', 'DMY'), '2026-04-03');
    assert.equal(S.readDate('2026-03-04T23:59:00Z', 'YMD'), '2026-03-04');
    assert.equal(S.readDate('3/4/2026 9:00 PM', 'MDY'), '2026-03-04');
    for (const [text, f] of [['13/01/2026', 'MDY'], ['02/30/2026', 'MDY'], ['26-03-04', 'YMD'], ['03/04/26', 'MDY'], ['2026-03-04', 'MDY'], ['', 'YMD']]) assert.equal(S.readDate(text, f), null, `${text} ${f}`);
  });

  it('keeps the signs straight on a card report and takes a fee row once', () => {
    const t = (values) => row({ d: '2026-03-01', x: 'x', f: '', n: '', ...values }, card);
    assert.deepEqual([t({ t: 'S', a: '10.00', f: '0.30', n: '9.70' }).transaction.amount, t({ t: 'S', a: '10.00', f: '0.30' }).transaction.fee], [1000, 30]);
    assert.equal(t({ t: 'R', a: '-10.00' }).transaction.amount, -1000);
    // A positive refund or chargeback is something being undone unless the owner said refunds are written that way.
    assert.match(t({ t: 'R', a: '10.00' }).error, /unlike how refunds are written/);
    assert.match(t({ t: 'C', a: '80.00' }).error, /unlike how refunds are written/);
    const positive = (values) => row({ d: '2026-03-01', x: 'x', f: '', n: '', ...values }, { ...card, refund_sign: 'POSITIVE' });
    assert.deepEqual([positive({ t: 'R', a: '10.00', n: '10.00' }).transaction.amount, positive({ t: 'S', a: '10.00' }).transaction.amount], [-1000, 1000]);
    assert.match(positive({ t: 'R', a: '-10.00' }).error, /unlike how/);
    assert.equal(S.guessType('Chargeback reversal'), 'ADJUSTMENT');
    assert.equal(t({ t: 'R', a: '-10.00', f: '-0.30', n: '-9.70' }).transaction.fee, -30);
    assert.equal(t({ t: 'C', a: '-10.00' }).transaction.amount, -1000);
    // The fee of a chargeback or an adjustment is a fee line of its own; a fee given back is a credit.
    const charged = t({ t: 'C', a: '-90.00', f: '15.00', n: '-105.00' });
    assert.deepEqual([charged.transaction.amount, charged.transaction.fee, charged.feeTransaction.type, charged.feeTransaction.amount], [-9000, null, 'ADJUSTMENT', -1500]);
    const bare = t({ t: 'C', a: '0.00', f: '15.00' });
    assert.deepEqual([bare.transaction.type, bare.transaction.amount, bare.feeTransaction], ['ADJUSTMENT', -1500, undefined]);
    const returned = t({ t: 'A', a: '5.00', f: '-2.00' });
    assert.deepEqual([returned.feeTransaction.type, returned.feeTransaction.amount], ['ADJUSTMENT', 200]);
    assert.equal(t({ t: 'C', a: '-90.00' }).feeTransaction, undefined);
    for (const fee of [{ a: '', f: '12.00' }, { a: '-12.00', f: '' }, { a: '-12.00', f: '12.00' }]) {
      const got = t({ t: 'F', ...fee }).transaction;
      assert.deepEqual([got.amount, got.fee], [-1200, null]);
    }
    assert.match(t({ t: 'F', a: '-12.00', f: '1.00' }).error, /two different amounts/);
    // A fee given back is not read as one charged, in either way of writing charges.
    assert.match(t({ t: 'F', a: '12.00' }).error, /other sign/);
    assert.match(t({ t: 'F', a: '', f: '-12.00' }).error, /other sign/);
    assert.equal(positive({ t: 'F', a: '12.00' }).transaction.amount, -1200);
    assert.match(positive({ t: 'F', a: '-12.00' }).error, /other sign/);
    // Fee rows may be written positive while refunds are negative.
    const mixed = (values) => row({ d: '2026-03-01', x: 'x', f: '', n: '', ...values }, { ...card, refund_sign: 'NEGATIVE', fee_row_sign: 'POSITIVE' });
    assert.deepEqual([mixed({ t: 'F', a: '12.00' }).transaction.amount, mixed({ t: 'R', a: '-10.00' }).transaction.amount], [-1200, -1000]);
    assert.match(t({ t: 'S', a: '-1.00' }).error, /negative/);
    assert.match(t({ t: 'S', a: '1.00', f: '2.00' }).error, /fee of a sale/);
    assert.match(t({ t: 'S', a: '10.00', f: '0.30', n: '9.00' }).error, /net does not equal/);
    assert.match(t({ t: 'Z', a: '1.00' }).error, /Choose what the row type “Z” means\./);
    assert.match(t({ t: '', a: '1.00' }).error, /blank/);
    assert.ok(t({ t: 'D', a: '1.00' }).ignored);
    // A processor that writes charged fees as negatives.
    assert.equal(row({ d: '2026-03-01', x: 'x', a: '10.00', f: '-0.30' }, { fee: 'f', fee_sign: 'NEGATIVE' }).transaction.fee, 30);
  });

  it('a bank row: two amount columns, posting date and currency must agree', () => {
    const two = (values) => S.readRow({ row: 2, values: { d: '2026-03-01', x: 'x', out: '', in: '', p: '', c: '', ...values }, problem: null },
      { date: 'd', description: 'x', debit: 'out', credit: 'in', posted: 'p', currency: 'c', date_format: 'YMD' }, 'BANK', TODAY);
    assert.equal(two({ out: '5.00' }).transaction.amount, -500);
    assert.equal(two({ in: '5.00', c: 'usd', p: '2026-03-03' }).transaction.amount, 500);
    assert.match(two({ out: '5', in: '5' }).error, /Both/);
    assert.match(two({ in: '-55.00' }).error, /money-in column holds a negative/);
    assert.match(two({ out: '-55.00' }).error, /other sign/);
    assert.match(two({}).error, /No amount/);
    assert.match(two({ in: '5', p: '2026-02-01' }).error, /do not agree/);
    assert.match(two({ in: '5', c: 'INR' }).error, /US dollar/);
    assert.match(two({ in: '5', d: '2026-04-01' }).error, /future/);
  });

  it('the identity of a transaction ignores the fee and the spacing of a reference, and nothing else', () => {
    const t = { date: '2026-03-01', amount: 100, type: 'SALE', reference: 'ab 1', description: 'x  y', fee: 3 };
    const base = S.identity('CHASE', 'Acc', t);
    assert.equal(S.identity('CHASE', 'ACC', { ...t, fee: null, reference: 'AB1', description: 'X y' }), base);
    for (const change of [{ date: '2026-03-02' }, { amount: 101 }, { type: 'REFUND' }, { reference: 'AB2' }, { description: 'z' }]) {
      assert.notEqual(S.identity('CHASE', 'Acc', { ...t, ...change }), base);
    }
  });

  it('allocation ties both sides exactly, leaving the difference open on the larger side', () => {
    const item = (remaining, asked = null) => ({ remaining, asked, label: 'item' });
    let lines = [item(6000)]; let records = [item(10000)];
    allocate(lines, records, 0);
    assert.deepEqual([lines[0].alloc, records[0].alloc], [6000, 6000]);
    // A deposit of 90 for a payment of 100 less a refund of 10.
    lines = [item(9000)]; records = [item(10000), item(-1000)];
    allocate(lines, records, 0);
    assert.deepEqual(records.map((r) => r.alloc), [10000, -1000]);
    lines = [item(100)]; records = [item(100), item(50)];
    code(() => allocate(lines, records, 0), 'NOT_USED');
    code(() => allocate([item(100)], [item(-100)], 0), 'DOES_NOT_BALANCE');
    code(() => allocate([item(100)], [item(100, 101)], 0), 'MORE_THAN_OPEN');
    code(() => allocate([item(100, 90)], [item(100, 80)], 0), 'DOES_NOT_BALANCE');
    code(() => allocate([item(0)], [item(1)], 0), 'NOTHING_LEFT');
    code(() => allocate([item(96)], [item(100)], 3), 'DOES_NOT_BALANCE');
  });

  it('the fee of card lines is shared to the cent and never made up', () => {
    const line = (alloc, total, fee, used = 0, feeUsed = 0) => ({ alloc, total, fee, used, fee_used: feeUsed });
    const pay = (alloc, extra = {}) => ({ what: 'payment', kind: 'PAYMENT', request: `r${alloc}`, alloc, ...extra });
    // One line over three payments: the shares add to the fee exactly.
    let records = [pay(3333), pay(3333), pay(3334)];
    shareFees('CHASE', [line(10000, 10000, 100)], records);
    assert.equal(records.reduce((a, r) => a + r.fee, 0), 100);
    // A line used in two goes: the second takes what the first left.
    const first = [pay(3333)];
    shareFees('CHASE', [line(3333, 10000, 101)], first);
    const second = [pay(6667)];
    shareFees('CHASE', [line(6667, 10000, 101, 3333, first[0].fee)], second);
    assert.equal(first[0].fee + second[0].fee, 101);
    // Without a fee on the report there is none.
    records = [pay(100)];
    shareFees('CHASE', [line(100, 100, null)], records);
    assert.equal(records[0].fee, null);
    // Money above a balance: the fee of the transfer stays on its first row.
    records = [pay(8000, { request: 'k' }), pay(2000, { request: 'k.over', kind: 'OVERPAYMENT' })];
    shareFees('CHASE', [line(10000, 10000, 260)], records);
    assert.deepEqual(records.map((r) => r.fee), [260, null]);
  });

  it('account, card and taxpayer numbers are cut to four digits; transaction references are kept', () => {
    // Invented numbers only: 4111… is the published test card number.
    for (const [text, kept] of [
      ['Online transfer to account 000123456789 transaction#: 98765432101', 'Online transfer to account ****6789 transaction#: 98765432101'],
      ['TRANSFER TO SAV ...00987654', 'TRANSFER TO SAV ...****7654'],
      ['Wire from acct no. 1234-5678-90 ref 55500011122', 'Wire from acct no. ****7890 ref 55500011122'],
      ['routing 021000021', 'routing ****0021'],
      ['Purchase 4111 1111 1111 1111 approved', 'Purchase ****1111 approved'],
      ['Payer 123-45-6789', 'Payer ***-**-6789'],
      ['ACH TRACE 021000021234567 ORIG ID:9200502235', 'ACH TRACE 021000021234567 ORIG ID:9200502235'],
      ['CHK #100234 and CARD 1216', 'CHK #100234 and CARD 1216'],
    ]) assert.equal(R.maskText(text), kept, text);
    assert.equal(R.maskText('Deposit to 55512349876 today', ['55512349876']), 'Deposit to ****9876 today', 'the file’s own account number needs no label');
    assert.equal(R.maskText('12345678901234'), '12345678901234');
    assert.equal(R.maskText('4111111111111111'), '****1111');
    assert.equal(R.maskNote('it was 000123456789'), 'it was ****6789');
    assert.equal(R.maskEvery('The amount "000123456789" cannot be read.'), 'The amount "****6789" cannot be read.');
    assert.equal(R.maskFileName('export-000998877660001-20261216.csv'), 'export-****0001-20261216.csv');
    // Money and dates are not account numbers.
    for (const figure of ['The net does not equal the amount less the fee (110.05).', 'Paid 1500.00 2026-12-01 by 1234567.89 in all', 'Transfer to 125000.00 booked']) {
      assert.equal(R.maskEvery(figure), figure);
      assert.equal(R.maskNote(figure), figure);
    }
    assert.equal(R.maskEvery('account 000123456789 sent 250.00'), 'account ****6789 sent 250.00');
    const kept = S.readRow({ row: 2, values: { d: '2026-03-01', x: 'payout total', a: '12110.05', f: 'see 000123456789' }, problem: null },
      { date: 'd', description: 'x', amount: 'a', fee: 'f', date_format: 'YMD' }, 'CHASE', TODAY);
    assert.deepEqual([kept.raw.a, kept.raw.f], ['12110.05', 'see ****6789']);
    assert.ok(!kept.error.includes('000123456789'), kept.error);
    assert.equal(R.holdsFullNumber('Checking 1234 5678'), true);
    assert.equal(R.holdsFullNumber('Checking 2026'), false);
    // Masking what is already masked changes nothing, so a line recorded once is found again.
    const once = R.maskText('transfer to account 000123456789');
    assert.equal(R.maskText(once), once);
  });

  it('a row keeps only the chosen columns, and an error does not echo a number', () => {
    const values = { d: '2026-03-01', x: 'to account 000123456789', a: '5.00', acct: '000998877665', Balance: '9,999.00', Holder: 'Invented Person' };
    const got = S.readRow({ row: 2, values, problem: null }, { date: 'd', description: 'x', amount: 'a', account: 'acct', date_format: 'YMD' }, 'BANK', TODAY, ['000998877665']);
    assert.deepEqual(got.raw, { d: '2026-03-01', x: 'to account ****6789', a: '5.00', acct: '****7665' });
    assert.deepEqual([got.transaction.description, got.transaction.account_last4], ['to account ****6789', '7665']);
    const bad = S.readRow({ row: 2, values: { ...values, d: '000123456789' }, problem: null }, { date: 'd', description: 'x', amount: 'a', date_format: 'YMD' }, 'BANK', TODAY);
    assert.ok(!bad.error.includes('000123456789') && bad.error.includes('****6789'), bad.error);
  });

  it('disputed money is named a chargeback, and each kind of line takes its own kind of record', () => {
    const header = ['d', 'x', 'a', 't'];
    const base = { date: 'd', description: 'x', amount: 'a', type: 't', date_format: 'YMD' };
    for (const [value, kind] of [['Chargeback', 'IGNORE'], ['Chargeback', 'ADJUSTMENT'], ['Dispute', 'SALE'], ['CHARGE BACK', 'FEE']]) {
      assert.throws(() => S.mappingInput({ ...base, types: { [value]: kind } }, header, 'CHASE'), /name them a chargeback/, `${value} ${kind}`);
    }
    for (const [value, kind] of [['Chargeback', 'CHARGEBACK'], ['Chargeback fee', 'FEE'], ['Chargeback reversal', 'ADJUSTMENT']]) S.mappingInput({ ...base, types: { [value]: kind } }, header, 'CHASE');
    const cost = (category, nature = 'OPERATING') => ({ what: 'expense', nature, category });
    const card = (type, description = 'x') => ({ source: 'CHASE', type, description, minor: -100 });
    assert.deepEqual([cost('CHARGEBACK'), cost('PAYMENT_PROCESSING'), cost('GENERAL'), cost(null, 'OWNER_FUNDING'), { what: 'payment', kind: 'REFUND' }].map((r) => explains(card('CHARGEBACK'), r)),
      [true, false, false, false, true]);
    assert.deepEqual(['FEE', 'ADJUSTMENT'].map((t) => explains(card(t, t === 'FEE' ? 'x' : 'Fee on: y'), cost('CHARGEBACK'))), [false, false]);
    const bank = { source: 'BANK', description: 'Synthetic CHARGEBACK debit', minor: -100 };
    assert.deepEqual([cost('CHARGEBACK'), cost('GENERAL'), cost(null, 'SUPPLIER_SETTLEMENT')].map((r) => explains(bank, r)), [true, false, false]);
  });

  it('review 3: spacing, neighbouring digits, IBANs, account columns and file names do not let a number through', () => {
    // Invented and published test numbers only.
    const PAN = '4111111111111111';
    for (const text of ['4111  1111  1111  1111', `${PAN} 12/27`, `12 ${PAN}`, `CARD${PAN}`, '4111 - 1111 - 1111 - 1111', 'ref 5555555555554444 1227']) {
      for (const mask of [R.maskText, R.maskNote]) assert.ok(!mask(text).replace(/\D/g, '').match(/4111111111111111|5555555555554444/), `${text} -> ${mask(text)}`);
    }
    assert.equal(R.maskText('IBAN GB29NWBK60161331926819 paid'), 'IBAN ****6819 paid');
    assert.equal(R.maskText('to GB29 NWBK 6016 1331 9268 19'), 'to ****6819');
    assert.equal(R.maskText('routing transit number 021000021'), 'routing transit number ****0021');
    assert.equal(R.maskText('ACCT  123456  789012'), 'ACCT ****9012');
    assert.equal(R.maskAccount('20110512'), '****0512');
    assert.equal(R.maskFileName('stmt 4111 1111 1111 1111.csv'), 'stmt ****1111.csv');
    assert.equal(R.maskFileName('20110512.csv', ['20110512']), '****0512.csv');
    assert.equal(R.holdsFullNumber('4111  1111'), true);
    assert.equal(R.maskText('ACH TRACE 021000021234567 ORIG ID:9200502235'), 'ACH TRACE 021000021234567 ORIG ID:9200502235');
    const got = S.readRow({ row: 2, values: { d: '2026-03-01', 'x 000123456789 account 000123456789': 'CHECK', a: '5.00', r: 'ACCT 987654321098' }, problem: null },
      { date: 'd', description: 'x 000123456789 account 000123456789', amount: 'a', reference: 'r', date_format: 'YMD' }, 'BANK', TODAY);
    assert.ok(!JSON.stringify(got).replace('x 000123456789 account', '').includes('987654321098'), JSON.stringify(got));
    assert.equal(got.transaction.reference, 'ACCT ****1098');
  });

  it('review 3: disputed money is known by its other spellings, and "and fee" is not the fee alone', () => {
    const header = ['d', 'x', 'a', 't'];
    const base = { date: 'd', description: 'x', amount: 'a', type: 't', date_format: 'YMD' };
    for (const [value, kind] of [['Charge-back', 'IGNORE'], ['CHGBK', 'ADJUSTMENT'], ['Chargeback and fee', 'FEE'], ['Chargeback + fees', 'FEE'], ['Chargeback with fee', 'FEE']]) {
      assert.throws(() => S.mappingInput({ ...base, types: { [value]: kind } }, header, 'CHASE'), /name them a chargeback/, `${value} ${kind}`);
    }
    assert.equal(S.guessType('Charge-back'), 'CHARGEBACK');
    assert.equal(S.guessType('Chargeback and fee'), 'CHARGEBACK');
    for (const description of ['MERCHANT CHARGE-BACK 991', 'CHGBK ITEM', 'Card DISPUTE debit']) {
      assert.equal(explains({ source: 'BANK', description, minor: -100 }, { what: 'expense', nature: 'OPERATING', category: 'GENERAL' }), false, description);
    }
    assert.deepEqual(['Payout', 'Deposit', 'Batch total', 'Refund', 'Chargeback reversal', 'Adjustment', 'Settlement fee'].map(S.payoutKind), [true, true, true, false, false, false, false]);
  });

  it('review 4: an IBAN before a word, a dotted card, a separated number in a file name; a bank charge is not a chargeback', () => {
    assert.equal(R.maskText('BE68 5390 0754 7034 WIRE'), '****7034 WIRE');
    assert.equal(R.maskText('card 4111.1111.1111.1111 ok'), 'card ****1111 ok');
    assert.equal(R.maskFileName('acct 0012-3456-7890.csv'), 'acct ****7890.csv');
    assert.equal(R.maskFileName('export-0001-20261216-2026-12-31.csv'), 'export-0001-20261216-2026-12-31.csv');
    const cost = { what: 'expense', nature: 'OPERATING', category: 'GENERAL' };
    const bank = (description) => explains({ source: 'BANK', description, minor: -100 }, cost);
    assert.equal(bank('SERVICE CHARGE BKLYN BRANCH'), true);
    assert.deepEqual(['CHARGEBACKS 3', 'CHARGEBACK#12', 'CHG BK ITEM', 'CHGBK991'].map(bank), [false, false, false, false]);
    assert.deepEqual(['CHARGEBACKADJ 4471', 'MERCHANT CHARGEBACKFEE', 'CHARGEBACKREF99', 'CHG_BK 2'].map(bank), [false, false, false, false]);
    for (const mask of [R.maskText, R.maskFileName]) {
      for (const text of ['card_4111_1111_1111_1111', 'stmt_4111_1111_1111_1111.csv']) assert.ok(!mask(text).includes('4111_1111_1111'), `${text} -> ${mask(text)}`);
    }
    assert.equal(R.maskFileName('acct_0012_3456_7890.csv'), 'acct_****7890.csv');
    assert.equal(R.maskFileName('export_0001_20261216.csv'), 'export_0001_20261216.csv');
    assert.deepEqual(['Reserve funding', 'Deposit holdback', 'Daily deposit', 'Payouts'].map(S.payoutKind), [false, false, true, true]);
  });

  it('rounding never makes a fee part negative or larger than what is left', () => {
    const pay = (alloc) => ({ what: 'payment', kind: 'PAYMENT', request: `p${Math.random()}`, alloc });
    const records = [pay(30), pay(30), pay(30), pay(10)];
    shareFees('CHASE', [{ alloc: 100, total: 100, fee: 2, used: 0, fee_used: 0 }], records);
    assert.ok(records.every((r) => r.fee >= 0), records.map((r) => r.fee).join());
    assert.equal(records.reduce((a, r) => a + r.fee, 0), 2);
    // The same line used in four goes, and a fee given back (negative) the same way.
    for (const fee of [2, -2, 1, 299]) {
      let used = 0; let taken = 0;
      for (const alloc of [30, 30, 30, 10]) {
        const line = { alloc, total: 100, fee, used, fee_used: taken };
        shareFees('CHASE', [line], [pay(alloc)]);
        assert.ok(line.share * fee >= 0 && Math.abs(taken + line.share) <= Math.abs(fee), `${fee}: ${line.share} after ${taken}`);
        used += alloc; taken += line.share;
      }
      assert.equal(taken, fee);
    }
  });
  it('dates in any usual order are not taken for account numbers, and long numbers beside them still are', () => {
    const { holdsUnverified } = require('../finance/redact');
    for (const text of ['12-01-2026', '1-5-2026', '31.12.2026', '12 01 2026', '2026-12-01', '20261201', 'Invoice dated 12-01-2026 and 12-05-2026']) assert.equal(holdsUnverified(text), false, text);
    for (const text of ['8877665', '12-01-2026 88776655', '88-77-6655', '12-01-202688', '887766554433']) assert.equal(holdsUnverified(text), true, text);
  });
});
