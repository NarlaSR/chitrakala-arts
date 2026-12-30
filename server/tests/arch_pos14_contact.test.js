'use strict';
// ARCH-POS-14 (F-08, D-5): where the contact form and the artwork request notice are sent, and what the visitor is told, on
// the real server. The only recipient is INQUIRY_EMAIL and each submission makes at most one send.
// Email goes to a mock of the email service on this machine: nothing is ever delivered.
//   DATABASE_URL=postgres://.../chitrakala_scratch_<name> node --test --test-concurrency=1 server/tests/arch_pos14_contact.test.js
// SAFETY: DATABASE_URL must be a loopback chitrakala_scratch_* database (fail closed). Every address here is synthetic.
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const net = require('node:net');
const http = require('node:http');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');

require('dotenv').config({ path: path.join(__dirname, '..', '.env') });
require('./helpers/dbTargetSafety').assertScratchDatabase();
const { Pool } = require('pg');

const SERVER = path.resolve(__dirname, '..');
const NOT_SENT = 'We could not send your message. Please try again later.';
const SENT = 'Message sent successfully!';
const UNCONFIRMED = 'We could not confirm that your message was sent. If you do not hear from us, please try again later.';
const CONFIGURED = 'inbox@example.invalid';
const SAVED = 'saved-contact@example.invalid';
const SECOND = 'second-saved@example.invalid';
const BACKUP = 'backup@example.invalid';
const VISITOR = 'visitor@example.invalid';
const TEXT = 'Synthetic contact message about a commissioned piece.';

let db; let mail;
const freePort = () => new Promise((res) => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => res(p)); }); });

// The email service, mocked. Every call it receives is counted. `refuse` lists recipients it rejects; `mode` is ok,
// drop (the reply is lost after the message arrived), noid, error500 or hang (no answer at all).
async function startMail() {
  const box = { sent: [], mode: 'ok', refuse: new Set() };
  const s = http.createServer((req, res) => {
    let data = '';
    req.on('data', (d) => { data += d; });
    req.on('end', () => {
      const body = JSON.parse(data);
      box.sent.push(body);
      if (box.mode === 'drop') { req.socket.destroy(); return; }
      if (box.mode === 'hang') return;
      if (box.mode === 'error500') { res.writeHead(500, { 'Content-Type': 'application/json' }); return res.end(JSON.stringify({ name: 'application_error', statusCode: 500, message: 'synthetic failure' })); }
      const refused = box.refuse.has(body.to[0]);
      res.writeHead(refused ? 422 : 200, { 'Content-Type': 'application/json' });
      // A real refusal can quote addresses; the server must neither pass them to the visitor nor log them.
      if (refused) return res.end(JSON.stringify({ name: 'validation_error', statusCode: 422, message: `synthetic refusal for ${body.to[0]} from ${body.reply_to}` }));
      res.end(JSON.stringify(box.mode === 'noid' ? {} : { id: `mock-${box.sent.length}` }));
    });
  });
  await new Promise((r) => s.listen(0, '127.0.0.1', r));
  box.url = `http://127.0.0.1:${s.address().port}`;
  box.stop = () => { s.closeAllConnections(); s.close(); };
  box.reset = () => { box.sent.length = 0; box.mode = 'ok'; box.refuse.clear(); };
  return box;
}

