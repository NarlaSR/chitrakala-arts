'use strict';
// ARCH-INV-10 CP2.6 — Dashboard publication-state safety.
// Uses Node 22 built-in test runner (node:test + node:assert).
// Run with: node --test server/tests/arch_inv10_cp26_publication_safety.test.js
//
// The bug: the Admin Dashboard populated its edit form from the PUBLIC artwork API, which intentionally
// omits show_on_website, so every edit form opened with "Show on website" unchecked and a plain save
// hid the artwork. The fix: the Dashboard loads authenticated admin records (GET /api/admin/artworks),
// and the PUT route reads the publication flag strictly (omitted = keep, never false).
//
// Covers the data layer, the pure flag helpers, and static checks that routes/forms are wired to them.
// It does NOT start a server (live behaviour is covered by manual HTTP/UI validation).
//
// ── Isolation ────────────────────────────────────────────────────────────────
// Local dev database (DATABASE_URL from server/.env) which also holds pre-existing records, so:
//   1. a guard refuses to run unless the DB host is loopback;
//   2. every row written is synthetic (ids TEST-ARCH-INV10-PB-<run>, orders pb-test@test.invalid) and
//      cleanup deletes strictly by prefix; fixtures use category 'test' so no SKU can be generated;
//   3. before() fingerprints every non-fixture row of the relevant tables (artworks include visibility
//      and status); after() — once cleanup ran — recomputes it and FAILS THE SUITE on any difference.

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');

require('dotenv').config({ path: path.join(__dirname, '..', '.env') });
require('./helpers/dbTargetSafety').assertScratchDatabase(); // ARCH-CICD-01 Phase 2: fail closed unless DATABASE_URL is a loopback chitrakala_scratch_* database

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);
(function assertLocalDatabase() {
  if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is not set — refusing to run.');
  const { hostname } = new URL(process.env.DATABASE_URL);
  if (!LOOPBACK_HOSTS.has(hostname)) {
    throw new Error(`Refusing to run: DB host "${hostname}" is not loopback. Local dev database only.`);
  }
})();

const db = require('../dbQueries');
const { parsePublicationFlag, resolveShowOnWebsite } = require('../publicationFlag');
const { Pool } = require('pg');
const pool = new Pool({ connectionString: process.env.DATABASE_URL });
const query = async (sql, params = []) => (await pool.query(sql, params)).rows;

const RUN = Date.now().toString(36);
const PREFIX = `TEST-ARCH-INV10-PB-${RUN}`;
const LIKE = `${PREFIX}%`;
const TEST_EMAIL = 'pb-test@test.invalid';

async function fingerprint() {
  const parts = {
    artworks: 'SELECT id, title, status, show_on_website, sku, price_inr, image, updated_at FROM artworks WHERE id NOT LIKE $1',
    artwork_sizes: 'SELECT id, artwork_id, size_label, price FROM artwork_sizes WHERE artwork_id NOT LIKE $1',
    physical_inventory: 'SELECT id, artwork_id, artwork_size_id, status FROM physical_inventory WHERE artwork_id NOT LIKE $1',
    inventory_movements: 'SELECT id, physical_inventory_id, artwork_id, movement_type FROM inventory_movements WHERE artwork_id NOT LIKE $1',
    order_requests: "SELECT id, status FROM order_requests WHERE customer_email <> '" + TEST_EMAIL + "' AND $1::text IS NOT NULL",
    order_request_items: 'SELECT id, order_request_id, artwork_id, artwork_size_id, physical_inventory_id FROM order_request_items WHERE artwork_id NOT LIKE $1',
  };
  const out = {};
  for (const [table, sql] of Object.entries(parts)) {
    out[table] = (await query(
      `SELECT COUNT(*)::int AS n, md5(COALESCE(string_agg(t::text, '|' ORDER BY t.id), '')) AS h FROM (${sql}) t`, [LIKE]))[0];
  }
  return out;
}

const mustBeFixture = (id) => {
  if (!String(id).startsWith(PREFIX)) throw new Error(`refusing to touch non-fixture id ${id}`);
  return id;
};

