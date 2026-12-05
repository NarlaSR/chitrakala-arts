'use strict';
// First-shipment reconciliation report (read-only tool). Scratch database only (chitrakala_scratch_*), synthetic data.
// Proves: every mapping outcome, no record is ever created, the tool cannot write, it refuses the wrong target, and it works end to end.
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');

require('dotenv').config({ path: path.join(__dirname, '..', '.env') });
require('./helpers/dbTargetSafety').assertScratchDatabase(); // ARCH-CICD-01 Phase 2: fail closed unless DATABASE_URL is a loopback chitrakala_scratch_* database
const { Pool } = require('pg');
const { parseCsv, buildReport, renderMarkdown } = require('../scripts/reconciliation/first_shipment_report');

function gate() {
  try {
    const u = new URL(process.env.DATABASE_URL || '');
    if (!['localhost', '127.0.0.1', '::1', '[::1]'].includes(u.hostname)) return 'DATABASE_URL host is not loopback';
    if (!/^chitrakala_scratch_[a-z0-9_]+$/.test(u.pathname.slice(1))) return 'not a chitrakala_scratch_* database';
    return null;
  } catch { return 'DATABASE_URL missing or invalid'; }
}
const SKIP = gate();
const TAG = `G3I${crypto.randomBytes(3).toString('hex')}`;
let pool;
const q = async (sql, p = []) => (await pool.query(sql, p)).rows;

describe('CSV parsing (pure)', () => {
  it('handles quotes, commas, blank lines, BOM and CRLF', () => {
    const rows = parseCsv('﻿artwork_id,size_label,notes\r\nA1,Small,"a, ""quoted"" note"\r\n\r\nA2,,\r\n');
    assert.equal(rows.length, 2);
    assert.deepEqual([rows[0].artwork_id, rows[0].size_label, rows[0].notes], ['A1', 'Small', 'a, "quoted" note']);
    assert.equal(rows[1]._line, 4 - 1);
  });
});

