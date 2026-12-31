'use strict';
// ARCH-POS-01 (POS-7): receipts, on the real server. Email goes to a mock of the email service on this machine:
// nothing is ever delivered.
//   DATABASE_URL=postgres://.../chitrakala_scratch_<name> CHITRAKALA_SCHEMA_PROFILE=current \
//     node --test --test-concurrency=1 server/tests/arch_pos01_receipts.test.js
//
// SAFETY: DATABASE_URL must be a loopback chitrakala_scratch_* database (fail closed). Receipts can never be deleted,
// so the suite works in its own database named <that name>_r_pos01 and drops it.
// Every customer, rate, reference and figure here is invented.
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const net = require('node:net');
const http = require('node:http');
const crypto = require('node:crypto');
const { spawn, spawnSync } = require('node:child_process');

require('dotenv').config({ path: path.join(__dirname, '..', '.env') });
const BASE_DB = require('./helpers/dbTargetSafety').assertScratchDatabase();
const { Pool } = require('pg');
const { renderReceiptPdf, depositWords, RECEIPT_WORDING } = require('../sales/receiptPdf');
const bcrypt = require('bcryptjs');

const ROOT = path.resolve(__dirname, '..', '..');
const SERVER = path.join(ROOT, 'server');
const PROFILE = process.env.CHITRAKALA_SCHEMA_PROFILE;
const BUILDER = path.join(ROOT, '.github', 'ci', 'db', 'build-test-database.cjs');
const NAME = `${BASE_DB}_r_pos01`;
const URL_ = (() => { const u = new URL(process.env.DATABASE_URL); u.pathname = `/${NAME}`; return u.toString(); })();
const runBuilder = (args) => spawnSync(process.execPath, [BUILDER, ...args], { env: { ...process.env, DATABASE_URL: URL_ }, encoding: 'utf8', timeout: 120000 });
const JWT = crypto.randomBytes(24).toString('hex');
const password = () => crypto.randomBytes(12).toString('hex');
const OWNER = { username: 'pos7owner', password: password() };
const STAFF = { username: 'pos7seller', password: password() };

let db; let server; let mail; let ownerToken; let staffToken; let venue;
let seq = 0;
const next = () => `${++seq}`;
const requestId = () => `pos7-request-${next()}`;
const reference = () => `SYNREF${next()}`;
const q = async (sql, params = []) => (await db.query(sql, params)).rows;
const one = async (sql, params) => (await q(sql, params))[0];

const freePort = () => new Promise((res) => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => res(p)); }); });

// The email service, mocked: what arrived, and how it answers (ok, refused, or the connection dropped).
async function startMail() {
  const sent = [];
  const box = { sent, mode: 'ok' };
  const s = http.createServer((req, res) => {
    let data = '';
    req.on('data', (d) => { data += d; });
    req.on('end', () => {
      sent.push({ mode: box.mode, key: req.headers['idempotency-key'], body: JSON.parse(data) });
      if (box.mode === 'drop') { req.socket.destroy(); return; }
      res.writeHead(box.mode === 'refuse' ? 422 : 200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(box.mode === 'refuse' ? { name: 'validation_error', message: 'synthetic refusal' } : { id: `mock-${sent.length}` }));
    });
  });
  await new Promise((r) => s.listen(0, '127.0.0.1', r));
  box.url = `http://127.0.0.1:${s.address().port}`;
  box.stop = () => s.close();
  return box;
}

async function startServer() {
  const port = await freePort();
  const env = { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, TEMP: process.env.TEMP, TMP: process.env.TMP,
    DATABASE_URL: URL_, PORT: String(port), JWT_SECRET: JWT, NODE_ENV: 'test', POS_RECORDING: 'on', RESEND_API_KEY: 're_synthetic_mock_only', RESEND_BASE_URL: mail.url,
    ...(process.env.NODE_OPTIONS ? { NODE_OPTIONS: process.env.NODE_OPTIONS } : {}) };
  const child = spawn(process.execPath, ['server.js'], { cwd: SERVER, env });
  let log = '';
  await new Promise((res, rej) => {
    const t = setTimeout(() => rej(new Error(`backend did not start: ${log.slice(-400)}`)), 40000);
    child.stdout.on('data', (d) => { log += d.toString(); if (log.includes('Server running')) { clearTimeout(t); res(); } });
    child.stderr.on('data', (d) => { log += d.toString(); });
    child.on('exit', (c) => { clearTimeout(t); rej(new Error(`backend exited ${c}: ${log.slice(-400)}`)); });
  });
  child.removeAllListeners('exit');
  return { base: `http://127.0.0.1:${port}`, stop: () => child.kill() };
}

