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
  // A completed shipment with one line per [title, quantity].
  const mkShipment = async (ref, lines) => {
    const id = (await ok('POST', '/api/admin/shipments', { reference_number: `${TAG}-${ref}`, source_location: 'Synthetic Origin', destination_location: 'Synthetic Destination' })).id;
    const items = [];
    for (const [title, quantity] of lines) {
      const art = await mkArtwork(`${ref} ${title}`);
      items.push((await ok('POST', `/api/admin/shipments/${id}/items`, { artwork_id: art.id, quantity })).shipmentItem.id);
    }
    for (const status of ['READY_TO_SHIP', 'SHIPPED', 'IN_TRANSIT', 'CUSTOMS', 'DELIVERED']) {
      await ok('PATCH', `/api/admin/shipments/${id}`, { status, ...(status === 'SHIPPED' ? { carrier: 'Synthetic Carrier' } : {}) });
    }
    return { id, items };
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
    pool, q, api, ok, refused, mkShipment, costing, saveLine, saveSettings, verify, draftBody, saveDraft, view, newDraft, voidIt, issueBody, issue, pdf, readyDraft,
    restart: null,
    close: async () => { server.stop(); await pool.end(); },
  };
}

const codes = (list) => list.map((x) => x.code);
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

    const draft = await s.readyDraft(ship, 'DAMAGED-C', true);
    assert.deepEqual(codes(draft.blockers), []);
    assert.deepEqual(codes(draft.warnings), ['SETS_INCOMPLETE']);
    assert.match(draft.warnings[0].message, /3 of 4 verified complete.*shipment line 1 .*1 of 2 set\(s\)/);
    assert.equal(draft.totals.sets, 4, 'damaged goods are not removed from the invoice');
    const done = await s.issue(draft);
    const text = (await s.pdf(done.invoice.id)).toString('latin1');
    for (const part of ['Artworks / sets: 4, of which incomplete or damaged: 1', 'Pieces listed: 8, of which missing or damaged: 1', 'Condition of goods', 'synthetic: one panel cracked']) {
      assert.ok(text.includes(part), part);
    }
    assert.ok(!text.includes('Complete artworks'));
    assert.equal((await s.voidIt(await s.view(done.invoice.id))).status, 200);
  });

  it('D2: records that are inconsistent block customs use and warn on an internal record', async () => {
    await s.saveLine(ship, 0, { incomplete_sets: 1, missing_components: 0, condition_note: 'synthetic: not yet counted' });
    await s.verify(ship);
    const customs = await s.readyDraft(ship, 'VAGUE-C', true);
    assert.deepEqual(codes(customs.blockers), ['SET_RECORD_INCONSISTENT']);
    assert.match(customs.blockers[0].message, /shipment line 1/);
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

  it('D2: a unit marked damaged in inventory must be described on the packing record', async () => {
    await s.verify(ship);
    const unit = (await s.q("SELECT p.id FROM physical_inventory p JOIN shipment_items si ON si.artwork_id = p.artwork_id AND si.shipment_id = p.shipment_id WHERE si.id = $1", [ship.items[1]]))[0].id;
    await s.ok('PATCH', `/api/admin/physical-inventory/${unit}/status`, { status: 'DAMAGED', condition_notes: 'synthetic damage' });
    const costs = await s.costing(ship);
    assert.equal(costs.summary.statuses.sets, 'INCOMPLETE');
    assert.deepEqual([costs.summary.set_condition.damaged_in_inventory, costs.summary.set_condition.complete, costs.summary.set_condition.incomplete_or_damaged], [1, 3, 1]);
    const customs = await s.readyDraft(ship, 'UNIT-C', true);
    assert.deepEqual(codes(customs.blockers), ['DAMAGE_NOT_DOCUMENTED']);
    assert.match(customs.blockers[0].message, /shipment line 2 \(.*Single\)/);
    assert.ok(!(await s.pdf(customs.invoice.id)).toString('latin1').includes('Complete artworks'));
    await s.saveLine(ship, 1, { incomplete_sets: 1, missing_components: 1, condition_note: 'synthetic: frame split' });
    await s.verify(ship);
    const documented = await s.view(customs.invoice.id);
    assert.deepEqual([codes(documented.blockers), codes(documented.warnings)], [[], ['SETS_INCOMPLETE']]);
    assert.equal((await s.voidIt(documented)).status, 200);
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
    await assert.rejects(s.pool.query(sqlOf(ROLLBACK)), /Rollback refused: 1 voided draft invoice\(s\)/);
    await s.pool.query('ROLLBACK');
    assert.deepEqual(await records(), before, 'no record was removed or changed');
    assert.ok(compare(await schemaNow(), migrated).same, 'the schema is unchanged');
  });
});
