'use strict';
// Gate 3B A3 (focused regression + negative checks) on the staging DATABASE with the validated application, synthetic records only.
// Every record is tagged with E2E_TAG (GATE3B-TEST); nothing is ever deleted (audit history is preserved); at the end the synthetic
// artworks are hidden again. Also runs against a scratch database for rehearsal (same code, no staging access).
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { launch, newPage, goto, shot } = require('../lib/browser');
const { adminLogin, api } = require('../lib/env');
const { connect, requireDisposable } = require('../lib/db');

const TAG = process.env.E2E_TAG || 'E2E';

describe('A3 focused regression and negative checks', () => {
  let browser; let token; let pool; const A = {}; const made = [];
  before(async () => { requireDisposable(); browser = await launch(); token = (await adminLogin()).token; pool = connect(); });
  after(async () => { if (browser) await browser.close(); if (pool) await pool.end(); });
  const q = async (sql, p = []) => (await pool.query(sql, p)).rows;
  const adm = (m, u, b) => api(m, u, b, token);
  const snap = async () => (await q(`SELECT
      (SELECT md5(string_agg(id::text || status || coalesce(artwork_size_id::text,''), ',' ORDER BY id)) FROM physical_inventory) AS pi,
      (SELECT count(*)::int FROM inventory_movements) AS mov, (SELECT count(*)::int FROM order_request_items WHERE physical_inventory_id IS NOT NULL) AS linked,
      (SELECT md5(string_agg(id::text || status, ',' ORDER BY id)) FROM order_requests) AS ord, (SELECT md5(string_agg(id::text || status, ',' ORDER BY id)) FROM shipments) AS sh`))[0];
  const mk = async (name, extra) => { const r = await adm('POST', '/api/artworks', { title: `${TAG} ${name} ${Date.now()}`, category: 'dot-mandala', description: 'Synthetic Gate 3B test artwork', status: 'IN_STOCK', ...extra }); assert.equal(r.status, 201, JSON.stringify(r.body)); made.push(r.body.id); return r.body; };
  const ship = async (artworkId, qty, sizeId, steps = []) => {
    const s = (await adm('POST', '/api/admin/shipments', { reference_number: `${TAG}-X-${Date.now()}-${Math.floor(Math.random() * 1e4)}`, source_location: 'India (synthetic)', destination_location: 'USA (synthetic)' })).body;
    const add = await adm('POST', `/api/admin/shipments/${s.id}/items`, { artwork_id: artworkId, ...(sizeId ? { artwork_size_id: sizeId } : {}), quantity: qty }); assert.equal(add.status, 201, JSON.stringify(add.body));
    for (const st of steps) { const r = await adm('PATCH', `/api/admin/shipments/${s.id}`, st); assert.equal(r.status, 200, JSON.stringify(r.body)); }
    return s;
  };
  const DELIVER = [{ status: 'SHIPPED', carrier: 'Synthetic', shipped_date: '2026-11-20' }, { status: 'IN_TRANSIT' }, { status: 'CUSTOMS' }, { status: 'DELIVERED', delivered_date: '2026-11-28' }];
  const units = (sid) => q('SELECT id, status, artwork_size_id FROM physical_inventory WHERE shipment_id = $1 ORDER BY id', [sid]);
  const pi = (id, b) => adm('PATCH', `/api/admin/physical-inventory/${id}/status`, b);
  const order = async (items) => (await api('POST', '/api/order-requests', { name: `${TAG} Customer`, email: 'gate3b-test@example.invalid', country_code: 'US', items })).body.orderRequest;
  const confirmed = async (items) => { const o = await order(items); await adm('PATCH', `/api/admin/order-requests/${o.id}/status`, { status: 'CONFIRMED' }); return o; };
  const refused = async (label, fn, re) => { const before = await snap(); const r = await fn(); assert.ok(r.status >= 400, `${label} should be refused, got ${r.status}`); if (re) assert.match(JSON.stringify(r.body), re, label); assert.deepEqual(await snap(), before, `${label}: no partial change`); };

  before(async () => {
    A.sized = await mk('Negative Sized', { price: '3000', sizes: [{ size: 'Small', price: '1500' }, { size: 'Large', price: '3000' }] });
    A.sizes = await q('SELECT id, size_label FROM artwork_sizes WHERE artwork_id = $1', [A.sized.id]);
    A.small = A.sizes.find((s) => s.size_label === 'Small'); A.large = A.sizes.find((s) => s.size_label === 'Large');
    const s = await ship(A.sized.id, 2, A.small.id, DELIVER); const s2 = await ship(A.sized.id, 1, A.large.id, DELIVER);
    A.smallUnits = await units(s.id); A.largeUnit = (await units(s2.id))[0];
    for (const u of A.smallUnits) { await pi(u.id, { status: 'INSPECTED' }); await pi(u.id, { status: 'AVAILABLE' }); }
    await pi(A.largeUnit.id, { status: 'INSPECTED' });                      // Large stays INSPECTED: not reservable
    assert.equal((await adm('PUT', `/api/artworks/${A.sized.id}`, { show_on_website: true })).status, 200);
  });

  it('D: wrong size, unavailable unit, duplicate reservation and terminal-order changes are refused with no partial change', async () => {
    const o1 = await confirmed([{ artwork_id: A.sized.id, artwork_size_id: A.small.id, quantity: 1 }]);
    const o2 = await confirmed([{ artwork_id: A.sized.id, artwork_size_id: A.small.id, quantity: 1 }]);
    const reserve = (o, unitId) => adm('POST', `/api/admin/order-requests/${o.id}/reserve`, { item_id: o.items[0].id, physical_inventory_id: unitId });
    await refused('Large unit for a Small line (wrong size)', () => reserve(o1, A.largeUnit.id));
    await refused('an INSPECTED (not available) unit', () => reserve(o1, A.largeUnit.id));
    assert.equal((await reserve(o1, A.smallUnits[0].id)).status, 200);
    await refused('the same unit for a second order (duplicate reservation)', () => reserve(o2, A.smallUnits[0].id));
    const f = await adm('PATCH', `/api/admin/order-requests/${o1.id}/status`, { status: 'FULFILLED' }); assert.equal(f.status, 200);
    await refused('re-opening a FULFILLED order', () => adm('PATCH', `/api/admin/order-requests/${o1.id}/status`, { status: 'CONFIRMED' }));
    await refused('releasing a sold unit', () => adm('POST', `/api/admin/order-requests/${o1.id}/release`, { item_id: o1.items[0].id }));
    await refused('fulfilling an order with no reserved unit', () => adm('PATCH', `/api/admin/order-requests/${o2.id}/status`, { status: 'FULFILLED' }));
    await refused('an illegal unit transition (SOLD -> AVAILABLE)', () => pi(A.smallUnits[0].id, { status: 'AVAILABLE' }));
    assert.equal((await adm('PATCH', `/api/admin/order-requests/${o2.id}/status`, { status: 'CANCELLED' })).status, 200);
  });

  it('shipment cancellation: DRAFT and READY_TO_SHIP archive pending units atomically with a reason; a missing reason changes nothing', async () => {
    const art = await mk('Cancel Piece', { price: '2000', sizes: [] });
    for (const prep of [[], [{ status: 'READY_TO_SHIP' }]]) {
      const s = await ship(art.id, 2, null, prep);
      await refused('cancel without a reason', () => adm('PATCH', `/api/admin/shipments/${s.id}`, { status: 'CANCELLED' }), /cancellation_reason/);
      const r = await adm('PATCH', `/api/admin/shipments/${s.id}`, { status: 'CANCELLED', cancellation_reason: `${TAG} cancellation test` });
      assert.equal(r.status, 200, JSON.stringify(r.body));
      const u = await units(s.id); assert.ok(u.length === 2 && u.every((x) => x.status === 'ARCHIVED'), 'units archived, not deleted');
      const mv = await q(`SELECT count(*)::int n FROM inventory_movements WHERE physical_inventory_id = ANY($1) AND movement_type = 'ARCHIVED' AND notes LIKE $2`, [u.map((x) => x.id), `%${TAG} cancellation test%`]);
      assert.equal(mv[0].n, 2, 'one ARCHIVED movement per unit with the reason');
    }
  });

  it('damage and re-inspection: DAMAGED never returns directly to AVAILABLE; a documented new inspection is required; availability follows', async () => {
    const art = await mk('Damage Piece', { price: '2000', sizes: [] });
    const s = await ship(art.id, 1, null, DELIVER); const [u] = await units(s.id);
    await pi(u.id, { status: 'INSPECTED' }); await pi(u.id, { status: 'AVAILABLE' });
    assert.equal((await adm('PUT', `/api/artworks/${art.id}`, { show_on_website: true })).status, 200);
    assert.equal((await api('GET', `/api/artworks/${art.id}`)).body.availability, 'IN_STOCK');
    await refused('damage without notes', () => pi(u.id, { status: 'DAMAGED' }));
    assert.equal((await pi(u.id, { status: 'DAMAGED', condition_notes: `${TAG} cracked in transit` })).status, 200);
    assert.equal((await api('GET', `/api/artworks/${art.id}`)).body.availability, 'UNAVAILABLE', 'a damaged unit is not offerable');
    await refused('DAMAGED -> AVAILABLE directly', () => pi(u.id, { status: 'AVAILABLE' }));
    assert.equal((await pi(u.id, { status: 'INSPECTION_REQUIRED' })).status, 200);
    await refused('recovery without notes', () => pi(u.id, { status: 'INSPECTED' }));
    assert.equal((await pi(u.id, { status: 'INSPECTED', condition_notes: `${TAG} repaired and re-inspected` })).status, 200);
    assert.equal((await pi(u.id, { status: 'AVAILABLE' })).status, 200);
    assert.equal((await api('GET', `/api/artworks/${art.id}`)).body.availability, 'IN_STOCK');
  });

  it('made-to-order inquiry creates no unit and reserves nothing; the public page says Made to Order', async () => {
    const m = await mk('Made To Order', { price: '2500', sizes: [], status: 'MADE_TO_ORDER' });
    assert.equal((await adm('PUT', `/api/artworks/${m.id}`, { show_on_website: true })).status, 200);
    const before = await snap();
    const o = await order([{ artwork_id: m.id, quantity: 1 }]);
    const [line] = await q('SELECT snapshot_availability, inquiry_type, physical_inventory_id, quoted_unit_price::float8 AS p FROM order_request_items WHERE order_request_id = $1', [o.id]);
    assert.deepEqual([line.snapshot_availability, line.inquiry_type, line.physical_inventory_id], ['MADE_TO_ORDER', 'ORDER', null]);
    const after = await snap(); assert.equal(after.pi, before.pi, 'no unit created or changed'); assert.equal(after.mov, before.mov);
    const c = await newPage(browser, { width: 1280 });
    try { await goto(c.page, `/art/${m.id}?geo=US`); assert.match(await c.page.textContent('[data-testid=artwork-availability]'), /Made to Order/i); await shot(c.page, 'A3-staging', 'made-to-order-public'); } finally { await c.context.close(); }
  });

  it('public availability matches the data: only the size with an AVAILABLE unit is In Stock', async () => {
    const pub = (await api('GET', `/api/artworks/${A.sized.id}`)).body;
    const st = Object.fromEntries(pub.sizes.map((s) => [s.size_label, s.availability]));
    assert.equal(st.Large, 'UNAVAILABLE', 'the Large unit is only INSPECTED');
    assert.equal(st.Small, 'IN_STOCK', 'one Small unit is left after the sale in the negative test');
  });

  after(async () => {
    // leave the synthetic records (audit preserved) but hide the artworks again
    for (const id of made) { try { await adm('PUT', `/api/artworks/${id}`, { show_on_website: false }); } catch { /* best effort */ } }
  });
});
