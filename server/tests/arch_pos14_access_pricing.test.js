'use strict';
// ARCH-POS-14 (owner decision 2026-12-27): public prices follow the location the site is accessed from, and the server
// enforces it. Checked on the real server, and through the real website relay: what every public response carries, what
// is saved, and what the staff notice says. The visitor's NETWORK country is fixed by each case; destination fields,
// query strings, headers and request data are then varied and must change nothing.
// Email goes to a mock of the email service on this machine: nothing is ever delivered.
//   DATABASE_URL=postgres://.../chitrakala_scratch_<name> node --test --test-concurrency=1 server/tests/arch_pos14_access_pricing.test.js
// SAFETY: DATABASE_URL must be a loopback chitrakala_scratch_* database (fail closed). Every record here is synthetic.
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const net = require('node:net');
const http = require('node:http');
const fs = require('node:fs');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');

require('dotenv').config({ path: path.join(__dirname, '..', '.env') });
require('./helpers/dbTargetSafety').assertScratchDatabase();
const { Pool } = require('pg');
const { pricingAudience, publicPriceFields, publicOrderRequest, pricingModeNote, publicText, withoutAmounts } = require('../publicPricing');
const { RELAY_SECRET, fromNetwork } = require('./helpers/relayNetwork');

const SERVER = path.resolve(__dirname, '..');
const TAG = 'POS14IN';
// Amounts that occur nowhere else, so that finding one in a response is unambiguous.
const INR = 73531; const INR_SMALL = 61417; const USD = 877; const USD_SMALL = 733;
const INTERNATIONAL = (usd) => Math.round(usd * 115) / 100;
const AMOUNT_KEYS = ['price', 'price_inr', 'price_usd', 'snapshot_price_inr', 'snapshot_price_usd', 'quoted_unit_price', 'quoted_line_total', 'quoted_currency', 'quote_total', 'quote_currency', 'quote_basis'];

let db; let mail; let child; let base; let log = '';
const q = async (text, params) => (await db.query(text, params)).rows;
const freePort = () => new Promise((res) => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => res(p)); }); });

async function startMail() {
  const box = { sent: [], delay: 0 };
  const s = http.createServer((req, res) => {
    let data = '';
    req.on('data', (d) => { data += d; });
    req.on('end', () => {
      box.sent.push(JSON.parse(data));
      const id = `mock-${box.sent.length}`;
      setTimeout(() => { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ id })); }, box.delay).unref();
    });
  });
  await new Promise((r) => s.listen(0, '127.0.0.1', r));
  box.url = `http://127.0.0.1:${s.address().port}`;
  box.stop = () => { s.closeAllConnections(); s.close(); };
  return box;
}

const JWT = crypto.randomBytes(24).toString('hex');
const PASSWORD = crypto.randomBytes(12).toString('hex');
let token;

async function start(settings = {}) {
  await stop();
  const port = await freePort(); base = `http://127.0.0.1:${port}`; log = '';
  const env = { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, TEMP: process.env.TEMP, TMP: process.env.TMP,
    DATABASE_URL: process.env.DATABASE_URL, PORT: String(port), JWT_SECRET: JWT, DEFAULT_ADMIN_PASSWORD: PASSWORD, NODE_ENV: 'test', POS_RECORDING: 'on',
    RESEND_API_KEY: 're_synthetic_mock_only', RESEND_BASE_URL: mail.url, INQUIRY_EMAIL: 'inbox@example.invalid',
    INQUIRY_EMAIL_FALLBACK: '', CONTACT_FORM_DRY_RUN: '', PUBLIC_PRICING_INQUIRY_ONLY: '', PRICING_EDGE_SECRET: RELAY_SECRET,
    ...(process.env.NODE_OPTIONS ? { NODE_OPTIONS: process.env.NODE_OPTIONS } : {}), ...settings };
  child = spawn(process.execPath, ['server.js'], { cwd: SERVER, env });
  await new Promise((res, rej) => {
    const t = setTimeout(() => rej(new Error(`backend did not start: ${log.slice(-400)}`)), 40000);
    child.stdout.on('data', (d) => { log += d.toString(); if (log.includes('Server running')) { clearTimeout(t); res(); } });
    child.stderr.on('data', (d) => { log += d.toString(); });
    child.on('exit', (c) => { clearTimeout(t); rej(new Error(`backend exited ${c}: ${log.slice(-400)}`)); });
  });
}
async function stop() {
  if (!child || child.exitCode !== null) return;
  const gone = new Promise((r) => child.once('exit', r)); child.kill(); await gone;
}

async function call(method, url, body, auth = false, extra = {}) {
  const headers = { ...(body ? { 'Content-Type': 'application/json' } : {}), ...(auth ? { Authorization: `Bearer ${token}` } : {}), ...extra };
  const res = await fetch(base + url, { method, headers, body: body ? JSON.stringify(body) : undefined });
  const text = await res.text();
  return { status: res.status, text, body: text ? JSON.parse(text) : null, headers: res.headers };
}

/** No key that carries an amount, and none of the fixture's amounts, anywhere in a response. */
function assertNoAmounts(text, label, keys = AMOUNT_KEYS) {
  const found = [];
  (function walk(v, at) {
    if (v && typeof v === 'object') { Object.entries(v).forEach(([k, x]) => walk(x, `${at}.${k}`)); return; }
    const key = at.split('.').pop();
    if (keys.includes(key) && v !== null) found.push(`${at}=${v}`);
    if (typeof v === 'number' && [INR, INR_SMALL, USD, USD_SMALL].includes(v)) found.push(`${at}=${v}`);
    // Another suite leaves artworks titled with a random run tag, which can end in one of the figures (G147d877).
    const words = typeof v === 'string' ? v.replace(/\bG\d[A-Z]?[0-9a-f]{6}\b/g, '') : '';
    if (typeof v === 'string' && new RegExp(`(^|[^\\d])(${INR}|${INR_SMALL}|${USD}|${USD_SMALL})(\\.0+)?($|[^\\d])|₹`).test(words) && !/(^|\.)(id|artwork_id|customer_\w+|created_at|updated_at|updatedAt|image)$/.test(at)) found.push(`${at}=${v}`);
  })(JSON.parse(text), '$');
  assert.deepEqual(found, [], `${label} carries an amount`);
}

let artwork; let size; let single;

