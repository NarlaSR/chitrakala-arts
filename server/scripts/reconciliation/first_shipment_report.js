'use strict';
// First-shipment reconciliation REPORT (read-only). Compares what was physically received (a CSV the owner prepares) with what the
// database already holds, and PROPOSES what has to be done. It never writes: the session is read-only, every statement is a SELECT,
// and nothing it proposes is executed. Owner approval is required for every change, made later through the normal screens.
//
//   $env:PGHOST=...; $env:PGPORT=...; $env:PGUSER=...; $env:PGPASSWORD=...; $env:PGDATABASE=...; $env:PGSSLMODE='require'
//   node scripts/reconciliation/first_shipment_report.js --input received.csv --confirm-target <database name> [--shipment SHIP-2026-001] [--out-dir <folder>]
//
// Connection details come ONLY from the PG* environment variables (never from an argument or a URL). --confirm-target must equal the
// database the session actually connected to, so the report can never silently run against the wrong database.
//
// Input CSV columns (header required; see first_shipment_input_template.csv):
//   artwork_id | sku | title      how the received piece maps to an EXISTING catalogue record (artwork_id preferred; title alone is never enough)
//   size_label                    required for an artwork that has sizes
//   saleable_qty                  number of saleable artworks/sets received (a three-piece set sold as one is quantity 1)
//   pieces_per_set                number of physical pieces in one saleable set (information for the future cost allocation; not stored)
//   shipment_ref, known_status, notes   optional context

const fs = require('node:fs');
const path = require('node:path');

const ACTIVE = ['PENDING_SHIPMENT', 'IN_TRANSIT', 'RECEIVED', 'INSPECTION_REQUIRED', 'INSPECTED', 'AVAILABLE', 'RESERVED', 'SOLD', 'DAMAGED'];
const STATUS_RANK = Object.fromEntries(ACTIVE.map((s, i) => [s, i]));

// ── CSV ──────────────────────────────────────────────────────────────────────────────────────────────────────────
function parseCsv(text) {
  const rows = []; let row = []; let cell = ''; let quoted = false;
  const s = text.replace(/^﻿/, '');
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (quoted) {
      if (c === '"' && s[i + 1] === '"') { cell += '"'; i++; } else if (c === '"') quoted = false; else cell += c;
    } else if (c === '"') quoted = true;
    else if (c === ',') { row.push(cell); cell = ''; }
    else if (c === '\n' || c === '\r') { if (c === '\r' && s[i + 1] === '\n') i++; row.push(cell); rows.push(row); row = []; cell = ''; }
    else cell += c;
  }
  if (cell !== '' || row.length) { row.push(cell); rows.push(row); }
  const nonEmpty = rows.filter((r) => r.some((x) => x.trim() !== ''));
  if (!nonEmpty.length) return [];
  const header = nonEmpty[0].map((h) => h.trim().toLowerCase());
  return nonEmpty.slice(1).map((r, i) => ({ _line: i + 2, ...Object.fromEntries(header.map((h, j) => [h, (r[j] || '').trim()])) }));
}
const csvCell = (v) => { const s = v === null || v === undefined ? '' : String(v); return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };
const toCsv = (columns, rows) => [columns.join(','), ...rows.map((r) => columns.map((c) => csvCell(r[c])).join(','))].join('\r\n') + '\r\n';

const fmt = (counts) => Object.entries(counts).filter(([, n]) => n > 0).map(([s, n]) => `${s}:${n}`).join(' ') || 'none';

/**
 * Builds the report. `client` only needs `.query(text, params)`; every statement here is a SELECT.
 * @returns {{ rows: object[], integrity: object[], shipments: object[], unlisted: object[], summary: object }}
 */