async function api(method, url, body, token = staffToken) {
  // POS-9: a refund states why and what the screen had seen; these older tests are about other things, so it is filled in here.
  const refunding = method === 'POST' && /^\/api\/payments\/(\d+)\/refund$/.exec(url);
  if (refunding && body) {
    const row = await one('SELECT sale_id FROM payments WHERE id = $1', [Number(refunding[1])]);
    const seen = row ? await api('GET', `/api/sales/${row.sale_id}`, undefined, ownerToken) : null;
    body = { reason: 'Synthetic: money returned', ...(seen && seen.body && !('entries_seen' in body) ? { entries_seen: seen.body.entry_count } : {}), ...body };
  }
  const terms = method === 'POST' && /^\/api\/sales\/(\d+)\/deposit-terms$/.exec(url);
  if (terms && body && !('entries_seen' in body)) body = { ...body, entries_seen: (await api('GET', `/api/sales/${terms[1]}`, undefined, ownerToken)).body.entry_count };
  const headers = token ? { Authorization: `Bearer ${token}` } : {};
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  const r = await fetch(server.base + url, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const buffer = Buffer.from(await r.arrayBuffer());
  let json = null; try { json = JSON.parse(buffer.toString('utf8')); } catch { /* not JSON */ }
  return { status: r.status, body: json, buffer, headers: r.headers, text: buffer.toString('utf8').slice(0, 600) };
}
const owner = (method, url, body) => api(method, url, body, ownerToken);
const is = (response, status, code, what) => {
  assert.equal(response.status, status, `${what || ''} ${response.text}`);
  if (code) assert.equal(response.body.code, code, `${what || ''} ${response.text}`);
  return response.body;
};

// The text a page of the PDF shows, for the standard fonts.
const pdfText = (buffer) => [...buffer.toString('latin1').matchAll(/\(((?:\\.|[^\\)])*)\) Tj/g)]
  .map((m) => m[1].replace(/\\([\\()])/g, '$1').replace(/\x97/g, '—')).join('\n');
const pages = (buffer) => Number(/\/Type \/Pages \/Count (\d+)/.exec(buffer.toString('latin1'))[1]);

// ─── synthetic sales ───────────────────────────────────────────────────────
const custom = (price, title = 'Synthetic work', extra = {}) => ({ line_type: 'CUSTOM', title, unit_price: price, ...extra });
async function held(lines = [custom('100.00')], extra = {}) {
  const sale = is(await owner('POST', '/api/sales', { client_request_id: requestId(), channel: 'EXHIBITION', tax_location_id: venue.id, lines, ...extra }), 201);
  return is(await api('POST', `/api/sales/${sale.id}/hold`, {}), 200);
}
const read = async (sale) => is(await api('GET', `/api/sales/${sale.id}`), 200);
async function pay(sale, extra = {}, { verify = true } = {}) {
  const now = await read(sale);
  const made = is(await api('POST', `/api/sales/${sale.id}/payments`,
    { client_request_id: requestId(), method: 'CASH', amount: now.money.to_collect, entries_seen: now.entry_count, ...(extra.method === 'CHASE' ? { chase_channel: 'TAP_TO_PAY' } : {}), ...extra }), 201);
  const payment = made.payments[made.payments.length - 1];
  if (!verify) return payment;
  const recorded = made.payments.filter((p) => p.status === 'RECORDED');
  for (const p of recorded) is(await api('POST', `/api/payments/${p.id}/verify`, {}), 200);
  return payment;
}
const complete = async (sale) => is(await api('POST', `/api/sales/${sale.id}/complete`, {}), 200);
const completed = async (lines, extra) => { const sale = await held(lines, extra); await pay(sale); return complete(sale); };
const listOf = async (sale) => is(await api('GET', `/api/sales/${sale.id}/receipts`), 200).receipts;
// The receipt that completing the sale issued.
const issuedOf = async (sale) => {
  const [latest] = await listOf(sale);
  assert.ok(latest && latest.kind === 'SALE', 'completing the sale issued its receipt');
  return is(await api('GET', `/api/receipts/${latest.id}`), 200);
};
const counter = async () => (await one('SELECT COALESCE(max(last_number), 0)::int n FROM receipt_counters')).n;
const failOn = async (event, work) => {
  await q("CREATE FUNCTION pos7_boom() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'synthetic failure'; END $$");
  await q(`CREATE TRIGGER pos7_boom BEFORE ${event} ON receipts FOR EACH ROW EXECUTE FUNCTION pos7_boom()`);
  try { return await work(); } finally { await q('DROP TRIGGER pos7_boom ON receipts'); await q('DROP FUNCTION pos7_boom()'); }
};
const issue = (sale, token) => api('POST', `/api/sales/${sale.id}/receipts`, {}, token);
const pdfOf = async (receipt, token) => is200(await api('GET', `/api/receipts/${receipt.id}/pdf`, undefined, token));
const is200 = (r) => { assert.equal(r.status, 200, r.text); return r; };
const send = (receipt, to, id = requestId(), token) => api('POST', `/api/receipts/${receipt.id}/email`, { client_request_id: id, to }, token);
const receiptCount = async (sale) => (await one('SELECT count(*)::int n FROM receipts WHERE sale_id = $1', [sale.id])).n;
const paper = (buffer) => /\/MediaBox \[([^\]]*)\]/.exec(buffer.toString('latin1'))[1];

