'use strict';
// ARCH-POS-01 (POS-11, Jira ARCH-POS-12): bank and card statement import, matching and reconciliation, on the real server.
//   DATABASE_URL=postgres://.../chitrakala_scratch_<name> CHITRAKALA_SCHEMA_PROFILE=current \
//     node --test --test-concurrency=1 server/tests/arch_pos12_bank.test.js
//
// SAFETY: DATABASE_URL must be a loopback chitrakala_scratch_* database (fail closed). Statement and sales records can never
// be deleted, so the suite works in its own database named <that name>_b_pos01 and drops it. Every statement, figure and
// name is invented: the column names are made up too and say nothing about any real bank's export.
//
// The tests run in order and share one set of records, as the real books would.
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const net = require('node:net');
const fs = require('node:fs');
const crypto = require('node:crypto');
const { spawn, spawnSync } = require('node:child_process');

require('dotenv').config({ path: path.join(__dirname, '..', '.env') });
const BASE_DB = require('./helpers/dbTargetSafety').assertScratchDatabase();
const { Pool } = require('pg');
const bcrypt = require('bcryptjs');

const ROOT = path.resolve(__dirname, '..', '..');
const SERVER = path.join(ROOT, 'server');
const PROFILE = process.env.CHITRAKALA_SCHEMA_PROFILE;
const BUILDER = path.join(ROOT, '.github', 'ci', 'db', 'build-test-database.cjs');
const NAME = `${BASE_DB}_b_pos01`;
const URL_ = (() => { const u = new URL(process.env.DATABASE_URL); u.pathname = `/${NAME}`; return u.toString(); })();
const runBuilder = (args) => spawnSync(process.execPath, [BUILDER, ...args], { env: { ...process.env, DATABASE_URL: URL_ }, encoding: 'utf8', timeout: 120000 });
const JWT = crypto.randomBytes(24).toString('hex');
const password = () => crypto.randomBytes(12).toString('hex');
const OWNER = { username: 'pos12owner', password: password() };
const STAFF = { username: 'pos12seller', password: password() };

let db; let server; let ownerToken; let staffToken; let venue; let today;
let serverLog = () => '';
let seq = 0;
const next = () => `${++seq}`;
const requestId = () => `pos12-request-${next()}`;
const q = async (sql, params = []) => (await db.query(sql, params)).rows;
const one = async (sql, params) => (await q(sql, params))[0];
const count = async (table, where = 'true', params = []) => (await one(`SELECT count(*)::int n FROM ${table} WHERE ${where}`, params)).n;
const cents = (v) => Math.round(Number(v) * 100);
const money = (minor) => (minor / 100).toFixed(2);

const freePort = () => new Promise((res) => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => res(p)); }); });
async function startServer() {
  const port = await freePort();
  const env = { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, TEMP: process.env.TEMP, TMP: process.env.TMP,
    DATABASE_URL: URL_, PORT: String(port), JWT_SECRET: JWT, NODE_ENV: 'test', POS_RECORDING: 'on', ...(process.env.NODE_OPTIONS ? { NODE_OPTIONS: process.env.NODE_OPTIONS } : {}) };
  const child = spawn(process.execPath, ['server.js'], { cwd: SERVER, env });
  let log = '';
  await new Promise((res, rej) => {
    const t = setTimeout(() => rej(new Error(`backend did not start: ${log.slice(-400)}`)), 40000);
    child.stdout.on('data', (d) => { log += d.toString(); if (log.includes('Server running')) { clearTimeout(t); res(); } });
    child.stderr.on('data', (d) => { log += d.toString(); });
    child.on('exit', (c) => { clearTimeout(t); rej(new Error(`backend exited ${c}: ${log.slice(-400)}`)); });
  });
  child.removeAllListeners('exit');
  serverLog = () => log;
  return { base: `http://127.0.0.1:${port}`, stop: () => child.kill() };
}