async function artwork(suffix, { status = 'IN_STOCK', show = true, price = 1000 } = {}) {
  const id = `${PREFIX}-${suffix}`;
  await query(
    `INSERT INTO artworks (id, title, category, status, show_on_website, description, materials, price_inr, price_usd, fx_rate_used, multiplier_used, featured, created_at, updated_at)
     VALUES ($1,$2,'test',$3,$4,'synthetic publication fixture','ink',$5,12,83,1.75,false,now(),now())`,
    [id, `PB ${suffix}`, status, show, price]
  );
  return id;
}
const size = async (a, label, price) => (await query(
  'INSERT INTO artwork_sizes (artwork_id, size_label, price, created_at) VALUES ($1,$2,$3,now()) RETURNING id', [mustBeFixture(a), label, price]))[0].id;
const unit = async (a, sizeId) => (await query(
  `INSERT INTO physical_inventory (artwork_id, artwork_size_id, status, source, created_at, updated_at) VALUES ($1,$2,'AVAILABLE','pb-test',now(),now()) RETURNING id`,
  [mustBeFixture(a), sizeId]))[0].id;
const sizeRows = (a) => query('SELECT id, size_label, price::float8 AS price FROM artwork_sizes WHERE artwork_id = $1 ORDER BY id', [a]);
const flagOf = async (a) => (await query('SELECT show_on_website, status FROM artworks WHERE id = $1', [a]))[0];

// What PUT /api/artworks/:id does with a Dashboard save: omitted fields keep the stored value, the
// publication flag goes through the strict helpers. `form` uses multipart-style string values.
async function adminSave(artId, form = {}, sizes = undefined) {
  const [existing] = await query('SELECT * FROM artworks WHERE id = $1', [artId]);
  const flag = parsePublicationFlag(form.show_on_website);
  if (!flag.ok) throw Object.assign(new Error(flag.error), { code: 'INVALID_SHOW_ON_WEBSITE' });
  return db.updateArtwork(artId, {
    title: form.title ?? existing.title, category: existing.category,
    price: existing.price, price_inr: form.price !== undefined ? Number(form.price) : existing.price_inr,
    price_usd: existing.price_usd, fx_rate_used: existing.fx_rate_used, multiplier_used: existing.multiplier_used,
    description: existing.description, dimensions: existing.dimensions, materials: existing.materials,
    image: existing.image, featured: existing.featured, status: form.status ?? existing.status,
    quantity: existing.quantity, sku: existing.sku, image_filename: existing.image_filename, notes: existing.notes,
    show_on_website: resolveShowOnWebsite(flag, existing.show_on_website),
    sizes,
  });
}

