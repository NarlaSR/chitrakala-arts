'use strict';
// ARCH-POS-14: the comparison behind the cross-report reconciliation check must fail on every kind of difference. These
// tests feed it a small agreeing capture and then break it one way at a time. No database, browser or network.
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { UNKNOWN, toCents, sumShown, bySale, parseCsv, csvHeader, reconcile } = require('../../e2e/lib/reconcile');

const stamped = { snapshot: 'snap-1', build: 'build-1', from: '2026-12-01', to: '2026-12-31', basis: 'ACCRUAL', timeZone: 'America/New_York' };
const payment = (id, cents) => ({ id, sale_id: 5, cents, date: '2026-12-26', status: 'VERIFIED', fee: 'UNKNOWN' });
const source = () => ({
  ...stamped,
  figures: { received: 32540, held: 7000, use_tax: { cents: 0, known: 0, missing: 1 }, fees: { cents: 160, known: 1, missing: 6 }, report_status: 'PROVISIONAL' },
  records: { payments: [payment('P-5', 4000), payment('P-6', 3000)] },
  ties: [{ name: 'money', left: 100, right: 100 }],
});
const surfaces = () => [
  { name: 'screen', kind: 'screen', ...stamped, figures: { received: 32540, use_tax: UNKNOWN, fees: 160, report_status: 'PROVISIONAL' }, records: {}, requires: ['received', 'use_tax', 'fees'] },
  { name: 'api', kind: 'json', ...stamped, figures: { received: 32540, use_tax: 0, fees: 160 }, records: {}, requires: ['received', 'use_tax'] },
  { name: 'file', kind: 'file', ...stamped, notStated: ['timeZone'], timeZone: undefined, figures: { received: 32540 },
    records: { payments: [payment('P-5', 4000), payment('P-6', 3000)] }, requires: ['received'], requiresRecords: ['payments'] },
];
const NAMES = ['screen', 'api', 'file'];
const codes = (findings) => findings.map((f) => `${f.class} ${f.code}`);
const broken = (change, names = NAMES) => {
  const src = source();
  const list = surfaces();
  change(list, src);
  return codes(reconcile(src, list, names));
};