before(async () => {
  db = new Pool({ connectionString: process.env.DATABASE_URL, max: 2 });
  mail = await startMail();
  await q('DELETE FROM users'); // scratch database: the server creates the admin with this run's password
  await start();
  token = (await call('POST', '/api/auth/login', { username: 'admin', password: PASSWORD })).body.token;
  if (!token) throw new Error('could not sign in to the test server');
  artwork = `${TAG}-SIZED`; single = `${TAG}-SINGLE`;
  await q(`DELETE FROM order_requests WHERE customer_email LIKE $1`, [`${TAG.toLowerCase()}%`]);
  await q(`DELETE FROM artworks WHERE id LIKE $1`, [`${TAG}%`]);
  const category = (await q('SELECT id FROM categories ORDER BY id LIMIT 1'))[0].id;
  for (const id of [artwork, single]) {
    await q(`INSERT INTO artworks (id, title, category, description, price, price_inr, price_usd, status, show_on_website, created_at, updated_at)
             VALUES ($1::text, $1::text, $2, 'Synthetic', $3, $3, $4, 'MADE_TO_ORDER', true, now(), now())`, [id, category, INR, USD]);
  }
  size = (await q(`INSERT INTO artwork_sizes (artwork_id, size_label, price) VALUES ($1, 'Small', $2) RETURNING id`, [artwork, INR_SMALL]))[0].id;
  const hasUsd = (await q(`SELECT 1 FROM information_schema.columns WHERE table_name = 'artwork_sizes' AND column_name = 'price_usd'`)).length === 1;
  if (hasUsd) await q('UPDATE artwork_sizes SET price_usd = $2 WHERE id = $1', [size, USD_SMALL]);
});

after(async () => {
  await stop();
  mail?.stop();
  if (db) {
    await q(`DELETE FROM order_requests WHERE customer_email LIKE $1`, [`${TAG.toLowerCase()}%`]);
    await q(`DELETE FROM artworks WHERE id LIKE $1`, [`${TAG}%`]);
    await db.end();
  }
});

const get = (url, headers = {}) => call('GET', url, undefined, false, headers);
const catalogue = async (query = '', headers = {}) => [
  ['list', await get(`/api/artworks${query}`, headers)],
  ['detail', await get(`/api/artworks/${artwork}${query}`, headers)],
  ['no sizes', await get(`/api/artworks/${single}${query}`, headers)],
];
// Everything a visitor's browser can set that claims another country or destination.
const CLAIMS = '?country=US&pricing_country=US&country_code=US&destination=US&geo=US';
const CLAIM_HEADERS = { 'x-vercel-ip-country': 'US', 'x-ck-access-country': 'US', 'cf-ipcountry': 'US', 'x-forwarded-for': '8.8.8.8',
  cookie: 'ck_sim_country=US; pricingCountry=US', 'accept-language': 'en-US' };
const mine = (r) => (Array.isArray(r.body) ? r.body.find((a) => a.id === artwork) : r.body);
const quoteColumns = async () => (await q(`SELECT 1 FROM information_schema.columns WHERE table_name = 'order_request_items' AND column_name = 'quoted_unit_price'`)).length === 1;

