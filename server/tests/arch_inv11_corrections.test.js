'use strict';
// ARCH-INV-11 corrections after staging acceptance (D1-D6), driven over HTTP against the REAL backend. Synthetic data only.
//   node --test --test-concurrency=1 server/tests/arch_inv11_corrections.test.js
//
// SAFETY: DATABASE_URL must be a loopback chitrakala_scratch_* database (fail closed). The suite also creates and drops one
// database named <that name>_m_inv11d3 to prove behaviour without the draft-void migration, its rollback and re-apply.

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const crypto = require('node:crypto');
const { spawn, spawnSync } = require('node:child_process');

require('dotenv').config({ path: path.join(__dirname, '..', '.env') });
const BASE_DB = require('./helpers/dbTargetSafety').assertScratchDatabase(); // fail closed unless DATABASE_URL is a loopback chitrakala_scratch_* database
const { Pool } = require('pg');
const { snapshot, compare } = require('../../.github/ci/db/schema-snapshot.cjs');

const ROOT = path.resolve(__dirname, '..', '..');
const MIGRATION = 'server/dbMigration/migrate_arch_inv11_draft_void.sql';
const ROLLBACK = 'server/dbMigration/rollback_arch_inv11_draft_void.sql';
const TAG = `I11C${crypto.randomBytes(3).toString('hex')}`;
const ADMIN_PW = crypto.randomBytes(12).toString('hex');
const JWT = crypto.randomBytes(24).toString('hex');
const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const sqlOf = (f) => fs.readFileSync(path.join(ROOT, f), 'utf8');
const freePort = () => new Promise((res, rej) => {
  const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => res(p)); }); s.on('error', rej);
});

async function startServer(databaseUrl) {
  const port = await freePort();
  const env = {
    PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, TEMP: process.env.TEMP, TMP: process.env.TMP,
    DATABASE_URL: databaseUrl, PORT: String(port), JWT_SECRET: JWT, DEFAULT_ADMIN_PASSWORD: ADMIN_PW, NODE_ENV: 'test',
    ...(process.env.NODE_OPTIONS ? { NODE_OPTIONS: process.env.NODE_OPTIONS } : {}),
  };
  const child = spawn(process.execPath, ['server.js'], { cwd: path.join(__dirname, '..'), env });
  let log = '';
  await new Promise((res, rej) => {
    const t = setTimeout(() => rej(new Error(`backend did not start: ${log.slice(-500)}`)), 40000);
    child.stdout.on('data', (d) => { log += d.toString(); if (log.includes('Server running')) { clearTimeout(t); res(); } });
    child.stderr.on('data', (d) => { log += d.toString(); });
    child.on('exit', (c) => { clearTimeout(t); rej(new Error(`backend exited ${c}: ${log.slice(-500)}`)); });
  });
  return { base: `http://127.0.0.1:${port}`, stop: () => { child.removeAllListeners('exit'); child.kill(); } };
}