describe('CP2.6 — Dashboard publication-state safety', () => {
  let before_fp;

  before(async () => {
    const [{ current_database: dbName }] = await query('SELECT current_database()');
    console.log(`# CP2.6 tests target database: ${dbName} (loopback); fixture prefix ${PREFIX}`);
    before_fp = await fingerprint();
  });

  after(async () => {
    let failure = null;
    try {
      await query('DELETE FROM inventory_movements WHERE artwork_id LIKE $1', [LIKE]);
      await query('DELETE FROM order_requests WHERE customer_email = $1', [TEST_EMAIL]);
      await query('DELETE FROM physical_inventory WHERE artwork_id LIKE $1', [LIKE]);
      await query('DELETE FROM artwork_sizes WHERE artwork_id LIKE $1', [LIKE]);
      await query('DELETE FROM artworks WHERE id LIKE $1', [LIKE]);
      try {
        assert.deepEqual(await fingerprint(), before_fp, 'pre-existing local records changed during the CP2.6 suite');
      } catch (e) { failure = e; }
      const [left] = await query(
        `SELECT (SELECT COUNT(*) FROM artworks WHERE id LIKE $1)::int AS artworks,
                (SELECT COUNT(*) FROM artwork_sizes WHERE artwork_id LIKE $1)::int AS sizes,
                (SELECT COUNT(*) FROM physical_inventory WHERE artwork_id LIKE $1)::int AS pi,
                (SELECT COUNT(*) FROM order_requests WHERE customer_email = $2)::int AS orders`, [LIKE, TEST_EMAIL]);
      console.log('# CP2.6 fixture leftovers after cleanup:', JSON.stringify(left));
      if (!failure && Object.values(left).some(v => v !== 0)) failure = new Error('fixture rows left behind: ' + JSON.stringify(left));
    } finally {
      await pool.end();
    }
    if (failure) throw failure;
  });

  // ── A. Flag helpers (pure) ─────────────────────────────────────────────────

  describe('A — publication flag parsing', () => {
    it('A1: omitted / null / blank is "not provided" and the existing value is kept (never false)', () => {
      for (const raw of [undefined, null, '', '   ']) {
        const p = parsePublicationFlag(raw);
        assert.deepEqual(p, { ok: true, provided: false }, `raw=${JSON.stringify(raw)}`);
        assert.equal(resolveShowOnWebsite(p, true), true, 'a public artwork stays public');
        assert.equal(resolveShowOnWebsite(p, false), false, 'a hidden artwork stays hidden');
      }
      assert.equal(resolveShowOnWebsite(parsePublicationFlag(undefined), null), false, 'no stored value yet = hidden');
    });

    it('A2: explicit true/false are honoured as strings (any case) and as JSON booleans', () => {
      for (const raw of [true, 'true', 'TRUE', ' True ']) assert.equal(resolveShowOnWebsite(parsePublicationFlag(raw), false), true, String(raw));
      for (const raw of [false, 'false', 'FALSE']) assert.equal(resolveShowOnWebsite(parsePublicationFlag(raw), true), false, String(raw));
    });

    it('A3: anything else is rejected instead of being guessed', () => {
      for (const raw of ['yes', '1', '0', 'on', 'maybe', 1, 0, {}, []]) {
        const p = parsePublicationFlag(raw);
        assert.equal(p.ok, false, `raw=${JSON.stringify(raw)}`);
        assert.match(p.error, /show_on_website must be true or false/);
      }
    });
  });

  // ── B. Admin data and saves (database) ─────────────────────────────────────

  describe('B — admin records and saves (database)', () => {
    let pub, hid, sized, S, L;

    before(async () => {
      pub = await artwork('PUBLIC', { show: true });
      hid = await artwork('HIDDEN', { show: false });
      sized = await artwork('SIZED', { show: true });
      S = await size(sized, '12x16 in', 100);
      L = await size(sized, '24x36 in', 300);
      await unit(sized, S);
      await unit(sized, L);
      const [o] = await query(`INSERT INTO order_requests (customer_name, customer_email, status) VALUES ('PB', $1, 'NEW') RETURNING id`, [TEST_EMAIL]);
      await query(`INSERT INTO order_request_items (order_request_id, artwork_id, artwork_size_id, quantity, snapshot_title) VALUES ($1,$2,$3,1,'PB')`, [o.id, sized, L]);
    });

    it('B1: the admin record set carries the correct visibility flag, status, details and size ids', async () => {
      const all = await db.getArtworksAdmin(); // same data GET /api/admin/artworks returns
      const byId = Object.fromEntries(all.filter(a => a.id.startsWith(PREFIX)).map(a => [a.id, a]));
      assert.equal(byId[pub].show_on_website, true);
      assert.equal(byId[hid].show_on_website, false);
      assert.equal(byId[pub].status, 'IN_STOCK');
      assert.equal(byId[pub].title, 'PB PUBLIC');
      assert.equal(Number(byId[pub].price_inr), 1000);
      assert.deepEqual(byId[sized].sizes.map(s => s.id), [S, L], 'stable size ids are present for editing');
    });

    it('B2: the PUBLIC list contains the public artwork and never the hidden one', async () => {
      const ids = (await db.getArtworks()).map(a => a.id);
      assert.ok(ids.includes(pub));
      assert.ok(!ids.includes(hid));
    });

    it('B3: an unchanged Dashboard save (flag sent as loaded) preserves publication state', async () => {
      await adminSave(pub, { show_on_website: 'true' });
      await adminSave(hid, { show_on_website: 'false' });
      assert.equal((await flagOf(pub)).show_on_website, true);
      assert.equal((await flagOf(hid)).show_on_website, false);
    });

    it('B4: title-only and price-only changes preserve visibility, with or without the flag in the request', async () => {
      await adminSave(pub, { title: 'PB PUBLIC retitled' });                      // flag omitted
      await adminSave(pub, { price: '1250', show_on_website: 'true' });           // flag sent
      await adminSave(hid, { title: 'PB HIDDEN retitled' });                      // flag omitted
      await adminSave(hid, { price: '777', show_on_website: 'false' });
      assert.equal((await flagOf(pub)).show_on_website, true);
      assert.equal((await flagOf(hid)).show_on_website, false);
      const [row] = await query('SELECT title, price_inr FROM artworks WHERE id = $1', [pub]);
      assert.equal(row.title, 'PB PUBLIC retitled');
      assert.equal(Number(row.price_inr), 1250);
    });

    it('B5: size edits preserve visibility, size ids and inventory/order associations', async () => {
      const before_ids = (await sizeRows(sized)).map(s => s.id);
      const sizes = (await sizeRows(sized)).map(s => ({ id: s.id, size: s.size_label, price: s.id === L ? 350 : s.price }));
      await adminSave(sized, { show_on_website: 'true' }, [...sizes, { size: '36x48 in', price: 900 }]);
      const after = await sizeRows(sized);
      assert.deepEqual(after.slice(0, 2).map(s => s.id), before_ids);
      assert.equal(after.length, 3);
      assert.equal((await flagOf(sized)).show_on_website, true);
      assert.deepEqual((await query('SELECT artwork_size_id FROM physical_inventory WHERE artwork_id = $1 ORDER BY id', [sized])).map(r => r.artwork_size_id), before_ids);
      assert.deepEqual((await query('SELECT artwork_size_id FROM order_request_items WHERE artwork_id = $1', [sized])).map(r => r.artwork_size_id), [L]);
    });

    it('B6: an explicit change still works in both directions', async () => {
      await adminSave(pub, { show_on_website: 'false' });
      assert.equal((await flagOf(pub)).show_on_website, false);
      await adminSave(pub, { show_on_website: 'true' });
      assert.equal((await flagOf(pub)).show_on_website, true);
      await adminSave(hid, { show_on_website: 'true' }); // data layer only; the route's ARCH-INV-07 check is asserted in E
      assert.equal((await flagOf(hid)).show_on_website, true);
      await adminSave(hid, { show_on_website: 'false' });
      assert.equal((await flagOf(hid)).show_on_website, false);
    });

    it('B7: an omitted publication flag never silently changes state; a malformed one is rejected with no write', async () => {
      await adminSave(pub, { title: 'omit 1' });
      await adminSave(hid, { title: 'omit 2', show_on_website: '' });
      assert.equal((await flagOf(pub)).show_on_website, true);
      assert.equal((await flagOf(hid)).show_on_website, false);
      await assert.rejects(adminSave(pub, { title: 'SHOULD NOT SAVE', show_on_website: 'maybe' }), { code: 'INVALID_SHOW_ON_WEBSITE' });
      const [row] = await query('SELECT title, show_on_website FROM artworks WHERE id = $1', [pub]);
      assert.notEqual(row.title, 'SHOULD NOT SAVE');
      assert.equal(row.show_on_website, true);
    });

    it('B8: updateArtwork itself keeps the stored flag when none is passed (COALESCE) — partial updates cannot hide', async () => {
      const existing = (await query('SELECT * FROM artworks WHERE id = $1', [pub]))[0];
      await db.updateArtwork(pub, { ...existing, title: 'no flag passed', show_on_website: undefined, sizes: undefined });
      await db.updateArtwork(pub, { ...existing, title: 'null flag passed', show_on_website: null, sizes: undefined });
      assert.equal((await flagOf(pub)).show_on_website, true);
    });
  });

  // ── E. Wiring and API separation (static; no server started) ───────────────

  describe('E — wiring and API separation (static source checks)', () => {
    const read = (...p) => fs.readFileSync(path.join(__dirname, '..', '..', ...p), 'utf8');
    const server = read('server', 'server.js');
    const put = server.match(/app\.put\('\/api\/artworks\/:id'[\s\S]*?\n\}\);/)[0];
    const shape = server.match(/function shapePublicArtwork\(artwork, classification, audience\) \{[\s\S]*?\r?\n\}/)[0];

    it('E1: the Dashboard loads authenticated admin records, never the public list, for editing', () => {
      const dash = read('src', 'pages', 'AdminDashboard.js');
      assert.match(dash, /artworksAPI\.getAllAdmin\(\)/);
      assert.ok(!/artworksAPI\.getAll\(/.test(dash), 'no public artwork list in the Dashboard');
      assert.match(dash, /show_on_website:\s*Boolean\(artwork\.show_on_website\)/, 'the edit form reflects the loaded flag');
      const api = read('src', 'services', 'api.js');
      assert.match(api, /getAllAdmin:\s*async\s*\(\)\s*=>\s*\{\s*const response = await api\.get\('\/admin\/artworks'\)/);
    });

    it('E2: the admin list endpoint requires authentication', () => {
      assert.match(server, /app\.get\('\/api\/admin\/artworks',\s*authenticateToken,/);
    });

    it('E3: the public API still excludes protected admin fields and is built only from the whitelist shape', () => {
      for (const field of ['show_on_website', 'sku', 'quantity', 'fx_rate_used', 'multiplier_used', 'created_at', 'notes', 'image_data', 'status_history']) {
        assert.ok(!new RegExp(`\\b${field}\\b`).test(shape), `${field} must not appear in shapePublicArtwork`);
      }
      // D6: the public routes keep the whitelist shaper, now with inventory-aware availability
      assert.match(server, /res\.json\(await shapePublicArtworksWithAvailability\(artworks, pricingAudience\(accessOf\(req\)\.country\)\)\)/);
      assert.match(server, /res\.json\(\(await shapePublicArtworksWithAvailability\(\[artwork\], pricingAudience\(accessOf\(req\)\.country\)\)\)\[0\]\)/);
    });

    it('E4: the update route reads the flag strictly and before the ARCH-INV-07 inventory check, which is unchanged', () => {
      assert.ok(put.includes('parsePublicationFlag(req.body.show_on_website)'));
      assert.ok(put.includes('resolveShowOnWebsite(showFlag, existingArtwork.show_on_website)'));
      assert.ok(!/req\.body\.show_on_website\s*===\s*'true'/.test(put), 'no raw === \'true\' comparison left');
      assert.ok(!/req\.body\.show_on_website\s*!==\s*undefined/.test(put));
      assert.ok(put.includes('show_on_website: finalShowOnWebsite'));
      const flagAt = put.indexOf('resolveShowOnWebsite(');
      const invAt = put.indexOf("isInvOverride(req.body.override_no_inventory)");
      assert.ok(flagAt !== -1 && invAt !== -1 && flagAt < invAt, 'the flag is resolved before the inventory safeguard');
      assert.ok(put.includes('buildInvWarningPayload(piSummary)') && put.includes('res.status(409).json(warningPayload)'), 'ARCH-INV-07 warning still returns 409');
    });

    it('E5: the create route defaults to hidden and rejects a malformed flag', () => {
      const post = server.match(/app\.post\('\/api\/artworks',[\s\S]*?\n\}\);/)[0];
      assert.ok(post.includes('resolveShowOnWebsite(createFlag, false)'));
      assert.ok(post.includes("code: 'INVALID_SHOW_ON_WEBSITE'"));
    });

    it('E6: the Dashboard shows the server\'s publishing-safeguard message and points to the Review Queue override', () => {
      const dash = read('src', 'pages', 'AdminDashboard.js');
      assert.match(dash, /data\?\.message/);
      assert.match(dash, /requires_override/);
    });
  });
});