/** Runs `fn` against a fresh server with this configuration. Every mail setting is set, so no .env file can add one. */
async function withServer(settings, fn) {
  const port = await freePort();
  const env = { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, TEMP: process.env.TEMP, TMP: process.env.TMP,
    DATABASE_URL: process.env.DATABASE_URL, PORT: String(port), JWT_SECRET: crypto.randomBytes(24).toString('hex'),
    DEFAULT_ADMIN_PASSWORD: crypto.randomBytes(12).toString('hex'), NODE_ENV: 'test',
    RESEND_API_KEY: 're_synthetic_mock_only', RESEND_BASE_URL: mail.url,
    INQUIRY_EMAIL: '', INQUIRY_EMAIL_FALLBACK: '', CONTACT_FORM_DRY_RUN: '',
    ...(process.env.NODE_OPTIONS ? { NODE_OPTIONS: process.env.NODE_OPTIONS } : {}), ...settings };
  const child = spawn(process.execPath, ['server.js'], { cwd: SERVER, env });
  const box = { log: '' };
  await new Promise((res, rej) => {
    const t = setTimeout(() => rej(new Error(`backend did not start: ${box.log.slice(-400)}`)), 40000);
    child.stdout.on('data', (d) => { box.log += d.toString(); if (box.log.includes('Server running')) { clearTimeout(t); res(); } });
    child.stderr.on('data', (d) => { box.log += d.toString(); });
  });
  box.post = async (url, body) => {
    const r = await fetch(`http://127.0.0.1:${port}${url}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    return { status: r.status, body: await r.json() };
  };
  box.raw = async (url, text) => {
    const r = await fetch(`http://127.0.0.1:${port}${url}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: text });
    return { status: r.status, text: await r.text() };
  };
  box.url = `http://127.0.0.1:${port}`;
  box.send = (over = {}) => box.post('/api/contact/send-message',
    { name: 'Synthetic Visitor', email: VISITOR, subject: 'Synthetic subject', message: TEXT, honeypot: '', timestamp: Date.now() - 10000, ...over });
  try { await fn(box); } finally {
    await new Promise((r) => { child.once('exit', r); child.kill(); });
  }
  return box.log;
}

const saveContact = async (emails) => {
  await db.query('DELETE FROM contact');
  if (emails === null) return;
  await db.query('INSERT INTO contact (id, emails) VALUES (1, $1)', [emails]);
};
const clean = (log) => {
  for (const secret of [VISITOR, CONFIGURED, SAVED, BACKUP, TEXT]) assert.ok(!log.includes(secret), `the server log contains ${secret}`);
};
const failed = (r, status, error = NOT_SENT) => { assert.equal(r.status, status, JSON.stringify(r.body)); assert.deepEqual(r.body, { error }); };

// A public artwork to ask about, and the requests the database holds for this visitor.
const ARTWORK = 'arch-pos14-mail-art';
const addArtwork = () => db.query("INSERT INTO artworks (id, title, category, status, show_on_website, price, price_usd) VALUES ($1, 'Synthetic artwork', 'warli-art', 'IN_STOCK', true, 5000, 100) ON CONFLICT (id) DO NOTHING", [ARTWORK]);
const savedRequests = async () => (await db.query('SELECT count(*)::int AS n FROM order_requests WHERE customer_email = $1', [VISITOR])).rows[0].n;
const removeRequests = async () => {
  await db.query('DELETE FROM order_request_items WHERE artwork_id = $1', [ARTWORK]);
  await db.query('DELETE FROM order_requests WHERE customer_email = $1', [VISITOR]);
};
/** Submits one artwork request and checks that it was accepted and saved exactly once. */
const sendRequest = async (s) => {
  const before = await savedRequests();
  const r = await s.post('/api/order-requests', { name: 'Synthetic Visitor', email: VISITOR, message: TEXT, items: [{ artwork_id: ARTWORK, quantity: 1 }] });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  assert.equal(await savedRequests(), before + 1, 'the request is saved');
};
// Values that must send nothing: missing, blank, not an address, or able to name a second recipient.
const UNUSABLE = ['', '   ', 'inbox-at-example', `${CONFIGURED}, ${BACKUP}`, `${CONFIGURED};${BACKUP}`,
  `${BACKUP}, Studio <${CONFIGURED}>`, `${BACKUP} <${CONFIGURED}>`, `${CONFIGURED}>`, 'Studio <>'];

describe('website contact form delivery', () => {
  before(async () => { db = new Pool({ connectionString: process.env.DATABASE_URL }); mail = await startMail(); await addArtwork(); await removeRequests(); });
  after(async () => {
    if (db) { await removeRequests(); await db.query('DELETE FROM artworks WHERE id = $1', [ARTWORK]); await db.query('DELETE FROM contact'); await db.end(); }
    if (mail) mail.stop();
  });

  it('sends once to INQUIRY_EMAIL with the visitor as Reply-To, even when the Contact page lists another address', async () => {
    mail.reset(); await saveContact([SAVED]);
    const log = await withServer({ INQUIRY_EMAIL: CONFIGURED }, async (s) => {
      const r = await s.send();
      assert.deepEqual([r.status, r.body], [200, { message: SENT }]);
    });
    assert.equal(mail.sent.length, 1);
    assert.deepEqual([mail.sent[0].to, mail.sent[0].from, mail.sent[0].reply_to, mail.sent[0].subject],
      [[CONFIGURED], 'Chitrakala Arts <info@chitrakala-arts.com>', VISITOR, 'New Contact Form: Synthetic subject']);
    assert.ok(mail.sent[0].html.includes(TEXT));
    clean(log);
  });

  it('a missing, blank or unusable INQUIRY_EMAIL sends nothing, whatever else lists an address', async () => {
    await saveContact([SAVED, SECOND]);
    for (const value of UNUSABLE) {
      mail.reset();
      const log = await withServer({ INQUIRY_EMAIL: value, INQUIRY_EMAIL_FALLBACK: BACKUP }, async (s) => {
        failed(await s.send(), 503);
        await sendRequest(s);
      });
      assert.equal(mail.sent.length, 0, `sent with INQUIRY_EMAIL=${JSON.stringify(value)}`);
      assert.match(log, /Contact message not sent: INQUIRY_EMAIL is (not set|not one valid email address)\./);
      assert.match(log, /admin notification not sent \(order request was still saved\): INQUIRY_EMAIL is/);
      assert.match(log, /Website inquiry email is OFF \(INQUIRY_EMAIL is/);
      assert.match(log, /INQUIRY_EMAIL_FALLBACK is no longer used/);
      clean(log);
    }
  });

  it('says at startup that the recipient is set, without showing it', async () => {
    mail.reset();
    const log = await withServer({ INQUIRY_EMAIL: CONFIGURED }, async () => {});
    assert.match(log, /Website inquiry email: INQUIRY_EMAIL is set \(address not shown\)\./);
    assert.doesNotMatch(log, /FALLBACK|email is OFF/);
    assert.equal(mail.sent.length, 0);
    clean(log);
  });

  it('without an email service key sends nothing', async () => {
    mail.reset(); await saveContact([SAVED]);
    const log = await withServer({ RESEND_API_KEY: '', INQUIRY_EMAIL: CONFIGURED }, async (s) => { failed(await s.send(), 503); });
    assert.equal(mail.sent.length, 0);
    assert.match(log, /RESEND_API_KEY is not configured/);
  });

  it('each failed contact submission makes exactly one send and is never redirected', async () => {
    await saveContact([SAVED]);
    const log = await withServer({ INQUIRY_EMAIL: CONFIGURED, INQUIRY_EMAIL_FALLBACK: BACKUP }, async (s) => {
      mail.reset(); mail.refuse.add(CONFIGURED);
      failed(await s.send(), 500);
      assert.deepEqual(mail.sent.map((m) => m.to), [[CONFIGURED]], 'refused: one send, to the configured inbox');
      // The message may have arrived in each of these, so the visitor is not told that it was not sent.
      for (const mode of ['drop', 'noid', 'error500']) {
        mail.reset(); mail.mode = mode;
        failed(await s.send(), 500, UNCONFIRMED);
        assert.deepEqual(mail.sent.map((m) => m.to), [[CONFIGURED]], `${mode}: one send`);
      }
    });
    assert.match(log, /Contact message refused by the email service: validation_error 422 synthetic refusal for \[address\] from \[address\]/);
    assert.match(log, /Contact message not confirmed by the email service: the service gave no message id/);
    clean(log);
  });

  it('each artwork request makes one send to the configured inbox and stays saved when the send fails', async () => {
    await saveContact([SAVED]); await removeRequests();
    const log = await withServer({ INQUIRY_EMAIL: CONFIGURED, INQUIRY_EMAIL_FALLBACK: BACKUP }, async (s) => {
      for (const mode of ['ok', 'refused', 'drop', 'noid', 'error500']) {
        mail.reset();
        if (mode === 'refused') mail.refuse.add(CONFIGURED); else mail.mode = mode;
        await sendRequest(s);
        assert.deepEqual(mail.sent.map((m) => [m.to, m.reply_to]), [[[CONFIGURED], VISITOR]], `${mode}: one send`);
      }
    });
    assert.equal(await savedRequests(), 5);
    assert.match(log, /admin notification accepted by the email service \(id mock-1\)/);
    assert.match(log, /admin notification refused by the email service \(order request was still saved\)/);
    assert.match(log, /admin notification not confirmed by the email service \(order request was still saved\)/);
    clean(log);
  });

  it('a mail service that never answers does not hold an artwork request, and the unconfirmed notice is still logged', async () => {
    await removeRequests(); mail.reset(); mail.mode = 'hang';
    let answeredIn;
    const log = await withServer({ INQUIRY_EMAIL: CONFIGURED }, async (s) => {
      const started = Date.now();
      await sendRequest(s);
      answeredIn = Date.now() - started;
      // the send keeps its own time limit and reports afterwards
      while (!s.log.includes('did not answer in time') && Date.now() - started < 30000) await new Promise((r) => setTimeout(r, 250));
    });
    assert.ok(answeredIn < 9000, `answered before the website relay gives up (took ${answeredIn} ms)`);
    assert.equal(mail.sent.length, 1);
    assert.match(log, /admin notification not confirmed by the email service .*did not answer in time/);
  });

  it('one delivery calls the email service once, whatever the outcome', async () => {
    const { deliverContactMessage } = require('../contactDelivery');
    const outcomes = [
      [async () => ({ data: { id: 'x' } }), 200, undefined],
      [async () => ({ error: { statusCode: 422, name: 'validation_error', message: 'no' } }), 500, NOT_SENT],
      [async () => ({ error: { name: 'application_error', message: 'Unable to fetch data.' } }), 500, UNCONFIRMED],
      [async () => ({ data: {} }), 500, UNCONFIRMED],
      [async () => { throw new Error('socket hang up'); }, 500, UNCONFIRMED],
      [() => new Promise(() => {}), 500, UNCONFIRMED],
    ];
    for (const [answer, status, error] of outcomes) {
      let calls = 0;
      const result = await deliverContactMessage({ env: { RESEND_API_KEY: 're_synthetic', INQUIRY_EMAIL: CONFIGURED, INQUIRY_EMAIL_FALLBACK: BACKUP },
        isValidEmail: () => true, send: (m) => { calls += 1; assert.deepEqual(m.to, [CONFIGURED]); return answer(); }, message: {}, log: { log: () => {}, error: () => {} }, timeoutMs: 20 });
      assert.equal(calls, 1, `${status} ${error}`);
      assert.deepEqual([result.status, result.body.error], [status, error]);
    }
  });

  it('accepts a recipient written as a display name with the address', async () => {
    mail.reset(); await saveContact(['Synthetic Studio <saved-contact@example.invalid>']);
    await withServer({ INQUIRY_EMAIL: 'Synthetic Inbox <inbox@example.invalid>' }, async (s) => { assert.equal((await s.send()).status, 200); });
    assert.deepEqual(mail.sent.map((m) => m.to), [['Synthetic Inbox <inbox@example.invalid>']]);
  });

  it('keeps every part of an unusual visitor address out of the log', async () => {
    mail.reset(); mail.refuse.add(CONFIGURED); await saveContact([SAVED]);
    const log = await withServer({ INQUIRY_EMAIL: CONFIGURED }, async (s) => {
      for (const email of ["o'quill@example.invalid", 'quill:roe@example.invalid', 'quill(x)@example.invalid']) failed(await s.send({ email }), 500);
    });
    assert.equal(mail.sent.length, 3);
    assert.doesNotMatch(log, /quill/);
    assert.match(log, /synthetic refusal for \[address\] from \[address\]/);
  });

  it('a request body that cannot be read is refused without its address or message reaching the log or the answer', async () => {
    mail.reset(); await saveContact([SAVED]);
    const log = await withServer({ INQUIRY_EMAIL: CONFIGURED }, async (s) => {
      for (const url of ['/api/contact/send-message', '/api/order-requests']) {
        const r = await s.raw(url, `{"name":"Synthetic","email":"${VISITOR}","message":"${TEXT}",}`);
        assert.equal(r.status, 400, `${url}: ${r.text}`);
        assert.ok(!r.text.includes(VISITOR) && !r.text.includes(TEXT), r.text);
      }
    });
    assert.equal(mail.sent.length, 0);
    assert.match(log, /Request body refused \(entity\.parse\.failed\)/);
    clean(log);
  });

  it('rejects invalid submissions before anything is sent', async () => {
    mail.reset(); await saveContact([SAVED]);
    await withServer({ INQUIRY_EMAIL: CONFIGURED }, async (s) => {
      for (const over of [{ honeypot: 'bot' }, { timestamp: Date.now() }, { name: 'A' }, { email: 'no-address' },
        { email: `${VISITOR},${SECOND}` }, { subject: 'Hi' }, { message: 'too short' }, { message: 'x'.repeat(5001) }]) {
        const r = await s.send(over);
        assert.equal(r.status, 400, `${JSON.stringify(over).slice(0, 60)} -> ${JSON.stringify(r.body)}`);
      }
    });
    assert.equal(mail.sent.length, 0);
  });

  it('in production the dry-run switch is ignored and the hourly limit still applies', async () => {
    mail.reset(); await saveContact([SAVED]);
    // Production mode asks for an encrypted database connection, which the local scratch server does not offer.
    const local = new URL(process.env.DATABASE_URL);
    local.searchParams.set('sslmode', 'disable');
    await withServer({ NODE_ENV: 'production', DATABASE_URL: local.toString(), CONTACT_FORM_DRY_RUN: 'true', INQUIRY_EMAIL: CONFIGURED }, async (s) => {
      for (let i = 0; i < 3; i++) assert.equal((await s.send()).status, 200);
      assert.equal((await s.send()).status, 429);
    });
    assert.equal(mail.sent.length, 3);
  });

  it('the message to the studio gives the time in US Eastern time and says what the connection country does not show', async () => {
    mail.reset(); await saveContact([SAVED]);
    await withServer({ INQUIRY_EMAIL: CONFIGURED }, async (s) => { assert.equal((await s.send()).status, 200); });
    assert.match(mail.sent[0].html, /Received \(US Eastern time\): [^<]*\bE[SD]T\b/);
    assert.match(mail.sent[0].html, /Country of the sender's connection: not confirmed \(not proof of where the sender is\)/);
  });

  it('a message passed on by the website host names the connection country; a wrong proof sends nothing', async () => {
    mail.reset(); await saveContact([SAVED]);
    const relay = require(path.join(SERVER, '..', 'edge', 'relay'));
    const secret = crypto.randomBytes(32).toString('hex');
    await withServer({ INQUIRY_EMAIL: CONFIGURED, PRICING_EDGE_SECRET: secret }, async (s) => {
      const pass = async (proof) => {
        const handler = relay.contactMessagesHandler({ VERCEL: '1', API_ORIGIN: s.url, PRICING_EDGE_SECRET: proof });
        const host = http.createServer((req, res) => handler(req, res));
        await new Promise((r) => host.listen(0, '127.0.0.1', r));
        try {
          const res = await fetch(`http://127.0.0.1:${host.address().port}/api/store/contact-messages`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'x-real-ip': '203.0.113.9', 'x-vercel-ip-country': 'IN' },
            body: JSON.stringify({ name: 'Synthetic Visitor', email: VISITOR, subject: 'Synthetic subject', message: TEXT, honeypot: '', timestamp: Date.now() - 10000 }),
          });
          return { status: res.status, body: await res.json(), cache: res.headers.get('cache-control') };
        } finally { host.closeAllConnections(); host.close(); }
      };
      const refused = await pass('w'.repeat(64));
      assert.deepEqual([refused.status, refused.body.code], [503, 'RELAY_REFUSED']);
      assert.equal(mail.sent.length, 0);
      const sent = await pass(secret);
      assert.deepEqual([sent.status, sent.body], [200, { message: SENT }]);
      assert.match(sent.cache, /no-store/);
    });
    assert.equal(mail.sent.length, 1);
    assert.match(mail.sent[0].html, /Country of the sender's connection: India \(not proof/);
  });

  it('a page of another website is refused as not allowed, not as a server error, and nothing is sent', async () => {
    mail.reset(); await saveContact([SAVED]);
    const log = await withServer({ INQUIRY_EMAIL: CONFIGURED }, async (s) => {
      const res = await fetch(`${s.url}/api/contact/send-message`, { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: 'https://elsewhere.example.invalid' }, body: '{}' });
      assert.deepEqual([res.status, await res.json()], [403, { error: 'Not allowed.' }]);
    });
    assert.equal(mail.sent.length, 0);
    assert.doesNotMatch(log, /Global error handler/);
  });

  it('the server holds no built-in personal address', () => {
    for (const file of ['server.js', 'contactDelivery.js']) {
      assert.doesNotMatch(fs.readFileSync(path.join(SERVER, file), 'utf8'), /[\w.+-]+@(gmail|yahoo|hotmail|outlook|icloud|live|aol|proton)\./i, file);
    }
  });
});