async function buildReport(client, inputRows, { shipmentRef = null } = {}) {
  const q = async (sql, params = []) => (await client.query(sql, params)).rows;
  const rows = [];

  for (const input of inputRows) {
    const out = {
      line: input._line, input_artwork_id: input.artwork_id || '', input_sku: input.sku || '', input_title: input.title || '', input_size: input.size_label || '',
      saleable_qty: input.saleable_qty || '', pieces_per_set: input.pieces_per_set || '', physical_pieces: '',
      matched_artwork_id: '', matched_by: '', catalog_title: '', catalog_status: '', published: '', sku: '', price_inr: '', price_usd: '',
      size_id: '', size_state: '', units_by_status: '', units_active: '', units_in_named_shipment: '', open_order_lines: '',
      outcome: '', proposed_action: '', notes: input.notes || '',
    };
    const problems = [];
    const qty = Number(input.saleable_qty);
    if (!Number.isInteger(qty) || qty < 1) problems.push('saleable_qty must be a whole number of at least 1');
    const pieces = input.pieces_per_set === '' || input.pieces_per_set === undefined ? null : Number(input.pieces_per_set);
    if (pieces !== null && (!Number.isInteger(pieces) || pieces < 1)) problems.push('pieces_per_set must be a whole number of at least 1');
    if (Number.isInteger(qty) && qty >= 1 && pieces !== null && Number.isInteger(pieces) && pieces >= 1) out.physical_pieces = qty * pieces;

    // 1. identify the EXISTING catalogue record. Never create, never guess: title alone is only a REVIEW lead.
    let artwork = null;
    if (input.artwork_id) {
      artwork = (await q('SELECT * FROM artworks WHERE id = $1', [input.artwork_id]))[0] || null;
      out.matched_by = artwork ? 'artwork_id' : '';
      if (!artwork) problems.push(`artwork_id ${input.artwork_id} does not exist`);
      if (artwork && input.sku && artwork.sku && artwork.sku !== input.sku) problems.push(`sku ${input.sku} differs from the record's SKU ${artwork.sku}`);
    } else if (input.sku) {
      const found = await q('SELECT * FROM artworks WHERE sku = $1', [input.sku]);
      if (found.length === 1) { artwork = found[0]; out.matched_by = 'sku'; } else problems.push(found.length ? `sku ${input.sku} matches ${found.length} artworks` : `sku ${input.sku} not found`);
    } else if (input.title) {
      const found = await q('SELECT id, title, sku, status FROM artworks WHERE lower(trim(title)) = lower(trim($1)) ORDER BY id', [input.title]);
      out.matched_by = 'title (lead only)';
      problems.push(found.length ? `title-only match: ${found.map((f) => f.id).join(', ')} — confirm the artwork_id before anything is done` : 'title not found');
      if (found.length === 1) { out.matched_artwork_id = found[0].id; }
    } else problems.push('no artwork_id, sku or title given');

    if (!artwork) {
      out.outcome = 'REVIEW'; out.proposed_action = `REVIEW — ${problems.join('; ')}. No record is created from this row.`;
      rows.push(out); continue;
    }

    out.matched_artwork_id = artwork.id; out.catalog_title = artwork.title; out.catalog_status = artwork.status;
    out.published = artwork.show_on_website ? 'yes' : 'no'; out.sku = artwork.sku || ''; out.price_inr = artwork.price_inr ?? ''; out.price_usd = artwork.price_usd ?? '';
    out.open_order_lines = (await q(`SELECT count(*)::int n FROM order_request_items i JOIN order_requests o ON o.id = i.order_request_id
                                      WHERE i.artwork_id = $1 AND o.status NOT IN ('CANCELLED','FULFILLED')`, [artwork.id]))[0].n;

    // 2. size
    const sizes = await q('SELECT id, size_label FROM artwork_sizes WHERE artwork_id = $1 ORDER BY price, id', [artwork.id]);
    let sizeId = null;
    if (sizes.length) {
      if (!input.size_label) { out.size_state = 'REQUIRED_MISSING'; problems.push(`this artwork has sizes (${sizes.map((s) => s.size_label).join(', ')}); size_label is required`); }
      else {
        const hit = sizes.filter((s) => s.size_label.trim().toLowerCase() === input.size_label.trim().toLowerCase());
        if (hit.length === 1) { sizeId = hit[0].id; out.size_id = sizeId; out.size_state = 'EXISTS'; }
        else { out.size_state = 'NOT_FOUND'; problems.push(`size "${input.size_label}" not found (existing: ${sizes.map((s) => s.size_label).join(', ')}); sizes are never created or renamed by a reconciliation`); }
      }
    } else if (input.size_label) { out.size_state = 'UNEXPECTED'; problems.push(`the artwork has no sizes but size "${input.size_label}" was given`); }
    else out.size_state = 'NOT_APPLICABLE';

    // 3. existing physical units for this artwork + size (units are only ever created through the shipment workflow)
    const sizeFilter = sizes.length ? 'AND artwork_size_id = $2' : 'AND artwork_size_id IS NULL';
    const unitParams = sizes.length ? [artwork.id, sizeId] : [artwork.id];
    const units = (sizes.length && sizeId === null) ? [] : await q(`SELECT status, shipment_id FROM physical_inventory WHERE artwork_id = $1 ${sizeFilter}`, unitParams);
    const byStatus = {}; for (const u of units) byStatus[u.status] = (byStatus[u.status] || 0) + 1;
    out.units_by_status = fmt(byStatus);
    const active = units.filter((u) => u.status !== 'ARCHIVED');
    out.units_active = active.length;
    if (shipmentRef) {
      const inShip = units.filter((u) => u.shipment_id !== null);
      const refs = inShip.length ? (await q('SELECT id, reference_number FROM shipments WHERE id = ANY($1)', [[...new Set(inShip.map((u) => u.shipment_id))]])) : [];
      out.units_in_named_shipment = inShip.filter((u) => refs.find((r) => r.id === u.shipment_id && r.reference_number === (input.shipment_ref || shipmentRef))).length;
    }

    // 4. classify. A made-to-order artwork is not stock-tracked: nothing to reconcile in units.
    if (problems.length || !Number.isInteger(qty) || qty < 1) {
      out.outcome = 'REVIEW'; out.proposed_action = `REVIEW — ${problems.join('; ')}`;
    } else if (artwork.status === 'MADE_TO_ORDER') {
      out.outcome = 'REVIEW'; out.proposed_action = 'REVIEW — the catalogue says MADE_TO_ORDER (stock does not decide its availability). Confirm with the owner whether this piece should be tracked as stock; no status is changed by this report.';
    } else if (active.length === 0) {
      out.outcome = 'ADD_UNITS'; out.proposed_action = `PROPOSE: record ${qty} unit(s) through the shipment workflow (no unit exists yet). Not executed.`;
    } else if (active.length === qty) {
      out.outcome = 'KEEP';
      const known = (input.known_status || '').toUpperCase();
      const lowest = Math.min(...active.map((u) => STATUS_RANK[u.status] ?? 99));
      if (known && STATUS_RANK[known] !== undefined && active.some((u) => u.status !== known)) {
        out.outcome = 'REVIEW'; out.proposed_action = `REVIEW — the quantity matches but the recorded status (${fmt(byStatus)}) differs from the status you reported (${known}). Statuses change only through the inspection workflow, with notes.`;
      } else out.proposed_action = `KEEP — ${qty} unit(s) already recorded (${fmt(byStatus)}); the lowest status is ${ACTIVE[lowest]}.`;
    } else if (active.length < qty) {
      out.outcome = 'ADD_UNITS'; out.proposed_action = `PROPOSE: ${qty - active.length} more unit(s) are needed (${active.length} recorded, ${qty} received). Add them through the shipment workflow; never edit the database. Not executed.`;
    } else {
      out.outcome = 'REVIEW'; out.proposed_action = `REVIEW — ${active.length} units are recorded but only ${qty} received: possible duplicates. Investigate before anything is archived (archiving is a recorded, reasoned action).`;
    }
    rows.push(out);
  }

  // ── database-wide integrity checks (informational; nothing is changed) ───────────────────────────────────────
  const integrity = [];
  const add = (check, severity, found, detail) => integrity.push({ check, severity, found, detail });
  const dupTitles = await q(`SELECT lower(trim(title)) k, count(*)::int n, string_agg(id, ', ' ORDER BY id) ids FROM artworks GROUP BY 1 HAVING count(*) > 1 ORDER BY 1`);
  add('Duplicate artwork titles (possible duplicate catalogue records)', dupTitles.length ? 'REVIEW' : 'OK', dupTitles.length, dupTitles.map((d) => `${d.k}: ${d.ids}`).join(' | '));
  const orphans = await q(`SELECT id, artwork_id, status FROM physical_inventory p WHERE shipment_id IS NOT NULL AND NOT EXISTS (
                             SELECT 1 FROM shipment_items si WHERE si.shipment_id = p.shipment_id AND si.artwork_id = p.artwork_id AND si.artwork_size_id IS NOT DISTINCT FROM p.artwork_size_id)`);
  add('Units whose shipment has no matching manifest line', orphans.length ? 'REVIEW' : 'OK', orphans.length, orphans.slice(0, 20).map((o) => `#${o.id} ${o.artwork_id} ${o.status}`).join(', '));
  const mismatch = await q(`SELECT si.id, si.shipment_id, si.artwork_id, si.quantity,
                                   (SELECT count(*)::int FROM physical_inventory p WHERE p.shipment_id = si.shipment_id AND p.artwork_id = si.artwork_id AND p.artwork_size_id IS NOT DISTINCT FROM si.artwork_size_id AND p.status <> 'ARCHIVED') AS units
                            FROM shipment_items si`);
  const bad = mismatch.filter((m) => m.quantity !== m.units);
  add('Manifest lines whose quantity differs from their active units', bad.length ? 'REVIEW' : 'OK', bad.length, bad.slice(0, 20).map((m) => `item #${m.id} (${m.artwork_id}): quantity ${m.quantity}, units ${m.units}`).join('; '));
  const noSizeUnits = await q(`SELECT p.artwork_id, count(*)::int n FROM physical_inventory p WHERE p.artwork_size_id IS NULL AND p.status <> 'ARCHIVED'
                               AND EXISTS (SELECT 1 FROM artwork_sizes s WHERE s.artwork_id = p.artwork_id) GROUP BY p.artwork_id ORDER BY 1`);
  add('Units without a size on an artwork that is sold in sizes (never offered to customers)', noSizeUnits.length ? 'REVIEW' : 'OK', noSizeUnits.length, noSizeUnits.map((n) => `${n.artwork_id}: ${n.n}`).join(', '));
  const sizedUnitsUnsized = await q(`SELECT p.artwork_id, count(*)::int n FROM physical_inventory p WHERE p.artwork_size_id IS NOT NULL AND p.status <> 'ARCHIVED'
                                     AND NOT EXISTS (SELECT 1 FROM artwork_sizes s WHERE s.artwork_id = p.artwork_id) GROUP BY p.artwork_id`);
  add('Units carrying a size although the artwork no longer has sizes', sizedUnitsUnsized.length ? 'REVIEW' : 'OK', sizedUnitsUnsized.length, sizedUnitsUnsized.map((n) => `${n.artwork_id}: ${n.n}`).join(', '));
  const noSku = await q(`SELECT id FROM artworks WHERE show_on_website = true AND status IN ('IN_STOCK','MADE_TO_ORDER') AND (sku IS NULL OR sku = '') ORDER BY id`);
  add('Public artworks without a SKU (a SKU is generated by the application on the next save; never typed by hand)', noSku.length ? 'INFO' : 'OK', noSku.length, noSku.slice(0, 30).map((a) => a.id).join(', '));
  const rowsListed = new Set(rows.filter((r) => r.matched_artwork_id).map((r) => r.matched_artwork_id));
  const unlisted = (await q(`SELECT a.id, a.title, a.status, count(p.id)::int units, string_agg(DISTINCT p.status, ',') statuses
                             FROM artworks a JOIN physical_inventory p ON p.artwork_id = a.id AND p.status <> 'ARCHIVED' GROUP BY a.id, a.title, a.status ORDER BY a.id`))
    .filter((u) => !rowsListed.has(u.id));
  add('Artworks that already have active units but are NOT in the received list', unlisted.length ? 'REVIEW' : 'OK', unlisted.length, unlisted.slice(0, 30).map((u) => `${u.id} (${u.units}: ${u.statuses})`).join('; '));

  const shipments = await q(`SELECT s.id, s.reference_number, s.status, s.carrier, s.shipped_date::text shipped_date, s.delivered_date::text delivered_date,
                                    (SELECT count(*)::int FROM shipment_items i WHERE i.shipment_id = s.id) items,
                                    (SELECT count(*)::int FROM physical_inventory p WHERE p.shipment_id = s.id) units,
                                    (SELECT string_agg(st || ':' || n, ' ' ORDER BY st) FROM (SELECT p.status st, count(*) n FROM physical_inventory p WHERE p.shipment_id = s.id GROUP BY p.status) x) unit_statuses
                             FROM shipments s ${shipmentRef ? 'WHERE s.reference_number = $1' : ''} ORDER BY s.id`, shipmentRef ? [shipmentRef] : []);
  if (shipmentRef && !shipments.length) add(`Shipment ${shipmentRef} exists`, 'REVIEW', 1, 'no such shipment: its history is not invented by this report');
  const totals = await q(`SELECT (SELECT count(*)::int FROM artworks) artworks, (SELECT count(*)::int FROM artwork_sizes) sizes, (SELECT count(*)::int FROM physical_inventory) units,
                                 (SELECT count(*)::int FROM inventory_movements) movements, (SELECT count(*)::int FROM order_requests) orders, (SELECT count(*)::int FROM shipments) shipments`);

  const outcomes = {}; for (const r of rows) outcomes[r.outcome] = (outcomes[r.outcome] || 0) + 1;
  return { rows, integrity, shipments, unlisted, summary: { outcomes, rows: rows.length, totals: totals[0], physical_pieces: rows.reduce((n, r) => n + (Number(r.physical_pieces) || 0), 0) } };
}