async function send(method, url, body, token) {
  const headers = token ? { Authorization: `Bearer ${token}` } : {};
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  const r = await fetch(server.base + url, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await r.text();
  let json = null; try { json = JSON.parse(text); } catch { /* not JSON */ }
  return { status: r.status, body: json, text };
}
// Money actions carry what the screen showed; a test sends it unless it says otherwise.
async function api(method, url, body, token = ownerToken) {
  const sale = /^\/api\/sales\/(\d+)\/(payments|returns|forfeit)$/.exec(url);
  const payment = /^\/api\/payments\/(\d+)\/refund$/.exec(url);
  if (method === 'POST' && (sale || payment)) {
    const id = sale ? sale[1] : (await one('SELECT sale_id FROM payments WHERE id = $1', [payment[1]])).sale_id;
    body = { entries_seen: (await send('GET', `/api/sales/${id}`, undefined, ownerToken)).body.entry_count, ...body };
  }
  return send(method, url, body, token);
}
const is = (response, status, code, what) => {
  assert.equal(response.status, status, `${what || ''} ${response.text.slice(0, 700)}`);
  if (code) assert.equal(response.body.code, code, `${what || ''} ${response.text.slice(0, 700)}`);
  return response.body;
};
const ok = async (method, url, body, status = 200) => is(await api(method, url, body), status, undefined, `${method} ${url}`);
const FINANCE = '/api/admin/finance';
const BANK = `${FINANCE}/bank`;

// ─── dates, sales and statements (all invented) ───────────────────────────
const day = (back) => { const d = new Date(`${today}T12:00:00Z`); d.setUTCDate(d.getUTCDate() - back); return d.toISOString().slice(0, 10); };
const us = (iso) => `${iso.slice(5, 7)}/${iso.slice(8, 10)}/${iso.slice(0, 4)}`;

async function sell(amount, extra = {}, { back = 0, complete = true } = {}) {
  const draft = await ok('POST', '/api/sales', { client_request_id: requestId(), channel: 'EXHIBITION', tax_location_id: venue,
    lines: [{ line_type: 'CUSTOM', title: 'Synthetic commission', unit_price: amount }] }, 201);
  const held = await ok('POST', `/api/sales/${draft.id}/hold`, {});
  const paid = await ok('POST', `/api/sales/${draft.id}/payments`, { client_request_id: requestId(), method: 'CASH', amount: held.total,
    ...(back ? { received_date: day(back) } : {}), ...extra }, 201);
  const payment = paid.payments.at(-1);
  await ok('POST', `/api/payments/${payment.id}/verify`, { reference: payment.reference || extra.reference });
  if (complete) await ok('POST', `/api/sales/${draft.id}/complete`, {});
  return { sale: draft.id, payment: payment.id };
}
const card = (amount, back = 0) => sell(amount, { method: 'CHASE', chase_channel: 'TAP_TO_PAY', reference: `CH-${next()}` }, { back });
const zelle = (amount, back = 0, reference = `ZL${1000 + Number(next())}`) => sell(amount, { method: 'ZELLE', reference }, { back }).then((s) => ({ ...s, reference }));
const cash = (amount, back = 0) => sell(amount, {}, { back });
const payment = (id) => one('SELECT * FROM payments WHERE id = $1', [id]);

const csv = (header, rows) => [header, ...rows].map((r) => r.map((v) => (/[",\n]/.test(String(v)) ? `"${String(v).replace(/"/g, '""')}"` : v)).join(',')).join('\r\n');
const BANK_HEAD = ['Posted', 'Details', 'Amount', 'Ref'];
const BANK_MAP = { date: 'Posted', description: 'Details', amount: 'Amount', reference: 'Ref', date_format: 'MDY' };
const CARD_HEAD = ['When', 'Kind', 'What', 'Gross', 'Fee', 'Net', 'Txn', 'Batch'];
const CARD_MAP = { date: 'When', type: 'Kind', description: 'What', amount: 'Gross', fee: 'Fee', net: 'Net', reference: 'Txn', batch: 'Batch', date_format: 'YMD', fee_sign: 'POSITIVE',
  types: { Sale: 'SALE', Refund: 'REFUND', Chargeback: 'CHARGEBACK', Fee: 'FEE', Adjustment: 'ADJUSTMENT', Deposit: 'IGNORE' } };
const bankFile = (rows) => csv(BANK_HEAD, rows.map(([back, text, amount, ref = '']) => [us(day(back)), text, amount, ref]));
const cardFile = (rows) => csv(CARD_HEAD, rows.map(([back, kind, what, gross, fee, netAmount, txn = '', batch = '']) => [day(back), kind, what, gross, fee, netAmount, txn, batch]));
// Every invented account and the last four digits it is told apart by.
const LAST4 = { 'Synthetic checking 0001': '0001', 'Synthetic merchant 0002': '0002', 'Synthetic savings 0009': '0009', 'Synthetic mistake': '0008', 'Synthetic savings restore': '0007', Other: '0006' };
const withAccount = (body) => ({ account_last4: LAST4[body.account], new_account: true, ...body });
const bankBody = (content, extra = {}) => withAccount({ source: 'BANK', account: 'Synthetic checking 0001', content, mapping: BANK_MAP, ...extra });
const cardBody = (content, extra = {}) => withAccount({ source: 'CHASE', account: 'Synthetic merchant 0002', content, mapping: CARD_MAP, ...extra });
const preview = (body) => ok('POST', `${BANK}/imports/preview`, body);
async function load(body, extra = {}, status = 201) {
  const seen = await preview(body);
  return ok('POST', `${BANK}/imports`, { ...body, expected_hash: seen.hash, client_request_id: requestId(), ...extra }, status);
}
const lineBy = async (text, source) => one(`SELECT * FROM bank_transactions WHERE description = $1 ${source ? 'AND source = $2' : ''} ORDER BY id LIMIT 1`, source ? [text, source] : [text]);
const lines = async (...texts) => Promise.all(texts.map(async (t) => ({ id: (await lineBy(t)).id })));

const matchBody = (kind, body) => ({ kind, ...body });
async function match(kind, body, extra = {}) {
  const seen = await ok('POST', `${BANK}/matches/preview`, matchBody(kind, body));
  return ok('POST', `${BANK}/matches`, { ...matchBody(kind, body), expected_hash: seen.hash, client_request_id: requestId(), ...extra }, 201);
}
const refuses = async (kind, body, code, status = 409) => is(await api('POST', `${BANK}/matches/preview`, matchBody(kind, body)), status, code, `${kind} ${code}`);
const unmatch = (id, reason = 'Synthetic: matched to the wrong entry') => ok('POST', `${BANK}/matches/${id}/reverse`, { reason });
const summary = (back = 400) => ok('GET', `${BANK}/summary?from=${day(back)}&to=${today}`);
const report = () => ok('GET', `${FINANCE}/report?from=2020-01-01&to=${today}`);
const workspace = () => ok('GET', `${BANK}/workspace`);
const expense = (extra = {}) => ok('POST', `${FINANCE}/expenses`, { client_request_id: requestId(), nature: 'OPERATING', category: 'GENERAL', currency: 'USD', amount: '10.00',
  expense_date: today, description: 'Synthetic expense', ...extra }, 201).then((r) => r.expense);
// What reconciliation must never change: sales, money records, expenses, stock and the figures made from them.
const books = async () => ({
  sales: await count('sales'), lines: await count('sale_lines'), payments: await count('payments'), entries: await count('finance_entries'),
  movements: await count('inventory_movements'),
  money: (await one('SELECT coalesce(sum(amount), 0) a FROM payments WHERE status <> \'VOID\'')).a,
  revenue: (await report()).sales.net_sales, expenses: (await report()).operating.expenses,
});
// Allocation is never more than a line or record holds, and every match balances: checked from the raw rows.
async function conserved() {
  const over = await q(`
    SELECT 'line' AS what, t.id FROM bank_transactions t JOIN bank_match_items i ON i.bank_transaction_id = t.id JOIN bank_matches m ON m.id = i.match_id AND m.reversed_at IS NULL
     GROUP BY t.id, i.face HAVING abs(sum(i.amount)) > abs(CASE WHEN i.face = 'NET' THEN t.amount - coalesce(t.fee_amount, 0) ELSE t.amount END)
    UNION ALL
    SELECT 'payment', p.id FROM payments p JOIN bank_match_items i ON i.payment_id = p.id JOIN bank_matches m ON m.id = i.match_id AND m.reversed_at IS NULL
     GROUP BY p.id HAVING abs(sum(i.amount)) > p.amount OR p.status = 'VOID'
    UNION ALL
    SELECT 'entry', e.id FROM finance_entries e JOIN bank_match_items i ON i.finance_entry_id = e.id JOIN bank_matches m ON m.id = i.match_id AND m.reversed_at IS NULL
     GROUP BY e.id HAVING abs(sum(i.amount)) > abs(e.amount)`);
  assert.deepEqual(over, [], 'nothing is matched for more than it holds');
  // Fees: a card line gives out no more than its fee and all of it once used up; a payment carries what its items say.
  const lost = await q(`
    SELECT t.id FROM bank_transactions t JOIN (SELECT i.bank_transaction_id AS id, sum(i.amount) AS amount, coalesce(sum(i.fee), 0) AS fee FROM bank_match_items i
        JOIN bank_matches m ON m.id = i.match_id AND m.reversed_at IS NULL AND m.kind = 'RECORDS' WHERE i.face = 'GROSS' GROUP BY i.bank_transaction_id) u ON u.id = t.id
     WHERE t.source = 'CHASE' AND t.fee_amount IS NOT NULL AND (abs(u.fee) > abs(t.fee_amount) OR u.fee * t.fee_amount < 0 OR (u.amount = t.amount AND u.fee <> t.fee_amount))`);
  assert.deepEqual(lost, [], 'no fee is lost or made up');
  const wrong = await q(`
    SELECT a.payment_id FROM bank_fee_adjustments a JOIN payments p ON p.id = a.payment_id
     WHERE a.reversed_at IS NULL AND (p.fee_amount <> a.fee_after OR a.fee_after <> (SELECT sum(i.fee) FROM bank_match_items i
       JOIN bank_matches m ON m.id = i.match_id AND m.reversed_at IS NULL WHERE i.payment_id = a.payment_id))`);
  assert.deepEqual(wrong, [], 'a statement fee is what the live matches add up to');
  const s = await summary();
  for (const a of s.accounts) assert.ok(a.money_in.balances && a.money_out.balances, `${a.account} adds up`);
  assert.ok(s.card.balances, 'gross less fees is net, and net is settled plus awaiting');
}

const S = {};

describe('POS-11: bank and card reconciliation', () => {
  before(async () => {
    const built = runBuilder(['--profile', PROFILE]);
    assert.equal(built.status, 0, built.stderr);
    db = new Pool({ connectionString: URL_, max: 12 });
    db.on('error', () => {});
    await q("DELETE FROM pricing_settings WHERE key IN ('fx_rate', 'usd_multiplier')");
    await q("INSERT INTO pricing_settings (key, value) VALUES ('fx_rate', '1'), ('usd_multiplier', '1')");
    for (const [u, role] of [[OWNER, 'admin'], [STAFF, 'staff']]) {
      await q('INSERT INTO users (id, username, password, role) VALUES ($1, $2, $3, $4)', [`pos12-${role}`, u.username, await bcrypt.hash(u.password, 10), role]);
    }
    ({ today } = await one("SELECT (now() AT TIME ZONE 'America/New_York')::date::text AS today"));
    server = await startServer();
    ownerToken = (await send('POST', '/api/auth/login', OWNER)).body.token;
    staffToken = (await send('POST', '/api/auth/login', STAFF)).body.token;
    assert.ok(ownerToken && staffToken);
    const place = await ok('POST', '/api/admin/tax/locations', { name: 'Synthetic venue', kind: 'VENUE', state: 'WY', county_code: '999', delivery_taxable: false, delivery_exception_note: 'Synthetic: rule checked for tests' }, 201);
    await ok('POST', `/api/admin/tax/locations/${place.id}/rates`, { state_rate_percent: '0', local_rate_percent: '0', effective_from: '2020-01-01', source_note: 'invented' }, 201);
    venue = place.id;
    await ok('POST', '/api/admin/payments/fee-rates', { method: 'CASH', percent: '0', fixed_amount: '0', effective_from: '2020-01-01', source_note: 'Synthetic: cash carries no fee' }, 201);
    await ok('POST', '/api/admin/payments/fee-rates', { method: 'ZELLE', percent: '0', fixed_amount: '0', effective_from: '2020-01-01', source_note: 'Synthetic: no fee' }, 201);
    await ok('POST', '/api/admin/payments/fee-rates', { method: 'CHASE', chase_channel: 'TAP_TO_PAY', percent: '3', fixed_amount: '0', effective_from: '2020-01-01', source_note: 'Synthetic rate' }, 201);
  });

  after(async () => {
    if (server) server.stop();
    if (db) await db.end();
    const r = runBuilder(['--drop']);
    assert.equal(r.status, 0, r.stderr);
  });

  it('only the owner reaches statements and matching; a seller and a visitor get nothing', async () => {
    const routes = [
      ['GET', '/imports'], ['POST', '/imports/columns'], ['POST', '/imports/preview'], ['POST', '/imports'], ['POST', '/imports/1/exclude'],
      ['POST', '/lines/1/exclude'], ['POST', '/lines/1/restore'], ['GET', '/workspace'], ['GET', `/lines?from=${today}&to=${today}`], ['GET', `/summary?from=${today}&to=${today}`],
      ['GET', '/matches'], ['POST', '/matches/preview'], ['POST', '/matches'], ['POST', '/matches/1/reverse'],
    ];
    for (const [method, url] of routes) {
      const body = method === 'POST' ? {} : undefined;
      is(await send(method, BANK + url, body, staffToken), 403, undefined, `staff ${method} ${url}`);
      is(await send(method, BANK + url, body, null), 401, undefined, `anonymous ${method} ${url}`);
    }
    assert.equal(await count('bank_imports') + await count('bank_matches'), 0);
  });

  it('the columns are offered with a suggestion, and unreadable files are refused whole', async () => {
    const found = await ok('POST', `${BANK}/imports/columns`, { source: 'CHASE', content: cardFile([[1, 'Sale', 'x', '10.00', '0.30', '9.70', 'T-0', 'B0']]) });
    assert.deepEqual(found.header, CARD_HEAD);
    assert.deepEqual([found.suggested.amount, found.suggested.fee, found.suggested.type], ['Gross', 'Fee', 'Kind']);
    assert.equal(found.suggested_types.Sale, 'SALE');
    const columns = (content) => api('POST', `${BANK}/imports/columns`, { source: 'BANK', content });
    is(await columns(''), 400, 'FILE_EMPTY');
    is(await columns('a,b'), 400, 'FILE_EMPTY');
    is(await columns('a,a\n1,2'), 400, 'HEADER_REPEATED');
    is(await columns('a,b\n"1,2'), 400, 'CSV_MALFORMED');
    is(await columns('a,b\n1,\u00002'), 400, 'NOT_TEXT');
    is(await columns(`a\n${'1\n'.repeat(5001)}`), 400, 'FILE_TOO_LARGE');
  });

  it('bad rows are listed with their reason and are only left out when the owner says so', async () => {
    const content = csv(BANK_HEAD, [
      [us(day(3)), 'Synthetic good row', '25.00', ''], ['13/45/2026', 'Synthetic bad date', '5.00', ''], [us(day(-3)), 'Synthetic future', '5.00', ''],
      [us(day(3)), 'Synthetic bad amount', '12,50', ''], [us(day(3)), 'Synthetic zero', '0.00', ''], [us(day(3)), 'Synthetic extra', '1.00', 'r', 'surplus'],
      [us(day(3)), 'Synthetic comma, quoted "name"', '(1,234.56)', ''],
    ]);
    const seen = await preview(bankBody(content));
    assert.deepEqual(seen.rows.map((r) => r.state), ['NEW', 'ERROR', 'ERROR', 'ERROR', 'ERROR', 'ERROR', 'NEW']);
    assert.equal(seen.rows[6].amount, '-1234.56');
    assert.equal(seen.rows[6].description, 'Synthetic comma, quoted "name"');
    assert.match(seen.rows[2].why, /future/);
    assert.deepEqual([seen.summary.new, seen.summary.errors, seen.summary.money_in, seen.summary.money_out], [2, 5, '25.00', '1234.56']);
    assert.equal(await count('bank_transactions'), 0, 'a preview records nothing');
    is(await api('POST', `${BANK}/imports`, { ...bankBody(content), expected_hash: seen.hash, client_request_id: requestId() }), 409, 'ROWS_UNREADABLE');
    assert.equal(await count('bank_transactions'), 0);
    // Wrong date order for the file: every row is refused rather than read as another day.
    const wrong = await preview(bankBody(content, { mapping: { ...BANK_MAP, date_format: 'YMD' } }));
    assert.equal(wrong.summary.new, 0);
    const two = csv(['Posted', 'Details', 'Amount', 'Ref', 'Account'], [[us(day(3)), 'a', '1.00', '', '1111'], [us(day(3)), 'b', '1.00', '', '2222']]);
    is(await api('POST', `${BANK}/imports/preview`, bankBody(two, { mapping: { ...BANK_MAP, account: 'Account' } })), 400, 'SEVERAL_ACCOUNTS');
    // Card report: the net must be the gross less the fee; a kind the owner has not named is not guessed.
    const bad = await preview(cardBody(cardFile([[2, 'Sale', 'x', '10.00', '0.30', '9.00'], [2, 'Mystery', 'y', '10.00', '', ''], [2, 'Sale', 'z', '-10.00', '', ''],
      [2, 'Deposit', 'total', '9.70', '', '']])));
    assert.deepEqual(bad.rows.map((r) => r.state), ['ERROR', 'ERROR', 'ERROR', 'IGNORED']);
  });

  it('identical transactions both stay; the same file and overlapping files add nothing twice', async () => {
    const two = [[20, 'Synthetic ATM deposit', '40.00'], [20, 'Synthetic ATM deposit', '40.00'], [19, 'Synthetic rent', '-500.00']];
    const body = bankBody(bankFile(two), { file_name: 'synthetic-a.csv' });
    const seen = await preview(body);
    assert.deepEqual(seen.rows.map((r) => r.state), ['NEW', 'NEW', 'NEW']);
    assert.match(seen.rows[0].why, /2 identical rows/);
    const request = { ...body, expected_hash: seen.hash, client_request_id: requestId() };
    const made = await ok('POST', `${BANK}/imports`, request, 201);
    assert.deepEqual([made.import.lines, made.created], [3, true]);
    // The answer was lost: the same request again records nothing more.
    const again = await ok('POST', `${BANK}/imports`, request);
    assert.deepEqual([again.created, again.import.id], [false, made.import.id]);
    is(await api('POST', `${BANK}/imports`, { ...request, account: 'Other' }), 409, 'IDEMPOTENCY_CONFLICT');
    // The same file again, and an overlapping statement with one more identical deposit and one new line.
    const same = await preview(body);
    assert.deepEqual(same.rows.map((r) => r.state), ['ALREADY', 'ALREADY', 'ALREADY']);
    assert.ok(same.same_file_imported);
    is(await api('POST', `${BANK}/imports`, { ...body, expected_hash: same.hash, client_request_id: requestId() }), 409, 'NOTHING_NEW');
    const overlap = bankBody(bankFile([...two, [20, 'Synthetic ATM deposit', '40.00'], [18, 'Synthetic later', '7.00']]));
    const later = await preview(overlap);
    assert.deepEqual(later.rows.map((r) => r.state), ['ALREADY', 'ALREADY', 'ALREADY', 'NEW', 'NEW']);
    await load(overlap);
    assert.equal(await count('bank_transactions', "description = 'Synthetic ATM deposit'"), 3);
    assert.equal(await count('bank_transactions'), 5);
  });

  it('a possible duplicate is held back until the owner says why it is another transaction', async () => {
    // The same line with a changed description, the same reference twice, another account: all held.
    await load(bankBody(bankFile([[17, 'Synthetic wire', '90.00', 'W-1']])));
    const changed = await preview(bankBody(bankFile([[17, 'Synthetic wire (posted)', '90.00', 'W-1'], [16, 'Synthetic other wire', '91.00', 'W-1'], [16, 'Synthetic dup', '3.00', 'D-1'], [16, 'Synthetic dup', '3.00', 'D-1']])));
    assert.deepEqual(changed.rows.map((r) => r.state), ['POSSIBLE_DUPLICATE', 'CONFLICT', 'NEW', 'REPEATED']);
    const elsewhere = await preview(bankBody(bankFile([[17, 'Synthetic wire', '90.00', 'W-1']]), { account: 'Synthetic savings 0009' }));
    assert.deepEqual(elsewhere.rows.map((r) => r.state), ['OTHER_ACCOUNT']);
    const body = bankBody(bankFile([[17, 'Synthetic wire (posted)', '90.00', 'W-1']]));
    const seen = await preview(body);
    const request = () => ({ ...body, expected_hash: seen.hash, client_request_id: requestId() });
    is(await api('POST', `${BANK}/imports`, request()), 409, 'NOTHING_NEW');
    is(await api('POST', `${BANK}/imports`, { ...request(), include: [{ row: 2 }] }), 400);
    is(await api('POST', `${BANK}/imports`, { ...request(), include: [{ row: 9, reason: 'Synthetic reason' }] }), 400, 'ROW_NOT_HELD');
    await ok('POST', `${BANK}/imports`, { ...request(), include: [{ row: 2, reason: 'Synthetic: a second wire, the bank shows two' }] }, 201);
    assert.equal((await lineBy('Synthetic wire (posted)')).note, 'Synthetic: a second wire, the bank shows two');
    // A preview that no longer describes the records is refused.
    const stale = await preview(bankBody(bankFile([[15, 'Synthetic race', '1.00']])));
    await load(bankBody(bankFile([[15, 'Synthetic race', '1.00']])));
    is(await api('POST', `${BANK}/imports`, { ...bankBody(bankFile([[15, 'Synthetic race', '1.00']])), expected_hash: stale.hash, client_request_id: requestId() }), 409, 'PREVIEW_CHANGED');
    // Two approvals of the same new file at the same moment: one records it.
    const both = bankBody(bankFile([[15, 'Synthetic twice', '2.00']]));
    const p = await preview(both);
    const answers = await Promise.all([1, 2].map(() => api('POST', `${BANK}/imports`, { ...both, expected_hash: p.hash, client_request_id: requestId() })));
    assert.deepEqual(answers.map((r) => r.status).sort(), [201, 409]);
    assert.equal(await count('bank_transactions', "description = 'Synthetic twice'"), 1);
  });

  it('a card sale matched to its line takes the statement fee, and unmatching puts the estimate back', async () => {
    S.c1 = await card('100.00', 6);
    await load(cardBody(cardFile([[6, 'Sale', 'Synthetic tap 1', '100.00', '2.60', '97.40', 'T-1', 'B1']])));
    assert.deepEqual([(await payment(S.c1.payment)).fee_estimated, (await payment(S.c1.payment)).fee_amount], ['3.00', null]);
    const before = await books();
    const feesBefore = (await report()).operating.processing_fees;
    const space = await workspace();
    const line = space.lines.find((l) => l.description === 'Synthetic tap 1');
    assert.equal(line.suggestions[0].strength, 'LIKELY');
    assert.deepEqual(line.suggestions[0].payments, [S.c1.payment]);
    assert.equal(await count('bank_matches'), 0, 'a suggestion matches nothing by itself');
    const body = { lines: [{ id: line.id }], payments: [{ id: S.c1.payment }] };
    const seen = await ok('POST', `${BANK}/matches/preview`, { kind: 'RECORDS', ...body });
    assert.equal(seen.payments[0].fee, '2.60');
    const request = { kind: 'RECORDS', ...body, expected_hash: seen.hash, client_request_id: requestId() };
    const made = await ok('POST', `${BANK}/matches`, request, 201);
    const replay = await ok('POST', `${BANK}/matches`, request);
    assert.deepEqual([replay.created, replay.match.id], [false, made.match.id]);
    assert.equal(await count('bank_matches'), 1);
    const row = await payment(S.c1.payment);
    assert.deepEqual([row.fee_amount, row.bank_transaction_id], ['2.60', line.id]);
    assert.equal((await lineBy('Synthetic tap 1')).status, 'MATCHED');
    assert.deepEqual(await books(), before, 'no revenue, expense, record or movement was created');
    assert.equal(cents((await report()).operating.processing_fees), cents(feesBefore) - 40, 'the estimate of 3.00 is replaced by 2.60, not added to it');
    // While matched: no void, no other fee typed over it.
    is(await api('POST', `/api/payments/${S.c1.payment}/void`, { reason: 'Synthetic', evidence: 'Synthetic: nothing arrived at all', confirm_no_money_moved: true }), 409, 'PAYMENT_RECONCILED');
    is(await api('PUT', `/api/admin/payments/${S.c1.payment}/fees`, { fee_actual: '1.00' }), 409, 'FEE_FROM_STATEMENT');
    await assert.rejects(q("UPDATE payments SET status = 'VOID', voided_by = 'x', voided_at = now(), void_reason = 'x', void_evidence = 'x' WHERE id = $1", [S.c1.payment]), /unmatch it first/);

    const off = await unmatch(made.match.id);
    assert.equal(off.match.reversal_reason, 'Synthetic: matched to the wrong entry');
    assert.equal((await unmatch(made.match.id)).created, false, 'said again: nothing more happens');
    const back = await payment(S.c1.payment);
    assert.deepEqual([back.fee_amount, back.bank_transaction_id, back.fee_estimated, back.status], [null, null, '3.00', 'VERIFIED']);
    assert.equal((await lineBy('Synthetic tap 1')).status, 'UNMATCHED');
    assert.equal((await report()).operating.processing_fees, feesBefore);
    assert.deepEqual((await q('SELECT fee_after, reversed_at IS NOT NULL AS reversed FROM bank_fee_adjustments ORDER BY id')).map((a) => [a.fee_after, a.reversed]), [['2.60', true]]);
    await match('RECORDS', body);
    assert.equal((await payment(S.c1.payment)).fee_amount, '2.60');
    await conserved();
  });

  it('a wrong match can be unmatched so that the existing void of a mistaken entry works again', async () => {
    S.wrong = await zelle('33.00', 5);
    await load(bankBody(bankFile([[5, `Synthetic Zelle from someone ${S.wrong.reference}`, '33.00']])));
    const [line] = await lines(`Synthetic Zelle from someone ${S.wrong.reference}`);
    const space = await workspace();
    assert.equal(space.lines.find((l) => l.id === line.id).suggestions[0].strength, 'STRONG');
    const made = await match('RECORDS', { lines: [line], payments: [{ id: S.wrong.payment }] });
    const voiding = () => api('POST', `/api/payments/${S.wrong.payment}/void`, { reason: 'Synthetic: typed on the wrong sale', evidence: 'Synthetic: the statement shows nothing', confirm_no_money_moved: true });
    is(await voiding(), 409, 'PAYMENT_RECONCILED');
    await unmatch(made.match.id);
    const voided = is(await voiding(), 200);
    assert.equal(voided.status, 'OPEN', 'the existing safeguard reopens the sale');
    await refuses('RECORDS', { lines: [line], payments: [{ id: S.wrong.payment }] }, 'PAYMENT_VOID');
    await conserved();
  });

  it('one transfer to several records, several parts to one record, and partial matching that shows what is left', async () => {
    const a = await zelle('20.00', 9);
    const b = await zelle('30.00', 9);
    const c = await zelle('100.00', 9);
    await load(bankBody(bankFile([[9, 'Synthetic one transfer for two', '50.00'], [9, 'Synthetic part one', '60.00'], [8, 'Synthetic part two', '40.00'], [8, 'Synthetic too much', '500.00']])));
    const [two] = await lines('Synthetic one transfer for two');
    await match('RECORDS', { lines: [two], payments: [{ id: a.payment }, { id: b.payment }] });
    const [p1, p2] = await lines('Synthetic part one', 'Synthetic part two');
    await match('RECORDS', { lines: [p1], payments: [{ id: c.payment }] });
    let space = await workspace();
    const partly = space.payments.find((p) => p.id === c.payment);
    assert.deepEqual([partly.partly, partly.unmatched], [true, '40.00']);
    // Never more than is left, by amount or by choosing the record again.
    await refuses('RECORDS', { lines: [p2], payments: [{ id: c.payment, amount: '41.00' }] }, 'MORE_THAN_OPEN');
    await refuses('RECORDS', { lines: [p2], payments: [{ id: a.payment }] }, 'NOTHING_LEFT');
    await match('RECORDS', { lines: [p2], payments: [{ id: c.payment }] });
    assert.equal((await payment(c.payment)).bank_transaction_id, p1.id);
    // A deposit larger than the record: the record is used in full and the rest of the line stays listed.
    const d = await zelle('450.00', 8);
    const [big] = await lines('Synthetic too much');
    const seen = await ok('POST', `${BANK}/matches/preview`, { kind: 'RECORDS', lines: [big], payments: [{ id: d.payment }] });
    assert.deepEqual([seen.lines[0].used_now, seen.lines[0].left_after], ['450.00', '50.00']);
    assert.match(seen.left_over[0], /50\.00 stays unmatched/);
    await match('RECORDS', { lines: [big], payments: [{ id: d.payment }] });
    const row = await lineBy('Synthetic too much');
    assert.deepEqual([row.status, row.difference_amount], ['PARTIAL', '50.00']);
    space = await workspace();
    assert.deepEqual([space.lines.find((l) => l.id === big.id).state, space.lines.find((l) => l.id === big.id).unmatched], ['PARTIAL', '50.00']);
    await refuses('RECORDS', { lines: [big, two], payments: [{ id: S.c1.payment }] }, 'NOTHING_LEFT');
    await conserved();
  });

  it('a batch settles days later: gross less the refund and the fees equals the deposit, with fees kept in the sale month', async () => {
    const x = await card('200.00', 40);
    const y = await card('80.00', 39);
    // A partial refund of the second sale's money, from a return recorded first.
    const sale = await ok('GET', `/api/sales/${y.sale}`);
    await ok('POST', `/api/sales/${y.sale}/returns`, { client_request_id: requestId(), kind: 'ALLOWANCE', reason: 'Synthetic: agreed allowance',
      items: [{ line_id: sale.lines[0].id, amount: '30.00' }] }, 201);
    const refunded = await ok('POST', `/api/payments/${y.payment}/refund`, { client_request_id: requestId(), method: 'CHASE', amount: '30.00', reference: 'RF-1',
      reason: 'Synthetic allowance', refunded_date: day(38) }, 201);
    S.refund = refunded.payments.at(-1).id;
    await load(cardBody(cardFile([
      [40, 'Sale', 'Synthetic tap X', '200.00', '5.20', '194.80', 'T-X', 'B7'],
      [39, 'Sale', 'Synthetic tap Y', '80.00', '2.08', '77.92', 'T-Y', 'B7'],
      [38, 'Refund', 'Synthetic refund Y', '-30.00', '-0.50', '-29.50', 'T-YR', 'B7'],
      [38, 'Fee', 'Synthetic monthly fee', '', '12.00', '', 'T-F', 'B7'],
      [38, 'Deposit', 'Synthetic payout row', '231.22', '', '', 'T-P', 'B7'],
    ])));
    assert.equal(await count('bank_transactions', "batch_ref = 'B7'"), 4, 'the payout row is not a transaction');
    await load(bankBody(bankFile([[3, 'Synthetic merchant payout B7', '231.22']])));
    const space = await workspace();
    const deposit = space.lines.find((l) => l.description === 'Synthetic merchant payout B7');
    const [tx, ty, tr, tf] = await lines('Synthetic tap X', 'Synthetic tap Y', 'Synthetic refund Y', 'Synthetic monthly fee');
    // The card lines are matched to the sales and the refund.
    await match('RECORDS', { lines: [tx], payments: [{ id: x.payment }] });
    await match('RECORDS', { lines: [ty], payments: [{ id: y.payment }] });
    await refuses('RECORDS', { lines: [tr], payments: [{ id: y.payment }] }, 'WRONG_KIND');
    await match('RECORDS', { lines: [tr], payments: [{ id: S.refund }] });
    assert.deepEqual([(await payment(x.payment)).fee_amount, (await payment(y.payment)).fee_amount, (await payment(S.refund)).fee_amount], ['5.20', '2.08', '-0.50']);
    const adjust = await one('SELECT payment_date::text AS d, estimate, fee_after FROM bank_fee_adjustments WHERE payment_id = $1', [x.payment]);
    assert.deepEqual([adjust.d, adjust.estimate, adjust.fee_after], [day(40), '6.00', '5.20']);
    // The fee row is the only part of the fees not on a payment: profit is provisional until it is recorded once.
    let r = await report();
    assert.equal(r.status, 'PROVISIONAL');
    assert.ok(r.reasons.some((t) => /card fee row/.test(t)), r.reasons.join(' '));
    const fee = await expense({ category: 'PAYMENT_PROCESSING', not_on_a_payment: true, amount: '12.00', expense_date: day(38), description: 'Synthetic monthly card fee' });
    await match('RECORDS', { lines: [tf], expenses: [{ id: fee.id }] });
    r = await report();
    assert.ok(!r.reasons.some((t) => /card fee row/.test(t)));
    // The deposit: 200 + 80 - 30 - 5.20 - 2.08 + 0.50 - 12.00 = 231.22
    const suggestion = deposit.suggestions.find((s) => s.kind === 'SETTLEMENT');
    assert.equal(suggestion.strength, 'STRONG');
    assert.deepEqual(suggestion.lines.sort((a, b) => a - b), [deposit.id, tx.id, ty.id, tr.id, tf.id].sort((a, b) => a - b));
    const settle = await match('SETTLEMENT', { lines: [{ id: deposit.id }, tx, ty, tr, tf] });
    assert.equal((await lineBy('Synthetic merchant payout B7')).status, 'MATCHED');
    const s = await summary(60);
    const all = await q("SELECT amount, coalesce(fee_amount, 0) AS fee FROM bank_transactions WHERE source = 'CHASE' AND status <> 'EXCLUDED' AND txn_date >= $1", [day(60)]);
    const gross = all.reduce((t, l) => t + cents(l.amount), 0);
    const fees = all.reduce((t, l) => t + cents(l.fee), 0);
    assert.deepEqual([s.card.gross, s.card.fees, s.card.net], [money(gross), money(fees), money(gross - fees)], 'worked out again from the lines');
    assert.equal(cents(s.card.settled_by_deposits) + cents(s.card.awaiting_deposit), gross - fees);
    assert.equal(s.card.settled_by_deposits, '231.22');
    assert.equal(s.card.refunds, '-30.00');
    // Unmatching the deposit leaves the sales matched: only the deposit and the card lines' nets open again.
    await unmatch(settle.match.id);
    assert.equal((await payment(x.payment)).fee_amount, '5.20');
    assert.equal((await summary(60)).card.settled_by_deposits, '0.00');
    await match('SETTLEMENT', { lines: [{ id: deposit.id }, tx, ty, tr, tf] });
    // The same fee typed again as a single expense or as the batch's total is caught.
    is(await api('POST', `${FINANCE}/expenses`, { client_request_id: requestId(), nature: 'OPERATING', category: 'PAYMENT_PROCESSING', not_on_a_payment: true, currency: 'USD',
      amount: '6.78', expense_date: day(38), description: 'Synthetic batch fee again' }), 409, 'ALREADY_PAYMENT_FEE');
    await conserved();
  });

  it('a card deposit matched without a card report needs the fee stated, and ties only if it is right', async () => {
    const z = await card('50.00', 4);
    await load(bankBody(bankFile([[2, 'Synthetic card deposit', '48.70']])));
    const [line] = await lines('Synthetic card deposit');
    const space = await workspace();
    assert.ok(space.lines.find((l) => l.id === line.id).suggestions.length === 0 || space.lines.find((l) => l.id === line.id).suggestions[0].strength !== 'STRONG');
    await refuses('RECORDS', { lines: [line], payments: [{ id: z.payment, fee: '1.00' }] }, 'DOES_NOT_BALANCE');
    await refuses('RECORDS', { lines: [line], payments: [{ id: z.payment, fee: '51.00' }] }, 'FEE_NOT_POSSIBLE');
    const plain = await ok('POST', `${BANK}/matches/preview`, { kind: 'RECORDS', lines: [line], payments: [{ id: z.payment }] });
    assert.deepEqual([plain.payments[0].used_now, plain.payments[0].left_after, plain.payments[0].fee], ['48.70', '1.30', null]);
    const made = await match('RECORDS', { lines: [line], payments: [{ id: z.payment, fee: '1.30' }] });
    assert.equal((await payment(z.payment)).fee_amount, '1.30');
    // The fee of a card payment is never also an expense in the same match.
    await unmatch(made.match.id);
    const again = await expense({ category: 'PAYMENT_PROCESSING', not_on_a_payment: true, amount: '1.25', description: 'Synthetic fee typed by mistake', expense_date: day(9) });
    await refuses('RECORDS', { lines: [line], payments: [{ id: z.payment }], expenses: [{ id: again.id }] }, 'FEE_TWICE');
    await ok('POST', `${FINANCE}/expenses/${again.id}/reverse`, { client_request_id: requestId(), reason: 'Synthetic: entered by mistake' }, 201);
    await refuses('RECORDS', { lines: [line], expenses: [{ id: again.id }] }, 'EXPENSE_REVERSED');
    await match('RECORDS', { lines: [line], payments: [{ id: z.payment, fee: '1.30' }] });
    await conserved();
  });

  it('cash deposits, transfers and owner money are never revenue; supplier payments and expenses match what is recorded', async () => {
    const one1 = await cash('25.00', 12);
    const one2 = await cash('35.00', 11);
    const supplier = await expense({ nature: 'SUPPLIER_SETTLEMENT', category: undefined, amount: '300.00', expense_date: day(10), description: 'Synthetic supplier settlement', reference: 'SUP-77' });
    const packing = await expense({ category: 'PACKAGING', amount: '18.40', expense_date: day(10), description: 'Synthetic boxes', paid_from: 'BUSINESS' });
    const funding = await expense({ nature: 'OWNER_FUNDING', category: undefined, amount: '1000.00', expense_date: day(10), description: 'Synthetic owner money in' });
    const before = await books();
    // Money the owner puts in is listed as coming in, never netted against spending, and cannot be marked as the owner's payment.
    const open = (await summary()).outstanding;
    assert.ok(cents(open.owner_money.amount) >= 100000 && open.owner_money.count >= 1);
    assert.ok(cents(open.expenses.amount) < 0, 'spending stays negative: the money put in is not inside it');
    is(await api('POST', `${FINANCE}/expenses`, { client_request_id: requestId(), nature: 'OWNER_FUNDING', currency: 'USD', amount: '5.00', expense_date: day(10), description: 'Synthetic', paid_from: 'OWNER_PERSONAL' }), 400, 'INVALID_INPUT');
    is(await api('POST', `${FINANCE}/expenses/${funding.id}/correct`, { client_request_id: requestId(), nature: 'OWNER_FUNDING', currency: 'USD', amount: '1000.00', expense_date: day(10), description: 'Synthetic owner money in', paid_from: 'OWNER_PERSONAL', reason: 'Synthetic: wrong' }), 400, 'INVALID_INPUT');
    // The accounting file says which way the money went.
    const monthEnd = new Date(Date.UTC(Number(today.slice(0, 4)), Number(today.slice(5, 7)), 0)).toISOString().slice(0, 10);
    const sheet = await api('GET', `${FINANCE}/export/expenses?from=2020-01-01&to=${monthEnd}&basis=ACCRUAL`);
    assert.equal(sheet.status, 200, sheet.text);
    assert.match(sheet.text, /OWNER_FUNDING"?,"?IN"?,/);
    assert.match(sheet.text, /OPERATING"?,"?OUT"?,/);
    assert.deepEqual(await books(), before, 'recording and listing owner money adds nothing to sales, expenses or profit');
    await load(bankBody(bankFile([[10, 'Synthetic cash deposit', '60.00'], [10, 'Synthetic ACH SUP-77 supplier', '-300.00'], [10, 'Synthetic box shop', '-18.40'],
      [10, 'Synthetic owner transfer in', '1000.00'], [10, 'Synthetic transfer to savings', '-200.00'], [10, 'Synthetic owner draw', '-50.00']])));
    await load(bankBody(bankFile([[10, 'Synthetic transfer from checking', '200.00']]), { account: 'Synthetic savings 0009' }));
    const [dep, sup, box, fund, outT, draw, inT] = await lines('Synthetic cash deposit', 'Synthetic ACH SUP-77 supplier', 'Synthetic box shop', 'Synthetic owner transfer in',
      'Synthetic transfer to savings', 'Synthetic owner draw', 'Synthetic transfer from checking');
    const space = await workspace();
    const of = (l) => space.lines.find((x) => x.id === l.id).suggestions;
    assert.ok(of(dep).some((s) => s.payments.includes(one1.payment) && s.payments.includes(one2.payment)), 'two days of cash add up to the deposit');
    assert.equal(of(sup)[0].strength, 'STRONG');
    assert.ok(of(box).some((s) => s.expenses.includes(packing.id)));
    assert.ok(of(outT).some((s) => s.kind === 'OFFSET' && s.lines.includes(inT.id)));
    await match('RECORDS', { lines: [dep], payments: [{ id: one1.payment }, { id: one2.payment }] });
    await match('RECORDS', { lines: [sup], expenses: [{ id: supplier.id }] });
    await match('RECORDS', { lines: [box], expenses: [{ id: packing.id }] });
    await refuses('RECORDS', { lines: [fund], expenses: [{ id: packing.id }] }, 'NOTHING_LEFT');
    await match('RECORDS', { lines: [fund], expenses: [{ id: funding.id }] });
    await refuses('OFFSET', { lines: [outT, draw] }, 'DOES_NOT_BALANCE');
    await match('OFFSET', { lines: [outT, inT], note: 'Synthetic: the two cancel each other' });
    await refuses('NO_RECORD', { lines: [draw], classification: 'OWNER_FUNDING', note: 'Synthetic wrong way' }, 'WRONG_DIRECTION');
    is(await api('POST', `${BANK}/matches/preview`, { kind: 'NO_RECORD', lines: [draw], classification: 'OWNER_WITHDRAWAL' }), 400);
    await match('NO_RECORD', { lines: [draw], classification: 'OWNER_WITHDRAWAL', note: 'Synthetic: owner took money out' });
    assert.deepEqual(await books(), before, 'nothing was added to sales, expenses or profit');
    // A matched entry is not corrected or reversed until it is unmatched.
    is(await api('POST', `${FINANCE}/expenses/${packing.id}/reverse`, { client_request_id: requestId(), reason: 'Synthetic reversal' }), 409, 'EXPENSE_RECONCILED');
    await assert.rejects(q(`INSERT INTO finance_entries (kind, entry_date, amount, nature, category, original_amount, original_currency, description, reverses_id, created_by)
      SELECT kind, entry_date, -amount, nature, category, -original_amount, original_currency, 'x', id, 'x' FROM finance_entries WHERE id = $1`, [packing.id]), /unmatch it first/);
    const m = await one('SELECT m.id FROM bank_matches m JOIN bank_match_items i ON i.match_id = m.id WHERE i.finance_entry_id = $1 AND m.reversed_at IS NULL', [packing.id]);
    await unmatch(m.id);
    await ok('POST', `${FINANCE}/expenses/${packing.id}/reverse`, { client_request_id: requestId(), reason: 'Synthetic reversal' }, 201);
    await conserved();
  });

  it('a chargeback and an unexplained deduction stay flagged until they are explained, and cannot be set aside', async () => {
    await load(cardBody(cardFile([[7, 'Chargeback', 'Synthetic dispute', '-45.00', '', '', 'T-CB', ''], [7, 'Adjustment', 'Synthetic deduction', '-9.00', '', '', 'T-AD', ''],
      [7, 'Adjustment', 'Synthetic credit', '4.00', '', '', 'T-CR', '']])));
    const [cb, ded, credit] = await lines('Synthetic dispute', 'Synthetic deduction', 'Synthetic credit');
    let r = await report();
    assert.ok(r.reasons.some((t) => /1 chargeback/.test(t)) && r.reasons.some((t) => /1 unexplained card deduction/.test(t)), r.reasons.join(' '));
    assert.equal(r.status, 'PROVISIONAL');
    const space = await workspace();
    assert.equal(space.lines.find((l) => l.id === cb.id).review, 'CHARGEBACK');
    for (const l of [cb, ded]) await refuses('NO_RECORD', { lines: [l], classification: 'OTHER', note: 'Synthetic: ignore it' }, 'NOT_SET_ASIDE');
    await match('NO_RECORD', { lines: [credit], classification: 'OTHER', note: 'Synthetic: goodwill credit' });
    const loss = await expense({ category: 'CHARGEBACK', amount: '45.00', expense_date: day(7), description: 'Synthetic chargeback lost' });
    const before = cents((await report()).operating.operating_profit);
    await match('RECORDS', { lines: [cb], expenses: [{ id: loss.id }] });
    assert.equal(cents((await report()).operating.operating_profit), before, 'matching changes no profit: the loss was counted when recorded');
    r = await report();
    assert.ok(!r.reasons.some((t) => /chargeback/.test(t)));
  });

  it('a line recorded by mistake is set aside, not deleted, stays known, and can be restored', async () => {
    await load(bankBody(bankFile([[14, 'Synthetic wrong account', '11.00']]), { account: 'Synthetic mistake' }));
    const [line] = await lines('Synthetic wrong account');
    is(await api('POST', `${BANK}/lines/${line.id}/exclude`, {}), 400);
    await ok('POST', `${BANK}/lines/${line.id}/exclude`, { reason: 'Synthetic: the wrong account was named' });
    await refuses('NO_RECORD', { lines: [line], classification: 'OTHER', note: 'Synthetic' }, 'LINE_EXCLUDED');
    const again = await preview(bankBody(bankFile([[14, 'Synthetic wrong account', '11.00']]), { account: 'Synthetic mistake' }));
    assert.deepEqual([again.rows[0].state, again.rows[0].existing.excluded], ['ALREADY', true]);
    // Under the right account it is not held back by the set-aside line.
    assert.equal((await preview(bankBody(bankFile([[14, 'Synthetic wrong account', '11.00']])))).rows[0].state, 'NEW');
    await ok('POST', `${BANK}/lines/${line.id}/restore`, {});
    assert.equal((await lineBy('Synthetic wrong account')).status, 'UNMATCHED');
    const m = await match('NO_RECORD', { lines: [line], classification: 'NOT_BUSINESS', note: 'Synthetic: not ours' });
    is(await api('POST', `${BANK}/lines/${line.id}/exclude`, { reason: 'Synthetic reason' }), 409, 'LINE_MATCHED');
    await assert.rejects(q("UPDATE bank_transactions SET status = 'EXCLUDED', exclude_reason = 'x' WHERE id = $1", [line.id]), /unmatched before/);
    const imported = await ok('POST', `${BANK}/imports/${(await lineBy('Synthetic wrong account')).import_id}/exclude`, { reason: 'Synthetic: whole file was wrong' });
    assert.deepEqual([imported.changed, imported.left_matched], [0, 1]);
    await unmatch(m.match.id);
    await conserved();
  });

  it('two people at once: one match wins; a match against a void, one of the two is refused', async () => {
    const p = await zelle('70.00', 2);
    await load(bankBody(bankFile([[2, 'Synthetic race A', '70.00'], [2, 'Synthetic race B', '70.00']])));
    const [a, b] = await lines('Synthetic race A', 'Synthetic race B');
    const bodies = await Promise.all([a, b].map(async (l) => {
      const body = { kind: 'RECORDS', lines: [l], payments: [{ id: p.payment }] };
      return { ...body, expected_hash: (await ok('POST', `${BANK}/matches/preview`, body)).hash, client_request_id: requestId() };
    }));
    const answers = await Promise.all(bodies.map((body) => api('POST', `${BANK}/matches`, body)));
    assert.deepEqual(answers.map((x) => x.status).sort(), [201, 409]);
    assert.equal(await count('bank_match_items', 'payment_id = $1', [p.payment]), 1);
    // Looked at, then changed by someone else: the confirmation is refused rather than applied to something else.
    const winner = answers[0].status === 201 ? a : b;
    const loser = winner === a ? b : a;
    const stale = await zelle('70.00', 2);
    const body = { kind: 'RECORDS', lines: [loser], payments: [{ id: stale.payment }] };
    const seen = await ok('POST', `${BANK}/matches/preview`, body);
    await ok('POST', `${BANK}/lines/${loser.id}/exclude`, { reason: 'Synthetic: set aside meanwhile' });
    is(await api('POST', `${BANK}/matches`, { ...body, expected_hash: seen.hash, client_request_id: requestId() }), 409, 'LINE_EXCLUDED');
    // The other line of the same date and amount is in force: restoring asks why both are real.
    is(await api('POST', `${BANK}/lines/${loser.id}/restore`, {}), 409, 'REPLACED_SINCE');
    await ok('POST', `${BANK}/lines/${loser.id}/restore`, { reason: 'Synthetic: both deposits are real' });
    const race = await ok('POST', `${BANK}/matches/preview`, body);
    const [m, v] = await Promise.all([
      api('POST', `${BANK}/matches`, { ...body, expected_hash: race.hash, client_request_id: requestId() }),
      api('POST', `/api/payments/${stale.payment}/void`, { reason: 'Synthetic: mistaken', evidence: 'Synthetic: nothing on the statement', confirm_no_money_moved: true }),
    ]);
    assert.ok((m.status === 201) !== (v.status === 200), `one of them: ${m.status} ${m.text.slice(0, 200)} / ${v.status} ${v.text.slice(0, 200)}`);
    const row = await payment(stale.payment);
    assert.equal(row.status === 'VOID', row.bank_transaction_id === null, 'never a voided payment that is matched');
    await conserved();
  });

  it('the database refuses, on its own, over-matching, unbalanced matches and edits of the record', async () => {
    const inTransaction = async (work) => {
      const c = await db.connect();
      try { await c.query('BEGIN'); await work(c); await c.query('COMMIT'); } catch (e) { await c.query('ROLLBACK'); throw e; } finally { c.release(); }
    };
    const p = await zelle('10.00', 1);
    await load(bankBody(bankFile([[1, 'Synthetic direct', '10.00']])));
    const [line] = await lines('Synthetic direct');
    const newMatch = async (c, kind = 'RECORDS') => (await c.query(
      `INSERT INTO bank_matches (kind, client_request_id, request_hash, created_by) VALUES ($1, $2, 'x', 'sql') RETURNING id`, [kind, requestId()])).rows[0].id;
    const lineItem = (c, m, amount) => c.query("INSERT INTO bank_match_items (match_id, bank_transaction_id, face, amount) VALUES ($1, $2, 'GROSS', $3)", [m, line.id, amount]);
    const payItem = (c, m, amount) => c.query('INSERT INTO bank_match_items (match_id, payment_id, amount) VALUES ($1, $2, $3)', [m, p.payment, amount]);
    await assert.rejects(inTransaction(async (c) => { const m = await newMatch(c); await lineItem(c, m, '10.01'); }), /more than is left/);
    await assert.rejects(inTransaction(async (c) => { const m = await newMatch(c); await lineItem(c, m, '-1.00'); }), /more than is left/);
    await assert.rejects(inTransaction(async (c) => { const m = await newMatch(c); await lineItem(c, m, '10.00'); }), /must balance/);
    await assert.rejects(inTransaction(async (c) => { const m = await newMatch(c); await lineItem(c, m, '10.00'); await payItem(c, m, '9.00'); }), /must balance/);
    await assert.rejects(inTransaction(async (c) => { await newMatch(c); }), /must balance/);
    const made = await match('RECORDS', { lines: [line], payments: [{ id: p.payment }] });
    await assert.rejects(q('INSERT INTO bank_match_items (match_id, payment_id, amount) VALUES ($1, $2, 1)', [made.match.id, p.payment]), /complete when it is made/);
    for (const sql of ['UPDATE bank_match_items SET amount = 1', 'DELETE FROM bank_match_items', 'DELETE FROM bank_matches', 'DELETE FROM bank_fee_adjustments', 'DELETE FROM bank_imports',
      "UPDATE bank_imports SET account_ref = 'x'", 'TRUNCATE bank_match_items']) {
      await assert.rejects(q(sql), /permanent records|cannot be changed/, sql);
    }
    await assert.rejects(q("UPDATE bank_matches SET kind = 'OFFSET' WHERE id = $1", [made.match.id]), /permanent record/);
    await assert.rejects(q('UPDATE bank_transactions SET amount = 1 WHERE id = $1', [line.id]), /cannot be changed/);
    await unmatch(made.match.id);
    await assert.rejects(q("UPDATE bank_matches SET reversed_at = now(), reversed_by = 'x', reversal_reason = 'again' WHERE id = $1", [made.match.id]), /permanent record/);
    await conserved();
  });

  it('the refund report counts a refund as matched, and unmatched money is listed for the period', async () => {
    const r = await ok('GET', `/api/admin/refunds/report?from=2020-01-01&to=${today}`);
    assert.deepEqual([r.totals.bank_expected, r.totals.matched_to_bank], [1, 1]);
    const s = await summary();
    assert.ok(s.outstanding.zelle_received.count >= 1);
    assert.equal(s.outstanding.card_refunds.count, 0);
    const space = await workspace();
    const openPayments = await one(`SELECT count(*)::int n FROM payments p WHERE p.status <> 'VOID' AND p.amount > coalesce((SELECT abs(sum(i.amount)) FROM bank_match_items i
      JOIN bank_matches m ON m.id = i.match_id AND m.reversed_at IS NULL WHERE i.payment_id = p.id), 0)`);
    assert.equal(space.payments.length, openPayments.n);
    assert.ok(space.lines.every((l) => l.state !== 'MATCHED'));
    await conserved();
  });

  it('review: a line recorded wrongly and set aside can be replaced once, and restore then cannot double it', async () => {
    const noFee = { ...CARD_MAP, fee: undefined, net: undefined };
    const content = cardFile([[30, 'Sale', 'Synthetic corrected tap', '321.00', '8.00', '313.00', 'T-FIX', '']]);
    await load(cardBody(content, { mapping: noFee }));
    const [wrong] = await lines('Synthetic corrected tap');
    // A later file that brings the fee is said, not silently treated as recorded.
    const brings = await preview(cardBody(content));
    assert.deepEqual([brings.rows[0].state, /without a fee/.test(brings.rows[0].why)], ['CONFLICT', true]);
    is(await api('POST', `${BANK}/imports`, { ...cardBody(content), expected_hash: brings.hash, client_request_id: requestId(), include: [{ row: 2, reason: 'Synthetic reason' }] }), 409, 'SET_ASIDE_FIRST');
    await ok('POST', `${BANK}/lines/${wrong.id}/exclude`, { reason: 'Synthetic: the fee column was not chosen' });
    const again = await preview(cardBody(content));
    assert.deepEqual([again.rows[0].state, again.rows[0].existing.excluded], ['ALREADY', true]);
    await ok('POST', `${BANK}/imports`, { ...cardBody(content), expected_hash: again.hash, client_request_id: requestId(), include: [{ row: 2, reason: 'Synthetic: recorded again with its fee' }] }, 201);
    assert.equal((await one("SELECT fee_amount FROM bank_transactions WHERE description = 'Synthetic corrected tap' AND status <> 'EXCLUDED'")).fee_amount, '8.00');
    is(await api('POST', `${BANK}/lines/${wrong.id}/restore`, {}), 409, 'REPLACED_SINCE');
    // The replacement is found again as itself, not as the set-aside line.
    const third = await preview(cardBody(content));
    assert.deepEqual([third.rows[0].state, third.rows[0].existing.excluded], ['ALREADY', false]);
    assert.equal(await count('bank_transactions', "description = 'Synthetic corrected tap' AND status <> 'EXCLUDED'"), 1);
  });

  it('review: the same money read as another kind of row is held, and a reversal is not turned into money out', async () => {
    await load(cardBody(cardFile([[29, 'Chargeback', 'Synthetic typed once', '-75.00', '', '', 'T-KIND', '']]), { mapping: { ...CARD_MAP, type: undefined } }));
    const mapped = await preview(cardBody(cardFile([[29, 'Chargeback', 'Synthetic typed once', '-75.00', '', '', 'T-KIND', '']])));
    assert.equal(mapped.rows[0].state, 'POSSIBLE_DUPLICATE');
    const back = await preview(cardBody(cardFile([[29, 'Chargeback', 'Synthetic reversal', '75.00', '', '', 'T-REV', '']])));
    assert.equal(back.rows[0].state, 'ERROR');
  });

  it('review: the fee of a chargeback is its own line, and only a cost that profit counts or a refund explains a deduction', async () => {
    const file = cardBody(cardFile([[28, 'Chargeback', 'Synthetic lost dispute', '-90.00', '15.00', '-105.00', 'T-LOST', ''],
      [28, 'Adjustment', 'Synthetic lost dispute won back', '90.00', '', '', 'T-WON', '']]));
    const seen = await preview(file);
    assert.deepEqual(seen.rows.map((r) => [r.type, r.amount, r.fee_part]), [['CHARGEBACK', '-90.00', false], ['ADJUSTMENT', '-15.00', true], ['ADJUSTMENT', '90.00', false]]);
    await load(file);
    const [cb, fee, won, tap] = await lines('Synthetic lost dispute', 'Fee on: Synthetic lost dispute', 'Synthetic lost dispute won back', 'Synthetic corrected tap');
    let r = await report();
    assert.ok((await workspace()).lines.some((l) => l.description === 'Fee on: Synthetic lost dispute' && l.review), 'the fee is not lost');
    const goods = await expense({ nature: 'SUPPLIER_SETTLEMENT', category: undefined, amount: '15.00', expense_date: day(25), description: 'Synthetic not a cost' });
    await refuses('RECORDS', { lines: [fee], expenses: [{ id: goods.id }] }, 'WRONG_KIND');
    // Card lines cancel only as a deduction and what undoes it; never a sale.
    const live = { id: (await one("SELECT id FROM bank_transactions WHERE description = 'Synthetic corrected tap' AND status <> 'EXCLUDED'")).id };
    await refuses('OFFSET', { lines: [live, cb] }, 'NOT_SET_ASIDE');
    assert.ok(tap);
    await match('OFFSET', { lines: [cb, won], note: 'Synthetic: the two cancel each other' });
    const real = await expense({ category: 'PAYMENT_PROCESSING', not_on_a_payment: true, amount: '15.00', expense_date: day(28), description: 'Synthetic dispute fee' });
    await match('RECORDS', { lines: [fee], expenses: [{ id: real.id }] });
    assert.ok(!(await workspace()).lines.some((l) => l.description === 'Fee on: Synthetic lost dispute'));
    await conserved();
  });

  it('review 2: a split fee follows its row, a fee given back cancels it, and a waived fee is not read as a charge', async () => {
    const untyped = { ...CARD_MAP, type: undefined };
    const rows = [[24, 'Chargeback', 'Synthetic retyped dispute', '-50.00', '15.00', '-65.00', 'T-RT', '']];
    await load(cardBody(cardFile(rows), { mapping: untyped }));
    const seen = await preview(cardBody(cardFile(rows)));
    // The fee waits with its held row: approving as it stands cannot record the fee a second time, and it has no tick of its own.
    assert.deepEqual(seen.rows.map((r) => [r.state, r.follows]), [['POSSIBLE_DUPLICATE', false], ['POSSIBLE_DUPLICATE', true]]);
    is(await api('POST', `${BANK}/imports`, { ...cardBody(cardFile(rows)), expected_hash: seen.hash, client_request_id: requestId() }), 409, 'NOTHING_NEW');
    is(await api('POST', `${BANK}/imports`, { ...cardBody(cardFile(rows)), expected_hash: seen.hash, client_request_id: requestId(), include: [{ row: 2, fee_part: true, reason: 'Synthetic reason' }] }), 400, 'ROW_NOT_HELD');
    // A held row takes its fee with it when the owner says it is separate.
    const other = cardFile([[24, 'Chargeback', 'Synthetic second dispute', '-50.00', '15.00', '-65.00', '', '']]);
    const second = await preview(cardBody(other));
    assert.deepEqual(second.rows.map((r) => [r.state, r.follows]), [['POSSIBLE_DUPLICATE', false], ['POSSIBLE_DUPLICATE', true]]);
    await ok('POST', `${BANK}/imports`, { ...cardBody(other), expected_hash: second.hash, client_request_id: requestId(), include: [{ row: 2, reason: 'Synthetic: a second dispute that day' }] }, 201);
    assert.equal(await count('bank_transactions', "description LIKE '%Synthetic second dispute'"), 2);
    await load(cardBody(cardFile([[23, 'Adjustment', 'Synthetic dispute fee returned', '', '-15.00', '', 'T-BACK', '']])));
    const [charged, back] = await lines('Fee on: Synthetic second dispute', 'Fee on: Synthetic dispute fee returned');
    assert.deepEqual([(await lineBy('Fee on: Synthetic second dispute')).amount, (await lineBy('Fee on: Synthetic dispute fee returned')).amount], ['-15.00', '15.00']);
    await match('OFFSET', { lines: [charged, back], note: 'Synthetic: the two cancel each other' });
    // The reversal that names the same transaction as the chargeback is not mistaken for its fee line.
    await load(cardBody(cardFile([[23, 'Chargeback', 'Synthetic won dispute', '-40.00', '15.00', '-55.00', 'T-WIN', '']])));
    const reversal = await preview(cardBody(cardFile([[23, 'Adjustment', 'Synthetic won dispute reversal', '40.00', '', '', 'T-WIN', '']])));
    assert.equal(reversal.rows[0].state, 'NEW');
    const summary = await ok('GET', `${BANK}/summary?from=${day(24)}&to=${day(24)}`);
    assert.deepEqual([summary.card.fee_rows, summary.card.adjustments], ['-15.00', '0.00'], 'a split fee is counted as a fee');
    const waived = await preview(cardBody(cardFile([[23, 'Fee', 'Synthetic monthly fee', '-25.00', '', '', '', ''], [23, 'Fee', 'Synthetic monthly fee waived', '25.00', '', '', '', '']])));
    assert.deepEqual(waived.rows.map((r) => r.state), ['NEW', 'ERROR']);
    const only = await preview(cardBody(cardFile([[21, 'Chargeback', 'Synthetic fee only dispute', '0.00', '15.00', '', '', '']])));
    assert.deepEqual(only.rows.map((r) => [r.state, r.amount]), [['NEW', '-15.00']]);
    await conserved();
  });

  it('review 2: restore needs a reason when a look-alike is in force, whenever it was recorded, and ignores other accounts', async () => {
    const file = (date, text) => bankBody(bankFile([[date, text, '-61.00']]));
    await load(file(22, 'Synthetic restore A'));
    const [a] = await lines('Synthetic restore A');
    await ok('POST', `${BANK}/lines/${a.id}/exclude`, { reason: 'Synthetic: thought wrong', confirm_deduction: true });
    await load({ ...file(22, 'Synthetic savings unrelated'), account: 'Synthetic savings restore', account_last4: '0007' });
    await ok('POST', `${BANK}/lines/${a.id}/restore`, {});
    await ok('POST', `${BANK}/lines/${a.id}/exclude`, { reason: 'Synthetic: thought wrong', confirm_deduction: true });
    const replacement = await preview(file(22, 'Synthetic restore A again'));
    assert.deepEqual([replacement.rows[0].state, replacement.rows[0].existing.excluded], ['POSSIBLE_DUPLICATE', true]);
    await ok('POST', `${BANK}/imports`, { ...file(22, 'Synthetic restore A again'), expected_hash: replacement.hash, client_request_id: requestId(), include: [{ row: 2, reason: 'Synthetic: the first was wrong' }] }, 201);
    const [, b] = await lines('Synthetic restore A', 'Synthetic restore A again');
    await ok('POST', `${BANK}/lines/${b.id}/exclude`, { reason: 'Synthetic: and this one', confirm_deduction: true });
    await ok('POST', `${BANK}/lines/${a.id}/restore`, {});
    is(await api('POST', `${BANK}/lines/${b.id}/restore`, {}), 409, 'REPLACED_SINCE');
    is(await api('POST', `${BANK}/lines/${b.id}/restore`, { reason: 'no' }), 400, 'INVALID_INPUT');
    await ok('POST', `${BANK}/lines/${b.id}/restore`, { reason: 'Synthetic: two real withdrawals' });
  });

  it('review: a statement credit is not typed over as a charge, a part-matched refund is not reported as matched, and excluded deductions are said', async () => {
    const paid = await card('64.00', 6);
    const sale = await ok('GET', `/api/sales/${paid.sale}`);
    await ok('POST', `/api/sales/${paid.sale}/returns`, { client_request_id: requestId(), kind: 'ALLOWANCE', reason: 'Synthetic: agreed allowance', items: [{ line_id: sale.lines[0].id, amount: '40.00' }] }, 201);
    const done = await ok('POST', `/api/payments/${paid.payment}/refund`, { client_request_id: requestId(), method: 'CHASE', amount: '40.00', reference: 'RF-CR', reason: 'Synthetic allowance', refunded_date: day(6) }, 201);
    const refund = done.payments.at(-1).id;
    const refunds = async () => (await ok('GET', `/api/admin/refunds/report?from=2020-01-01&to=${today}`)).totals;
    const before = await refunds();
    await load(cardBody(cardFile([[6, 'Refund', 'Synthetic credit refund', '-40.00', '-0.60', '-39.40', 'T-CR40', '']])));
    await load(bankBody(bankFile([[6, 'Synthetic small part of the refund', '-5.00']])));
    const [small, credit] = await lines('Synthetic small part of the refund', 'Synthetic credit refund');
    const part = await match('RECORDS', { lines: [small], payments: [{ id: refund }] });
    assert.equal((await refunds()).matched_to_bank, before.matched_to_bank, 'five dollars of forty is not matched');
    await unmatch(part.match.id);
    await match('RECORDS', { lines: [credit], payments: [{ id: refund }] });
    assert.equal((await payment(refund)).fee_amount, '-0.60');
    is(await api('PUT', `/api/admin/payments/${refund}/fees`, { fee_actual: '0.60' }), 409, 'FEE_FROM_STATEMENT');
    assert.equal((await refunds()).matched_to_bank, before.matched_to_bank + 1);
    await load(cardBody(cardFile([[27, 'Fee', 'Synthetic fee set aside', '', '3.00', '', 'T-ASIDE', '']])));
    const [aside] = await lines('Synthetic fee set aside');
    await ok('POST', `${BANK}/lines/${aside.id}/exclude`, { reason: 'Synthetic: thought to be wrong', confirm_deduction: true });
    assert.ok((await report()).statements.set_aside_deductions >= 1);
    await conserved();
  });

  // ─── safeguards asked for at acceptance ──────────────────────────────────
  it('safeguard 1: full account and card numbers are not stored, shown or logged; references are kept', async () => {
    const FULL = '000998877660001';
    const OTHER = '000123456789';
    const PAN = '4111 1111 1111 1111';
    const head = ['Posted', 'Details', 'Amount', 'Ref', 'Account', 'Balance', 'Cardholder'];
    const map = { ...BANK_MAP, account: 'Account' };
    await zelle('31.00', 33, '55512345678'); // a long reference is accepted only because this payment records it
    const content = csv(head, [
      [us(day(33)), `Synthetic transfer to account ${OTHER} transaction#: 55512345678`, '-31.00', '55512345678', FULL, '98765.43', 'Invented Holder'],
      [us(day(33)), `Synthetic purchase ${PAN} from ${FULL}`, '-32.00', '', FULL, '98733.43', 'Invented Holder'],
    ]);
    const body = bankBody(content, { mapping: map, file_name: `export-${FULL}-20261216.csv` });
    const columns = await api('POST', `${BANK}/imports/columns`, { source: 'BANK', content });
    const seen = await api('POST', `${BANK}/imports/preview`, body);
    is(seen, 200);
    await load(body);
    const stored = JSON.stringify([
      await q("SELECT * FROM bank_transactions WHERE description LIKE 'Synthetic transfer to account%' OR description LIKE 'Synthetic purchase%'"),
      await q('SELECT * FROM bank_imports ORDER BY id DESC LIMIT 1'), await q('SELECT * FROM sales_audit ORDER BY id DESC LIMIT 3'),
    ]);
    const shown = columns.text + seen.text + (await api('GET', `${BANK}/imports`)).text + (await api('GET', `${BANK}/workspace`)).text;
    for (const secret of [FULL, OTHER, PAN, PAN.replace(/ /g, ''), 'Invented Holder', '98765.43']) {
      assert.ok(!stored.includes(secret), `stored: ${secret}`);
      assert.ok(!shown.includes(secret), `shown: ${secret}`);
    }
    assert.ok(stored.includes('55512345678') && stored.includes('****6789') && stored.includes('****1111') && stored.includes('export-****0001-20261216.csv'), stored.slice(0, 900));
    assert.deepEqual((await preview(body)).rows.map((r) => r.state), ['ALREADY', 'ALREADY'], 'masked lines are still found again');
    // Money is shown as written, in rows left out and in the reasons given for rows that cannot be read.
    const card = await preview(cardBody(cardFile([[33, 'Deposit', 'Synthetic payout total', '12345.67', '', '', 'P-1', 'B'], [33, 'Sale', 'Synthetic bad net', '210.00', '5.00', '999.99', 'T-BN', 'B']])));
    assert.ok(card.rows[0].text.includes('12345.67'), card.rows[0].text);
    assert.match(card.rows[1].why, /\(205\.00\)/);
    // A file of another account, a name holding a number, and a typed reason.
    is(await api('POST', `${BANK}/imports/preview`, bankBody(content, { mapping: map, account_last4: '4444', account: 'Synthetic other' })), 400, 'OTHER_ACCOUNT_IN_FILE');
    is(await api('POST', `${BANK}/imports/preview`, bankBody(content, { account: `Checking ${OTHER}`, account_last4: '6789' })), 400, 'FULL_NUMBER');
    const [a] = await lines(`Synthetic transfer to account ****6789 transaction#: 55512345678`);
    await ok('POST', `${BANK}/lines/${a.id}/exclude`, { reason: `Synthetic: it went to ${OTHER} by error`, confirm_deduction: true });
    assert.equal((await lineBy('Synthetic transfer to account ****6789 transaction#: 55512345678')).exclude_reason, 'Synthetic: it went to ****6789 by error');
    await ok('POST', `${BANK}/lines/${a.id}/restore`, {});
    // A request that cannot be read: the parser's error carries the body, which must not reach the log or the answer.
    const broken = await fetch(`${server.base}${BANK}/imports/preview`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${ownerToken}` },
      body: `{"content":"Posted,Details\\n${FULL},Invented Holder" oops` });
    assert.equal(broken.status, 400);
    assert.ok(!(await broken.text()).includes(FULL));
    await new Promise((r) => setTimeout(r, 300));
    assert.ok(/Request body refused/.test(serverLog()), 'the refusal is logged');
    for (const secret of [FULL, OTHER, 'Invented Holder']) assert.ok(!serverLog().includes(secret), `logged: ${secret}`);
    await conserved();
  });

  it('safeguard 4: an account is its last four digits, so another name adds nothing twice', async () => {
    const rows = [[34, 'Synthetic identity rent', '-410.00', 'ID-1'], [34, 'Synthetic identity fee', '-2.50']];
    const file = bankFile(rows);
    await load(bankBody(file));
    const before = await count('bank_transactions');
    // Another name on the same digits may be a second account, so it is refused rather than combined, identical rows or not.
    for (const other of [file, bankFile([[34, 'Synthetic second account payment', '-77.00', 'SA-1']])]) {
      const second = bankBody(other, { account: 'Synthetic renamed', account_last4: '0001' });
      is(await api('POST', `${BANK}/imports/preview`, second), 409, 'ACCOUNT_AMBIGUOUS');
      is(await api('POST', `${BANK}/imports`, { ...second, expected_hash: 'x', client_request_id: requestId() }), 409, 'ACCOUNT_AMBIGUOUS');
    }
    assert.deepEqual((await preview(bankBody(file))).rows.map((r) => r.state), ['ALREADY', 'ALREADY']);
    // The same name for other digits is refused; digits are required.
    is(await api('POST', `${BANK}/imports/preview`, bankBody(file, { account_last4: '7777' })), 409, 'ACCOUNT_NAME_TAKEN');
    is(await api('POST', `${BANK}/imports/preview`, bankBody(file, { account_last4: '' })), 400, 'INVALID_INPUT');
    // Mistyped digits and a new name: the account must be confirmed as new, and every look-alike is held, however it is worded.
    const typo = bankBody(bankFile([...rows, [34, 'Synthetic reworded by another export', '-410.00']]), { account: 'Synthetic typo', account_last4: '0100', new_account: false });
    const seen = await preview(typo);
    assert.equal(seen.account.is_new, true);
    assert.ok(seen.account.others.length >= 1);
    assert.deepEqual(seen.rows.map((r) => r.state), ['OTHER_ACCOUNT', 'OTHER_ACCOUNT', 'OTHER_ACCOUNT']);
    const fresh = bankBody(bankFile([[34, 'Synthetic only here', '-1.01']]), { account: 'Synthetic typo', account_last4: '0100', new_account: false });
    is(await api('POST', `${BANK}/imports`, { ...fresh, expected_hash: (await preview(fresh)).hash, client_request_id: requestId() }), 409, 'NEW_ACCOUNT_UNCONFIRMED');
    assert.equal(await count('bank_transactions'), before);
    // The database holds the same rule.
    const insert = (name, last4) => q(`INSERT INTO bank_imports (source, account_ref, account_last4, file_sha256, mapping, summary, client_request_id, request_hash, created_by)
      VALUES ('BANK', $1, $2, 'x', '{}', '{}', $3, 'x', 'sql')`, [name, last4, requestId()]);
    await assert.rejects(insert('Synthetic second name', '0001'), /one name/);
    await assert.rejects(insert('Synthetic checking 0001', '5555'), /one name/);
    await assert.rejects(insert('Synthetic 000123456789', '6789'), /ck_bank_imports_no_number/);
  });

  it('safeguard 2: any unexplained line makes profit provisional, and money out is set aside only with an audited reason', async () => {
    const open = async () => (await report()).statements.unexplained.lines;
    const before = await open();
    await load(bankBody(bankFile([[35, 'Synthetic unexplained cost', '-19.19'], [35, 'Synthetic unexplained income', '20.20']])));
    let r = await report();
    assert.equal(r.statements.unexplained.lines, before + 2);
    assert.equal(r.status, 'PROVISIONAL');
    assert.ok(r.reasons.some((t) => new RegExp(`^${before + 2} statement lines are not matched or explained`).test(t)), r.reasons.join(' '));
    const [out, into] = await lines('Synthetic unexplained cost', 'Synthetic unexplained income');
    // Calling money out "no cost" needs a proper reason, by match or by setting the line aside.
    await refuses('NO_RECORD', { lines: [out], classification: 'OTHER', note: 'Synthetic no' }, 'JUSTIFY_DEDUCTION');
    await refuses('NO_RECORD', { lines: [out], classification: 'NOT_BUSINESS', note: 'Synthetic no' }, 'JUSTIFY_DEDUCTION');
    const aside = (body) => api('POST', `${BANK}/lines/${out.id}/exclude`, body);
    is(await aside({ reason: 'Synthetic: a long enough reason to be kept' }), 409, 'JUSTIFY_DEDUCTION');
    is(await aside({ reason: 'Synthetic short', confirm_deduction: true }), 409, 'JUSTIFY_DEDUCTION');
    await assert.rejects(q("UPDATE bank_transactions SET status = 'EXCLUDED', exclude_reason = 'short' WHERE id = $1", [out.id]), /ck_bank_transactions_deduction/);
    is(await aside({ reason: 'Synthetic: my own lunch paid from the business account', confirm_deduction: true }), 200);
    const audit = await one("SELECT details, created_by FROM sales_audit WHERE action = 'STATEMENT_LINES_EXCLUDED' ORDER BY id DESC LIMIT 1");
    assert.deepEqual([audit.created_by, audit.details.confirmed, audit.details.deductions[0].amount], [OWNER.username, true, '-19.19']);
    r = await report();
    assert.ok(r.statements.set_aside.some((x) => x.line_id === out.id && x.amount === '-19.19' && /own lunch/.test(x.reason)));
    await match('NO_RECORD', { lines: [into], classification: 'OTHER', note: 'Synthetic: not income' });
    assert.equal(await open(), before);
    // A whole file is held to the same rule.
    const made = await load(bankBody(bankFile([[36, 'Synthetic whole file cost', '-8.00']])));
    is(await api('POST', `${BANK}/imports/${made.import.id}/exclude`, { reason: 'Synthetic: wrong file' }), 409, 'JUSTIFY_DEDUCTION');
    await ok('POST', `${BANK}/imports/${made.import.id}/exclude`, { reason: 'Synthetic: this file was a test export', confirm_deduction: true });
    // So are rows left out because they cannot be read.
    const content = csv(BANK_HEAD, [[us(day(37)), 'Synthetic readable', '3.03', ''], ['13/45/2026', 'Synthetic unreadable money', '-50.00', '']]);
    const seen = await preview(bankBody(content));
    const request = (extra) => ({ ...bankBody(content), expected_hash: seen.hash, client_request_id: requestId(), leave_out_errors: true, ...extra });
    is(await api('POST', `${BANK}/imports`, request({})), 409, 'LEAVE_OUT_REASON');
    await ok('POST', `${BANK}/imports`, request({ leave_out_reason: 'Synthetic: a heading repeated' }), 201);
    const left = (await one("SELECT details FROM sales_audit WHERE action = 'STATEMENT_IMPORTED' ORDER BY id DESC LIMIT 1")).details;
    assert.deepEqual([left.left_out_reason, left.left_out.map((x) => x.row)], ['Synthetic: a heading repeated', [3]]);
    await conserved();
  });

  it('safeguard 3: fees add up across partial matches, split deposits, a fee given back and unmatching', async () => {
    const parts = [];
    for (const amount of ['30.00', '30.00', '30.00', '10.00']) parts.push(await card(amount, 45));
    await load(cardBody(cardFile([[45, 'Sale', 'Synthetic split tap', '100.00', '0.02', '99.98', 'T-SPLIT', 'B45']])));
    const [tap] = await lines('Synthetic split tap');
    const fees = async () => Promise.all(parts.map(async (p) => (await payment(p.payment)).fee_amount));
    const made = [];
    for (const p of parts) made.push(await match('RECORDS', { lines: [tap], payments: [{ id: p.payment }] }));
    let got = await fees();
    assert.ok(got.every((f) => f !== null && Number(f) >= 0), got.join());
    assert.equal(got.reduce((a, f) => a + cents(f), 0), 2);
    // Unmatch one in the middle: its estimate is back, the others stand; matched again, the fee is exact again.
    await unmatch(made[1].match.id);
    assert.equal((await fees())[1], null);
    await conserved();
    await match('RECORDS', { lines: [tap], payments: [{ id: parts[1].payment }] });
    assert.equal((await fees()).reduce((a, f) => a + cents(f), 0), 2);
    // Paid out in two deposits: the fee is on the payments already and settlement changes none of it.
    await load(bankBody(bankFile([[43, 'Synthetic split payout one', '60.00'], [42, 'Synthetic split payout two', '39.98']])));
    const [one1, two] = await lines('Synthetic split payout one', 'Synthetic split payout two');
    got = await fees();
    await match('SETTLEMENT', { lines: [one1, tap] });
    await match('SETTLEMENT', { lines: [two, tap] });
    assert.deepEqual(await fees(), got);
    // A refund that gets fee back, paid in two goes.
    const sale = await ok('GET', `/api/sales/${parts[0].sale}`);
    await ok('POST', `/api/sales/${parts[0].sale}/returns`, { client_request_id: requestId(), kind: 'ALLOWANCE', reason: 'Synthetic: agreed allowance', items: [{ line_id: sale.lines[0].id, amount: '30.00' }] }, 201);
    const back = [];
    for (const amount of ['20.00', '10.00']) {
      const done = await ok('POST', `/api/payments/${parts[0].payment}/refund`, { client_request_id: requestId(), method: 'CHASE', amount, reference: `RF-S${amount}`, reason: 'Synthetic allowance', refunded_date: day(44) }, 201);
      back.push(done.payments.at(-1).id);
    }
    await load(cardBody(cardFile([[44, 'Refund', 'Synthetic split refund', '-30.00', '-0.01', '-29.99', 'T-SPR', 'B45']])));
    const [refundLine] = await lines('Synthetic split refund');
    const undo = [];
    for (const id of back) undo.push(await match('RECORDS', { lines: [refundLine], payments: [{ id }] }));
    const given = await Promise.all(back.map(async (id) => cents((await payment(id)).fee_amount)));
    assert.equal(given[0] + given[1], -1, given.join());
    assert.ok(given.every((f) => f <= 0));
    await conserved();
    for (const m of undo) await unmatch(m.match.id);
    for (const id of back) assert.equal((await payment(id)).fee_amount, null);
    assert.equal(await count('bank_fee_adjustments', 'payment_id = ANY($1) AND reversed_at IS NULL', [back]), 0);
    S.split = { parts, tap };
    await conserved();
  });

  it('safeguard 3: the server and the database refuse wrong fees and disputed money called a transfer', async () => {
    await load(cardBody(cardFile([[46, 'Chargeback', 'Synthetic guarded chargeback', '-21.00', '', '', 'T-GCB', ''], [46, 'Fee', 'Synthetic guarded fee', '', '1.11', '', 'T-GF', ''],
      [46, 'Sale', 'Synthetic guarded sale', '50.00', '1.50', '48.50', 'T-GS', '']])));
    await load(bankBody(bankFile([[46, 'Synthetic CHARGEBACK debit from processor', '-22.00'], [46, 'Synthetic unrelated credit', '22.00'], [46, 'Synthetic guarded deposit', '48.00']])));
    const [cb, feeRow, saleLine, dispute, credit, deposit] = await lines('Synthetic guarded chargeback', 'Synthetic guarded fee', 'Synthetic guarded sale',
      'Synthetic CHARGEBACK debit from processor', 'Synthetic unrelated credit', 'Synthetic guarded deposit');
    const general = await expense({ amount: '22.00', expense_date: day(46), description: 'Synthetic general cost' });
    const funding = await expense({ nature: 'SUPPLIER_SETTLEMENT', category: undefined, amount: '21.00', expense_date: day(46), description: 'Synthetic settlement not a cost' });
    for (const classification of ['INTERNAL_TRANSFER', 'OWNER_WITHDRAWAL', 'NOT_BUSINESS', 'OTHER']) {
      await refuses('NO_RECORD', { lines: [cb], classification, note: 'Synthetic: call it a transfer between accounts' }, 'NOT_SET_ASIDE');
      await refuses('NO_RECORD', { lines: [dispute], classification, note: 'Synthetic: call it a transfer between accounts' }, 'NOT_SET_ASIDE');
    }
    await refuses('OFFSET', { lines: [dispute, credit] }, 'NOT_SET_ASIDE');
    await refuses('RECORDS', { lines: [cb], expenses: [{ id: funding.id }] }, 'WRONG_KIND');
    await refuses('RECORDS', { lines: [dispute], expenses: [{ id: general.id }] }, 'WRONG_KIND');
    await refuses('RECORDS', { lines: [feeRow], expenses: [{ id: general.id }] }, 'WRONG_KIND');
    is(await api('POST', `${BANK}/imports/preview`, cardBody(cardFile([[46, 'Chargeback', 'x', '-1.00']]), { mapping: { ...CARD_MAP, types: { ...CARD_MAP.types, Chargeback: 'IGNORE' } } })), 400, 'INVALID_INPUT');

    const loose = await card('50.00', 46);
    const inTransaction = async (work) => {
      const c = await db.connect();
      try { await c.query('BEGIN'); await work(c); await c.query('COMMIT'); } catch (e) { await c.query('ROLLBACK'); throw e; } finally { c.release(); }
    };
    const direct = (kind, items, classification = null, note = null) => inTransaction(async (c) => {
      const id = (await c.query('INSERT INTO bank_matches (kind, classification, note, client_request_id, request_hash, created_by) VALUES ($1, $2, $3, $4, \'x\', \'sql\') RETURNING id',
        [kind, classification, note, requestId()])).rows[0].id;
      for (const [column, ref, amount, fee = null] of items) {
        await c.query(`INSERT INTO bank_match_items (match_id, ${column}, face, amount, fee) VALUES ($1, $2, $3, $4, $5)`,
          [id, ref, column === 'bank_transaction_id' ? 'GROSS' : null, amount, fee]);
      }
    });
    const long = 'Synthetic: a long enough note to pass the length';
    for (const line of [cb, dispute]) {
      await assert.rejects(direct('NO_RECORD', [['bank_transaction_id', line.id, line === cb ? '-21.00' : '-22.00']], 'INTERNAL_TRANSFER', long), /cannot be set aside/);
    }
    await assert.rejects(direct('OFFSET', [['bank_transaction_id', dispute.id, '-22.00'], ['bank_transaction_id', credit.id, '22.00']], null, long), /cancelled only/);
    await assert.rejects(direct('RECORDS', [['bank_transaction_id', cb.id, '-21.00'], ['finance_entry_id', funding.id, '-21.00']]), /cannot explain/);
    await assert.rejects(direct('RECORDS', [['bank_transaction_id', dispute.id, '-22.00'], ['finance_entry_id', general.id, '-22.00']]), /cannot explain/);
    const sale = (lineFee, payFee) => direct('RECORDS', [['bank_transaction_id', saleLine.id, '50.00', lineFee], ['payment_id', loose.payment, '50.00', payFee]]);
    for (const [lineFee, payFee] of [[null, null], ['1.00', '1.00'], ['1.60', '1.60'], ['-1.50', '-1.50'], ['1.50', null], ['1.50', '1.00']]) {
      await assert.rejects(sale(lineFee, payFee), /fee|ck_payments_fee/, `${lineFee} ${payFee}`);
    }
    // A deposit's fee is stated for a whole payment only, and never more than it.
    await assert.rejects(direct('RECORDS', [['bank_transaction_id', deposit.id, '48.00'], ['payment_id', loose.payment, '49.00', '1.00']]), /whole payment/);
    const good = await match('RECORDS', { lines: [saleLine], payments: [{ id: loose.payment }] });
    await assert.rejects(q('UPDATE payments SET fee_amount = 0.10 WHERE id = $1', [loose.payment]), /comes from the card statement/);
    is(await api('PUT', `/api/admin/payments/${loose.payment}/fees`, { fee_actual: '0.10' }), 409, 'FEE_FROM_STATEMENT');
    assert.equal((await payment(loose.payment)).fee_amount, '1.50');
    await unmatch(good.match.id);
    const loss = await expense({ category: 'CHARGEBACK', amount: '22.00', expense_date: day(46), description: 'Synthetic processor chargeback', vendor: 'Synthetic processor' });
    await match('RECORDS', { lines: [dispute], expenses: [{ id: loss.id }] });
    const shown = (await ok('GET', `${FINANCE}/report?from=${day(46)}&to=${day(46)}`)).operating.expenses_by_category;
    assert.equal(shown.find((c) => c.category === 'CHARGEBACK').amount, '22.00', 'disputed money is its own line, apart from fees and general costs');
    await conserved();
  });

  it('review 3: money out that no record explains takes a full reason, by whatever route, and is listed with the report', async () => {
    await load(bankBody(bankFile([[47, 'Synthetic unrelated charge', '-500.00'], [47, 'Synthetic unrelated receipt', '500.00'], [47, 'Synthetic to savings r3', '-700.00'],
      [47, 'Synthetic twin charge', '-50.00'], [47, 'Synthetic twin charge', '-50.00'], [47, 'Synthetic fifty back', '50.00']])));
    const [back] = await lines('Synthetic fifty back');
    const [out, into, savings] = await lines('Synthetic unrelated charge', 'Synthetic unrelated receipt', 'Synthetic to savings r3');
    await refuses('OFFSET', { lines: [out, into] }, 'JUSTIFY_DEDUCTION');
    await refuses('NO_RECORD', { lines: [savings], classification: 'INTERNAL_TRANSFER', note: 'xxxxx' }, 'JUSTIFY_DEDUCTION');
    await refuses('NO_RECORD', { lines: [savings], classification: 'OWNER_WITHDRAWAL', note: 'xxxxx' }, 'JUSTIFY_DEDUCTION');
    await match('OFFSET', { lines: [out, into], note: 'Synthetic: the same money sent and sent back' });
    await match('NO_RECORD', { lines: [savings], classification: 'INTERNAL_TRANSFER', note: 'Synthetic: moved to the savings account' });
    const twin = (await q("SELECT id FROM bank_transactions WHERE description = 'Synthetic twin charge' ORDER BY id"))[0].id;
    await ok('POST', `${BANK}/lines/${twin}/exclude`, { reason: 'Synthetic: the bank listed it twice over', confirm_deduction: true });
    const s = (await ok('GET', `${FINANCE}/report?from=${day(47)}&to=${day(47)}`)).statements;
    assert.deepEqual(s.set_aside.filter((x) => [out.id, savings.id, twin].includes(x.line_id)).map((x) => [x.line_id, x.how, x.amount]).sort((a, b) => a[0] - b[0]),
      [[out.id, 'CANCELLED_OUT', '-500.00'], [savings.id, 'INTERNAL_TRANSFER', '-700.00'], [twin, 'set aside', '-50.00']].sort((a, b) => a[0] - b[0]));
    const inTransaction = async (work) => {
      const c = await db.connect();
      try { await c.query('BEGIN'); await work(c); await c.query('COMMIT'); } catch (e) { await c.query('ROLLBACK'); throw e; } finally { c.release(); }
    };
    const rest = (await q("SELECT id FROM bank_transactions WHERE description = 'Synthetic twin charge' AND status <> 'EXCLUDED'"))[0].id;
    for (const [kind, classification, note] of [['NO_RECORD', 'INTERNAL_TRANSFER', 'short'], ['OFFSET', null, null]]) {
      await assert.rejects(inTransaction(async (c) => {
        const id = (await c.query("INSERT INTO bank_matches (kind, classification, note, client_request_id, request_hash, created_by) VALUES ($1, $2, $3, $4, 'x', 'sql') RETURNING id",
          [kind, classification, note, requestId()])).rows[0].id;
        await c.query("INSERT INTO bank_match_items (match_id, bank_transaction_id, face, amount) VALUES ($1, $2, 'GROSS', -50)", [id, rest]);
        if (kind === 'OFFSET') await c.query("INSERT INTO bank_match_items (match_id, bank_transaction_id, face, amount) VALUES ($1, $2, 'GROSS', 50)", [id, back.id]);
      }), /cannot be set aside|carry a note/, kind);
    }
    await conserved();
  });

  it('review 3: the same file read with other columns is held, and rows left out of a card file are explained and listed', async () => {
    const head = ['Posted', 'Details', 'Amount', 'Ref', 'Id'];
    const content = csv(head, [[us(day(48)), 'Synthetic remapped charge', '-61.00', 'CHECK', 'R-991-61'], [us(day(48)), 'Synthetic remapped receipt', '62.00', 'CHECK', 'R-991-62']]);
    await load(bankBody(content, { mapping: { ...BANK_MAP, reference: 'Ref' } }));
    const again = await preview(bankBody(content, { mapping: { ...BANK_MAP, reference: 'Id' } }));
    assert.deepEqual(again.rows.map((r) => r.state), ['POSSIBLE_DUPLICATE', 'POSSIBLE_DUPLICATE']);
    const card = cardFile([[48, 'Sale', 'Synthetic kept sale', '40.00', '1.20', '38.80', 'T-K48', ''], [48, 'Refund', 'Synthetic dropped refund', '-80.00', '', '', 'T-D48', ''],
      [48, 'Deposit', 'Synthetic dropped payout', '38.80', '', '', 'P-48', '']]);
    const body = cardBody(card, { mapping: { ...CARD_MAP, types: { ...CARD_MAP.types, Refund: 'IGNORE' } } });
    const seen = await preview(body);
    assert.deepEqual([seen.summary.ignored, seen.summary.to_explain], [2, 1]);
    const request = (extra) => ({ ...body, expected_hash: seen.hash, client_request_id: requestId(), ...extra });
    is(await api('POST', `${BANK}/imports`, request({})), 409, 'LEAVE_OUT_REASON');
    is(await api('POST', `${BANK}/imports`, request({ leave_out_reason: 'Synthetic short' })), 409, 'LEAVE_OUT_REASON');
    const kept = await ok('POST', `${BANK}/imports`, request({ leave_out_reason: 'Synthetic: that refund was entered by hand' }), 201);
    const s = (await ok('GET', `${FINANCE}/report?from=${day(48)}&to=${day(48)}`)).statements;
    assert.deepEqual(s.left_out.filter((x) => x.import_id === kept.import.id).map((x) => [x.kind, x.amount, x.reason]), [['Refund', '-80.00', 'Synthetic: that refund was entered by hand']]);
    await conserved();
  });

  it('review 4: rows left out stay in their own period, and go only with a withdrawal of the whole file', async () => {
    const content = csv(BANK_HEAD, [[us(day(2)), 'Synthetic interest r4', '0.01', ''], [us(day(60)), 'Synthetic unreadable old', '-9.000,00', ''], ['13/45/2026', 'Synthetic undated', '-7.000,00', '']]);
    const body = bankBody(content);
    const seen = await preview(body);
    const made = await ok('POST', `${BANK}/imports`, { ...body, expected_hash: seen.hash, client_request_id: requestId(), leave_out_errors: true, leave_out_reason: 'Synthetic: typed wrongly by the bank' }, 201);
    const listed = async (at) => (await ok('GET', `${FINANCE}/report?from=${day(at)}&to=${day(at)}`)).statements.left_out.filter((x) => x.import_id === made.import.id).map((x) => x.row);
    assert.deepEqual([await listed(60), await listed(2), await listed(61)], [[3, 4], [4], [4]]);
    const [interest] = await lines('Synthetic interest r4');
    await ok('POST', `${BANK}/lines/${interest.id}/exclude`, { reason: 'xxxxx' });
    assert.deepEqual(await listed(60), [3, 4], 'setting a line aside withdraws nothing else');
    is(await api('POST', `${BANK}/imports/${made.import.id}/exclude`, { reason: 'xxxxx' }), 409, 'JUSTIFY_DEDUCTION');
    await ok('POST', `${BANK}/imports/${made.import.id}/exclude`, { reason: 'Synthetic: this was a test export, not real', confirm_deduction: true });
    assert.deepEqual(await listed(60), []);
    await ok('POST', `${BANK}/lines/${interest.id}/restore`, {});
    assert.deepEqual(await listed(60), [3, 4], 'a restored line brings the file back');
    await conserved();
  });

  it('review 4: another date column adds nothing twice, and another account or a sibling hides no set-aside deduction', async () => {
    const head = ['Posted', 'Txn', 'Details', 'Amount'];
    const content = csv(head, [[us(day(51)), us(day(53)), 'Synthetic two dates', '-500.00']]);
    const map = (date) => ({ mapping: { date, description: 'Details', amount: 'Amount', date_format: 'MDY' } });
    await load(bankBody(content, map('Posted')));
    assert.deepEqual((await preview(bankBody(content, map('Txn')))).rows.map((r) => r.state), ['POSSIBLE_DUPLICATE']);
    const other = csv(head, [[us(day(51)), us(day(53)), 'Synthetic two dates', '-500.00'], [us(day(50)), us(day(50)), 'Synthetic new beside', '-1.00']]);
    assert.deepEqual((await preview(bankBody(other, map('Txn')))).rows.map((r) => r.state), ['POSSIBLE_DUPLICATE', 'NEW']);
    // The same fee on two accounts: setting one aside is still listed.
    const fee = [[52, 'Synthetic wire fee r4', '-35.00']];
    await load(bankBody(bankFile(fee)));
    const second = bankBody(bankFile(fee), { account: 'Synthetic savings 0009', account_last4: '0009' });
    const held = await preview(second);
    await ok('POST', `${BANK}/imports`, { ...second, expected_hash: held.hash, client_request_id: requestId(), include: held.rows.map((r) => ({ row: r.row, reason: 'Synthetic: the other account' })) }, 201);
    const first = (await q("SELECT id FROM bank_transactions WHERE description = 'Synthetic wire fee r4' ORDER BY id"))[0].id;
    await ok('POST', `${BANK}/lines/${first}/exclude`, { reason: 'Synthetic: the bank refunded this charge', confirm_deduction: true });
    const s = (await ok('GET', `${FINANCE}/report?from=${day(52)}&to=${day(52)}`)).statements;
    assert.ok(s.set_aside.some((x) => x.line_id === first), JSON.stringify(s.set_aside));
    await conserved();
  });

  it('review 5: the same card file read with another sign setting records nothing again without a word', async () => {
    const content = cardFile([[54, 'Adjustment', 'Synthetic resigned adjustment', '-250.00', '', '', '', '']]);
    const as = (refund_sign) => cardBody(content, { mapping: { ...CARD_MAP, refund_sign } });
    await load(as('NEGATIVE'));
    const again = await preview(as('POSITIVE'));
    assert.deepEqual(again.rows.map((r) => r.state), ['POSSIBLE_DUPLICATE']);
    await conserved();
  });

  it('review 3: the database will not leave a statement fee behind an unmatched or withdrawn match', async () => {
    const paid = await card('64.00', 49);
    await load(cardBody(cardFile([[49, 'Sale', 'Synthetic sql sale', '64.00', '1.90', '62.10', 'T-SQL49', '']])));
    const [line] = await lines('Synthetic sql sale');
    const made = await match('RECORDS', { lines: [line], payments: [{ id: paid.payment }] });
    await assert.rejects(q("UPDATE bank_matches SET reversed_at = now(), reversed_by = 'sql', reversal_reason = 'by hand' WHERE id = $1", [made.match.id]), /takes the statement fee off/);
    await assert.rejects(q("UPDATE bank_fee_adjustments SET reversed_at = now(), reversed_by = 'sql' WHERE payment_id = $1 AND reversed_at IS NULL", [paid.payment]), /puts the earlier fee back/);
    await unmatch(made.match.id);
    assert.equal((await payment(paid.payment)).fee_amount, null);
    await conserved();
  });

  it('matching never verifies a payment or lets the sale be completed', async () => {
    const draft = await ok('POST', '/api/sales', { client_request_id: requestId(), channel: 'EXHIBITION', tax_location_id: venue,
      lines: [{ line_type: 'CUSTOM', title: 'Synthetic unverified', unit_price: '23.23' }] }, 201);
    await ok('POST', `/api/sales/${draft.id}/hold`, {});
    const paid = await ok('POST', `/api/sales/${draft.id}/payments`, { client_request_id: requestId(), method: 'ZELLE', amount: '23.23', reference: 'ZL-UNSEEN' }, 201);
    const id = paid.payments.at(-1).id;
    await load(bankBody(bankFile([[0, 'Synthetic Zelle ZL-UNSEEN', '23.23', 'ZL-UNSEEN']])));
    const [line] = await lines('Synthetic Zelle ZL-UNSEEN');
    await match('RECORDS', { lines: [line], payments: [{ id }] });
    const row = await payment(id);
    assert.deepEqual([row.status, row.verified_by, row.verified_at], ['RECORDED', null, null]);
    is(await api('POST', `/api/sales/${draft.id}/complete`, {}), 409, 'PAYMENT_INCOMPLETE');
    const sale = await ok('GET', `/api/sales/${draft.id}`);
    assert.notEqual(sale.status, 'COMPLETED');
    await conserved();
  });

  it('review: a deposit matched straight to a card payment is pointed out on its card line', async () => {
    const paid = await card('77.00', 2);
    await load(bankBody(bankFile([[1, 'Synthetic straight deposit', '74.69']])));
    const [dep] = await lines('Synthetic straight deposit');
    await match('RECORDS', { lines: [dep], payments: [{ id: paid.payment, fee: '2.31' }] });
    await load(cardBody(cardFile([[2, 'Sale', 'Synthetic stranded tap', '77.00', '2.31', '74.69', 'T-STR', '']])));
    const space = await workspace();
    assert.match(space.lines.find((l) => l.description === 'Synthetic stranded tap').hint, new RegExp(`Sale #${paid.sale} .* unmatch that`));
    const found = await ok('GET', `${BANK}/workspace?find=stranded`);
    assert.deepEqual([found.found_lines, found.lines.length], [1, 1]);
    assert.ok(found.choices.length === found.open_lines, 'every open line can still be chosen');
  });

  it('review: the database checks an item added after its match was checked, and old matches stay reachable', async () => {
    await load(bankBody(bankFile([[26, 'Synthetic bypass A', '-7.00'], [26, 'Synthetic bypass B', '7.00'], [26, 'Synthetic bypass C', '500.00']])));
    const [a, b, c] = await lines('Synthetic bypass A', 'Synthetic bypass B', 'Synthetic bypass C');
    const client = await db.connect();
    try {
      await client.query('BEGIN');
      const m = (await client.query("INSERT INTO bank_matches (kind, note, client_request_id, request_hash, created_by) VALUES ('OFFSET', 'Synthetic: inserted by hand for the test', $1, 'x', 'sql') RETURNING id", [requestId()])).rows[0].id;
      const item = (line, amount) => client.query("INSERT INTO bank_match_items (match_id, bank_transaction_id, face, amount) VALUES ($1, $2, 'GROSS', $3)", [m, line.id, amount]);
      await item(a, '-7.00');
      await item(b, '7.00');
      await client.query('SET CONSTRAINTS ALL IMMEDIATE');
      await assert.rejects(item(c, '500.00'), /add up to nothing/);
    } finally {
      await client.query('ROLLBACK');
      client.release();
    }
    const all = await ok('GET', `${BANK}/matches`);
    const older = await ok('GET', `${BANK}/matches?before=${all.matches.at(-1).id}`);
    assert.equal(older.matches.length, 0);
    assert.equal(all.more, false);
    await conserved();
  });

  it('final: a long number that no recorded payment explains stops the import, and is not echoed or stored', async () => {
    const before = [await count('bank_imports'), await count('bank_transactions')];
    const refused = async (rows, extra) => {
      const res = await api('POST', `${BANK}/imports/preview`, bankBody(bankFile(rows), extra));
      is(res, 400, 'UNVERIFIED_NUMBERS');
      assert.ok(!/\d{7}/.test(res.text), res.text);
    };
    await refused([[36, 'Synthetic debit 8877665544', '-1.00', 'u1']]);
    await refused([[36, 'Synthetic debit', '-1.00', '887766554433']]);
    await refused([[36, 'Synthetic debit REF8877665544', '-1.00', 'u2']]);
    await refused([[36, 'Synthetic debit 88 776 655', '-1.00', 'u3']]);
    await zelle('12.00', 36, 'ZQ90817263');
    await refused([[36, 'Synthetic debit ZQ908172634455', '-1.00', 'u4']]);
    assert.deepEqual([await count('bank_imports'), await count('bank_transactions')], before);
    const fine = await preview(bankBody(bankFile([[36, 'Zelle ZQ90817263 on 2026-01-05 check 104233 ref ****5544', '12.00', 'ZQ90817263']])));
    assert.deepEqual(fine.rows.map((r) => r.state), ['NEW']);
    const note = await load(bankBody(bankFile([[36, 'Synthetic noted charge', '-3.00', 'u5']])));
    assert.ok(note);
    await ok('POST', `${BANK}/lines/${(await lineBy('Synthetic noted charge')).id}/exclude`, { reason: 'Synthetic: really account 88776655 elsewhere', confirm_deduction: true });
    assert.doesNotMatch((await lineBy('Synthetic noted charge')).exclude_reason, /88776655/);
  });

  it('final: a row nobody could read keeps its period provisional until the file is withdrawn', async () => {
    const at = async () => ok('GET', `${FINANCE}/report?from=${day(300)}&to=${day(300)}`);
    const body = bankBody(bankFile([[300, 'Synthetic interest', '0.01', 'v1'], [300, 'Synthetic unreadable debit', '-9.000,00', 'v2']]));
    const made = await load(body, { leave_out_errors: true, leave_out_reason: 'Synthetic: the bank wrote it wrongly' });
    const line = await lineBy('Synthetic interest');
    await ok('POST', `${BANK}/lines/${line.id}/exclude`, { reason: 'Synthetic: not needed' });
    const open = await at();
    const mine = (s) => s.left_out.filter((x) => x.import_id === made.import.id);
    assert.deepEqual([open.status, mine(open.statements).map((x) => x.unread)], ['PROVISIONAL', [true]]);
    assert.ok(open.reasons.some((r) => /could not be read/.test(r)), JSON.stringify(open.reasons));
    await ok('POST', `${BANK}/imports/${made.import.id}/exclude`, { reason: 'Synthetic: a corrected file will follow', confirm_deduction: true });
    assert.deepEqual(mine((await at()).statements), []);
  });

  it('final: unreadable rows are recorded though nothing else is new, and their columns hold no long number', async () => {
    const good = [320, 'Synthetic repeated charge', '-8.00', 'x1'];
    await load(bankBody(bankFile([good])));
    const extra = { leave_out_errors: true, leave_out_reason: 'Synthetic: the bank wrote it wrongly' };
    const body = bankBody(bankFile([good, [325, 'Synthetic unreadable repeat', '-6.000,00', 'x2']]));
    assert.equal((await preview(body)).summary.unread_new, 1);
    const made = await load(body, extra);
    assert.equal(made.import.lines, 0);
    const at = async () => ok('GET', `${FINANCE}/report?from=${day(325)}&to=${day(325)}`);
    const mine = (r) => r.statements.left_out.filter((x) => x.import_id === made.import.id).length;
    assert.deepEqual([(await at()).status, mine(await at())], ['PROVISIONAL', 1]);
    await load(body, extra, 409); // listed already, so nothing is new
    is(await api('POST', `${BANK}/imports/${made.import.id}/exclude`, { reason: 'Synthetic' }), 409, 'JUSTIFY_DEDUCTION');
    await ok('POST', `${BANK}/imports/${made.import.id}/exclude`, { reason: 'Synthetic: a corrected file will follow', confirm_deduction: true });
    assert.equal(mine(await at()), 0);
    // A long number in the date or amount column of a row that is kept only as words.
    const header = 'Posted,Details,Amount,Ref';
    for (const row of ['REF 887766554433,Synthetic bad date,-1.00,y1', '13/45/2026,Synthetic bad amount,88776655,', 'x,Synthetic bad both,88776655 7,y3']) {
      const res = await api('POST', `${BANK}/imports/preview`, bankBody(`${header}\r\n${row}`));
      assert.ok(res.status === 200 || res.status === 400, res.text);
      assert.ok(!/88776655/.test(res.text), res.text);
    }
  });

  it('final: a held row that is not recorded needs a reason and is listed', async () => {
    await load(bankBody(bankFile([[310, 'Synthetic market fee', '-25.00', 'w1']])));
    const body = bankBody(bankFile([[310, 'Synthetic market fee worded anew', '-25.00', 'w1'], [310, 'Synthetic other charge', '-4.00', 'w2']]));
    const seen = await preview(body);
    assert.deepEqual(seen.rows.map((r) => r.state), ['POSSIBLE_DUPLICATE', 'NEW']);
    const request = (extra) => ({ ...body, expected_hash: seen.hash, client_request_id: requestId(), ...extra });
    is(await api('POST', `${BANK}/imports`, request({})), 409, 'LEAVE_OUT_REASON');
    const kept = await ok('POST', `${BANK}/imports`, request({ leave_out_reason: 'Synthetic: the same fee, worded anew' }), 201);
    const listed = (await ok('GET', `${FINANCE}/report?from=${day(310)}&to=${day(310)}`)).statements;
    assert.deepEqual(listed.left_out.filter((x) => x.import_id === kept.import.id).map((x) => [x.amount, x.unread]), [['-25.00', false]]);
  });

  it('the application keeps no statement data for staff and the server logs no file contents', () => {
    const source = ['bankImports.js', 'bankMatches.js', 'bankViews.js', 'bankStatement.js'].map((f) => fs.readFileSync(path.join(SERVER, 'finance', f), 'utf8')).join('\n');
    assert.doesNotMatch(source, /console\.(log|info|warn)/);
  });

  it('the match screen says how many statement lines are in and how many are set aside', async () => {
    const space = () => ok('GET', `${BANK}/workspace`);
    const before = await space();
    await load(bankBody(bankFile([[5, 'Synthetic counted line', '3.33', 'count-1']])));
    const loaded = await space();
    assert.deepEqual([loaded.statement_lines, loaded.set_aside_lines, loaded.open_lines], [before.statement_lines + 1, before.set_aside_lines, before.open_lines + 1]);
    const line = loaded.lines.find((l) => l.description === 'Synthetic counted line');
    await ok('POST', `${BANK}/lines/${line.id}/exclude`, { reason: 'Synthetic: put aside only so that the count can be checked' });
    const aside = await space();
    assert.deepEqual([aside.statement_lines, aside.set_aside_lines, aside.open_lines], [loaded.statement_lines, loaded.set_aside_lines + 1, before.open_lines]);
  });
});