describe('ARCH-POS-14 reconciliation comparison', () => {
  it('passes only when everything agrees', () => {
    assert.deepEqual(reconcile(source(), surfaces(), NAMES), []);
  });

  it('reports a missing record, an extra one, a repeated one and a changed one', () => {
    assert.deepEqual(broken((s) => s[2].records.payments.pop()), ['REPORT MISSING_RECORD']);
    assert.deepEqual(broken((s) => s[2].records.payments.push({ ...payment('P-9', 1), sale_id: 9 })), ['REPORT EXTRA_RECORD']);
    assert.deepEqual(broken((s) => s[2].records.payments.push(payment('P-6', 3000))), ['REPORT DUPLICATE_RECORD']);
    assert.deepEqual(broken((s) => { s[2].records.payments[0].cents = 4001; }), ['REPORT RECORD_MISMATCH']);
    assert.deepEqual(broken((s) => { delete s[2].records.payments; }), ['REPORT MISSING_VALUE']);
  });

  it('reports one cent, an unknown shown as zero, a zero shown as unknown and a figure that is not shown', () => {
    assert.deepEqual(broken((s) => { s[0].figures.received += 1; }), ['REPORT VALUE_MISMATCH']);
    assert.deepEqual(broken((s) => { s[0].figures.use_tax = 0; }), ['REPORT VALUE_MISMATCH']);
    assert.deepEqual(broken((s) => { s[0].figures.fees = UNKNOWN; }), ['REPORT VALUE_MISMATCH']);
    assert.deepEqual(broken((s) => { s[1].figures.use_tax = UNKNOWN; }), ['REPORT VALUE_MISMATCH']);
    assert.deepEqual(broken((s) => { delete s[0].figures.fees; }), ['REPORT MISSING_VALUE']);
    assert.deepEqual(broken((s) => { s[0].figures.report_status = 'COMPLETE'; }), ['REPORT VALUE_MISMATCH']);
    assert.deepEqual(broken((s) => { s[0].figures.invented = 1; }), ['REPORT UNCHECKABLE_VALUE']);
  });

  it('reports a capture from other data, another build, other dates or another basis as a capture error, not a product one', () => {
    for (const [key, code] of [['snapshot', 'SNAPSHOT'], ['build', 'BUILD'], ['from', 'FROM'], ['to', 'TO'], ['basis', 'BASIS'], ['timeZone', 'TIMEZONE']]) {
      assert.deepEqual(broken((s) => { s[0][key] = 'other'; }), [`CAPTURE ${code}_MISMATCH`]);
      assert.deepEqual(broken((s) => { delete s[0][key]; }), [`CAPTURE ${code}_MISMATCH`]);
    }
    assert.deepEqual(broken((s) => s.pop()), ['CAPTURE MISSING_SURFACE']);
    assert.deepEqual(broken((s) => { s[1].requires = []; }), ['CAPTURE NOTHING_REQUIRED']);
  });

  it('reports a record that leaves out what it should say, and a figure a surface no longer claims to show', () => {
    assert.deepEqual(broken((s) => { delete s[2].records.payments[0].cents; }), ['REPORT MISSING_FIELD']);
    assert.deepEqual(broken((s) => { s[2].records.payments[0] = { id: 'P-5' }; }), Array(5).fill('REPORT MISSING_FIELD'));
    const list = surfaces();
    delete list[1].figures.use_tax;
    list[1].requires = ['received'];
    assert.deepEqual(codes(reconcile(source(), list, { screen: {}, api: { figures: ['use_tax'] }, file: {} })), ['REPORT MISSING_VALUE']);
    assert.deepEqual(codes(reconcile(source(), surfaces(), { screen: {}, api: {}, file: {}, other: {} })), ['CAPTURE MISSING_SURFACE']);
  });

  it('adds amounts without ever counting a missing one as nothing', () => {
    assert.equal(sumShown([100, 200]), 300);
    assert.equal(sumShown([]), 0);
    assert.equal(sumShown([100, UNKNOWN]), 100);
    assert.equal(sumShown([UNKNOWN, UNKNOWN]), UNKNOWN);
    for (const gap of [null, undefined, '', 'Unavailable']) assert.equal(sumShown([100, gap]), undefined);
  });

  it('adds up several retentions of one sale, so that a dropped one shows', () => {
    const two = [{ id: 7, cents: 1000, review: 'PENDING' }, { id: 7, cents: 1000, review: 'PENDING' }];
    const src = { ...source(), records: { kept: bySale(two) }, figures: {} };
    const listed = (records) => [{ name: 'sheet', kind: 'screen', ...stamped, figures: {}, records: { kept: bySale(records) }, requiresRecords: ['kept'] }];
    assert.deepEqual(reconcile(src, listed(two), []), []);
    assert.deepEqual(codes(reconcile(src, listed(two.slice(1)), [])), ['REPORT RECORD_MISMATCH']);
    assert.deepEqual(codes(reconcile(src, listed([...two, two[0]]), [])), ['REPORT RECORD_MISMATCH']);
    assert.deepEqual(csvHeader('\uFEFF"entry_id","date"\r\n'), ['entry_id', 'date']);
    assert.deepEqual(csvHeader(''), ['']);
  });

  it('reports money that the records themselves cannot explain', () => {
    assert.deepEqual(broken((s, src) => { src.ties[0].right = 99; }), ['REPORT UNEXPLAINED_DIFFERENCE']);
  });

  it('reads money and files without ever turning a gap into zero', () => {
    assert.deepEqual(['$1,234.50', '−$1.60', '-220.00', '0.00', '$0.00', 'Unknown', 'UNKNOWN'].map(toCents), [123450, -160, -22000, 0, 0, UNKNOWN, UNKNOWN]);
    assert.deepEqual(['', undefined, null, 'Unavailable', '1.2.3'].map(toCents), [null, null, null, 'Unavailable', '1.2.3']);
    assert.deepEqual(parseCsv('﻿"a","b"\r\n"x, ""y""",\r\n'), [{ a: 'x, "y"', b: '' }]);
    assert.throws(() => parseCsv('"a","b"\r\n"1"\r\n'), /1 cells where the header has 2/);
  });
});