const ROW_COLUMNS = ['line', 'input_artwork_id', 'input_sku', 'input_title', 'input_size', 'saleable_qty', 'pieces_per_set', 'physical_pieces', 'matched_artwork_id', 'matched_by', 'catalog_title', 'catalog_status',
  'published', 'sku', 'price_inr', 'price_usd', 'size_id', 'size_state', 'units_by_status', 'units_active', 'units_in_named_shipment', 'open_order_lines', 'outcome', 'proposed_action', 'notes'];

function renderMarkdown(report, meta) {
  const { rows, integrity, shipments, summary } = report;
  const L = [];
  L.push('# First-shipment reconciliation report (READ-ONLY, PROPOSED CHANGES ONLY)', '');
  L.push(`Generated ${meta.at} · database \`${meta.database}\` (host \`${meta.host}\`) · input \`${meta.input}\` · session read-only: ${meta.readOnly ? 'yes' : 'NO'}`, '');
  L.push('**Nothing in this report has been executed.** Every "PROPOSE" line is a suggestion for the owner to approve; changes are made later through the normal screens (shipment workflow for units, Dashboard for catalogue edits), never by editing the database. No artwork, SKU, size, price, image, order or shipment was created, changed or removed.', '');
  L.push('## Summary', '');
  L.push(`| Received lines | ${summary.rows} |`, '|---|---|');
  for (const [k, v] of Object.entries(summary.outcomes)) L.push(`| ${k} | ${v} |`);
  L.push(`| Physical pieces (sum of quantity × pieces per set) | ${summary.physical_pieces} |`, '');
  L.push(`Database totals: ${Object.entries(summary.totals).map(([k, v]) => `${k} ${v}`).join(' · ')}`, '');
  L.push('## Lines', '', '| Line | Artwork | Size | Qty | Pieces | Recorded units | Outcome | Proposed action |', '|---|---|---|---|---|---|---|---|');
  for (const r of rows) L.push(`| ${r.line} | ${(r.matched_artwork_id || r.input_artwork_id || r.input_title || '—')} ${r.catalog_title ? '— ' + r.catalog_title : ''} | ${r.input_size || '—'} | ${r.saleable_qty} | ${r.physical_pieces || '—'} | ${r.units_by_status || '—'} | **${r.outcome}** | ${r.proposed_action.replace(/\|/g, '/')} |`);
  L.push('', '## Database integrity checks', '', '| Check | Result | Found | Detail |', '|---|---|---|---|');
  for (const i of integrity) L.push(`| ${i.check} | ${i.severity} | ${i.found} | ${String(i.detail).replace(/\|/g, '/')} |`);
  L.push('', '## Shipments', '', '| Id | Reference | Status | Carrier | Shipped | Delivered | Items | Units | Unit statuses |', '|---|---|---|---|---|---|---|---|---|');
  for (const s of shipments) L.push(`| ${s.id} | ${s.reference_number} | ${s.status} | ${s.carrier || '—'} | ${s.shipped_date || 'Not recorded'} | ${s.delivered_date || 'Not recorded'} | ${s.items} | ${s.units} | ${s.unit_statuses || '—'} |`);
  L.push('', '## Reading this report', '',
    '* **KEEP** — the record already matches what was received. **ADD_UNITS** — units are missing: record them through the shipment workflow. **REVIEW** — something is unclear or conflicting: the owner decides; nothing is guessed.',
    '* A set sold as one artwork is **one** saleable unit; "pieces per set" only feeds the future shipping-cost allocation (P1) and is not stored.',
    '* Real dates are never invented: a shipment or inspection date that is not known stays "Not recorded".');
  return L.join('\n') + '\n';
}