describe('POS-7: receipts', () => {
  before(async () => {
    const built = runBuilder(['--profile', PROFILE]);
    assert.equal(built.status, 0, built.stderr);
    db = new Pool({ connectionString: URL_, max: 8 });
    await q(`INSERT INTO contact (id, emails, phone, address_street) VALUES (1, ARRAY['contact@example.invalid'], '+1 555 010 0199', '1 Placeholder Road')
             ON CONFLICT (id) DO UPDATE SET emails = excluded.emails, phone = excluded.phone, address_street = excluded.address_street`);
    for (const [u, role] of [[OWNER, 'admin'], [STAFF, 'staff']]) {
      await q('INSERT INTO users (id, username, password, role) VALUES ($1, $2, $3, $4)', [`pos7-${role}`, u.username, await bcrypt.hash(u.password, 10), role]);
    }
    mail = await startMail();
    server = await startServer();
    ownerToken = (await api('POST', '/api/auth/login', OWNER, null)).body.token;
    staffToken = (await api('POST', '/api/auth/login', STAFF, null)).body.token;
    assert.ok(ownerToken && staffToken);
    const place = is(await owner('POST', '/api/admin/tax/locations', { name: 'Synthetic autumn fair', kind: 'VENUE', state: 'WY', county_code: '999', delivery_taxable: true }), 201);
    venue = is(await owner('POST', `/api/admin/tax/locations/${place.id}/rates`, { state_rate_percent: '4', local_rate_percent: '3', effective_from: '2020-01-01', source_note: 'invented for testing' }), 201);
  });

  after(async () => {
    if (server) server.stop();
    if (mail) mail.stop();
    if (db) await db.end();
    const r = runBuilder(['--drop']);
    assert.equal(r.status, 0, r.stderr);
  });

  it('a paid receipt states the goods, discount, delivery, tax and every payment, and the figures add up', async () => {
    const sale = await held([
      custom('200.00', 'Synthetic peacock painting', { discount_amount: '20.00', discount_reason: 'secret-discount-reason' }),
      custom('80.00', 'Synthetic lotus panel'),
      { line_type: 'DELIVERY', unit_price: '10.00' },
    ], { customer: { name: 'Synthetic Visitor', email: 'visitor@example.invalid', phone: '555-010-0100' }, ship_to: { state: 'WY', postal: '00000' } });
    assert.equal(sale.total, '288.90');
    await pay(sale, { amount: '100.00', cash_tendered: '120.00' });
    await pay(sale, { method: 'ZELLE', amount: '100.00', reference: 'SYN-ZELLE-1' });
    await pay(sale, { method: 'CHASE', amount: '88.90', reference: 'SYN-CHASE-1' });
    await complete(sale);

    const receipt = await issuedOf(sale);
    assert.match(receipt.number, /^SCV-\d{4}-\d{5}$/);
    assert.equal(is(await issue(sale), 200).number, receipt.number, 'asked for: the one completion issued');
    const s = receipt.snapshot;
    assert.deepEqual([receipt.kind, s.totals.items, s.totals.discount, s.totals.delivery, s.totals.subtotal, s.totals.tax, s.totals.total],
      ['SALE', '280.00', '20.00', '10.00', '270.00', '18.90', '288.90']);
    assert.deepEqual([s.totals.state_percent, s.totals.local_percent, s.money.paid, s.money.balance, s.money.held], ['4', '3', '288.90', '0.00', '0.00']);
    assert.deepEqual(s.lines.map((l) => [l.title, l.quantity, l.unit_price, l.discount, l.amount]),
      [['Synthetic peacock painting', 1, '200.00', '20.00', '180.00'], ['Synthetic lotus panel', 1, '80.00', '0.00', '80.00'], ['Delivery', 1, '10.00', '0.00', '10.00']]);
    assert.deepEqual(s.payments.map((p) => [p.method, p.tendered, p.change_given, p.amount]),
      [['CASH', '120.00', '20.00', '100.00'], ['ZELLE', null, null, '100.00'], ['CHASE', null, null, '88.90']]);
    assert.deepEqual([s.money.received, s.money.earlier], ['288.90', null]);
    assert.deepEqual(s.business, { name: 'Sainar Chitrakala Ventures', operator: 'Sainar Ventures Group LLC', website: 'chitrakala-arts.com', emails: ['contact@example.invalid'] });

    const file = await pdfOf(receipt);
    assert.equal(file.headers.get('content-type'), 'application/pdf');
    assert.ok(file.headers.get('content-disposition').includes(`${receipt.number}.pdf`));
    const text = pdfText(file.buffer);
    for (const expected of ['Sainar Chitrakala Ventures', 'Operated by Sainar Ventures Group LLC', 'SALES RECEIPT', 'PAID IN FULL', receipt.number,
      'Synthetic peacock painting', '$200.00', '-$20.00', '$180.00', 'Delivery charge', '$270.00', 'Sales tax (state 4% + local 3%)', '$18.90', '$288.90',
      'Cash', 'Zelle', 'Reference SYN-ZELLE-1', 'Card (Chase)  ·  Tap to Pay', 'Cash tendered $120.00 · Change given $20.00 · Net payment $100.00', 'Net payment', 'Balance due', '$0.00', 'Delivery to WY 00000', 'Page 1 of 1']) {
      assert.ok(text.includes(expected), `the PDF says ${expected}\n${text}`);
    }
    assert.ok(file.buffer.toString('latin1').includes('/Subtype /Image'), 'the logo is on it');
    assert.equal(paper(file.buffer), '0 0 612 792', 'US Letter');
    // Telephone and street of the site's contact page are not printed: only email addresses are.
    assert.ok(!/555 010 0199|Placeholder Road/.test(text));
  });

  it('nothing confidential reaches a receipt: no fee, cost, discount reason, note or seller name', async () => {
    const sale = await held([custom('100.00', 'Synthetic work', { discount_amount: '10.00', discount_reason: 'secret-discount-reason' })]);
    const payment = await pay(sale, { method: 'CHASE', reference: reference(), note: 'secret-internal-note' });
    is(await owner('PUT', `/api/admin/payments/${payment.id}/fees`, { fee_estimated: '7.77', fee_actual: '8.88' }), 200);
    await complete(sale);
    for (const token of [staffToken, ownerToken]) {
      const receipt = (await issue(sale, token)).body;
      const everything = JSON.stringify(receipt) + pdfText((await pdfOf(receipt, token)).buffer);
      // Timestamps are set aside: a payment recorded at 06:02:38.885 contains one of the figures looked for.
      assert.ok(!/fee_|7\.77|8\.88|secret-|pos7seller|pos7owner|cost|margin/i.test(everything.replace(/\d{4}-\d{2}-\d{2}T[\d:.]+Z/g, '')), everything);
    }
  });

  it('a part payment receipt says what is still due; each new state of the money gets its own number, once', async () => {
    const sale = await held(); // 107.00
    is(await issue(sale), 409, 'NOTHING_PAID');
    const first = await pay(sale, { amount: '40.00' }, { verify: false });
    is(await issue(sale), 409, 'UNVERIFIED_PAYMENT');
    is(await api('POST', `/api/payments/${first.id}/verify`, {}), 200);

    const part = is(await issue(sale), 201);
    assert.deepEqual([part.kind, part.snapshot.money.paid, part.snapshot.money.balance], ['DEPOSIT', '40.00', '67.00']);
    const text = pdfText((await pdfOf(part)).buffer);
    for (const expected of ['PARTIAL PAYMENT RECEIPT', 'PARTIAL PAYMENT — NOT PAID IN FULL', 'Balance due $67.00', 'This is a partial payment. The balance due shown above has not been paid.', 'No deposit terms were recorded.', 'Thank you.']) {
      assert.ok(text.includes(expected), `${expected}\n${text}`);
    }
    assert.ok(!/PART PAYMENT RECEIPT|delivered|printed/i.test(text), text);
    assert.ok(!/^PAID IN FULL$/m.test(text), 'never headed as paid in full');
    assert.equal(is(await issue(sale), 200).number, part.number, 'asked again: the same receipt');

    await pay(sale, { amount: '30.00' });
    const second = is(await issue(sale), 201);
    assert.equal(Number(second.number.slice(-5)), Number(part.number.slice(-5)) + 1);
    const m = second.snapshot.money;
    assert.deepEqual([m.received, m.earlier, m.paid, m.balance], ['30.00', { number: part.number, paid: '40.00', shown: '40.00' }, '70.00', '37.00']);
    assert.deepEqual(second.snapshot.payments.map((p) => p.new), [false, true]);
    const secondText = pdfText((await pdfOf(second)).buffer);
    for (const expected of [`Amount paid on earlier receipts (latest ${part.number})`, '$40.00', 'New on this receipt', '$30.00', 'Amount paid to date', '$70.00', 'Balance due', '$37.00', 'On an earlier receipt']) {
      assert.ok(secondText.includes(expected), `${expected}\n${secondText}`);
    }

    await pay(sale);
    is(await issue(sale), 409, 'COMPLETE_FIRST');
    await complete(sale);
    const full = await issuedOf(sale);
    assert.deepEqual([full.kind, full.snapshot.money.received, full.snapshot.money.earlier.paid, full.snapshot.money.paid, full.snapshot.money.balance],
      ['SALE', '37.00', '70.00', '107.00', '0.00']);
    assert.deepEqual((await listOf(sale)).map((r) => [r.number, r.kind, r.received, r.paid, r.balance]),
      [[full.number, 'SALE', '37.00', '107.00', '0.00'], [second.number, 'DEPOSIT', '30.00', '70.00', '37.00'], [part.number, 'DEPOSIT', null, '40.00', '67.00']]);
    assert.deepEqual(full.snapshot.payments.map((p) => [p.amount, p.new]), [['40.00', false], ['30.00', false], ['37.00', true]]);
    const final = pdfText((await pdfOf(full)).buffer);
    // Each label is followed by its own figure.
    for (const [label, figure] of [[`Amount paid on earlier receipts (latest ${second.number})`, '$70.00'], ['New on this receipt', '$37.00'], ['Amount paid to date', '$107.00'], ['Balance due', '$0.00']]) {
      const at = final.lastIndexOf(label);
      assert.ok(at >= 0 && final.slice(at + label.length).trimStart().startsWith(figure), `${label} ${figure}\n${final}`);
    }
  });

  // D-9: the deposit terms are stated as recorded, and a reply is invited only where the email can be replied to.
  it('a partial payment receipt states the recorded deposit terms; a receipt made before the new wording keeps its own words', async () => {
    const sale = await held();
    is(await owner('POST', `/api/sales/${sale.id}/deposit-terms`, { terms: 'NON_REFUNDABLE', note: 'Synthetic: custom work deposit' }), 200);
    await pay(sale, { amount: '40.00' });
    const part = is(await issue(sale), 201);
    assert.equal(part.snapshot.version, RECEIPT_WORDING);
    assert.deepEqual(part.snapshot.deposit.terms, 'NON_REFUNDABLE');
    const words = depositWords(part.snapshot.deposit);
    assert.match(words, /^Deposit terms recorded: Non-refundable(, agreed [^.]+)?\.$/);
    assert.ok(pdfText((await pdfOf(part)).buffer).includes(words), words);
    is(await send(part, 'visitor@example.invalid'), 200);
    const sent = mail.sent.at(-1).body;
    assert.equal(sent.subject, `Partial payment receipt ${part.number} from Sainar Chitrakala Ventures`);
    for (const expected of [`Your partial payment receipt ${part.number} is attached.`, 'Amount paid: $40.00. Balance due: $67.00.', words,
      'Thank you. If you have questions about this receipt, please reply to this email.']) assert.ok(sent.text.includes(expected), `${expected}\n${sent.text}`);
    assert.equal(sent.reply_to, 'contact@example.invalid');
    // The same figures as they were laid out before: the old words, so a receipt already given out is not rewritten.
    const earlier = pdfText(renderReceiptPdf({ ...part.snapshot, version: RECEIPT_WORDING - 1, number: part.number }));
    assert.ok(earlier.includes('PART PAYMENT RECEIPT') && earlier.includes('This receipt is for part of the price only. The balance shown above has not been paid.'), earlier);
    assert.ok(!earlier.includes('Deposit terms recorded') && !earlier.includes('No deposit terms were recorded.'), earlier);
  });

  it('money voided or returned after a receipt is said so on the next one, and the figures still add up', async () => {
    const sale = await held();
    const wrong = await pay(sale, { amount: '40.00' });
    const first = is(await issue(sale), 201);
    is(await owner('POST', `/api/payments/${wrong.id}/void`, { reason: 'synthetic: counted wrongly' }), 200);
    const right = await pay(sale, { amount: '30.00' });
    const second = is(await issue(sale), 201);
    assert.deepEqual([second.snapshot.money.earlier, second.snapshot.money.received, second.snapshot.money.paid],
      [{ number: first.number, paid: '0.00', shown: '40.00' }, '30.00', '30.00']);
    assert.ok(pdfText((await pdfOf(second)).buffer).includes(`An amount shown on receipt ${first.number} is no longer counted.`));
    // The email says it too, so the customer is not told "received 30" after a receipt that showed 40 with no explanation.
    is(await send(second, 'visitor@example.invalid'), 200);
    assert.ok(mail.sent.at(-1).body.text.includes(`The amount of $40.00 shown on receipt ${first.number} is no longer counted`), mail.sent.at(-1).body.text);

    is(await owner('POST', `/api/payments/${right.id}/refund`, { client_request_id: requestId(), method: 'CASH', amount: '10.00' }), 201);
    const third = is(await issue(sale), 201);
    assert.deepEqual([third.snapshot.money.earlier.paid, third.snapshot.money.received, third.snapshot.money.paid, third.snapshot.money.balance],
      ['30.00', '-10.00', '20.00', '87.00']);
    const text = pdfText((await pdfOf(third)).buffer);
    assert.ok(text.includes('Refunded since then') && text.includes('-$10.00') && !text.includes('$-'), text);
    // The email says a refund as a refund, never as a negative amount paid.
    is(await send(third, 'visitor@example.invalid'), 200);
    const said = mail.sent.at(-1).body.text;
    assert.ok(said.includes('Refunded since your last receipt: $10.00.') && !said.includes('-$'), said);
  });

  it('a receipt is refused while the money is unsettled or the sale cannot have one', async () => {
    const draft = is(await owner('POST', '/api/sales', { client_request_id: requestId(), channel: 'EXHIBITION', tax_location_id: venue.id, lines: [custom('10.00')] }), 201);
    is(await issue(draft), 409, 'NO_RECEIPT');
    const sale = await held();
    await pay(sale, { amount: '20.00' });
    const now = await read(sale);
    is(await api('POST', `/api/sales/${sale.id}/payments`, { client_request_id: requestId(), method: 'CASH', amount: '20.00', entries_seen: now.entry_count, duplicate_evidence: 'synthetic: a second note' }), 202);
    is(await issue(sale), 409, 'APPROVAL_PENDING');
    is(await issue({ id: 999999 }), 404, 'SALE_NOT_FOUND');
    is(await api('GET', '/api/receipts/999999'), 404, 'RECEIPT_NOT_FOUND');
    assert.equal(await receiptCount(sale) + await receiptCount(draft), 0);
  });

  it('completing a sale issues one receipt, however often and however many at once it is asked for', async () => {
    const sale = await held();
    await pay(sale);
    assert.equal(await receiptCount(sale), 0);
    const burst = await Promise.all([1, 2, 3, 4, 5].map((i) => api('POST', `/api/sales/${sale.id}/complete`, {}, i % 2 ? staffToken : ownerToken)));
    assert.deepEqual(burst.map((r) => r.status), [200, 200, 200, 200, 200], burst.map((r) => r.text).join(' | '));
    assert.equal(await receiptCount(sale), 1);
    await complete(sale); // a retry after a lost answer
    const asked = await Promise.all([1, 2, 3].map(() => issue(sale)));
    assert.deepEqual(asked.map((r) => r.status), [200, 200, 200]);
    assert.equal(await receiptCount(sale), 1);

    const before = await counter();
    const many = [];
    for (let i = 0; i < 4; i++) { const s = await held(); await pay(s); many.push(s); }
    await Promise.all(many.map(complete));
    const numbers = [];
    for (const s of many) numbers.push(Number((await issuedOf(s)).number.slice(-5)));
    assert.deepEqual(numbers.sort((a, b) => a - b), [before + 1, before + 2, before + 3, before + 4], 'consecutive, none used twice');
  });

  it('a receipt that cannot be issued never takes the sale back, uses no number, and is issued on the next try', async () => {
    const sale = await held();
    await pay(sale);
    const before = await counter();
    await failOn('INSERT', async () => {
      assert.equal((await complete(sale)).status, 'COMPLETED');
      is(await issue(sale), 500, 'SERVER_ERROR');
    });
    assert.deepEqual([(await read(sale)).status, await receiptCount(sale), await counter()], ['COMPLETED', 0, before]);
    await complete(sale);
    const receipt = await issuedOf(sale);
    assert.deepEqual([Number(receipt.number.slice(-5)), await receiptCount(sale)], [before + 1, 1]);
  });

  it('a past sale entered afterwards gets a receipt only when asked for', async () => {
    const sale = is(await owner('POST', '/api/sales/historical', {
      client_request_id: requestId(), sale_date: '2025-11-02', already_reported: false, state_tax: '0', local_tax: '0',
      lines: [custom('30.00', 'Synthetic old stall sale')], payments: [{ method: 'CASH', amount: '30.00' }],
    }), 201);
    await complete(sale);
    assert.equal(await receiptCount(sale), 0);
    assert.equal(is(await issue(sale), 201).snapshot.sale.date, '2025-11-02');
  });

  it('an issued receipt does not change when names, contact details or later records do, and cannot be edited', async () => {
    const sale = await completed([custom('100.00', 'Synthetic original title')]);
    const receipt = await issuedOf(sale);
    const bytes = (await pdfOf(receipt)).buffer;
    const stored = await one('SELECT pdf, sha256 FROM receipts WHERE id = $1', [receipt.id]);
    assert.equal(stored.sha256, crypto.createHash('sha256').update(bytes).digest('hex'));
    await q("UPDATE tax_locations SET name = 'Synthetic renamed hall' WHERE id = $1", [venue.id]);
    await q("UPDATE contact SET emails = ARRAY['changed@example.invalid'] WHERE id = 1");
    try {
      const later = is(await api('GET', `/api/receipts/${receipt.id}`), 200);
      assert.deepEqual(later.snapshot, receipt.snapshot);
      assert.ok((await pdfOf(receipt)).buffer.equals(bytes), 'the same bytes');
      await assert.rejects(q("UPDATE receipts SET snapshot = '{}' WHERE id = $1", [receipt.id]), /issued receipt cannot be changed/);
      await assert.rejects(q('DELETE FROM receipts WHERE id = $1', [receipt.id]), /permanent records/);
    } finally {
      await q("UPDATE tax_locations SET name = 'Synthetic autumn fair' WHERE id = $1", [venue.id]);
      await q("UPDATE contact SET emails = ARRAY['contact@example.invalid'] WHERE id = 1");
    }
  });

  it('if the PDF cannot be stored the receipt stands, the sale stays completed and the next request makes it', async () => {
    const { sale, receipt } = await failOn('UPDATE', async () => {
      const done = await completed();
      const issued = await issuedOf(done);
      assert.equal((await one('SELECT pdf FROM receipts WHERE id = $1', [issued.id])).pdf, null);
      return { sale: done, receipt: issued };
    });
    assert.ok((await pdfOf(receipt)).buffer.length > 1000);
    assert.equal((await read(sale)).status, 'COMPLETED');
  });

  it('email carries the stored PDF once per tap; a second tap or a quick second send does not send again', async () => {
    const sale = await completed(undefined, { customer: { name: 'Synthetic <Visitor>', email: 'visitor@example.invalid' } });
    const receipt = await issuedOf(sale);
    const before = mail.sent.length;
    const id = requestId();
    assert.equal(is(await send(receipt, 'visitor@example.invalid', id), 200).delivery.status, 'ACCEPTED');
    const sent = mail.sent[before];
    assert.deepEqual([sent.body.to, sent.body.from, sent.body.reply_to, sent.body.subject],
      [['visitor@example.invalid'], 'Sainar Chitrakala Ventures <info@chitrakala-arts.com>', 'contact@example.invalid', `Your receipt ${receipt.number} from Sainar Chitrakala Ventures`]);
    assert.equal(sent.body.attachments[0].filename, `${receipt.number}.pdf`);
    assert.ok(Buffer.from(sent.body.attachments[0].content, 'base64').equals((await pdfOf(receipt)).buffer));
    assert.ok(sent.body.html.includes('Synthetic &lt;Visitor&gt;'));
    assert.equal(sent.key, `receipt-${receipt.id}-${id}`);

    assert.equal(is(await send(receipt, 'visitor@example.invalid', id), 200).delivery.status, 'ACCEPTED');
    is(await send(receipt, 'other@example.invalid', id), 409, 'IDEMPOTENCY_CONFLICT');
    is(await send(receipt, 'VISITOR@example.invalid'), 409, 'RECENTLY_SENT');
    assert.equal(mail.sent.length, before + 1);
    assert.equal(is(await send(receipt, 'other@example.invalid'), 200).delivery.status, 'ACCEPTED', 'another address is allowed and recorded');

    const burstId = requestId();
    await Promise.all([1, 2, 3].map(() => send(receipt, 'burst@example.invalid', burstId)));
    const many = await Promise.all([1, 2, 3].map(() => send(receipt, 'many@example.invalid')));
    assert.deepEqual(many.map((r) => r.status).sort(), [200, 409, 409], many.map((r) => r.text).join(' | '));
    assert.equal(mail.sent.length, before + 4);
    const deliveries = is(await api('GET', `/api/receipts/${receipt.id}`), 200).deliveries;
    assert.deepEqual(deliveries.map((d) => d.status), ['ACCEPTED', 'ACCEPTED', 'ACCEPTED', 'ACCEPTED']);

    for (const to of ['', 'no-at-sign', 'a@b', 'two@example.invalid, three@example.invalid', 'x@example.invalid\r\nBcc: y@example.invalid']) {
      is(await send(receipt, to), 400, 'INVALID_INPUT', JSON.stringify(to));
    }
    is(await send(receipt, 'visitor@example.invalid', 'short'), 400, 'INVALID_INPUT');
    assert.equal(mail.sent.length, before + 4);
  });

  it('only the owner can send past the safeguards, with a reason that is recorded', async () => {
    const receipt = await issuedOf(await completed());
    const to = 'again@example.invalid';
    const override = (reason, token, id = requestId()) => api('POST', `/api/receipts/${receipt.id}/email`, { client_request_id: id, to, override_reason: reason }, token);
    is(await send(receipt, to), 200);
    const refused = await send(receipt, to);
    is(refused, 409, 'RECENTLY_SENT');
    assert.ok(refused.text.includes('email service accepted this receipt') && refused.text.includes('does not confirm it arrived') && !refused.text.includes('went to'), refused.text);
    const before = mail.sent.length;
    is(await override('synthetic: customer did not get it', staffToken), 403, 'OWNER_ONLY');
    is(await override('no', ownerToken), 400, 'INVALID_INPUT');
    assert.equal(mail.sent.length, before);
    const id = requestId();
    const sent = is(await override('synthetic: customer did not get it', ownerToken, id), 200);
    assert.equal(sent.delivery.status, 'ACCEPTED');
    is(await override('synthetic: customer did not get it', ownerToken, id), 200);
    assert.equal(mail.sent.length, before + 1, 'the override too is sent once per tap');
    assert.deepEqual(sent.receipt.deliveries.map((d) => d.override), [true, false]);
    const audit = await q("SELECT details, created_by FROM sales_audit WHERE entity = 'receipt' AND entity_id = $1 AND details->>'override' = 'true' ORDER BY id", [String(receipt.id)]);
    assert.deepEqual(audit.map((a) => [a.details.status, a.details.reason, a.created_by]),
      [['SENDING', 'synthetic: customer did not get it', OWNER.username], ['ACCEPTED', 'synthetic: customer did not get it', OWNER.username]]);

    for (let i = 0; i < 8; i++) is(await send(receipt, `many${i}@example.invalid`), 200);
    is(await send(receipt, 'eleventh@example.invalid'), 429, 'SEND_LIMIT');
    is(await override('synthetic: past the limit', ownerToken), 200);
  });

  it('a refused or lost email is reported as such, can be sent again, and never touches the sale', async () => {
    const sale = await completed();
    const receipt = await issuedOf(sale);
    const state = async () => JSON.stringify([await read(sale), await q('SELECT status FROM physical_inventory ORDER BY id')]);
    const before = await state();
    try {
      mail.mode = 'refuse';
      assert.equal(is(await send(receipt, 'visitor@example.invalid'), 200).delivery.status, 'FAILED');
      mail.mode = 'drop';
      assert.equal(is(await send(receipt, 'visitor@example.invalid'), 200).delivery.status, 'UNKNOWN', 'a failed attempt may be repeated at once');
      is(await send(receipt, 'second@example.invalid'), 200);
    } finally { mail.mode = 'ok'; }
    assert.equal(is(await send(receipt, 'third@example.invalid'), 200).delivery.status, 'ACCEPTED');
    assert.equal(await state(), before);
    assert.equal(await receiptCount(sale), 1);
  });

  it('a receipt of a cancelled sale can still be read, and is not emailed', async () => {
    const sale = await held();
    const payment = await pay(sale, { amount: '40.00' });
    const receipt = is(await issue(sale), 201);
    is(await owner('POST', `/api/payments/${payment.id}/void`, { reason: 'synthetic: never arrived' }), 200);
    is(await api('POST', `/api/sales/${sale.id}/cancel`, { reason: 'synthetic' }), 200);
    const before = mail.sent.length;
    is(await send(receipt, 'visitor@example.invalid'), 409, 'SALE_CANCELLED');
    assert.equal(mail.sent.length, before);
    assert.equal(is(await api('GET', `/api/receipts/${receipt.id}`), 200).sale_status, 'CANCELLED');
    // Its payment was entered by mistake, so there is no copy for the customer; the owner keeps one for audit.
    is(await api('GET', `/api/receipts/${receipt.id}/pdf`), 409, 'NOT_CURRENT');
    assert.ok((await owner('GET', `/api/receipts/${receipt.id}/pdf?audit=1`)).buffer.length > 1000);
    is(await issue(sale), 409, 'NO_RECEIPT');
  });

  it('seller and owner reach receipts; nobody else does', async () => {
    const receipt = await issuedOf(await completed());
    for (const [method, url, body] of [['POST', `/api/sales/${receipt.sale_id}/receipts`, {}], ['GET', `/api/sales/${receipt.sale_id}/receipts`],
      ['GET', `/api/receipts/${receipt.id}`], ['GET', `/api/receipts/${receipt.id}/pdf`], ['POST', `/api/receipts/${receipt.id}/email`, { client_request_id: requestId(), to: 'a@example.invalid' }]]) {
      is(await api(method, url, body, null), 401, undefined, `${method} ${url}`);
      is(await api(method, url, body, 'not-a-token'), 403, undefined, `${method} ${url}`);
      is(await api(method, url, body, staffToken), 200, undefined, `${method} ${url}`);
    }
  });

  it('money held above the total is stated as owed back', async () => {
    const sale = await held();
    await pay(sale, { method: 'ZELLE', amount: '120.00', reference: reference(), record_excess_as_overpayment: true });
    await complete(sale);
    const receipt = await issuedOf(sale);
    assert.deepEqual([receipt.snapshot.money.paid, receipt.snapshot.money.held, receipt.snapshot.money.balance], ['107.00', '13.00', '0.00']);
    const text = pdfText((await pdfOf(receipt)).buffer);
    assert.ok(text.includes('Refund due to customer (paid above the total)') && text.includes('$13.00') && text.includes('Paid above the total'));
  });

  it('a long sale runs on to more pages, with the table heading and page numbers on each', async () => {
    const lines = Array.from({ length: 60 }, (_, i) => custom('10.00', `Synthetic miniature number ${i + 1} with a deliberately long descriptive title so that it wraps onto a second line of the receipt`));
    const sale = await completed(lines);
    const receipt = await issuedOf(sale);
    const file = (await pdfOf(receipt)).buffer;
    const text = pdfText(file);
    const n = pages(file);
    assert.ok(n >= 3, `${n} pages`);
    for (let i = 1; i <= n; i++) assert.ok(text.includes(`Page ${i} of ${n}`));
    for (let i = 1; i <= 60; i++) assert.ok(text.includes(`number ${i} with`), `line ${i} is printed`);
    assert.ok(text.split('Description').length - 1 >= n - 1);
    assert.ok(text.includes('(continued)') && text.includes('$642.00'));
  });

  it('Telugu, Hindi and further Latin names print shaped, in embedded fonts', async () => {
    // Among them the words on which the shaping library used to fail with this Telugu font.
    const sale = await completed([custom('100.00', 'సంప్రదాయ నెమలి చిత్రం'), custom('50.00', 'Synthetic पेंटिंग Łąka ₹')], { customer: { name: 'శ్రీమతి లక్ష్మీ ప్రసాద్' } });
    const receipt = await issuedOf(sale);
    assert.deepEqual(receipt.wording, { needed: [], confirmed: null });
    const bytes = (await pdfOf(receipt)).buffer;
    const raw = bytes.toString('latin1');
    for (const font of ['NotoSansTelugu', 'NotoSansDevanagari']) assert.ok(new RegExp(`/BaseFont /[A-Z]+\\+${font}`).test(raw), font);
    const marked = [...raw.matchAll(/ActualText <FEFF([0-9A-F]+)>/g)].map((m) => Buffer.from(m[1], 'hex').swap16().toString('utf16le'));
    for (const word of ['సంప్రదాయ', 'శ్రీమతి', 'ప్రసాద్', 'पेंटिंग']) assert.ok(marked.includes(word), `${word} in ${marked.join(' ')}`);
    assert.ok(!pdfText(bytes).includes('[U+'));
  });

  it('a script no font here covers is not given out until English wording is confirmed; what was entered is kept', async () => {
    const title = 'Synthetic 中文 artwork 🎨';
    const name = 'தமிழ் பெயர்';
    const sale = await completed([custom('100.00', title)], { customer: { name } });
    const receipt = await issuedOf(sale);
    assert.deepEqual(receipt.wording, { needed: [{ original: name, what: 'Customer’s name' }, { original: title, what: 'Item' }], confirmed: null });
    assert.equal((await listOf(sale))[0].needs_wording, true);
    const stored = () => one('SELECT snapshot, pdf FROM receipts WHERE id = $1', [receipt.id]);
    const asIssued = await stored();
    assert.equal(asIssued.pdf, null, 'no PDF is made that says less than was entered');

    const before = mail.sent.length;
    is(await api('GET', `/api/receipts/${receipt.id}/pdf`), 409, 'WORDING_NEEDED');
    is(await send(receipt, 'wording@example.invalid'), 409, 'WORDING_NEEDED');
    assert.equal(mail.sent.length, before);
    assert.equal((await one("SELECT count(*)::int n FROM sales_audit WHERE entity_id = $1 AND action = 'RECEIPT_EMAIL'", [String(receipt.id)])).n, 0);

    const english = [{ original: name, english: 'Synthetic Tamil Name' }, { original: title, english: 'Synthetic Chinese-style artwork' }];
    const confirm = (wording, confirmed = true, token = staffToken) => api('POST', `/api/receipts/${receipt.id}/wording`, { wording, confirmed }, token);
    is(await confirm(english, false), 400, 'INVALID_INPUT');
    is(await confirm(english.slice(0, 1)), 400, 'INVALID_INPUT');
    is(await confirm([english[0], { original: title, english: '  ' }]), 400, 'INVALID_INPUT');
    is(await confirm([english[0], { original: title, english: 'Synthetic 中 artwork' }]), 400, 'INVALID_INPUT');
    is(await confirm([english[0], { original: title, english: 'सिंथेटिक' }]), 400, 'INVALID_INPUT', 'English letters, not another script');
    is(await confirm(english, true, null), 401);

    const done = is(await confirm(english), 200);
    assert.deepEqual([done.wording.confirmed.entries, done.wording.confirmed.by], [english, STAFF.username]);
    assert.deepEqual([done.printed.customer.name, done.printed.lines[0].title], ['Synthetic Tamil Name', 'Synthetic Chinese-style artwork']);
    assert.deepEqual([done.snapshot.customer.name, done.snapshot.lines[0].title, done.number], [name, title, receipt.number]);
    assert.deepEqual((await stored()).snapshot, asIssued.snapshot, 'the receipt’s copy of the sale is unchanged');
    assert.equal((await read(sale)).lines[0].title, title, 'and so is the sale');
    const bytes = (await pdfOf(receipt)).buffer;
    const text = pdfText(bytes);
    assert.ok(text.includes('Synthetic Tamil Name') && text.includes('Synthetic Chinese-style artwork'), text);
    assert.ok(!text.includes('(text not shown)') && !/U\+[0-9A-F]{4}/.test(text), text);
    assert.equal((await listOf(sale))[0].needs_wording, false);

    is(await confirm(english), 200); // sent twice, recorded once
    is(await confirm([english[0], { original: title, english: 'Another title' }]), 409, 'WORDING_CONFIRMED');
    assert.equal((await one("SELECT count(*)::int n FROM sales_audit WHERE entity_id = $1 AND action = 'RECEIPT_WORDING'", [String(receipt.id)])).n, 1);

    is(await send(receipt, 'wording@example.invalid'), 200);
    const sent = JSON.stringify(mail.sent[mail.sent.length - 1]);
    assert.ok(sent.includes('Hello Synthetic Tamil Name,') && !sent.includes(name), 'the email uses the confirmed wording');

    const plain = await issuedOf(await completed());
    is(await api('POST', `/api/receipts/${plain.id}/wording`, { wording: [], confirmed: true }), 409, 'NO_WORDING_NEEDED');
  });
});