// One backend with its database and a signed-in administrator.
async function open(databaseUrl) {
  const pool = new Pool({ connectionString: databaseUrl, max: 3 });
  assert.match((await pool.query('SELECT current_database() d')).rows[0].d, /^chitrakala_scratch_/);
  await pool.query('DELETE FROM users'); // scratch only: startup then creates the admin with this run's random password
  const server = await startServer(databaseUrl);
  let token = null;
  const api = async (method, url, body) => {
    const headers = {};
    if (token) headers.Authorization = `Bearer ${token}`;
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    const r = await fetch(server.base + url, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
    if ((r.headers.get('content-type') || '').includes('application/json')) return { status: r.status, body: await r.json() };
    return { status: r.status, body: null, bytes: Buffer.from(await r.arrayBuffer()) };
  };
  const ok = async (method, url, body) => {
    const r = await api(method, url, body);
    assert.ok(r.status >= 200 && r.status < 300, `${method} ${url} -> ${r.status} ${JSON.stringify(r.body)}`);
    return r.bytes || r.body;
  };
  const refused = async (status, code, method, url, body) => {
    const r = await api(method, url, body);
    assert.equal(r.status, status, `${method} ${url} -> ${r.status} ${JSON.stringify(r.body)}`);
    assert.equal(r.body.code, code, JSON.stringify(r.body));
    return r.body;
  };
  const login = await api('POST', '/api/auth/login', { username: 'admin', password: ADMIN_PW });
  assert.equal(login.status, 200, JSON.stringify(login.body));
  token = login.body.token;
  const q = async (sql, params = []) => (await pool.query(sql, params)).rows;

  const mkArtwork = async (title) => {
    await sleep(5); // artwork ids are art-<Date.now()>
    return ok('POST', '/api/artworks', { title: `${TAG} ${title}`, category: 'i11-test', description: 'Synthetic fixture artwork', status: 'IN_STOCK', price: '9999', sizes: [] });
  };
  // A shipment with one line per [title, quantity], taken forward to `stop` (DRAFT, READY_TO_SHIP or DELIVERED).
  const mkShipment = async (ref, lines, stop = 'DELIVERED') => {
    const id = (await ok('POST', '/api/admin/shipments', { reference_number: `${TAG}-${ref}`, source_location: 'Synthetic Origin', destination_location: 'Synthetic Destination' })).id;
    const items = [];
    for (const [title, quantity] of lines) {
      const art = await mkArtwork(`${ref} ${title}`);
      items.push((await ok('POST', `/api/admin/shipments/${id}/items`, { artwork_id: art.id, quantity })).shipmentItem.id);
    }
    const path = ['READY_TO_SHIP', 'SHIPPED', 'IN_TRANSIT', 'CUSTOMS', 'DELIVERED'];
    for (const status of stop === 'DRAFT' ? [] : path.slice(0, path.indexOf(stop) + 1)) {
      await ok('PATCH', `/api/admin/shipments/${id}`, { status, ...(status === 'SHIPPED' ? { carrier: 'Synthetic Carrier' } : {}) });
    }
    return { id, items };
  };
  const addItem = async (shipment, title, quantity) => {
    const art = await mkArtwork(`added ${title}`);
    const row = await ok('POST', `/api/admin/shipments/${shipment.id}/items`, { artwork_id: art.id, quantity });
    shipment.items.push(row.shipmentItem.id);
    return row.shipmentItem.id;
  };
  // Pieces per set on every line (one each unless given), then the verification of all of them.
  const prepare = async (shipment, pieces = []) => {
    for (const [i] of shipment.items.entries()) await saveLine(shipment, i, { components_per_set: pieces[i] || 1 });
    await verify(shipment);
  };
  const costing = (shipment) => ok('GET', `/api/admin/shipments/${shipment.id}/costing`);
  const saveLine = async (shipment, index, fields) => {
    const current = (await costing(shipment)).lines.find((l) => l.shipment_item_id === shipment.items[index]);
    return ok('PUT', `/api/admin/shipments/${shipment.id}/costing/lines/${shipment.items[index]}`, { ...current, ...fields });
  };
  const saveSettings = async (shipment, fields) => {
    const { costing: current } = await costing(shipment);
    return api('PUT', `/api/admin/shipments/${shipment.id}/costing/settings`, { ...current, ...fields });
  };
  const verify = async (shipment) => {
    const r = await saveSettings(shipment, { components_verified: true });
    assert.equal(r.status, 200, JSON.stringify(r.body));
  };
  const draftBody = (view, changes = {}) => ({
    lock_version: view.invoice.lock_version, invoice_number: view.invoice.invoice_number, issue_date: view.invoice.issue_date,
    currency: view.invoice.currency, header: view.invoice.header, lines: view.lines, ...changes,
  });
  const saveDraft = (view, changes) => ok('PUT', `/api/admin/invoices/${view.invoice.id}`, draftBody(view, changes));
  const view = (id) => ok('GET', `/api/admin/invoices/${id}`);
  const newDraft = (shipment) => ok('POST', `/api/admin/shipments/${shipment.id}/invoices`, { additional_reason: 'synthetic' });
  const voidIt = (v) => api('POST', `/api/admin/invoices/${v.invoice.id}/void`, { lock_version: v.invoice.lock_version, reason: 'synthetic void' });
  const issueBody = (v) => ({
    lock_version: v.invoice.lock_version, expected_total: v.totals.total, expected_currency: v.invoice.currency,
    acknowledge_warnings: v.warnings.map((w) => w.code), expected_condition: v.set_condition.key,
  });
  const issue = (v) => ok('POST', `/api/admin/invoices/${v.invoice.id}/issue`, issueBody(v));
  const pdf = (id) => ok('GET', `/api/admin/invoices/${id}/preview.pdf`);
  // A draft with every value an invoice needs; `customs` also completes the customs details and supplier authorization.
  const readyDraft = async (shipment, number, customs, extra = {}) => {
    const d = await newDraft(shipment);
    return saveDraft(d, {
      invoice_number: `${TAG}-${number}`, issue_date: '2026-01-10',
      issuer_type: customs ? 'SUPPLIER_AUTHORIZED' : 'BUYER_PREPARED', intended_use: customs ? 'CUSTOMS' : 'INTERNAL_RECORD',
      supplier_approval_reference: customs ? 'SYN-AUTH' : null,
      header: { ...d.invoice.header, packages: 1, gross_weight: '5', gross_weight_unit: 'kg', incoterms: 'DAP' },
      lines: d.lines.map((l) => ({ ...l, unit_value: '100', hs_code: '970110', country_of_origin: 'India', unresolved: false })),
      ...extra,
    });
  };
  return {
    pool, q, api, ok, refused, mkShipment, addItem, prepare, base: server.base, token: () => token,
    mkArtwork, costing, saveLine, saveSettings, verify, draftBody, saveDraft, view, newDraft, voidIt, issueBody, issue, pdf, readyDraft,
    restart: null,
    close: async () => { server.stop(); await pool.end(); },
  };
}

const codes = (list) => list.map((x) => x.code);
const plain = (pdf) => pdf.toString('latin1').replace(/\\([()])/g, '$1'); // PDF strings escape parentheses
const DRAFT_STATES = [];
for (const issuer of ['BUYER_PREPARED', 'SUPPLIER_AUTHORIZED']) {
  for (const use of ['INTERNAL_RECORD', 'CUSTOMS']) {
    for (const reference of issuer === 'SUPPLIER_AUTHORIZED' ? [null, 'SYN-AUTH'] : [null]) DRAFT_STATES.push({ issuer, use, reference });
  }
}

describe('ARCH-INV-11 corrections', () => {
  let s; let ship; let issued; let issuedPdf;
  before(async () => {
    s = await open(process.env.DATABASE_URL);
    ship = await s.mkShipment('SETS', [['Pair', 2], ['Single', 1], ['Triple', 1]]);
  });
  after(async () => { if (s) await s.close(); });

  it('D4: blank piece counts are "not verified", never complete', async () => {
    const view = await s.costing(ship);
    assert.equal(view.summary.statuses.sets, 'NOT_VERIFIED');
    assert.deepEqual([view.summary.set_condition.complete, view.summary.set_condition.not_verified, view.summary.set_condition.sets], [0, 4, 4]);
    let draft = await s.readyDraft(ship, 'BLANK-C', true);
    assert.ok(codes(draft.blockers).includes('SETS_NOT_VERIFIED') && codes(draft.blockers).includes('PIECES_NOT_STATED'), JSON.stringify(draft.blockers));
    assert.match(draft.blockers.find((b) => b.code === 'SETS_NOT_VERIFIED').message, /not recorded on shipment line 1 \(.*Pair\); shipment line 2/);
    await s.refused(409, 'NOT_READY_TO_ISSUE', 'POST', `/api/admin/invoices/${draft.invoice.id}/issue`, s.issueBody(draft));
    assert.equal((await s.voidIt(draft)).status, 200);

    // an internal record may go ahead, but only with the warnings confirmed against the records shown
    draft = await s.readyDraft(ship, 'BLANK-I', false);
    assert.deepEqual(draft.blockers, []);
    assert.ok(codes(draft.warnings).includes('SETS_NOT_VERIFIED') && codes(draft.warnings).includes('PIECES_NOT_STATED'));
    const url = `/api/admin/invoices/${draft.invoice.id}/issue`;
    await s.refused(409, 'WARNINGS_NOT_ACKNOWLEDGED', 'POST', url, { ...s.issueBody(draft), acknowledge_warnings: [] });
    await s.refused(409, 'PREVIEW_OUT_OF_DATE', 'POST', url, { ...s.issueBody(draft), expected_condition: undefined });
    await s.refused(409, 'PREVIEW_OUT_OF_DATE', 'POST', url, { ...s.issueBody(draft), expected_condition: 'something else' });
    issued = await s.issue(draft);
    issuedPdf = await s.pdf(issued.invoice.id);
    const text = issuedPdf.toString('latin1');
    assert.ok(text.includes('Artworks / sets: 4 \\(completeness not verified\\)'), 'unverified sets are said to be unverified');
    assert.ok(!text.includes('Complete artworks'));
    const entry = (await s.q("SELECT actor, details FROM shipment_invoicing_audit WHERE invoice_id=$1 AND action='ISSUED'", [issued.invoice.id]))[0];
    assert.equal(entry.actor, 'admin');
    assert.ok(entry.details.acknowledged.some((a) => a.code === 'SETS_NOT_VERIFIED' && /Sets not verified/.test(a.message)));
    assert.deepEqual([entry.details.set_condition.not_verified, entry.details.set_condition.complete], [4, 0]);
  });

  it('D4: counts must be verified, a stale confirmation is refused, and any relevant change lapses it', async () => {
    for (const [i, pieces] of [2, 1, 3].entries()) await s.saveLine(ship, i, { components_per_set: pieces });
    let draft = await s.readyDraft(ship, 'UNVERIFIED', true);
    assert.deepEqual(codes(draft.blockers), ['SETS_NOT_VERIFIED']);
    assert.match(draft.blockers[0].message, /not been confirmed against the packing list/);

    const stale = (await s.costing(ship)).costing.components_basis;
    await s.saveLine(ship, 1, { components_per_set: 2 });
    const refused = await s.saveSettings(ship, { components_verified: true, components_basis: stale });
    assert.deepEqual([refused.status, refused.body.code], [409, 'PREVIEW_OUT_OF_DATE']);
    await s.saveLine(ship, 1, { components_per_set: 1 });
    await s.verify(ship);
    let costs = await s.costing(ship);
    assert.equal(costs.summary.statuses.sets, 'COMPLETE');
    assert.deepEqual([costs.summary.set_condition.complete, costs.summary.set_condition.not_verified], [4, 0]);
    draft = await s.view(draft.invoice.id);
    assert.deepEqual(codes(draft.blockers), []);
    assert.deepEqual(codes(draft.warnings), []);
    assert.ok((await s.pdf(draft.invoice.id)).toString('latin1').includes('Complete artworks / sets: 4'));

    // an invoice line that disagrees with the shipment record
    draft = await s.saveDraft(draft, { lines: draft.lines.map((l, i) => (i === 0 ? { ...l, components_per_set: 5 } : l)) });
    assert.deepEqual(codes(draft.blockers), ['INVOICE_PIECES_DIFFER']);
    draft = await s.saveDraft(draft, { lines: draft.lines.map((l, i) => (i === 0 ? { ...l, components_per_set: 2, quantity: 1 } : l)) });
    assert.deepEqual(codes(draft.blockers), ['QUANTITY_DIFFERS_FROM_SHIPMENT']);
    assert.match(draft.blockers[0].message, /shipment line 1/);
    draft = await s.saveDraft(draft, { lines: draft.lines.map((l, i) => (i === 0 ? { ...l, quantity: 2 } : l)) });

    // an unexplained difference with the declared quantity blocks customs use; an explained one is acknowledged
    assert.equal((await s.saveSettings(ship, { declared_merchandise_quantity: 6 })).status, 200);
    assert.deepEqual(codes((await s.view(draft.invoice.id)).blockers), ['DECLARED_QUANTITY_DIFFERS']);
    assert.equal((await s.saveSettings(ship, { quantity_exception_note: 'synthetic explanation' })).status, 200);
    const explained = await s.view(draft.invoice.id);
    assert.deepEqual([codes(explained.blockers), codes(explained.warnings)], [[], ['DECLARED_QUANTITY_DIFFERS']]);
    assert.equal((await s.saveSettings(ship, { declared_merchandise_quantity: null, quantity_exception_note: null })).status, 200);

    // changing a count after verification lapses it
    await s.saveLine(ship, 2, { components_per_set: 4 });
    costs = await s.costing(ship);
    assert.deepEqual([costs.costing.components_verified, costs.summary.statuses.sets], [false, 'NOT_VERIFIED']);
    assert.ok(codes((await s.view(draft.invoice.id)).blockers).includes('SETS_NOT_VERIFIED'));
    await s.saveLine(ship, 2, { components_per_set: 3 });
    assert.equal((await s.voidIt(await s.view(draft.invoice.id))).status, 200);
  });

  it('D2: incomplete sets lapse verification; documented ones stay on the invoice with their condition', async () => {
    await s.saveLine(ship, 0, { incomplete_sets: 1, missing_components: 1, condition_note: 'synthetic: one panel cracked' });
    let costs = await s.costing(ship);
    assert.equal(costs.costing.components_verified, false, 'recording damage requires checking again');
    assert.equal(costs.summary.statuses.sets, 'INCOMPLETE');
    await s.verify(ship);
    costs = await s.costing(ship);
    assert.deepEqual([costs.summary.set_condition.complete, costs.summary.set_condition.incomplete_or_damaged, costs.summary.set_condition.not_verified, costs.summary.set_condition.pieces_missing_or_damaged], [3, 1, 0, 1]);

    // B4: the packing record counts missing and damaged pieces together, so a customs invoice cannot state what was shipped
    const customs = await s.readyDraft(ship, 'DAMAGED-C', true);
    assert.deepEqual(codes(customs.blockers), ['SET_CONDITION_NOT_SEPARABLE']);
    assert.match(customs.blockers[0].message, /counts missing and damaged pieces together.*shipment line 1 .*1 of 2 set\(s\)/);
    await s.refused(409, 'NOT_READY_TO_ISSUE', 'POST', `/api/admin/invoices/${customs.invoice.id}/issue`, s.issueBody(customs));
    assert.equal((await s.voidIt(customs)).status, 200);

    // an internal record keeps the goods on the invoice with the condition stated, a warning and an acknowledgement
    const draft = await s.readyDraft(ship, 'DAMAGED-I', false);
    assert.deepEqual(codes(draft.blockers), []);
    assert.deepEqual(codes(draft.warnings), ['SETS_INCOMPLETE']);
    assert.match(draft.warnings[0].message, /3 of 4 verified complete.*shipment line 1 .*1 of 2 set\(s\).*does not show which of those pieces were shipped damaged/);
    assert.equal(draft.totals.sets, 4, 'damaged goods are not removed from the invoice');
    const done = await s.issue(draft);
    const text = (await s.pdf(done.invoice.id)).toString('latin1');
    for (const part of ['Artworks / sets: 4, of which incomplete or damaged: 1', 'Pieces on the packing list: 8, of which recorded as missing or damaged: 1', 'Missing and damaged pieces are counted together: the record does not show which were shipped.', 'Condition of goods', 'synthetic: one panel cracked']) {
      assert.ok(text.includes(part), part);
    }
    assert.ok(!text.includes('Complete artworks') && !text.includes('Physical pieces'));
    const audit = (await s.q("SELECT details FROM shipment_invoicing_audit WHERE invoice_id=$1 AND action='ISSUED'", [done.invoice.id]))[0].details;
    assert.ok(audit.acknowledged.some((a) => a.code === 'SETS_INCOMPLETE'), 'the acknowledgement is recorded');
    assert.equal((await s.voidIt(await s.view(done.invoice.id))).status, 200);
    await s.saveLine(ship, 0, { incomplete_sets: 0, missing_components: 0, condition_note: null });
    await s.verify(ship);
  });

  it('D2: records that are inconsistent block customs use and warn on an internal record', async () => {
    await s.saveLine(ship, 0, { incomplete_sets: 1, missing_components: 0, condition_note: 'synthetic: not yet counted' });
    await s.verify(ship);
    const customs = await s.readyDraft(ship, 'VAGUE-C', true);
    assert.deepEqual(codes(customs.blockers).sort(), ['SET_CONDITION_NOT_SEPARABLE', 'SET_RECORD_INCONSISTENT']);
    assert.match(customs.blockers.find((b) => b.code === 'SET_RECORD_INCONSISTENT').message, /shipment line 1/);
    const internal = await s.readyDraft(ship, 'VAGUE-I', false);
    assert.deepEqual(internal.blockers, []);
    assert.deepEqual(codes(internal.warnings).sort(), ['SETS_INCOMPLETE', 'SET_RECORD_INCONSISTENT']);

    // the records change between review and issue: the acknowledgement no longer applies
    const url = `/api/admin/invoices/${internal.invoice.id}/issue`;
    await s.saveLine(ship, 0, { incomplete_sets: 2, missing_components: 2 });
    await s.refused(409, 'PREVIEW_OUT_OF_DATE', 'POST', url, { ...s.issueBody(internal), acknowledge_warnings: ['SETS_INCOMPLETE', 'SET_RECORD_INCONSISTENT', 'SETS_NOT_VERIFIED'] });
    await s.saveLine(ship, 0, { incomplete_sets: 0, missing_components: 0, condition_note: null });
    for (const d of [customs, internal]) assert.equal((await s.voidIt(await s.view(d.invoice.id))).status, 200);
  });

  it('B5: damage after arrival requires an explicit verification; damage in storage is ignored', async () => {
    await s.verify(ship);
    const units = async (index) => (await s.q('SELECT p.id FROM physical_inventory p JOIN shipment_items si ON si.artwork_id = p.artwork_id AND si.shipment_id = p.shipment_id WHERE si.id = $1 ORDER BY p.id', [ship.items[index]])).map((r) => r.id);
    const mark = (id, status, notes) => s.ok('PATCH', `/api/admin/physical-inventory/${id}/status`, { status, condition_notes: notes });
    const before = await s.costing(ship);
    assert.equal(before.summary.statuses.sets, 'COMPLETE');

    // damage recorded after arrival and before the unit was ever made available: the condition when shipped is not established
    const [unit] = await units(1);
    await mark(unit, 'DAMAGED', 'synthetic damage');
    let costs = await s.costing(ship);
    assert.equal(costs.costing.components_verified, false, 'the earlier verification lapses');
    assert.deepEqual([costs.summary.statuses.sets, costs.summary.set_condition.damaged_at_receipt, costs.summary.set_condition.incomplete_or_damaged], ['NOT_VERIFIED', 1, 0], 'not inferred as damaged in transit');
    assert.ok(costs.summary.warnings.some((w) => w.code === 'RECEIPT_DAMAGE_UNVERIFIED'));
    const customs = await s.readyDraft(ship, 'UNIT-C', true);
    assert.deepEqual(codes(customs.blockers), ['SETS_NOT_VERIFIED']);
    assert.match(customs.blockers[0].message, /damage after arrival on shipment line 2 \(.*Single\).*condition when shipped.*confirm it again/);
    let text = plain(await s.pdf(customs.invoice.id));
    assert.ok(!text.includes('Complete artworks') && text.includes('(completeness not verified)'), 'not called complete');
    assert.ok(text.includes('has not been verified'), 'the unverified condition is stated');

    // the administrator checks the packing record and confirms it: nothing is inferred, the invoice states the verified record
    await s.verify(ship);
    const verified = await s.view(customs.invoice.id);
    assert.deepEqual([codes(verified.blockers), codes(verified.warnings), codes(verified.notices)], [[], [], ['RECEIPT_DAMAGE_RECORDED']]);
    text = plain(await s.pdf(customs.invoice.id));
    assert.ok(text.includes('Complete artworks / sets: 4') && !text.includes('has not been verified'));

    // damage recorded in storage, after the unit was made available, says nothing about the shipment
    const [stored] = await units(2);
    await mark(stored, 'INSPECTED', 'synthetic inspection');
    await mark(stored, 'AVAILABLE');
    await mark(stored, 'DAMAGED', 'synthetic storage damage');
    costs = await s.costing(ship);
    assert.equal(costs.costing.components_verified, true, 'the verification is not affected');
    assert.deepEqual([costs.summary.statuses.sets, costs.summary.set_condition.damaged_at_receipt, costs.summary.set_condition.damaged_in_inventory, costs.summary.set_condition.incomplete_or_damaged], ['COMPLETE', 1, 2, 0]);
    const unchanged = await s.view(customs.invoice.id);
    assert.deepEqual([codes(unchanged.blockers), codes(unchanged.warnings)], [[], []]);
    assert.equal(unchanged.set_condition.key, verified.set_condition.key, 'the acknowledged facts are the same');
    // inventory movements and statuses are exactly as recorded
    assert.deepEqual((await s.q('SELECT status FROM physical_inventory WHERE id = ANY($1) ORDER BY id', [[unit, stored]])).map((r) => r.status), ['DAMAGED', 'DAMAGED']);
    assert.equal((await s.voidIt(unchanged)).status, 200);
    assert.deepEqual(await s.pdf(issued.invoice.id), issuedPdf, 'the earlier issued PDF is byte-for-byte unchanged');
  });

  it('D1: a Hindi invoice is stored in the database, issued and served unchanged', async () => {
    let draft = await s.readyDraft(ship, 'HINDI', false);
    draft = await s.saveDraft(draft, {
      header: { ...draft.invoice.header, seller: { ...draft.invoice.header.seller, name: 'चित्रकला संस्कृति' }, notes: 'कीमत ₹500 है।' },
      lines: draft.lines.map((l, i) => (i === 0 ? { ...l, description: 'डॉट मंडला का जोड़ा' } : l)),
    });
    assert.deepEqual([draft.invoice.header.notes, draft.lines[0].description], ['कीमत ₹500 है।', 'डॉट मंडला का जोड़ा'], 'stored exactly');
    assert.ok(!codes(draft.blockers).includes('UNPRINTABLE_CHARACTERS'));
    const done = await s.issue(draft);
    const file = await s.pdf(done.invoice.id);
    const printed = [...file.toString('latin1').matchAll(/\/ActualText <FEFF([0-9A-F]*)>/g)].map((m) => Buffer.from(m[1], 'hex').swap16().toString('utf16le')).join(' ');
    for (const part of ['चित्रकला', 'कीमत', '₹500', 'मंडला']) assert.ok(printed.includes(part), part);
    assert.equal(done.documents[0].sha256, sha(file));
    assert.deepEqual(await s.pdf(done.invoice.id), file);
    assert.equal((await s.voidIt(await s.view(done.invoice.id))).status, 200);
    assert.deepEqual(await s.pdf(done.invoice.id), file, 'voiding does not touch the stored file');
    assert.deepEqual(await s.pdf(issued.invoice.id), issuedPdf, 'earlier issued files are unchanged');
  });

  it('D3: every kind of draft can be voided; a voided draft keeps no number, document or issue mark', async () => {
    for (const [i, state] of DRAFT_STATES.entries()) {
      let draft = await s.newDraft(ship);
      draft = await s.saveDraft(draft, { invoice_number: `${TAG}-V${i}`, issuer_type: state.issuer, intended_use: state.use, supplier_approval_reference: state.reference });
      const r = await s.voidIt(draft);
      assert.equal(r.status, 200, `${JSON.stringify(state)} -> ${JSON.stringify(r.body)}`);
      assert.deepEqual([r.body.invoice.status, r.body.invoice.issued_at, r.body.invoice.issuer_type, r.body.invoice.intended_use], ['VOID', null, state.issuer, state.use], 'the draft is recorded as it was');
      assert.equal(r.body.documents.length, 0);
    }
    assert.equal((await s.q("SELECT count(*)::int n FROM shipment_invoice_numbers WHERE number_key ~ $1", [`${TAG.toLowerCase()}-v[0-9]+$`]))[0].n, 0);
    assert.equal((await s.q("SELECT count(*)::int n FROM shipment_invoicing_audit a JOIN shipment_invoices i ON i.id = a.invoice_id WHERE a.action = 'VOIDED' AND i.invoice_number ~ $1", [`${TAG}-V[0-9]+$`]))[0].n, DRAFT_STATES.length);
  });

  it('D3: unfinished revisions can be voided; issued versions stay protected and their numbers reserved', async () => {
    let original = await s.issue(await s.readyDraft(ship, 'REV', true));
    const file = await s.pdf(original.invoice.id);
    const revise = (type) => s.ok('POST', `/api/admin/invoices/${original.invoice.id}/revise`, { lock_version: original.invoice.lock_version, revision_type: type, reason: 'synthetic' });
    for (const type of ['INTERNAL_CORRECTION', 'SUPPLIER_AMENDMENT']) {
      const rev = await revise(type); // customs use + buyer-prepared, then supplier-authorized without a reference
      const r = await s.voidIt(rev);
      assert.equal(r.status, 200, `${type}: ${JSON.stringify(r.body)}`);
    }
    // the database still refuses to issue, or to void-after-issue, anything the rules forbid
    const bad = await revise('INTERNAL_CORRECTION');
    await assert.rejects(s.q("UPDATE shipment_invoices SET status='ISSUED', issued_at=now() WHERE id=$1", [bad.invoice.id]), /ck_si_customs_needs_supplier/);
    await assert.rejects(s.q("UPDATE shipment_invoices SET status='VOID', issued_at=now() WHERE id=$1", [bad.invoice.id]), /ck_si_customs_needs_supplier/);
    await assert.rejects(s.q("UPDATE shipment_invoices SET status='SUPERSEDED' WHERE id=$1", [bad.invoice.id]), /ck_si_customs_needs_supplier/);
    assert.equal((await s.voidIt(bad)).status, 200);

    original = await s.view(original.invoice.id);
    assert.equal((await s.voidIt(original)).status, 200);
    assert.deepEqual(await s.pdf(original.invoice.id), file);
    const reuse = await s.readyDraft(ship, 'REV', false);
    assert.ok(codes(reuse.blockers).includes('NUMBER_IN_USE'));
    assert.equal((await s.voidIt(reuse)).status, 200);
    assert.deepEqual((await s.view(original.invoice.id)).versions.map((v) => v.status), ['VOID', 'VOID', 'VOID', 'VOID']);
    await assert.rejects(s.q("UPDATE shipment_invoices SET void_reason='rewritten' WHERE id=$1", [original.invoice.id]), /cannot be changed/);
  });

  it('D5: a withdrawn allocation is reported with its recorded reason, administrator, time and version', async () => {
    const expense = await s.ok('POST', `/api/admin/shipments/${ship.id}/expenses`, { category: 'FREIGHT', amount: '90', currency: 'INR', treatment: 'SEPARATE' });
    const preview = await s.ok('POST', `/api/admin/expenses/${expense.id}/allocation/preview`, { method: 'UNITS' });
    await s.ok('POST', `/api/admin/expenses/${expense.id}/allocation`, { method: 'UNITS', expense_version: expense.version, expected_run_no: null, expected: Object.fromEntries(preview.lines.map((l) => [l.shipment_item_id, l.amount])) });
    let mine = (await s.costing(ship)).expenses.find((e) => e.id === expense.id);
    assert.deepEqual([mine.allocation_versions, mine.last_withdrawal], [1, null]);
    await s.ok('PUT', `/api/admin/expenses/${expense.id}`, { ...mine, amount: '120', allocation_correction_reason: 'synthetic: receipt shows 120' });
    mine = (await s.costing(ship)).expenses.find((e) => e.id === expense.id);
    assert.equal(mine.allocation, null);
    const w = mine.last_withdrawal;
    assert.deepEqual([w.run_no, w.method, w.allocated_amount, w.currency, w.reason, w.by], [1, 'UNITS', '90.00', 'INR', 'synthetic: receipt shows 120', 'admin']);
    assert.ok(!Number.isNaN(Date.parse(w.at)));
    const [run] = await s.ok('GET', `/api/admin/expenses/${expense.id}/allocation/history`);
    assert.deepEqual([run.withdrawn_reason, run.withdrawn_by, run.lines.length], ['synthetic: receipt shows 120', 'admin', 3]);
  });
});

const DASH = '\x97'; // the em dash in the PDF's Windows-1252 text, read back as latin1
const label = (text) => text.replace(/ — /g, ` ${DASH} `);
const INTERNAL = label('INTERNAL RECORD — NOT FOR CUSTOMS USE');
const PARTIAL = label('PARTIAL RECORD — DOES NOT COVER THE COMPLETE SHIPMENT');
const occurrences = (text, part) => text.split(part).length - 1;

describe('ARCH-INV-11 B1-B6: customs invoice against the shipment manifest', () => {
  let s;
  before(async () => { s = await open(process.env.DATABASE_URL); });
  after(async () => { if (s) await s.close(); });

  const customsUrl = (v) => `/api/admin/invoices/${v.invoice.id}/issue`;
  const lineRemoval = async (ship, index) => {
    await s.ok('DELETE', `/api/admin/shipments/${ship.id}/items/${ship.items[index]}`);
    ship.items.splice(index, 1);
  };

  it('B1: a customs invoice must list exactly the verified shipment manifest, checked by the server at issue', async () => {
    const ship = await s.mkShipment('B1', [['Alpha', 1], ['Beta', 2]], 'DRAFT');
    await s.prepare(ship, [1, 2]);
    let draft = await s.readyDraft(ship, 'B1-C', true);
    assert.deepEqual(codes(draft.blockers), []);
    assert.equal(draft.totals.total, '300.00');

    // the reviewer's scenario: an item is removed from the Draft shipment after its invoice line was saved
    await lineRemoval(ship, 1);
    await s.saveLine(ship, 0, { components_per_set: 1 });
    await s.verify(ship);
    draft = await s.view(draft.invoice.id);
    assert.equal(draft.totals.total, '300.00', 'the stale line is still counted: the total is that of two items on a shipment of one');
    const blocker = draft.blockers.find((b) => b.code === 'QUANTITY_DIFFERS_FROM_SHIPMENT');
    assert.ok(blocker, JSON.stringify(draft.blockers));
    assert.match(blocker.message, /invoice line 2 is not on the shipment/);
    assert.match(blocker.message, /must list exactly the shipment's verified items and quantities/);
    const body = s.issueBody(draft);
    const refused = await s.refused(409, 'NOT_READY_TO_ISSUE', 'POST', customsUrl(draft), body);
    assert.ok(codes(refused.blockers).includes('QUANTITY_DIFFERS_FROM_SHIPMENT'));
    assert.equal((await s.q("SELECT count(*)::int n FROM shipment_invoices WHERE id=$1 AND status='ISSUED'", [draft.invoice.id]))[0].n, 0, 'nothing was issued');

    // an item the invoice lacks, and another quantity, are refused as well
    const gamma = await s.addItem(ship, 'Gamma', 3);
    await s.prepare(ship, [1, 1]);
    draft = await s.saveDraft(draft, { lines: draft.lines.filter((l) => l.line_no === 1) });
    let b1 = draft.blockers.find((b) => b.code === 'QUANTITY_DIFFERS_FROM_SHIPMENT');
    assert.match(b1.message, /shipment line 2 \(.*Gamma\)/);
    assert.equal(draft.lines.length, 1);
    const wrong = draft.lines.concat([{ ...draft.lines[0], line_no: 2, shipment_item_id: gamma, quantity: 2, total_components: 2, description: 'Gamma' }]);
    draft = await s.saveDraft(draft, { lines: wrong });
    assert.match(draft.blockers.find((b) => b.code === 'QUANTITY_DIFFERS_FROM_SHIPMENT').message, /shipment line 2 \(.*Gamma\)/, 'a quantity mismatch is named');
    draft = await s.saveDraft(draft, { lines: wrong.map((l) => (l.shipment_item_id === gamma ? { ...l, quantity: 3, total_components: 3 } : l)) });
    assert.deepEqual(codes(draft.blockers), [], JSON.stringify(draft.blockers));
    const done = await s.issue(draft);
    assert.equal(done.invoice.status, 'ISSUED');
  });

  it('B1: the same rule is a warning for an internal record, which then carries the partial label', async () => {
    const ship = await s.mkShipment('B1I', [['Alpha', 1], ['Beta', 2]], 'DELIVERED');
    await s.prepare(ship, [1, 2]);
    const draft = await s.readyDraft(ship, 'B1I', false);
    const part = await s.saveDraft(draft, { lines: draft.lines.slice(0, 1) });
    assert.deepEqual(codes(part.blockers), []);
    assert.deepEqual(codes(part.warnings), ['QUANTITY_DIFFERS_FROM_SHIPMENT']);
  });

  it('B2: one customs lifecycle per shipment; revisions allowed; extra internal records and attached documents allowed', async () => {
    const ship = await s.mkShipment('B2', [['Alpha', 1], ['Beta', 1]]);
    await s.prepare(ship);
    const first = await s.issue(await s.readyDraft(ship, 'B2-C1', true));
    assert.equal(first.invoice.intended_use, 'CUSTOMS');

    // a second customs invoice cannot get in through an "additional invoice" reason
    const second = await s.readyDraft(ship, 'B2-C2', true);
    assert.deepEqual(codes(second.blockers), ['CUSTOMS_INVOICE_ALREADY_EXISTS']);
    assert.match(second.blockers[0].message, /customs invoice \(number .*B2-C1, issued\).*correct that one with a revision/);
    const refused = await s.refused(409, 'NOT_READY_TO_ISSUE', 'POST', customsUrl(second), s.issueBody(second));
    assert.deepEqual(codes(refused.blockers), ['CUSTOMS_INVOICE_ALREADY_EXISTS']);

    // as an internal record the same draft may be issued, and an external supplier document may be attached
    const internal = await s.issue(await s.saveDraft(second, { issuer_type: 'BUYER_PREPARED', intended_use: 'INTERNAL_RECORD', supplier_approval_reference: null }));
    assert.equal(internal.invoice.status, 'ISSUED');
    const form = new FormData();
    for (const [k, v] of Object.entries({ invoice_number: `${TAG}-B2-EXT`, issue_date: '2029-11-03', currency: 'INR', total_amount: '10', additional_reason: 'supplier paper invoice (synthetic)', issuer_type: 'SUPPLIER_AUTHORIZED' })) form.append(k, v);
    form.append('file', new Blob(['%PDF-1.4 synthetic external'], { type: 'application/pdf' }), 'supplier.pdf');
    const attached = await fetch(`${s.base}/api/admin/shipments/${ship.id}/invoices/external`, { method: 'POST', headers: { Authorization: `Bearer ${s.token()}` }, body: form });
    assert.equal(attached.status, 201, await attached.text());

    // a revision inside the lifecycle is allowed and keeps the number
    const revision = await s.ok('POST', `/api/admin/invoices/${first.invoice.id}/revise`, { lock_version: first.invoice.lock_version, revision_type: 'SUPPLIER_AMENDMENT', reason: 'synthetic', supplier_approval_reference: 'SYN-AMEND' });
    const rev = await s.issue(await s.saveDraft(revision, { issue_date: '2026-01-11' }));
    assert.deepEqual([rev.invoice.revision, rev.invoice.invoice_number, rev.invoice.intended_use], [1, first.invoice.invoice_number, 'CUSTOMS']);
    assert.deepEqual(rev.versions.map((v) => v.status), ['SUPERSEDED', 'ISSUED']);

    // voiding the customs invoice does not free the lifecycle: the history stays and the number is never reused
    assert.equal((await s.voidIt(await s.view(rev.invoice.id))).status, 200);
    const again = await s.readyDraft(ship, 'B2-C3', true);
    assert.deepEqual(codes(again.blockers), ['CUSTOMS_INVOICE_ALREADY_EXISTS']);
    assert.match(again.blockers[0].message, /correct that one with a revision/);
    assert.equal((await s.voidIt(again)).status, 200);
    const reuse = await s.readyDraft(ship, 'B2-C1', false);
    assert.ok(codes(reuse.blockers).includes('NUMBER_IN_USE'));
    assert.equal((await s.voidIt(reuse)).status, 200);

    // the voided series is corrected by revision, even after an unfinished revision was voided
    const latest = await s.view(rev.invoice.id);
    const abandoned = await s.ok('POST', `/api/admin/invoices/${latest.invoice.id}/revise`, { lock_version: latest.invoice.lock_version, revision_type: 'SUPPLIER_AMENDMENT', reason: 'synthetic', supplier_approval_reference: 'SYN-AMEND-2' });
    assert.equal((await s.voidIt(abandoned)).status, 200);
    const restart = await s.view(latest.invoice.id);
    const again2 = await s.ok('POST', `/api/admin/invoices/${restart.invoice.id}/revise`, { lock_version: restart.invoice.lock_version, revision_type: 'SUPPLIER_AMENDMENT', reason: 'synthetic again', supplier_approval_reference: 'SYN-AMEND-3' });
    assert.equal(again2.invoice.revision, 3);
    assert.equal((await s.issue(await s.saveDraft(again2, { issue_date: '2026-01-12' }))).invoice.status, 'ISSUED');
    assert.equal((await s.q("SELECT count(*)::int n FROM shipment_invoices WHERE shipment_id=$1 AND status='ISSUED' AND intended_use='CUSTOMS'", [ship.id]))[0].n, 1);
  });

  it('B2: concurrent issue of two customs drafts issues exactly one', async () => {
    const ship = await s.mkShipment('B2C', [['Alpha', 1]]);
    await s.prepare(ship);
    const one = await s.readyDraft(ship, 'B2C-1', true);
    const two = await s.readyDraft(ship, 'B2C-2', true);
    const results = await Promise.all([one, two].map((d) => s.api('POST', customsUrl(d), s.issueBody(d))));
    assert.deepEqual(results.map((r) => r.status).sort(), [200, 409], JSON.stringify(results.map((r) => r.body)));
    const loser = results.find((r) => r.status === 409);
    assert.ok(codes(loser.body.blockers).includes('CUSTOMS_INVOICE_ALREADY_EXISTS'));
    assert.equal((await s.q("SELECT count(*)::int n FROM shipment_invoices WHERE shipment_id=$1 AND status='ISSUED' AND intended_use='CUSTOMS'", [ship.id]))[0].n, 1);
  });

  it('B3: every internal document says so on the page; a partial one also says how much it covers', async () => {
    const ship = await s.mkShipment('B3', [['Alpha', 2], ['Beta', 1], ['Gamma', 1]]);
    await s.prepare(ship, [1, 1, 1]);
    const full = await s.readyDraft(ship, 'B3-FULL', false);
    let text = (await s.pdf(full.invoice.id)).toString('latin1');
    assert.ok(occurrences(text, INTERNAL) >= 2, 'in the body and in the footer');
    assert.ok(!text.includes('PARTIAL RECORD'), 'a full-coverage internal record is not called partial');

    // one of three lines, and half of another: covered and total quantities and line counts
    const partial = await s.saveDraft(full, { lines: [{ ...full.lines[0], quantity: 1, total_components: 1 }, full.lines[1]] });
    const url = `/api/admin/invoices/${partial.invoice.id}/issue`;
    const issuedPartial = await s.ok('POST', url, s.issueBody(partial));
    assert.equal(issuedPartial.invoice.id, full.invoice.id);
    const pdf = await s.pdf(issuedPartial.invoice.id);
    text = plain(pdf);
    assert.ok(occurrences(text, INTERNAL) >= 2 && occurrences(text, PARTIAL) >= 2, 'both labels, in the body and the footer');
    assert.ok(text.includes('Covers 1 of 3 shipment line(s) in full, 1 in part; 2 of 4 artworks / sets of the shipment.'), 'covered and total quantities');
    assert.equal(issuedPartial.documents[0].sha256, sha(pdf));
    assert.deepEqual(await s.pdf(issuedPartial.invoice.id), pdf, 'the stored file is served unchanged');

    // a line that matches no shipment line: coverage cannot be established, and it is not called complete
    const loose = await s.saveDraft(await s.readyDraft(ship, 'B3-LOOSE', false), { lines: [{ ...full.lines[0], shipment_item_id: null, artwork_id: null, quantity: 4, total_components: 4 }] });
    text = plain(await s.pdf(loose.invoice.id));
    assert.ok(text.includes('COVERAGE OF THE SHIPMENT NOT ESTABLISHED') && text.includes('1 invoice line(s) not matched to a shipment line'));
    assert.ok(!text.includes('PARTIAL RECORD'));
    assert.equal((await s.voidIt(loose)).status, 200);
  });

  it('B3: a customs invoice carries no internal label', async () => {
    const ship = await s.mkShipment('B3C', [['Alpha', 1]]);
    await s.prepare(ship);
    const done = await s.issue(await s.readyDraft(ship, 'B3C', true));
    const text = (await s.pdf(done.invoice.id)).toString('latin1');
    assert.ok(!text.includes('INTERNAL RECORD') && !text.includes('PARTIAL RECORD'));
  });

  it('B6: an issued customs invoice protects the manifest; voiding it releases the protection', async () => {
    const ship = await s.mkShipment('B6', [['Alpha', 1], ['Beta', 2]], 'DRAFT');
    await s.prepare(ship, [1, 2]);
    const done = await s.issue(await s.readyDraft(ship, 'B6-C', true)); // a pre-departure invoice for a verified manifest
    assert.equal(done.invoice.status, 'ISSUED');
    const before = await s.q('SELECT count(*)::int n FROM shipment_items WHERE shipment_id=$1', [ship.id]);
    const pieces = await s.q('SELECT count(*)::int n FROM physical_inventory WHERE shipment_id=$1', [ship.id]);

    const art = await s.mkArtwork('B6 late');
    await s.refused(409, 'MANIFEST_LOCKED_BY_CUSTOMS_INVOICE', 'POST', `/api/admin/shipments/${ship.id}/items`, { artwork_id: art.id, quantity: 1 });
    const removal = await s.refused(409, 'MANIFEST_LOCKED_BY_CUSTOMS_INVOICE', 'DELETE', `/api/admin/shipments/${ship.id}/items/${ship.items[1]}`);
    assert.match(removal.error, /issued customs invoice \(number .*B6-C\).*void that customs invoice first/);
    const current = (await s.costing(ship)).lines[0];
    for (const change of [{ components_per_set: 2 }, { incomplete_sets: 1, missing_components: 1, condition_note: 'x' }]) {
      await s.refused(409, 'MANIFEST_LOCKED_BY_CUSTOMS_INVOICE', 'PUT', `/api/admin/shipments/${ship.id}/costing/lines/${ship.items[0]}`, { ...current, ...change });
    }
    // what an issued customs invoice does not state stays editable
    await s.ok('PUT', `/api/admin/shipments/${ship.id}/costing/lines/${ship.items[0]}`, { ...current, packed_weight: '2', weight_unit: 'kg', purchase_unit_cost: '55' });
    assert.deepEqual([await s.q('SELECT count(*)::int n FROM shipment_items WHERE shipment_id=$1', [ship.id]), await s.q('SELECT count(*)::int n FROM physical_inventory WHERE shipment_id=$1', [ship.id])], [before, pieces], 'no item, unit or movement changed');

    // a revision draft does not release it; voiding the issued invoice does, and the correction is a revision of the same series
    const revision = await s.ok('POST', `/api/admin/invoices/${done.invoice.id}/revise`, { lock_version: done.invoice.lock_version, revision_type: 'SUPPLIER_AMENDMENT', reason: 'synthetic', supplier_approval_reference: 'SYN-AMEND' });
    await s.refused(409, 'MANIFEST_LOCKED_BY_CUSTOMS_INVOICE', 'DELETE', `/api/admin/shipments/${ship.id}/items/${ship.items[1]}`);
    assert.equal((await s.voidIt(revision)).status, 200);
    assert.equal((await s.voidIt(await s.view(done.invoice.id))).status, 200);
    await lineRemoval(ship, 1);
    assert.equal((await s.q('SELECT count(*)::int n FROM shipment_items WHERE shipment_id=$1', [ship.id]))[0].n, 1);
    assert.equal((await s.q("SELECT status FROM shipment_invoices WHERE id=$1", [done.invoice.id]))[0].status, 'VOID');
    const issuedPdf = await s.pdf(done.invoice.id);
    assert.ok(issuedPdf.length > 1000, 'the voided invoice keeps its PDF');
  });

  it('B6: a Ready-to-ship manifest is protected too; an internal record does not protect it', async () => {
    const ship = await s.mkShipment('B6R', [['Alpha', 1]], 'READY_TO_SHIP');
    await s.prepare(ship);
    const internal = await s.issue(await s.readyDraft(ship, 'B6R-I', false));
    const art = await s.mkArtwork('B6R extra');
    await s.ok('POST', `/api/admin/shipments/${ship.id}/items`, { artwork_id: art.id, quantity: 1 });
    assert.equal(internal.invoice.status, 'ISSUED');
    const other = await s.mkShipment('B6S', [['Alpha', 1]], 'READY_TO_SHIP');
    await s.prepare(other);
    await s.issue(await s.readyDraft(other, 'B6S-C', true));
    const art2 = await s.mkArtwork('B6S extra');
    await s.refused(409, 'MANIFEST_LOCKED_BY_CUSTOMS_INVOICE', 'POST', `/api/admin/shipments/${other.id}/items`, { artwork_id: art2.id, quantity: 1 });
    // cancelling cannot silently invalidate the issued customs invoice: void it first, then the cancellation goes through
    const cancel = { status: 'CANCELLED', cancellation_reason: 'synthetic' };
    const blocked = await s.refused(409, 'MANIFEST_LOCKED_BY_CUSTOMS_INVOICE', 'PATCH', `/api/admin/shipments/${other.id}`, cancel);
    assert.match(blocked.error, /cancelling the shipment is refused.*void that customs invoice first/);
    assert.equal((await s.q('SELECT status FROM shipments WHERE id=$1', [other.id]))[0].status, 'READY_TO_SHIP', 'nothing changed');
    const customsOf = (await s.q("SELECT id FROM shipment_invoices WHERE shipment_id=$1 AND intended_use='CUSTOMS'", [other.id]))[0].id;
    assert.equal((await s.voidIt(await s.view(customsOf))).status, 200);
    await s.ok('PATCH', `/api/admin/shipments/${other.id}`, cancel);
    // another shipment is not affected, and an internal record does not stop a cancellation
    await s.ok('POST', `/api/admin/shipments/${ship.id}/items`, { artwork_id: (await s.mkArtwork('B6R more')).id, quantity: 1 });
    await s.ok('PATCH', `/api/admin/shipments/${ship.id}`, cancel);
  });

  it('B6: adding an item while the invoice is issued never leaves an issued invoice that disagrees with the manifest', async () => {
    for (let round = 0; round < 3; round += 1) {
      const ship = await s.mkShipment(`B6X${round}`, [['Alpha', 1]], 'READY_TO_SHIP');
      await s.prepare(ship);
      const draft = await s.readyDraft(ship, `B6X${round}`, true);
      const art = await s.mkArtwork(`B6X${round} extra`);
      const [issueResult, addResult] = await Promise.all([
        s.api('POST', customsUrl(draft), s.issueBody(draft)),
        s.api('POST', `/api/admin/shipments/${ship.id}/items`, { artwork_id: art.id, quantity: 1 }),
      ]);
      const items = (await s.q('SELECT count(*)::int n FROM shipment_items WHERE shipment_id=$1', [ship.id]))[0].n;
      const issued = (await s.q("SELECT count(*)::int n FROM shipment_invoices WHERE shipment_id=$1 AND status='ISSUED'", [ship.id]))[0].n;
      // either the item was added first (the invoice is then refused) or the invoice was issued first (the item is refused)
      assert.ok(!(issued === 1 && items === 2), `issue ${issueResult.status}, add ${addResult.status}`);
      assert.ok((issueResult.status === 200 && addResult.status === 409) || (issueResult.status === 409 && addResult.status === 201), `issue ${issueResult.status}, add ${addResult.status}`);
    }
  });
});

describe('ARCH-INV-11 draft-void migration: accurate refusal without it; apply, protected rollback, re-apply', () => {
  const name = `${BASE_DB}_m_inv11d3`;
  const url = (() => { const u = new URL(process.env.DATABASE_URL); u.pathname = `/${name}`; return u.toString(); })();
  const builder = path.join(ROOT, '.github', 'ci', 'db', 'build-test-database.cjs');
  const runBuilder = (args) => spawnSync(process.execPath, [builder, ...args], { env: { ...process.env, DATABASE_URL: url }, encoding: 'utf8', timeout: 120000 });
  let s; let dir; let ship; let without;
  const schemaNow = async () => { const c = await s.pool.connect(); try { return await snapshot(c); } finally { c.release(); } };
  const records = async () => (await s.q("SELECT coalesce(md5(string_agg(x::text,'|' ORDER BY x::text)),'') h, count(*)::int n FROM shipment_invoices x"))[0];

  before(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'inv11d3-'));
    const manifest = JSON.parse(sqlOf('.github/ci/db/schema-build.json'));
    manifest.profiles = { without_draft_void: { exclude: [MIGRATION] } };
    const file = path.join(dir, 'schema-build.json');
    fs.writeFileSync(file, JSON.stringify(manifest));
    const r = runBuilder(['--profile', 'without_draft_void', '--manifest', file]);
    assert.equal(r.status, 0, r.stderr);
    s = await open(url);
    without = await schemaNow();
    ship = await s.mkShipment('NOMIG', [['Single', 1]]);
  });
  after(async () => {
    if (s) await s.close();
    const r = runBuilder(['--drop']);
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
    assert.equal(r.status, 0, r.stderr);
  });

  it('without the migration the refusal says why and how to proceed, and the workaround works', async () => {
    for (const [state, advice, fix] of [
      [{ issuer_type: 'BUYER_PREPARED', intended_use: 'CUSTOMS' }, /set "Intended use" to Internal record/, { intended_use: 'INTERNAL_RECORD' }],
      [{ issuer_type: 'SUPPLIER_AUTHORIZED', intended_use: 'INTERNAL_RECORD' }, /authorization reference/, { supplier_approval_reference: 'SYN-AUTH' }],
    ]) {
      const draft = await s.saveDraft(await s.newDraft(ship), state);
      const r = await s.voidIt(draft);
      assert.deepEqual([r.status, r.body.code], [409, 'DRAFT_VOID_NEEDS_DATABASE_UPDATE'], JSON.stringify(r.body));
      assert.match(r.body.error, advice);
      assert.doesNotMatch(r.body.error, /Reload and try again/);
      assert.equal((await s.view(draft.invoice.id)).invoice.status, 'DRAFT', 'nothing changed');
      assert.equal((await s.voidIt(await s.saveDraft(draft, fix))).status, 200);
    }
  });

  it('applies twice, allows the void, refuses a rollback that would break recorded drafts, and restores the schema otherwise', async () => {
    // rollback with no dependent record restores exactly the earlier schema
    await s.pool.query(sqlOf(MIGRATION));
    await s.pool.query(sqlOf(MIGRATION)); // idempotent
    assert.deepEqual(compare(await schemaNow(), without).changed, ['constraint shipment_invoices.ck_si_customs_needs_supplier', 'constraint shipment_invoices.ck_si_supplier_authorization']);
    await s.pool.query(sqlOf(ROLLBACK));
    const d = compare(await schemaNow(), without);
    assert.ok(d.same, JSON.stringify(d));

    await s.pool.query(sqlOf(MIGRATION));
    const draft = await s.saveDraft(await s.newDraft(ship), { issuer_type: 'BUYER_PREPARED', intended_use: 'CUSTOMS' });
    assert.equal((await s.voidIt(draft)).status, 200);
    const before = await records();
    const migrated = await schemaNow();
    const client = await s.pool.connect();
    try {
      await assert.rejects(client.query(sqlOf(ROLLBACK)), /Rollback refused: 1 voided draft invoice\(s\)/);
    } finally {
      await client.query('ROLLBACK').catch(() => {}); // the refused script leaves its transaction aborted
      client.release();
    }
    assert.deepEqual(await records(), before, 'no record was removed or changed');
    assert.ok(compare(await schemaNow(), migrated).same, 'the schema is unchanged');
  });
});