describe('First-shipment reconciliation report', { skip: SKIP || false }, () => {
  const ids = {};
  before(async () => {
    pool = new Pool({ connectionString: process.env.DATABASE_URL });
    const art = async (key, title, status = 'IN_STOCK', sku = null) => {
      const id = `${TAG}-${key}`; ids[key] = id;
      await q(`INSERT INTO artworks (id, title, category, status, show_on_website, sku, price, price_inr, price_usd, created_at, updated_at) VALUES ($1,$2,'dot-mandala',$3,true,$4,2000,2000,40.99,now(),now())`, [id, title, status, sku]);
    };
    await art('SIZED', `${TAG} Sized Piece`);
    await art('SET', `${TAG} Three Piece Set`);
    await art('NEW', `${TAG} Nothing Recorded Yet`);
    await art('MTO', `${TAG} Made To Order`, 'MADE_TO_ORDER');
    await art('DUP1', `${TAG} Twin Title`); await art('DUP2', `${TAG} twin title `);
    await art('EXTRA', `${TAG} Too Many Units`);
    await art('UNLISTED', `${TAG} Has Stock Not Listed`);
    const size = async (key, label, price) => { const r = await q('INSERT INTO artwork_sizes (artwork_id, size_label, price) VALUES ($1,$2,$3) RETURNING id', [ids[key], label, price]); return r[0].id; };
    ids.small = await size('SIZED', 'Small', 1500); ids.large = await size('SIZED', 'Large', 3000);
    const ship = (await q(`INSERT INTO shipments (reference_number, status) VALUES ($1, 'DELIVERED') RETURNING id`, [`${TAG}-SHIP`]))[0].id; ids.ship = ship;
    const unit = (key, sizeId, status, shipId = ship) => q(`INSERT INTO physical_inventory (artwork_id, artwork_size_id, status, shipment_id, source) VALUES ($1,$2,$3,$4,'g3i')`, [ids[key], sizeId, status, shipId]);
    await q(`INSERT INTO shipment_items (shipment_id, artwork_id, artwork_size_id, quantity) VALUES ($1,$2,$3,1),($1,$4,NULL,1),($1,$5,NULL,3)`, [ship, ids.SIZED, ids.small, ids.SET, ids.EXTRA]);
    await unit('SIZED', ids.small, 'AVAILABLE');                 // Small: 1 unit, as received
    await unit('SET', null, 'RECEIVED');                          // the three-piece set: ONE saleable unit
    for (let i = 0; i < 3; i++) await unit('EXTRA', null, 'RECEIVED'); // 3 recorded, 2 received -> duplicates?
    await unit('UNLISTED', null, 'AVAILABLE', null);              // stock that is not in the received list
    await unit('SIZED', null, 'AVAILABLE', null);                 // a size-less unit on a sized artwork
  });
  after(async () => {
    if (pool) {
      await q('DELETE FROM inventory_movements WHERE artwork_id LIKE $1', [`${TAG}%`]);
      await q('DELETE FROM physical_inventory WHERE artwork_id LIKE $1', [`${TAG}%`]);
      await q('DELETE FROM shipment_items WHERE artwork_id LIKE $1', [`${TAG}%`]);
      await q('DELETE FROM shipments WHERE reference_number LIKE $1', [`${TAG}%`]);
      await q('DELETE FROM artwork_sizes WHERE artwork_id LIKE $1', [`${TAG}%`]);
      await q('DELETE FROM artworks WHERE id LIKE $1', [`${TAG}%`]);
      await pool.end();
    }
  });

  const hash = async () => (await q(`SELECT (SELECT count(*) FROM artworks)::text || '/' || (SELECT count(*) FROM physical_inventory) || '/' || (SELECT count(*) FROM inventory_movements) || '/' || (SELECT count(*) FROM shipments)
                                       || '/' || md5((SELECT string_agg(id || coalesce(price_usd::text,'') || coalesce(sku,''), ',' ORDER BY id) FROM artworks)) || '/' || md5((SELECT string_agg(id::text || status, ',' ORDER BY id) FROM physical_inventory)) AS h`))[0].h;
  const run = async (csv, opts) => { const c = await pool.connect(); try { await c.query('BEGIN READ ONLY'); return await buildReport(c, parseCsv(csv), opts); } finally { await c.query('ROLLBACK'); c.release(); } };

  it('maps every kind of line without guessing, and never proposes creating a record', async () => {
    const before = await hash();
    const csv = [
      'artwork_id,sku,title,size_label,saleable_qty,pieces_per_set,shipment_ref,known_status,notes',
      `${ids.SIZED},,,Small,1,1,${TAG}-SHIP,AVAILABLE,matches`,                      // KEEP
      `${ids.SIZED},,,Large,2,1,${TAG}-SHIP,,no Large unit yet`,                     // ADD_UNITS 2
      `${ids.SIZED},,,,1,1,,,sized artwork without a size`,                          // REVIEW size required
      `${ids.SIZED},,,Medium,1,1,,,size that does not exist`,                        // REVIEW size not found
      `${ids.SET},,,,1,3,${TAG}-SHIP,RECEIVED,three pieces sold as ONE set`,         // KEEP, 3 physical pieces
      `${ids.NEW},,,,2,1,,,not recorded yet`,                                        // ADD_UNITS 2
      `${ids.EXTRA},,,,2,1,,,`,                                                      // REVIEW extra units
      `${ids.MTO},,,,1,1,,,`,                                                        // REVIEW made to order
      `,,${TAG} Twin Title,,1,1,,,title only`,                                       // REVIEW title lead (two similar titles are not one match)
      `art-DOES-NOT-EXIST,,,,1,1,,,`,                                                // REVIEW no match
      `${ids.SET},,,,0,1,,,bad quantity`,                                            // REVIEW bad quantity
      `${ids.SET},,,,1,1,,AVAILABLE,status differs`,                                 // REVIEW status differs
    ].join('\n');
    const r = await run(csv, { shipmentRef: `${TAG}-SHIP` });
    const by = (n) => r.rows[n - 1];
    assert.equal(by(1).outcome, 'KEEP'); assert.equal(by(1).units_by_status, 'AVAILABLE:1'); assert.equal(by(1).units_in_named_shipment, 1);
    assert.equal(by(2).outcome, 'ADD_UNITS'); assert.match(by(2).proposed_action, /record 2 unit\(s\) through the shipment workflow/);
    assert.equal(by(3).outcome, 'REVIEW'); assert.match(by(3).proposed_action, /size_label is required/);
    assert.equal(by(4).outcome, 'REVIEW'); assert.match(by(4).proposed_action, /never created or renamed/);
    assert.equal(by(5).outcome, 'KEEP'); assert.equal(by(5).physical_pieces, 3, 'one saleable set, three physical pieces');
    assert.equal(by(5).units_active, 1, 'the set is ONE unit');
    assert.equal(by(6).outcome, 'ADD_UNITS'); assert.match(by(6).proposed_action, /record 2 unit/);
    assert.equal(by(7).outcome, 'REVIEW'); assert.match(by(7).proposed_action, /3 units are recorded but only 2 received/);
    assert.equal(by(8).outcome, 'REVIEW'); assert.match(by(8).proposed_action, /MADE_TO_ORDER/);
    assert.equal(by(9).outcome, 'REVIEW'); assert.match(by(9).proposed_action, /title-only match/);
    assert.equal(by(10).outcome, 'REVIEW'); assert.match(by(10).proposed_action, /No record is created/);
    assert.equal(by(11).outcome, 'REVIEW'); assert.match(by(11).proposed_action, /saleable_qty/);
    assert.equal(by(12).outcome, 'REVIEW'); assert.match(by(12).proposed_action, /differs from the status you reported/);
    assert.ok(r.rows.every((x) => !/create/i.test(x.proposed_action.replace(/never created|No record is created|sizes are never created/g, ''))), 'nothing proposes creating a catalogue record');
    assert.equal(r.summary.physical_pieces, 16, 'sum of saleable quantity x pieces per set over the valid lines');
    assert.equal(await hash(), before, 'the database is exactly as it was');
  });

  it('reports database-wide integrity findings and unlisted stock', async () => {
    const r = await run(`artwork_id,size_label,saleable_qty\n${ids.SIZED},Small,1\n`, { shipmentRef: `${TAG}-SHIP` });
    const find = (re) => r.integrity.find((i) => re.test(i.check));
    assert.equal(find(/Duplicate artwork titles/).severity, 'REVIEW');
    assert.match(find(/Duplicate artwork titles/).detail, new RegExp(`${ids.DUP1}`));
    assert.equal(find(/without a size on an artwork that is sold in sizes/).severity, 'REVIEW');
    assert.match(find(/without a size on an artwork that is sold in sizes/).detail, new RegExp(ids.SIZED));
    assert.equal(find(/NOT in the received list/).severity, 'REVIEW');
    assert.ok(r.unlisted.some((u) => u.id === ids.UNLISTED), 'the stock that is not in the received list is reported (the shared test database holds other artworks too)');
    assert.ok(!r.unlisted.some((u) => u.id === ids.SIZED), 'a listed artwork is not reported as unlisted');
    const sh = r.shipments.find((s) => s.reference_number === `${TAG}-SHIP`);
    assert.equal(sh.status, 'DELIVERED'); assert.equal(sh.shipped_date, null, 'a missing date is reported, never invented');
    const md = renderMarkdown(r, { at: 'x', database: 'd', host: 'h', input: 'i.csv', readOnly: true });
    assert.match(md, /Nothing in this report has been executed/); assert.match(md, /Not recorded/);
  });

  it('end to end: the CLI needs the matching --confirm-target, uses a read-only session and writes only report files', async () => {
    const u = new URL(process.env.DATABASE_URL);
    const env = { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, TEMP: process.env.TEMP, PGHOST: u.hostname, PGPORT: u.port || '5432', PGUSER: decodeURIComponent(u.username),
      PGPASSWORD: decodeURIComponent(u.password), PGDATABASE: u.pathname.slice(1) };
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'g3i-'));
    const input = path.join(dir, 'received.csv');
    fs.writeFileSync(input, `artwork_id,size_label,saleable_qty,pieces_per_set\n${ids.SET},,1,3\n`);
    const script = path.join(__dirname, '..', 'scripts', 'reconciliation', 'first_shipment_report.js');
    const before = await hash();

    const wrong = spawnSync(process.execPath, [script, '--input', input, '--confirm-target', 'chitrakala_production', '--out-dir', path.join(dir, 'out')], { env, encoding: 'utf8' });
    assert.equal(wrong.status, 3); assert.match(wrong.stderr, /Refusing: connected to database/);
    assert.ok(!fs.existsSync(path.join(dir, 'out')), 'nothing is written when the target is wrong');

    const ok = spawnSync(process.execPath, [script, '--input', input, '--confirm-target', u.pathname.slice(1), '--shipment', `${TAG}-SHIP`, '--out-dir', path.join(dir, 'out')], { env, encoding: 'utf8' });
    assert.equal(ok.status, 0, ok.stderr);
    const files = fs.readdirSync(path.join(dir, 'out'));
    assert.equal(files.length, 2); assert.ok(files.some((f) => f.endsWith('.csv')) && files.some((f) => f.endsWith('.md')));
    assert.ok(!files.join(' ').includes(env.PGPASSWORD) && !fs.readFileSync(path.join(dir, 'out', files.find((f) => f.endsWith('.md'))), 'utf8').includes(env.PGPASSWORD), 'no credential in the output');
    assert.equal(await hash(), before, 'nothing in the database changed');

    // the session really is read-only: a write on the same kind of connection is refused by the server
    const ro = new Pool({ max: 1, options: '-c default_transaction_read_only=on', connectionString: process.env.DATABASE_URL });
    await assert.rejects(ro.query(`UPDATE artworks SET title = title WHERE id = $1`, [ids.SET]), /read-only transaction/);
    await ro.end();
    fs.rmSync(dir, { recursive: true, force: true });
  });
});