async function main() {
  const args = process.argv.slice(2);
  const get = (n) => { const i = args.indexOf(`--${n}`); return i >= 0 ? args[i + 1] : null; };
  const input = get('input'); const confirm = get('confirm-target'); const shipmentRef = get('shipment');
  const outDir = get('out-dir') || require('../lib/artifactPaths').artifactDir('Worksheets');   // standard artifact location (was ./reconciliation-output)
  if (!input || !confirm) { console.error('Usage: node first_shipment_report.js --input received.csv --confirm-target <database name> [--shipment REF] [--out-dir folder]\nConnection: PGHOST PGPORT PGUSER PGPASSWORD PGDATABASE (PGSSLMODE) environment variables only.'); process.exit(2); }
  if (process.env.DATABASE_URL && !process.env.PGDATABASE) console.warn('Note: DATABASE_URL is ignored on purpose; set the PG* variables.');
  const { Pool } = require('pg');
  const pool = new Pool({ max: 1, options: '-c default_transaction_read_only=on -c statement_timeout=30000' });
  const client = await pool.connect();
  try {
    const target = (await client.query('select current_database() d, coalesce(inet_server_addr()::text, \'local\') h, current_setting(\'transaction_read_only\') ro')).rows[0];
    if (target.d !== confirm) { console.error(`Refusing: connected to database "${target.d}" but --confirm-target says "${confirm}".`); process.exit(3); }
    if (target.ro !== 'on') { console.error('Refusing: the session is not read-only.'); process.exit(3); }
    await client.query('BEGIN READ ONLY');
    const report = await buildReport(client, parseCsv(fs.readFileSync(input, 'utf8')), { shipmentRef });
    await client.query('ROLLBACK');
    fs.mkdirSync(outDir, { recursive: true });
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const meta = { at: new Date().toISOString(), database: target.d, host: target.h, input: path.basename(input), readOnly: true };
    fs.writeFileSync(path.join(outDir, `first-shipment-reconciliation-${stamp}.csv`), toCsv(ROW_COLUMNS, report.rows));
    fs.writeFileSync(path.join(outDir, `first-shipment-reconciliation-${stamp}.md`), renderMarkdown(report, meta));
    console.log(`Report written to ${outDir} (${report.rows.length} lines: ${JSON.stringify(report.summary.outcomes)}). Nothing was changed.`);
  } finally { client.release(); await pool.end(); }
}

if (require.main === module) main().catch((e) => { console.error('ERROR:', e.message); process.exit(1); });
module.exports = { parseCsv, buildReport, renderMarkdown, toCsv, ROW_COLUMNS };