describe('who is shown a price', () => {
  it('India and unknown locations are shown none; the emergency setting shows nobody', () => {
    assert.deepEqual(pricingAudience('IN', {}), { country: 'IN', mode: 'inquiry' });
    assert.deepEqual(pricingAudience('US', {}), { country: 'US', mode: 'shown' });
    assert.deepEqual(pricingAudience('GB', {}), { country: 'GB', mode: 'shown' });
    for (const v of [undefined, null, '', 'ZZ']) assert.deepEqual(pricingAudience(v, {}), { country: null, mode: 'inquiry' });
    assert.deepEqual(pricingAudience('US', { PUBLIC_PRICING_INQUIRY_ONLY: 'true' }), { country: 'US', mode: 'inquiry' });
    assert.equal(pricingAudience('US', { PUBLIC_PRICING_INQUIRY_ONLY: 'TRUE ' }).mode, 'shown', 'only the exact value switches it on');
  });

  it('only a proven relay is believed about the country, and only one real country', () => {
    const { accessOf, accessCountry } = require('../accessLocation');
    const env = { PRICING_EDGE_SECRET: RELAY_SECRET };
    assert.deepEqual(accessOf({ headers: fromNetwork('IN') }, env), { trusted: true, rejected: false, country: 'IN', clientIp: null });
    assert.equal(accessOf({ headers: { ...fromNetwork('us'), 'x-ck-client-ip': '203.0.113.7' } }, env).clientIp, '203.0.113.7');
    assert.equal(accessOf({ headers: { ...fromNetwork('US'), 'x-ck-client-ip': 'evil' } }, env).clientIp, null);
    // no secret, a wrong one, a short or missing setting
    assert.deepEqual(accessOf({ headers: { 'x-ck-access-country': 'US' } }, env), { trusted: false, rejected: false, country: null, clientIp: null });
    for (const [headers, settings] of [
      [{ ...fromNetwork('US'), 'x-ck-edge-secret': `${RELAY_SECRET}x` }, env],
      [fromNetwork('US'), {}],
      [{ 'x-ck-edge-secret': 'short', 'x-ck-access-country': 'US' }, { PRICING_EDGE_SECRET: 'short' }],
    ]) assert.deepEqual(accessOf({ headers }, settings), { trusted: false, rejected: true, country: null, clientIp: null });
    for (const bad of ['', 'USA', 'U', '1', 'ZZ', 'XX', 'QZ', 'EU', 'AP', 'US, IN', 'US,IN', undefined, 5]) assert.equal(accessCountry(bad), null, String(bad));
    assert.deepEqual(['in', 'US', 'XK', 'AE'].map(accessCountry), ['IN', 'US', 'XK', 'AE']);
  });

  it('only an assigned ISO 3166-1 code, or XK, is a country: every other pair of letters is unknown and unpriced', () => {
    const { accessCountry } = require('../accessLocation');
    const names = new Intl.DisplayNames(['en'], { type: 'region', fallback: 'none' });
    const letters = [...'ABCDEFGHIJKLMNOPQRSTUVWXYZ'];
    const pairs = letters.flatMap((a) => letters.map((b) => a + b));
    const accepted = pairs.filter((code) => accessCountry(code) !== null);
    assert.deepEqual([pairs.length, accepted.length], [676, 250], '249 assigned codes and XK');
    assert.ok(accepted.every((code) => accessCountry(code) === code && names.of(code)), 'each accepted code names a region');
    for (const code of accepted) {
      assert.deepEqual(pricingAudience(code, {}), { country: code, mode: code === 'IN' ? 'inquiry' : 'shown' });
    }
    for (const code of pairs.filter((c) => !accepted.includes(c))) {
      assert.deepEqual(pricingAudience(accessCountry(code), {}), { country: null, mode: 'inquiry' }, code);
      assert.deepEqual(publicPriceFields({ price_usd: 1 }, pricingAudience(accessCountry(code), {})), {}, code);
    }
    // reserved and withdrawn codes, the usual mistake for the United Kingdom, and input that is not a code at all
    for (const bad of ['AB', 'OO', 'AA', 'ZZ', 'UK', 'EU', 'UN', 'SU', 'YU', 'ab', 'oo', '', ' ', 'U', 'USA', '12', 'U S', null, undefined, 0, {}, ['US']]) {
      assert.equal(accessCountry(bad), null, JSON.stringify(bad));
    }
    assert.deepEqual(['in', 'us', 'gb', 'xk', ' Us '].map(accessCountry), ['IN', 'US', 'GB', 'XK', 'US']);
  });

  it('amounts typed into catalogue text are not published: rupees to nobody, dollars not to an inquiry-only visitor', () => {
    const shown = pricingAudience('US', {});
    const inquiry = pricingAudience('IN', {});
    const list = 'Special occasions.\r\n18" - Rs 6200\r\n24"  Rs.8,000/-\r\n36" 16000 INR, ₹ 500 or 900 rupees';
    for (const audience of [shown, inquiry, pricingAudience(null, {})]) {
      const out = publicText(list, audience);
      assert.doesNotMatch(out, /6200|8,000|16000|500|900|₹|Rs|INR|rupee/);
      // a line that is only a size and its amount keeps the size; the page asks for a pricing inquiry once
      assert.match(out, /^Special occasions\.\r\n18"\r\n24"\r\n36" \(contact us for pricing\)/);
    }
    assert.equal(publicText('18" - Rs 6200\r\n24"  Rs 8000\r\n36" Rs 16000', inquiry), '18"\r\n24"\r\n36"');
    assert.equal(publicText('12 x 12 in: $40\n18 inch - Rs 8,000/-', inquiry), '12 x 12 in\n18 inch');
    assert.equal(publicText('12 inch: $40', shown), '12 inch: $40');
    assert.equal(publicText('Framed: $40 (USD 35.50)', inquiry), 'Framed: (contact us for pricing) ((contact us for pricing))');
    assert.equal(publicText('Framed: $40', shown), 'Framed: $40');
    const harmless = 'Set of 3 mandalas, 18" x 24", 2 colours. Offers 5 layers; hrs 12. Flowers 4.';
    assert.equal(publicText(harmless, inquiry), harmless);
    assert.deepEqual([publicText(null, inquiry), publicText(undefined, shown)], [null, undefined]);
  });

  it('the usual ways of typing a price are recognised, without reaching into the next line or damaging ordinary text', () => {
    const inquiry = pricingAudience('IN', {});
    const W = '(contact us for pricing)';
    for (const [typed, expected] of [
      ['12 inch: 6200 Rs\n18 inch: 8500 Rs', '12 inch\n18 inch'],
      ['Rs-6200', W], ['Rs - 6200', W], ['INR. 6200', W], ['6200/-', W], ['MRP 6200/-', `${W}`], ['₨ 6200', W], ['Rs.6200/-', W], ['Rs6200', W],
      ['approx.6200 rupees', `approx.${W}`], ['100 dollars', W], ['100$', W], ['US$ 75.50', W],
      ['Rs 6200 - 8500', W], ['Rs 6200/8500/9900', W], ['$40 to $55', W], ['Rs 6200/- to Rs 8500/-', W],
      ['18" - Rs 6200 - 24" - Rs 8000', `18" - ${W} - 24" - ${W}`],
      ['Rs 6200 - 18 inch size', `${W} - 18 inch size`],
      ['size 24 Rs 8000', `size 24 ${W}`],
      ['6200 Rs. 18 inch', `${W} inch`],
    ]) assert.equal(publicText(typed, inquiry), expected, JSON.stringify(typed));
    for (const harmless of [
      'An old 1 rupee coin is set in the centre.', 'Set of 4 RS 2 frame', '5 $ shaped motifs', 'Painted in 2024/25, 18-24 inches.',
      'Mirrors (12 pcs) / 1 wooden frame', 'Offers 5 layers; hrs 12. Flowers 4.', '1000 dots, 3 colours, 30 x 30 cm',
    ]) assert.equal(publicText(harmless, inquiry), harmless);
    const started = process.hrtime.bigint();
    for (const long of [`Rs${' '.repeat(50000)}x`, '1'.repeat(50000), '1,'.repeat(25000), `100${' '.repeat(50000)}x`, 'Rs 100 - '.repeat(5000)]) publicText(long, inquiry);
    assert.ok(Number(process.hrtime.bigint() - started) / 1e6 < 1000, 'long text is handled quickly');
  });

  it('a setting that does not switch strict mode on is reported at start-up', () => {
    assert.match(pricingModeNote({ PUBLIC_PRICING_INQUIRY_ONLY: 'TRUE' }), /WARNING.*prices are SHOWN/);
    assert.match(pricingModeNote({ PUBLIC_PRICING_INQUIRY_ONLY: '1' }), /WARNING/);
    assert.match(pricingModeNote({ PUBLIC_PRICING_INQUIRY_ONLY: 'true' }), /inquiry only for every visitor/);
    for (const env of [{}, { PUBLIC_PRICING_INQUIRY_ONLY: '' }, { PUBLIC_PRICING_INQUIRY_ONLY: 'false' }]) assert.doesNotMatch(pricingModeNote(env), /WARNING/);
  });

  it('further ways of typing a price are withheld, and ordinary text stays', () => {
    const nobody = pricingAudience('IN', {});
    const rupees = ['Rs 1.5 lakh', 'Rs 6 200', 'Rs. 2.5k', '6.2k INR', 'Rs 5/-', 'Price (INR): 6200', 'Price (Rs.) : 6200',
      'MRP (incl. of all taxes): 6200', 'INR price - 6200', 'Rs (6200)', 'Rs\u202f6200', 'Rs\u20096200', '2 lakh rupees',
      'Rs 6200, 8500, 9900', 'Rs 6200 or 8500', 'Rs 6200 and 9900', 'Rs 6200 & 9900', '6 200 INR', '5 INR'];
    const others = ['40 USD', '5 USD', '$1.2k', '\u20ac40', '\u00a340', 'AUD 40', 'CAD 40', 'A$40', '40 euros', 'USD (45)'];
    for (const typed of [...rupees, ...others]) {
      for (const audience of [nobody, pricingAudience('US', {})]) {
        const out = publicText(`Also ${typed} today`, audience);
        if (audience.mode === 'shown' && others.includes(typed)) assert.equal(out, `Also ${typed} today`, `${typed} for a priced visitor`);
        else assert.ok(!/\d/.test(out), `${typed} for ${audience.mode}: ${JSON.stringify(out)}`);
      }
    }
    for (const plain of ['The Dollar 2019 series', 'Painted in 2019, 24 x 36 inches', 'A set of 3 and 4 panels', 'Comes with 1 rupee coin inlay',
      'Sizes: 18", 24" and 36"', 'Hours 10 to 12', 'Model INR-style mirrors, 120 pieces']) {
      assert.equal(publicText(plain, nobody), plain);
    }
    assert.equal(publicText('Rs 6200, 18 inch and 24 inch', nobody), '(contact us for pricing), 18 inch and 24 inch');
    const long = `${'Rs ( '.repeat(4000)}${'1 '.repeat(8000)}${'12,'.repeat(8000)} $`;
    const started = Date.now();
    publicText(long, nobody);
    assert.ok(Date.now() - started < 1000, `long text took ${Date.now() - started} ms`);
  });

  it('lists, ranges and brackets leave no amount and no broken punctuation', () => {
    const nobody = pricingAudience('IN', {});
    const W = '(contact us for pricing)';
    for (const [typed, expected] of [
      ['$40, 55, 70', W], ['$40 or 55', W], ['40 to 55 USD', W], ['40-55 USD', W], ['Rs 6 200 or 8 500', W], ['Rs 2.5 Cr', W], ['\u20b9 2 L', W],
      ['Price (INR): 6200', `Price ${W}`], ['Price (Rs.) : 6200', `Price ${W}`], ['Price (in INR): 6200', `Price ${W}`], ['Price (USD): 40', `Price ${W}`],
    ]) assert.equal(publicText(typed, nobody), expected, typed);
    for (const plain of ['Uses 2 CAD drawings', 'Set of 10 pounds sterling silver beads', 'Hours 10 to 12', 'Cars (vintage) 500 pieces', 'Yrs 10']) {
      assert.equal(publicText(plain, nobody), plain);
    }
    const long = '100 '.repeat(16000);
    const started = Date.now();
    publicText(`${long} Rs`, nobody);
    assert.ok(Date.now() - started < 1000, `long text took ${Date.now() - started} ms`);
  });

  it('a size or count written next to a price stays, and labelled or qualified prices are withheld', () => {
    const nobody = pricingAudience('IN', {});
    const W = '(contact us for pricing)';
    for (const [typed, expected] of [
      ['$40, 18-inch frame', `${W}, 18-inch frame`], ['$40 and 12-piece set', `${W} and 12-piece set`],
      ['Rs 1200, 24-inch and 36-inch', `${W}, 24-inch and 36-inch`], ['$40, 12 by 18 inch', `${W}, 12 by 18 inch`],
      ['Rs 6200, 12 colours', `${W}, 12 colours`], ['$15 and 10 days', `${W} and 10 days`],
      ['$40, 30 centimetres', `${W}, 30 centimetres`], ['Rs 6200 - 18-inch', `${W} - 18-inch`],
      ['Price (\u20b9): 6,200', `Price ${W}`], ['Price (\u20b9) 6200', `Price ${W}`], ['Price ($): 40', `Price ${W}`], ['Price (in US$): 40', `Price ${W}`],
      ['Price [INR]: 6200', `Price ${W}`], ['US Dollars 40', W],
      ['Small ($40) - 18 inch', `Small (${W}) - 18 inch`], ['Framed [$55] 30 cm', `Framed [${W}] 30 cm`],
      ['Rs 6200 - 8500 by size', `${W} by size`], ['$40 to 55 by size', `${W} by size`], ['$40 or 55 framed', `${W} framed`], ['$40, 55 with frame', `${W} with frame`],
      ['Price (12x12, USD): 40', `Price ${W}`], ['Price (2 ft, \u20b9): 6,200', `Price ${W}`], ['Price (set of 2, INR): 6200', `Price ${W}`],
      ['40 US dollars', W], ['40 U.S. dollars', W], ['40 Indian rupees', W], ['5.50 euros', W],
      ['Small,40 USD', `Small,${W}`], ['18 inch,6200 Rs', `18 inch,${W}`],
      ['$40, 55, 70', W], ['$40 or 55 each', `${W} each`], ['Rs 6200, 8500 and 9900 for three sizes', `${W} for three sizes`],
    ]) assert.equal(publicText(typed, nobody), expected, typed);
  });

  it('the browser withholds with the same rules as the server, and uses nothing an older phone browser cannot read', () => {
    const block = (file) => /\/\/ <typed-amounts>\n([\s\S]*?)\n\/\/ <\/typed-amounts>/.exec(fs.readFileSync(path.join(SERVER, file), 'utf8').replace(/\r\n/g, '\n'))[1];
    assert.equal(block('../src/utils/typedAmounts.js'), block('publicPricing.js'));
    assert.ok(!block('publicPricing.js').includes('(?<'), 'no look-behind');
  });

  it('the visitor copy of a request is a list of included fields: no base price, basis or internal field', () => {
    const stored = { id: 1, admin_note: 'x', quote_total: 5, quote_currency: 'USD',
      items: [{ id: 2, snapshot_price_inr: 1, snapshot_price_usd: 2, quote_basis: 'USD_INTL_15', physical_inventory_id: 9, quoted_unit_price: 5 }] };
    assert.deepEqual(publicOrderRequest(stored), { id: 1, items: [{ id: 2 }] }, 'without an audience nothing about money is included');
    assert.deepEqual(publicOrderRequest(stored, pricingAudience('US', {})), { id: 1, quote_total: 5, quote_currency: 'USD', items: [{ id: 2, quoted_unit_price: 5 }] });
  });

  it('typed amounts in other public content are withheld, and addresses are left alone', () => {
    const when = new Date();
    assert.deepEqual(withoutAmounts({ story: 'Frames from Rs 500', note: ['Gift wrap $5'], image: '/api/images/about?rs=12', site: 'https://example.invalid/?rs=200', when, n: 5 }),
      { story: 'Frames from (contact us for pricing)', note: ['Gift wrap (contact us for pricing)'], image: '/api/images/about?rs=12', site: 'https://example.invalid/?rs=200', when, n: 5 });
  });
});

describe('public catalogue by access location', () => {
  for (const [label, network, country] of [
    ['India', fromNetwork('IN'), 'IN'],
    ['India, lower case', fromNetwork('in'), 'IN'],
    ['asked directly, with no relay', {}, null],
    ['the relay could not tell the country', fromNetwork(null), null],
    ['the relay reports an unknown code', fromNetwork('XX'), null],
    ['the relay reports AB, which no country has', fromNetwork('AB'), null],
    ['the relay reports OO in lower case', fromNetwork('oo'), null],
    ['the relay reports text that is not a code', fromNetwork('USA'), null],
    ['a wrong relay secret', { 'x-ck-edge-secret': 'x'.repeat(48), 'x-ck-access-country': 'US' }, null],
  ]) {
    it(`${label}: the artwork, sizes and availability, and no amount, whatever the visitor claims`, async () => {
      // Beside a proven relay the browser's own copy of the relay headers is not sent: the relay forwards none of them
      // (checked under "through the website relay").
      const claimed = { ...CLAIM_HEADERS };
      if (network['x-ck-edge-secret']) { delete claimed['x-ck-access-country']; delete claimed['x-ck-edge-secret']; }
      for (const [query, headers] of [['', network], [CLAIMS, { ...claimed, ...network }]]) {
        for (const [where, r] of await catalogue(query, headers)) {
          assert.equal(r.status, 200);
          assert.equal(r.headers.get('cache-control'), 'no-store', `${where} must not be replayed from a cache`);
          assertNoAmounts(r.text, `${label}, ${where} ${query}`);
        }
      }
      const a = mine((await catalogue(CLAIMS, network))[0][1]);
      assert.deepEqual([a.public_pricing, a.pricing_for, a.title, a.sizes.map((s) => s.size_label), Boolean(a.availability)], ['inquiry', country, artwork, ['Small'], true]);
      assert.deepEqual((await get('/api/config/public-pricing', network)).body, { mode: 'inquiry', country, inquiry_only: false });
    });
  }

  for (const country of ['US', 'GB']) {
    it(`${country}: the stored USD base price (the markup is not yet in it), and never a rupee amount`, async () => {
      for (const [where, r] of await catalogue('?country=IN', fromNetwork(country))) {
        assert.ok(!/"price"|price_inr|₹/.test(r.text), `${where} carries a rupee field`);
        assert.ok(!new RegExp(`\\D(${INR}|${INR_SMALL})\\D`).test(r.text), `${where} carries a rupee amount`);
      }
      const a = mine((await catalogue('', fromNetwork(country)))[0][1]);
      assert.deepEqual([a.public_pricing, a.pricing_for, Number(a.price_usd)], ['shown', country, USD]);
      assert.ok(Number(a.sizes[0].price_usd) > 0);
      assert.deepEqual((await get('/api/config/public-pricing', fromNetwork(country))).body, { mode: 'shown', country, inquiry_only: false });
    });
  }

  it('the authorised admin list still carries the rupee prices', async () => {
    const r = await call('GET', '/api/admin/artworks', undefined, true);
    const a = r.body.find((x) => x.id === artwork);
    assert.deepEqual([Number(a.price_inr), Number(a.sizes[0].price)], [INR, INR_SMALL]);
    assert.equal((await call('GET', '/api/admin/artworks')).status, 401);
  });

  it('categories, About, Contact and settings publish no typed amount; a signed-in administrator sees them as stored', async () => {
    const keep = (await q('SELECT id, description FROM categories ORDER BY id LIMIT 1'))[0];
    try {
      await q('UPDATE categories SET description = $2 WHERE id = $1', [keep.id, 'From Rs 4321 or $54']);
      for (const path of ['/api/categories', '/api/categories?publicOnly=true', `/api/categories/${keep.id}`]) {
        const r = await get(path, fromNetwork('US'));
        assert.ok(!/4321|\$54/.test(r.text), `${path}: ${r.text.slice(0, 200)}`);
        assert.ok(!/4321/.test((await get(path, { Authorization: 'Bearer not-a-token' })).text), 'a bad token is not an administrator');
      }
      assert.match((await call('GET', `/api/categories/${keep.id}`, undefined, true)).text, /From Rs 4321 or \$54/);
      // Only the owner, as the account stands now, reads typed amounts: a staff sign-in and a demoted owner do not.
      const bcrypt = require('bcryptjs');
      const signIn = async (username, role) => {
        await q('INSERT INTO users (id, username, password, role) VALUES ($1, $1, $2, $3) ON CONFLICT (id) DO UPDATE SET password = $2, role = $3', [username, await bcrypt.hash(PASSWORD, 10), role]);
        return (await call('POST', '/api/auth/login', { username, password: PASSWORD })).body.token;
      };
      const seller = await signIn('pos14seller', 'staff');
      const demoted = await signIn('pos14demoted', 'admin');
      await q("UPDATE users SET role = 'staff' WHERE id = 'pos14demoted'");
      for (const [who, held] of [['staff', seller], ['a demoted owner', demoted]]) {
        assert.ok(held, `${who} could not sign in`);
        assert.ok(!/4321|\$54/.test((await get(`/api/categories/${keep.id}`, { Authorization: `Bearer ${held}` })).text), who);
      }
      await q("DELETE FROM users WHERE id IN ('pos14seller', 'pos14demoted')");
      // A country stated in the address changes nothing.
      assert.deepEqual((await get('/api/config/public-pricing?country=US', fromNetwork('IN'))).body, (await get('/api/config/public-pricing', fromNetwork('IN'))).body);
    } finally {
      await q('UPDATE categories SET description = $2 WHERE id = $1', [keep.id, keep.description]);
    }
    for (const path of ['/api/about', '/api/contact', '/api/settings']) assert.ok(!/₹/.test((await get(path)).text), path);
  });
});

describe('requests', () => {
  const ask = (who, network, extra = {}, item = {}) => call('POST', '/api/order-requests', {
    name: `Synthetic ${who}`, email: `${TAG.toLowerCase()}-${who}@example.invalid`, ...extra,
    items: [{ artwork_id: artwork, artwork_size_id: size, quantity: 1, ...item }],
  }, false, network);
  const saved = async (r) => (await call('GET', `/api/admin/order-requests/${r.body.orderRequest.id}`, undefined, true)).body;
  const count = async () => (await q('SELECT count(*)::int AS n FROM order_requests'))[0].n;

  for (const [label, who, network, extra, item, stored, heading] of [
    ['India', 'in', fromNetwork('IN'), {}, {}, 'IN', /India inquiry/],
    ['India, with a US destination and country claimed', 'inclaim', fromNetwork('IN'), { pricing_country: 'US', country_code: 'US', destination: 'US' }, {}, 'IN', /India inquiry/],
    ['India, saying no price was shown', 'innull', fromNetwork('IN'), { country_code: 'US' }, { displayed_unit_price: null }, 'IN', /India inquiry/],
    ['no relay, claiming the United States', 'direct', CLAIM_HEADERS, { country_code: 'US', pricing_country: 'US' }, {}, 'ZZ', /Inquiry \(visitor location not confirmed\)/],
    ['a network code no country has (AB)', 'abcode', fromNetwork('AB'), { country_code: 'US' }, {}, 'ZZ', /Inquiry \(visitor location not confirmed\)/],
  ]) {
    it(`${label}: saved without a quote, returned without an amount, and labelled for staff`, async () => {
      mail.sent.length = 0;
      const r = await ask(who, network, extra, item);
      assert.equal(r.status, 201, r.text);
      assertNoAmounts(r.text, label);
      const row = await saved(r);
      assert.deepEqual([row.items[0].quoted_unit_price ?? null, row.quote_total ?? null], [null, null]);
      assert.equal(Number(row.items[0].snapshot_price_inr), INR_SMALL, 'staff still see the catalogue price on the request');
      if (await quoteColumns()) assert.deepEqual([row.quote_country_code, row.items[0].quote_country_code], [stored, stored]);
      assert.equal(mail.sent.length, 1);
      const html = mail.sent[0].html;
      assert.match(html, heading);
      assert.match(html, /: no price was quoted to the customer\. Send pricing\./);
      assert.ok(!html.includes('₹') && !html.includes(String(INR_SMALL)) && !/Quoted/.test(html), 'the notice carries no amount');
    });
  }

  it('an amount the visitor was shown cannot be sent from India or from an unknown location: nothing is saved', async () => {
    mail.sent.length = 0;
    const before = await count();
    for (const [network, shown] of [[fromNetwork('IN'), USD_SMALL], [fromNetwork('IN'), INR_SMALL], [fromNetwork('IN'), 0], [{}, USD_SMALL], [fromNetwork(null), USD_SMALL], [fromNetwork('AB'), USD_SMALL], [fromNetwork('oo'), USD_SMALL]]) {
      const r = await ask('shown', network, { country_code: 'US' }, { displayed_unit_price: shown, displayed_currency: 'USD' });
      assert.deepEqual([r.status, r.body.code, r.body.reason], [409, 'QUOTE_MISMATCH', 'PRICE_NOT_SHOWN'], r.text);
      assertNoAmounts(r.text, 'refusal');
    }
    assert.deepEqual([await count(), mail.sent.length], [before, 0]);
  });

  for (const [country, unit] of [['US', USD_SMALL], ['GB', INTERNATIONAL(USD_SMALL)], ['CA', INTERNATIONAL(USD_SMALL)],
    ...['PR', 'GU', 'VI', 'AS', 'MP', 'UM'].map((territory) => [territory, USD_SMALL])]) { // territories: the US price (D1-TERRITORY)
    it(`${country}: quoted at what was shown, whatever destination is claimed; no base price or pricing basis returned`, async () => {
      const hasSizeUsd = (await q(`SELECT 1 FROM information_schema.columns WHERE table_name = 'artwork_sizes' AND column_name = 'price_usd'`)).length === 1;
      const published = (await get(`/api/artworks/${artwork}`, fromNetwork(country))).body.sizes[0].price_usd;
      const shown = hasSizeUsd ? unit : (unit === USD_SMALL ? published : INTERNATIONAL(published));
      const r = await ask(`priced-${country}`, fromNetwork(country), { country_code: 'IN' }, { displayed_unit_price: shown, displayed_currency: 'USD' });
      assert.equal(r.status, 201, r.text);
      assert.ok(!/snapshot_price|quote_basis|USD_INTL|₹|"INR"/.test(r.text), r.text);
      if (await quoteColumns()) {
        assert.deepEqual([Number(r.body.orderRequest.items[0].quoted_unit_price), r.body.orderRequest.quote_currency, r.body.orderRequest.quote_country_code], [shown, 'USD', country]);
      }
      assert.ok(!/India inquiry|no price was quoted/.test(mail.sent.at(-1).html));
    });
  }

  it('a priced location still refuses a changed, withdrawn or newly added amount, and records nothing unseen', async () => {
    const before = await count();
    for (const item of [{ displayed_unit_price: 1, displayed_currency: 'USD' }, { displayed_unit_price: null }]) {
      const stale = await ask('stale', fromNetwork('US'), {}, item);
      assert.deepEqual([stale.status, stale.body.code, stale.body.reason], [409, 'QUOTE_MISMATCH', undefined]);
    }
    mail.sent.length = 0;
    const unseen = await ask('silent', fromNetwork('US'));
    assert.equal(unseen.status, 201, unseen.text);
    assert.deepEqual([unseen.body.orderRequest.items[0].quoted_unit_price ?? null, unseen.body.orderRequest.quote_total ?? null], [null, null]);
    assert.equal(await count(), before + 1);
    if (await quoteColumns()) {
      assert.match(mail.sent[0].html, /No price was quoted to the customer for this item\./);
      assert.equal((await saved(unseen)).quote_country_code, 'US');
    }
  });

  it('a request that claims the relay with a wrong secret is refused before anything is saved', async () => {
    const before = await count();
    const r = await ask('forged', { 'x-ck-edge-secret': 'y'.repeat(48), 'x-ck-access-country': 'US' });
    assert.deepEqual([r.status, r.body.code], [503, 'RELAY_REFUSED']);
    assert.equal(await count(), before);
  });

  it('a dollar price typed into a description is withheld from a network code no country has', async () => {
    const keep = (await q('SELECT description FROM artworks WHERE id = $1', [artwork]))[0].description;
    try {
      await q(`UPDATE artworks SET description = 'Framed: $4321' WHERE id = $1`, [artwork]);
      for (const code of ['AB', 'OO', 'IN']) {
        const r = await get(`/api/artworks/${artwork}`, fromNetwork(code));
        assert.equal(r.status, 200);
        assert.ok(!r.text.includes('4321') && r.body.description.includes('contact us for pricing'), `${code}: ${r.body.description}`);
      }
      const us = await get(`/api/artworks/${artwork}`, fromNetwork('US'));
      assert.equal(us.body.description, 'Framed: $4321');
    } finally {
      await q('UPDATE artworks SET description = $2 WHERE id = $1', [artwork, keep]);
    }
  });

  it('a price typed into a description or size label reaches no public response, and the stored text is unchanged', async () => {
    const keep = (await q('SELECT description FROM artworks WHERE id = $1', [artwork]))[0].description;
    const label = (await q('SELECT size_label FROM artwork_sizes WHERE id = $1', [size]))[0].size_label;
    try {
      await q(`UPDATE artworks SET description = 'Hand painted.\n18" - Rs 6200' WHERE id = $1`, [artwork]);
      await q(`UPDATE artwork_sizes SET size_label = $2 WHERE id = $1`, [size, `${label} ₹7777`]);
      for (const network of [fromNetwork('IN'), fromNetwork('US'), {}]) {
        for (const path of ['/api/artworks', `/api/artworks/${artwork}`]) {
          const r = await get(path, network);
          // The list also holds other suites' artworks: their random run tags and times are not typed prices.
          const words = r.text.replace(/\bG\d[A-Z]?[0-9a-f]{6}\b|\d{4}-\d{2}-\d{2}T[\d:.]+Z/g, '');
          const found = /.{0,80}(6200|7777|₹).{0,40}/.exec(words);
          assert.equal(found, null, `${path}: ${found && found[0]}`);
        }
      }
      const asked = await ask('typedprice', fromNetwork('IN'));
      assert.equal(asked.status, 201, asked.text);
      assert.ok(!asked.text.includes('7777'), asked.text);
      const noSize = await ask('typednosize', fromNetwork('IN'), {}, { artwork_size_id: undefined });
      assert.equal(noSize.status, 400, noSize.text);
      assert.ok(noSize.text.includes('SIZE_REQUIRED') && !noSize.text.includes('7777') && !noSize.text.includes('₹'), noSize.text);
      const admin = await call('GET', '/api/admin/artworks', undefined, true);
      assert.ok(admin.text.includes('Rs 6200') && admin.text.includes('₹7777'), 'staff still see and edit what was typed');
    } finally {
      await q('UPDATE artworks SET description = $2 WHERE id = $1', [artwork, keep]);
      await q('UPDATE artwork_sizes SET size_label = $2 WHERE id = $1', [size, label]);
    }
  });

});

describe('emergency setting (PUBLIC_PRICING_INQUIRY_ONLY=true)', () => {
  before(() => start({ PUBLIC_PRICING_INQUIRY_ONLY: 'true' }));

  it('no location is shown or quoted an amount, and requests are still accepted', async () => {
    assert.deepEqual((await get('/api/config/public-pricing', fromNetwork('US'))).body, { mode: 'inquiry', country: 'US', inquiry_only: true });
    for (const network of [{}, fromNetwork('US'), fromNetwork('GB'), fromNetwork('IN')]) {
      for (const [where, r] of await catalogue('', network)) assertNoAmounts(r.text, `emergency, ${where}`);
    }
    for (const [who, network, heading] of [['strictus', fromNetwork('US'), /Inquiry from United States: no price was quoted/], ['strictnone', {}, /visitor location not confirmed/]]) {
      mail.sent.length = 0;
      const r = await call('POST', '/api/order-requests', { name: `Synthetic ${who}`, email: `${TAG.toLowerCase()}-${who}@example.invalid`,
        items: [{ artwork_id: artwork, artwork_size_id: size, quantity: 1 }] }, false, network);
      assert.equal(r.status, 201, r.text);
      assertNoAmounts(r.text, 'emergency request');
      assert.match(mail.sent[0].html, heading);
      assert.ok(!mail.sent[0].html.includes('₹'));
    }
  });
});

describe('a server without the relay secret', () => {
  before(() => start({ PRICING_EDGE_SECRET: '' }));

  it('shows nobody a price, says so at start-up, and still takes requests sent directly', async () => {
    assert.match(log, /WARNING: PRICING_EDGE_SECRET is not set/);
    for (const [where, r] of await catalogue('', fromNetwork('US'))) assertNoAmounts(r.text, where);
    const r = await call('POST', '/api/order-requests', { name: 'Synthetic nosecret', email: `${TAG.toLowerCase()}-nosecret@example.invalid`,
      items: [{ artwork_id: artwork, artwork_size_id: size, quantity: 1 }] });
    assert.equal(r.status, 201, r.text);
  });
});

// The website host's function, run here exactly as deployed, between a simulated visitor and the real server.
describe('through the website relay', () => {
  const hosts = [];
  async function startHost(env) {
    const relay = require(path.join(SERVER, '..', 'edge', 'relay'));
    const routes = { '/api/store/access': relay.accessHandler(env), '/api/store/artworks': relay.artworksHandler(env), '/api/store/order-requests': relay.orderRequestsHandler(env) };
    const s = http.createServer((req, res) => routes[new URL(req.url, 'http://host').pathname](req, res));
    await new Promise((r) => s.listen(0, '127.0.0.1', r));
    hosts.push(s);
    const url = `http://127.0.0.1:${s.address().port}`;
    // `network` is what the host's own network writes; `extra` is what a browser adds.
    return async (route, { network, body, extra = {}, method } = {}) => {
      const res = await fetch(`${url}${route}`, {
        method: method || (body ? 'POST' : 'GET'),
        headers: { 'x-real-ip': '203.0.113.9', ...extra, ...(body ? { 'Content-Type': 'application/json' } : {}), ...(network ? { 'x-vercel-ip-country': network } : {}) },
        body: body ? JSON.stringify(body) : undefined,
      });
      const text = await res.text();
      return { status: res.status, text, body: JSON.parse(text), headers: res.headers };
    };
  }
  const settings = (more = {}) => ({ VERCEL: '1', API_ORIGIN: base, PRICING_EDGE_SECRET: RELAY_SECRET, ...more });
  before(() => start());
  after(() => hosts.forEach((s) => { s.closeAllConnections(); s.close(); }));

  it('the network country decides, nothing the browser adds does, and no answer may be cached', async () => {
    const host = await startHost(settings());
    const spoof = { 'x-ck-edge-secret': 'z'.repeat(48), 'x-ck-access-country': 'US', authorization: 'Bearer x', 'x-forwarded-for': '8.8.8.8' };
    for (const route of ['/api/store/artworks', `/api/store/artworks?id=${artwork}`, `/api/store/artworks?id=${artwork}&country=US`]) {
      const india = await host(route, { network: 'IN', extra: spoof });
      assert.equal(india.status, 200, india.text);
      assertNoAmounts(india.text, route);
      for (const name of ['cache-control', 'cdn-cache-control', 'vercel-cdn-cache-control']) assert.match(india.headers.get(name), /no-store/);
      const us = await host(route, { network: 'US' });
      assert.match(us.text, /"price_usd":/);
      assert.ok(!us.text.includes('₹') && !us.text.includes('price_inr'));
    }
    assert.deepEqual((await host('/api/store/access', { network: 'IN' })).body, { mode: 'inquiry', country: 'IN', inquiry_only: false });
    assert.deepEqual((await host('/api/store/access', { network: 'US', extra: spoof })).body, { mode: 'shown', country: 'US', inquiry_only: false });
    assert.deepEqual((await host('/api/store/access')).body, { mode: 'inquiry', country: null, inquiry_only: false });
  });

  it('a network code no country has is unknown through the relay: no amount, and the inquiry is saved without a quote', async () => {
    const host = await startHost(settings());
    for (const network of ['AB', 'OO', 'ab']) {
      assert.deepEqual((await host('/api/store/access', { network })).body, { mode: 'inquiry', country: null, inquiry_only: false }, network);
      const r = await host(`/api/store/artworks?id=${artwork}`, { network });
      assert.equal(r.status, 200, r.text);
      assert.equal(r.body.id, artwork);
      assertNoAmounts(r.text, `relayed ${network}`);
    }
    for (const [network, country] of [['us', 'US'], ['gb', 'GB'], ['xk', 'XK']]) {
      assert.deepEqual((await host('/api/store/access', { network })).body, { mode: 'shown', country, inquiry_only: false }, network);
    }
    mail.sent.length = 0;
    const r = await host('/api/store/order-requests', { network: 'OO', body: { name: 'Synthetic relay', email: `${TAG.toLowerCase()}-relayoo@example.invalid`,
      country_code: 'US', items: [{ artwork_id: artwork, artwork_size_id: size, quantity: 1 }] } });
    assert.equal(r.status, 201, r.text);
    assertNoAmounts(r.text, 'relayed request');
    const saved = (await call('GET', `/api/admin/order-requests/${r.body.orderRequest.id}`, undefined, true)).body;
    assert.deepEqual([saved.items[0].quoted_unit_price ?? null, saved.quote_total ?? null], [null, null]);
    if (await quoteColumns()) assert.equal(saved.quote_country_code, 'ZZ');
    assert.match(mail.sent[0].html, /Inquiry \(visitor location not confirmed\)/);
  });

  it('the same address asked from two networks in turn gets each network\'s own answer', async () => {
    const host = await startHost(settings());
    const seen = [];
    for (const network of ['US', 'IN', 'US', 'IN']) seen.push(/"price_usd"/.test((await host(`/api/store/artworks?id=${artwork}`, { network })).text));
    assert.deepEqual(seen, [true, false, true, false]);
  });

  it('a request passed on from India is saved as an India inquiry with no amount', async () => {
    const host = await startHost(settings());
    mail.sent.length = 0;
    const r = await host('/api/store/order-requests', { network: 'IN', body: { name: 'Synthetic relay', email: `${TAG.toLowerCase()}-relayin@example.invalid`,
      country_code: 'US', items: [{ artwork_id: artwork, artwork_size_id: size, quantity: 1 }] } });
    assert.equal(r.status, 201, r.text);
    assertNoAmounts(r.text, 'relayed request');
    assert.match(mail.sent[0].html, /India inquiry: no price was quoted/);
  });

  it('a host that cannot prove itself reads without amounts and passes no request on', async () => {
    for (const env of [settings({ PRICING_EDGE_SECRET: '' }), settings({ PRICING_EDGE_SECRET: 'short' })]) {
      const host = await startHost(env);
      assertNoAmounts((await host('/api/store/artworks', { network: 'US' })).text, 'unproven host');
      const r = await host('/api/store/order-requests', { network: 'US', body: { items: [] } });
      assert.deepEqual([r.status, r.body.code], [503, 'USE_DIRECT']);
    }
    // not on the website host (a country header could have been written by anyone), or no visitor address from its
    // network (every visitor would share one allowance of the request limit): nothing is priced and nothing passed on
    const elsewhere = await startHost(settings({ VERCEL: '' }));
    const nameless = await startHost(settings());
    for (const [host, extra] of [[elsewhere, {}], [nameless, { 'x-real-ip': 'unknown' }]]) {
      assertNoAmounts((await host('/api/store/artworks', { network: 'US', extra })).text, 'unvouched visitor');
      const passed = await host('/api/store/order-requests', { network: 'US', extra, body: { items: [] } });
      assert.deepEqual([passed.status, passed.body.code], [503, 'USE_DIRECT']);
    }
    // secrets that do not match: the server refuses the request before saving or counting it
    const wrong = await startHost(settings({ PRICING_EDGE_SECRET: 'w'.repeat(48) }));
    assertNoAmounts((await wrong('/api/store/artworks', { network: 'US' })).text, 'mismatched secret');
    const refused = await wrong('/api/store/order-requests', { network: 'US', body: { items: [] } });
    assert.deepEqual([refused.status, refused.body.code], [503, 'RELAY_REFUSED']);
  });

  it('only the listed calls are passed on, and a backend that cannot answer is reported without detail', async () => {
    const host = await startHost(settings());
    assert.equal((await host('/api/store/artworks', { method: 'DELETE' })).status, 405);
    assert.equal((await host('/api/store/order-requests', { method: 'GET' })).status, 405);
    for (const bad of ['..', '.', 'x'.repeat(51)]) assert.equal((await host(`/api/store/artworks?id=${bad}`, { network: 'US' })).status, 404, bad);
    assert.equal((await host('/api/store/artworks?id=..%2F..%2Fadmin%2Fartworks', { network: 'US' })).status, 404, 'no path reaches the backend from the query');
    const down = await startHost(settings({ API_ORIGIN: 'http://127.0.0.1:1' }));
    const r = await down('/api/store/artworks', { network: 'US' });
    assert.deepEqual([r.status, r.body.code], [502, 'UPSTREAM']);
    assert.ok(!/127\.0\.0\.1|ECONN/.test(r.text));
    const { proofHeaders } = require(path.join(SERVER, '..', 'edge', 'relay'));
    const visitor = { headers: { 'x-real-ip': '203.0.113.9' } };
    assert.equal(proofHeaders(visitor, settings(), 'http://example.invalid'), null, 'the secret never travels unencrypted');
    assert.ok(proofHeaders(visitor, settings(), 'https://example.invalid'));
  });

  it('a slow e-mail service does not turn a saved request into a failure', async () => {
    const host = await startHost(settings());
    const count = async () => (await q('SELECT count(*)::int AS n FROM order_requests'))[0].n;
    const before = await count();
    mail.sent.length = 0; mail.delay = 12000;
    try {
      const started = Date.now();
      const r = await host('/api/store/order-requests', { network: 'US', body: { name: 'Synthetic slowmail', email: `${TAG.toLowerCase()}-slowmail@example.invalid`,
        items: [{ artwork_id: artwork, artwork_size_id: size, quantity: 1 }] } });
      assert.equal(r.status, 201, r.text);
      assert.ok(Date.now() - started < 8000, 'answered before the relay or the host would give up');
      assert.equal(await count(), before + 1);
    } finally { mail.delay = 0; }
  });

  it('a request passed on and not answered is reported as unconfirmed, not as failed', async () => {
    const silent = http.createServer(() => {});
    await new Promise((r) => silent.listen(0, '127.0.0.1', r));
    hosts.push(silent);
    const host = await startHost(settings({ API_ORIGIN: `http://127.0.0.1:${silent.address().port}` }));
    const r = await host('/api/store/order-requests', { network: 'US', body: { items: [] } });
    assert.deepEqual([r.status, r.body.code], [502, 'UPSTREAM']);
    assert.match(r.body.error, /could not confirm that your request was received/);
  });

  it('the request limit counts each visitor behind the relay, not the relay', async () => {
    // production settings: the limit is off otherwise. sslmode=disable: the local test database has no TLS.
    const url = new URL(process.env.DATABASE_URL); url.searchParams.set('sslmode', 'disable');
    await start({ NODE_ENV: 'production', DATABASE_URL: url.toString() });
    const send = async (address, headers) => (await call('POST', '/api/order-requests', {}, false,
      headers || { ...fromNetwork('US'), 'x-ck-client-ip': address })).status;
    const first = [];
    for (let i = 0; i < 6; i += 1) first.push(await send('203.0.113.1'));
    assert.deepEqual(first, [400, 400, 400, 400, 400, 429]);
    assert.equal(await send('203.0.113.2'), 400, 'another visitor has an allowance of their own');
    // an unproven address cannot be used to get a fresh allowance
    const direct = [];
    for (let i = 0; i < 6; i += 1) direct.push(await send(null, { 'x-ck-client-ip': `198.51.100.${i}` }));
    assert.equal(direct.at(-1), 429);
  });
});
