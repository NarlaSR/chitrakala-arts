'use strict';
// V3 of the first-shipment reconciliation worksheet: refreshes the catalogue part from CURRENT production (READ-ONLY) and keeps every V2 user entry.
//   cd tools\worksheet
//   node build_v3.js --v2 "<...>_V2.xlsx" --production-host <host> --production-db <db> --staging-host <staging host> --verified-in-railway --config-file ..\..\server\.env.production.local
//
// Database: same guard as run_production_audit.js / build_worksheet.js (attestation flag, exact host+database, staging refused, server-enforced read-only session,
// write probe refused, BEGIN READ ONLY ... ROLLBACK, SELECT only). It reads artwork/size/inventory columns, thumbnails and COUNTS of references; no customer data.
// Workbook: the V2 file is only READ (refused while open in Excel, never overwritten; sha256 proved unchanged). Records are matched by Artwork ID + Size ID ONLY,
// never by title. A V2 row with no current (Artwork ID, Size ID) match is MOVED, with all its entries, to "Requires Reconciliation"; nothing is recreated and no
// substitute ID is assigned. Existing artwork, inventory and statuses are never changed by this tool.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');
const SERVER = path.join(__dirname, '..', '..', 'server');
const dotenv = require(path.join(SERVER, 'node_modules', 'dotenv'));
const { Client } = require(path.join(SERVER, 'node_modules', 'pg'));
const sharp = require(path.join(SERVER, 'node_modules', 'sharp'));
const ExcelJS = require('exceljs');
const JSZip = require('jszip');

const args = process.argv.slice(2);
const get = (n, d = null) => { const i = args.indexOf(`--${n}`); return i >= 0 ? args[i + 1] : d; };
const stop = (m) => { console.error('STOP: ' + m); process.exit(3); };
const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');

// ── inputs and guards ────────────────────────────────────────────────────────────────────────────────────────────────────────
const v2Path = get('v2'); if (!v2Path || !/_V2\.xlsx$/i.test(v2Path)) stop('--v2 <path to the ..._V2.xlsx workbook> is required.');
if (!fs.existsSync(v2Path)) stop('V2 workbook not found.');
const v2Dir = path.dirname(path.resolve(v2Path)); const v2Base = path.basename(v2Path);
if (fs.existsSync(path.join(v2Dir, '~$' + v2Base))) stop('the V2 workbook is OPEN in Excel (lock file present). Close it first. Nothing was read.');
try { fs.closeSync(fs.openSync(v2Path, 'r+')); } catch (e) { stop('V2 cannot be opened exclusively (' + e.code + '): close it in Excel.'); }
const outFile = path.join(path.resolve(get('out-dir') || v2Dir), v2Base.replace(/_V2\.xlsx$/i, '_V3.xlsx'));
if (fs.existsSync(outFile)) stop('the V3 file already exists and will not be overwritten: ' + outFile);
const host = get('production-host'); const dbName = get('production-db'); const stagingHost = get('staging-host');
if (!host || !dbName || !stagingHost) stop('--production-host, --production-db and --staging-host are required.');
if (!args.includes('--verified-in-railway')) stop('--verified-in-railway is required.');
const cfg = path.resolve(SERVER, get('config-file', '.env.production.local'));
if (!cfg.startsWith(SERVER + path.sep) || spawnSync('git', ['check-ignore', '-q', cfg], { cwd: SERVER }).status !== 0) stop('the config file must be inside server/ and Git-ignored.');
const url = new URL(dotenv.parse(fs.readFileSync(cfg)).DATABASE_URL || 'postgresql://none');
if (url.hostname !== host || url.pathname.slice(1) !== dbName) stop('the config does not match the stated production host/database.');
if (url.hostname === stagingHost) stop('the config points at the STAGING host.');
if (['localhost', '127.0.0.1', '::1'].includes(url.hostname)) stop('a local database is not production.');

const USER_COLS = [13, 14, 15, 16, 17, 20, 21, 22, 23, 24];     // M N O P Q  T U V W X  (everything the owner types)
const has = (v) => v !== null && v !== undefined && v !== '';
const colL = (n) => (n > 26 ? String.fromCharCode(64 + Math.floor((n - 1) / 26)) : '') + String.fromCharCode(65 + ((n - 1) % 26));
const isSetSize = (s) => /set of \d+|\d+[- ]piece|\bset\b|\bpair\b/i.test(s || '');
const isMultiTitle = (s) => /\d[- ]piece|\d[- ]panel|\bset of \d+|\bset\b|\bpair\b/i.test(s || '');
const isSetTitle = (s) => isMultiTitle(s) || /coaster|tray/i.test(s || '');
const plain = (v) => (v && typeof v === 'object' ? (v.richText ? v.richText.map((t) => t.text).join('') : v.result !== undefined ? v.result : v.text !== undefined ? v.text : JSON.stringify(v)) : v);

(async () => {
  const v2Hash = sha(fs.readFileSync(v2Path));

  // ── 1. current production, READ-ONLY ───────────────────────────────────────────────────────────────────────────────────────
  const c = new Client({ connectionString: url.toString(), options: '-c default_transaction_read_only=on -c statement_timeout=120000', ssl: { rejectUnauthorized: false } });
  await c.connect();
  const id = (await c.query("select current_database() d, current_setting('transaction_read_only') ro, version() v")).rows[0];
  if (id.d !== dbName || id.ro !== 'on') stop('identity or read-only check failed.');
  let refused = false; try { await c.query('create temp table _probe(x int)'); } catch (e) { refused = /read-only transaction/i.test(e.message); }
  if (!refused) stop('the write probe was NOT refused.');
  await c.query('BEGIN READ ONLY');
  const stag = (await c.query("select count(*)::int n from shipments where reference_number like 'STAG-%'")).rows[0].n;
  if (stag) stop('a staging-style shipment exists: this does not look like production.');
  const rows = (await c.query(`
    SELECT a.id AS artwork_id, coalesce(a.sku,'') AS sku, a.title, a.category, a.status, a.show_on_website AS public, a.created_at, a.image_data, a.image,
           s.id AS size_id, coalesce(s.size_label,'') AS size_label,
           (SELECT count(*) FROM physical_inventory p WHERE p.artwork_id = a.id AND p.artwork_size_id IS NOT DISTINCT FROM s.id AND p.status <> 'ARCHIVED')::int AS units_active,
           coalesce((SELECT string_agg(st || ':' || n, ' ' ORDER BY st) FROM (SELECT p.status st, count(*) n FROM physical_inventory p WHERE p.artwork_id = a.id AND p.artwork_size_id IS NOT DISTINCT FROM s.id GROUP BY p.status) x), '') AS units_by_status,
           (SELECT count(*) FROM physical_inventory p WHERE p.artwork_id = a.id AND p.artwork_size_id IS NOT DISTINCT FROM s.id AND p.status = 'AVAILABLE')::int AS units_available
    FROM artworks a LEFT JOIN artwork_sizes s ON s.artwork_id = a.id
    ORDER BY a.created_at DESC, a.id, s.price, s.id`)).rows;
  const shipments = (await c.query(`
    SELECT s.reference_number, s.status, i.id AS item_id, i.artwork_id, i.artwork_size_id, i.quantity, (a.id IS NOT NULL) AS artwork_exists, coalesce(a.title, '(artwork no longer exists)') AS title,
           (SELECT count(*) FROM physical_inventory p WHERE p.shipment_id = s.id AND p.artwork_id = i.artwork_id AND p.artwork_size_id IS NOT DISTINCT FROM i.artwork_size_id)::int AS units,
           (SELECT string_agg(DISTINCT p.status, ',') FROM physical_inventory p WHERE p.shipment_id = s.id AND p.artwork_id = i.artwork_id) AS unit_status,
           (SELECT count(*) FROM artwork_sizes z WHERE z.artwork_id = i.artwork_id)::int AS sizes_now
    FROM shipments s JOIN shipment_items i ON i.shipment_id = s.id LEFT JOIN artworks a ON a.id = i.artwork_id ORDER BY s.id, i.id`)).rows;
  const orderLines = (await c.query(`SELECT count(*)::int AS lines, count(*) FILTER (WHERE artwork_id IS NULL)::int AS lines_artwork_gone, count(*) FILTER (WHERE physical_inventory_id IS NOT NULL)::int AS reserved FROM order_request_items`)).rows[0];
  const unitsTotal = (await c.query(`SELECT count(*)::int AS units, count(*) FILTER (WHERE status='PENDING_SHIPMENT')::int AS pending FROM physical_inventory`)).rows[0];
  const sizeIdsNow = new Set((await c.query('select id from artwork_sizes')).rows.map((r) => String(r.id)));
  await c.query('ROLLBACK'); await c.end();
  const curArtworks = new Set(rows.map((r) => r.artwork_id));
  console.log(`Production (read-only): ${curArtworks.size} artworks, ${rows.length} artwork x size rows; SHIP: ${[...new Set(shipments.map((s) => s.reference_number + ' ' + s.status))].join(', ')}; units ${unitsTotal.units} (${unitsTotal.pending} pending)`);

  // ── 2. V2 workbook: records and photographs (package level = ground truth) ────────────────────────────────────────────
  const wb = new ExcelJS.Workbook(); await wb.xlsx.readFile(v2Path);
  const old = wb.getWorksheet('Reconciliation'); if (!old) stop('V2 has no Reconciliation sheet.');
  const hdr = old.getRow(1).values.slice(1);
  if (hdr.length < 27 || !/Arrival batch/i.test(String(hdr[19])) || !/Received in first shipment/i.test(String(hdr[12]))) stop('the Reconciliation sheet does not have the V2 layout.');
  const zip = await JSZip.loadAsync(fs.readFileSync(v2Path));
  const dn = Object.keys(zip.files).filter((n) => /^xl\/drawings\/drawing\d+\.xml$/.test(n)); if (dn.length !== 1) stop('unexpected drawing layout in V2.');
  const drawing = await zip.files[dn[0]].async('string'); const rels = await zip.files[dn[0].replace('drawings/', 'drawings/_rels/') + '.rels'].async('string');
  const rid = {}; for (const m of rels.matchAll(/<Relationship [^>]*?>/g)) rid[/Id="([^"]+)"/.exec(m[0])[1]] = /Target="([^"]+)"/.exec(m[0])[1].replace('../', 'xl/');
  const v2Photo = new Map();                                                                  // sheet row (1-based) -> Buffer
  for (const a of drawing.matchAll(/<xdr:(oneCellAnchor|twoCellAnchor)[^>]*>(.*?)<\/xdr:\1>/gs)) v2Photo.set(+/<xdr:row>(\d+)</.exec(a[2])[1] + 1, await zip.files[rid[/r:embed="([^"]+)"/.exec(a[2])[1]]].async('nodebuffer'));

  const v2Rows = [];
  old.eachRow((row, i) => { if (i < 2 || !has(row.getCell(4).value)) return;
    const v = []; for (let k = 1; k <= 27; k++) v[k] = row.getCell(k).value;
    v2Rows.push({ row: i, aid: String(plain(v[4])), sid: has(plain(v[7])) ? String(plain(v[7])) : '', v, photo: v2Photo.get(i) || null }); });
  const keyOf = (a, s) => `${a}|${s}`;
  const curByKey = new Map(rows.map((x) => [keyOf(x.artwork_id, x.size_id == null ? '' : String(x.size_id)), x]));
  const v2ByKey = new Map(v2Rows.map((r) => [keyOf(r.aid, r.sid), r]));
  if (v2ByKey.size !== v2Rows.length) stop('V2 has duplicate (Artwork ID, Size ID) rows: refusing to guess.');
  const v2Artworks = new Set(v2Rows.map((r) => r.aid));

  // ── 3. classify (Artwork ID + Size ID only) ────────────────────────────────────────────────────────────────────────────
  const surviving = []; const requires = []; const added = [];
  for (const r of v2Rows) {
    const cur = curByKey.get(keyOf(r.aid, r.sid));
    if (cur) { surviving.push({ r, cur }); continue; }
    const same = rows.filter((x) => x.artwork_id === r.aid);
    let why; let kind;
    if (!same.length) { kind = 'ARTWORK_DELETED'; why = 'The Artwork ID no longer exists in production (artwork removed).'; }
    else if (r.sid === '') { kind = 'SIZE_RELATIONSHIP'; why = 'In V2 this artwork had no sizes; it now has sizes. Choose which current size, if any, this entry belongs to.'; }
    else if (same.every((x) => x.size_id == null)) { kind = 'SIZE_RELATIONSHIP'; why = `Size ID ${r.sid} no longer exists and the artwork now has no sizes.`; }
    else { kind = 'SIZE_RELATIONSHIP'; why = `Size ID ${r.sid} no longer exists for this artwork (size removed or replaced).`; }
    requires.push({ r, kind, why, current: same.map((x) => `${x.size_id == null ? '(no sizes)' : 'Size ID ' + x.size_id + ': ' + x.size_label} [${x.status}${x.public ? '' : ', hidden'}]`).join('; ') });
  }
  for (const x of rows) { const k = keyOf(x.artwork_id, x.size_id == null ? '' : String(x.size_id)); if (!v2ByKey.has(k)) added.push({ x, kind: v2Artworks.has(x.artwork_id) ? 'NEW_SIZE' : 'NEW_ARTWORK' }); }

  // SUGGESTIONS only (never applied): a moved size row and a new size row of the SAME Artwork ID with the SAME size label (or the artwork's only size now)
  const normLabel = (s) => String(s || '').toLowerCase().replace(/[\s"'“”‘’″]/g, '');
  for (const e of requires) {
    const same = added.filter((a) => a.kind === 'NEW_SIZE' && a.x.artwork_id === e.r.aid); e.cand = null; e.how = '';
    if (e.r.sid === '') { if (same.length === 1) { e.cand = same[0]; e.how = 'the artwork now has exactly one size'; } }
    else { const m = same.filter((a) => normLabel(a.x.size_label) === normLabel(plain(e.r.v[6]))); if (m.length === 1) { e.cand = m[0]; e.how = 'same Artwork ID and same size label'; } }
    if (e.cand) (e.cand.pred = e.cand.pred || []).push(e.r.row);
  }

  // thumbnails of the CURRENT images
  const thumb = async (x) => { if (!x.image_data) return null; try { return await sharp(x.image_data).rotate().resize(110, 110, { fit: 'inside', background: '#ffffff' }).jpeg({ quality: 70 }).toBuffer(); } catch { return null; } };
  const thumbs = new Map(); for (const x of rows) if (!thumbs.has(x.artwork_id)) thumbs.set(x.artwork_id, await thumb(x));
  const imgNote = (x) => thumbs.get(x.artwork_id) ? 'embedded (stored image)' : x.image_data ? 'IMAGE UNREADABLE' : /^https?:/.test(x.image || '') ? 'URL only - not embedded' : 'NO IMAGE';

  // modified fields on surviving rows
  const pubYN = (b) => (b ? 'Yes' : 'No');
  const changes = [];
  for (const { r, cur } of surviving) {
    const d = [];
    const cmp = (label, a, b) => { if (String(a ?? '') !== String(b ?? '')) d.push(`${label}: "${a ?? ''}" -> "${b ?? ''}"`); };
    cmp('title', plain(r.v[2]), cur.title); cmp('category', plain(r.v[3]), cur.category); cmp('SKU', plain(r.v[5]), cur.sku); cmp('size', plain(r.v[6]), cur.size_label || '(no sizes)');
    cmp('status', plain(r.v[8]), cur.status); cmp('public', plain(r.v[9]), pubYN(cur.public)); cmp('existing units', plain(r.v[11]), cur.units_active); cmp('units by status', plain(r.v[12]), cur.units_by_status);
    const nt = thumbs.get(cur.artwork_id); if (r.photo && nt && sha(r.photo) !== sha(nt)) d.push('photograph changed'); if (r.photo && !nt) d.push('photograph no longer available');
    if (!r.photo && nt) d.push('photograph now available');
    const hidden = String(plain(r.v[9])) === 'Yes' && !cur.public; const published = String(plain(r.v[9])) === 'No' && cur.public;
    changes.push({ r, cur, d, hidden, published });
  }
  const changed = changes.filter((x) => x.d.length); const hiddenNow = changes.filter((x) => x.hidden); const publishedNow = changes.filter((x) => x.published);
  const deletedIds = [...new Set(requires.filter((q) => q.kind === 'ARTWORK_DELETED').map((q) => q.r.aid))];
  const userRows = v2Rows.filter((r) => USER_COLS.some((k) => has(plain(r.v[k]))));
  const blockers = requires.filter((q) => plain(q.r.v[13]) === 'Yes');

  // ── 4. rebuild the catalogue sheets inside the loaded V2 workbook (other sheets untouched) ───────────────────────────────
  const tpl = { hdr: [], width: [], style: [], dv: [], numFmt: [] };
  for (let k = 1; k <= 27; k++) { const hc = old.getRow(1).getCell(k); tpl.hdr[k] = { value: hc.value, style: JSON.parse(JSON.stringify(hc.style || {})) }; tpl.width[k] = old.getColumn(k).width; const dc = old.getRow(2).getCell(k); tpl.style[k] = JSON.parse(JSON.stringify(dc.style || {})); tpl.dv[k] = dc.dataValidation ? JSON.parse(JSON.stringify(dc.dataValidation)) : null; }
  const fR = old.getCell('R2').formula; const fY = old.getCell('Y2').formula; const fZ = old.getCell('Z2').formula; const fAA = old.getCell('AA2').formula;
  if (!fR || !fY || !fZ || !fAA) stop('could not read the V2 row formulas (R, Y, Z, AA).');
  const trD = (f, r) => f.replace(/(\$[A-Z]{1,2})2\b/g, `$1${r}`);          // $-anchored refs only (text such as "V2 data" is untouched)
  const trR = (f, r) => f.replace(/\b([MNK])2\b/g, `$1${r}`);
  const oldViews = JSON.parse(JSON.stringify(old.views)); const orderNo = old.orderNo;
  const oldAvail = wb.getWorksheet('Availability review'); const oldSets = wb.getWorksheet('Sets and individual'); const oldOC = wb.getWorksheet('Owner confirmations'); const oldAB = wb.getWorksheet('Arrival batches');
  if (!oldAvail || !oldSets || !oldOC || !oldAB) stop('V2 is missing one of its sheets.');
  const orders = { avail: oldAvail.orderNo, sets: oldSets.orderNo, oc: oldOC.orderNo };

  // keep what the owner typed on the sheets that are regenerated
  const availDecisions = new Map(); oldAvail.eachRow((row, i) => { if (i > 1 && (has(row.getCell(10).value) || has(row.getCell(11).value))) availDecisions.set(keyOf(plain(row.getCell(1).value), has(row.getCell(6).value) ? String(plain(row.getCell(6).value)) : ''), { cells: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11].map((k) => row.getCell(k).value) }); });
  const availDV = oldAvail.getRow(2).getCell(10).dataValidation ? JSON.parse(JSON.stringify(oldAvail.getRow(2).getCell(10).dataValidation)) : { type: 'list', allowBlank: true, formulae: ['"Stock will be recorded (received),Physically held - review,Reproducible - candidate for Made to Order (needs separate approval),Not physically held - review,Keep as is"'] };
  const availHdr = []; for (let k = 1; k <= 11; k++) { const hc = oldAvail.getRow(1).getCell(k); availHdr[k] = { value: hc.value, style: JSON.parse(JSON.stringify(hc.style || {})), width: oldAvail.getColumn(k).width }; }
  const setsDecisions = new Map(); oldSets.eachRow((row, i) => { if (i > 1 && has(row.getCell(1).value) && (has(row.getCell(6).value) || has(row.getCell(7).value))) setsDecisions.set(`${plain(row.getCell(1).value)}|${plain(row.getCell(3).value)}`, [1, 2, 3, 4, 5, 6, 7].map((k) => row.getCell(k).value)); });
  const setsHdr = []; for (let k = 1; k <= 7; k++) { const hc = oldSets.getRow(1).getCell(k); setsHdr[k] = { value: hc.value, style: JSON.parse(JSON.stringify(hc.style || {})), width: oldSets.getColumn(k).width }; }
  const setsDV = oldSets.getRow(2).getCell(6).dataValidation ? JSON.parse(JSON.stringify(oldSets.getRow(2).getCell(6).dataValidation)) : null;
  const ocHdr = []; for (let k = 1; k <= 3; k++) { const hc = oldOC.getRow(1).getCell(k); ocHdr[k] = { value: hc.value, style: JSON.parse(JSON.stringify(hc.style || {})), width: oldOC.getColumn(k).width }; }

  for (const nm of ['Reconciliation', 'Availability review', 'Sets and individual', 'Owner confirmations']) wb.removeWorksheet(wb.getWorksheet(nm).id);
  wb.media.length = 0;                                                                         // the old pictures are re-embedded below (current ones, and V2's own for moved rows)
  const NEWFILL = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFDDEBF7' } };
  const STALE = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFEDEDED' } };
  const BAD = { type: 'pattern', pattern: 'solid', bgColor: { argb: 'FFFCE4D6' } };
  const RMAX = 500;

  const setHeader = (ws, extra) => { for (let k = 1; k <= 27; k++) { const cell = ws.getRow(1).getCell(k); cell.value = tpl.hdr[k].value; cell.style = JSON.parse(JSON.stringify(tpl.hdr[k].style)); ws.getColumn(k).width = tpl.width[k]; }
    extra.forEach(([text, w], i) => { const cell = ws.getRow(1).getCell(28 + i); cell.value = text; cell.font = { bold: true }; cell.alignment = { wrapText: true, vertical: 'middle' }; cell.fill = NEWFILL; ws.getColumn(28 + i).width = w; });
    ws.getRow(1).height = 48; };
  const styleRow = (ws, r) => { const row = ws.getRow(r); row.height = 84; for (let k = 1; k <= 27; k++) { row.getCell(k).style = JSON.parse(JSON.stringify(tpl.style[k])); if (tpl.dv[k]) row.getCell(k).dataValidation = JSON.parse(JSON.stringify(tpl.dv[k])); } row.alignment = { vertical: 'middle', wrapText: true }; };
  const setUser = (ws, r, v) => { for (const k of USER_COLS) if (has(plain(v[k]))) ws.getRow(r).getCell(k).value = v[k]; };
  const setFormulas = (ws, r) => { ws.getRow(r).getCell(18).value = { formula: trR(fR, r) }; ws.getRow(r).getCell(25).value = { formula: trD(fY, r) }; ws.getRow(r).getCell(26).value = { formula: trD(fZ, r) }; };

  // main sheet
  const ws = wb.addWorksheet('Reconciliation', { views: oldViews }); ws.orderNo = orderNo;
  setHeader(ws, [['NEW V3: Change since V2', 40], ['NEW V3: Row in V2', 9]]);
  let r = 2; const embeddedRows = [];
  for (const x of rows) {
    const k = keyOf(x.artwork_id, x.size_id == null ? '' : String(x.size_id)); const m = v2ByKey.get(k); const row = ws.getRow(r);
    styleRow(ws, r);
    [null, x.title, x.category, x.artwork_id, x.sku, x.size_label || '(no sizes)', x.size_id || '', x.status, pubYN(x.public), x.created_at ? new Date(x.created_at).toISOString().slice(0, 10) : '', x.units_active, x.units_by_status].forEach((val, i) => { if (i > 0) row.getCell(i + 1).value = val; });
    row.getCell(19).value = imgNote(x);
    if (m) setUser(ws, r, m.v);
    setFormulas(ws, r); row.getCell(27).value = { formula: trD(fAA, r) };
    const ch = changes.find((q) => q.r === m); const addedInfo = added.find((q) => q.x === x);
    row.getCell(28).value = addedInfo ? (addedInfo.kind === 'NEW_ARTWORK' ? 'NEW artwork since V2' : 'NEW size on an artwork already in V2' + (addedInfo.pred ? `; possible predecessor: V2 row ${addedInfo.pred.join(', ')} (see Requires Reconciliation; not applied)` : '')) : (ch && ch.d.length ? 'CHANGED: ' + ch.d.join('; ') : 'No change');
    row.getCell(29).value = m ? m.row : '';
    if ((addedInfo || (ch && ch.d.length)) ) row.getCell(28).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFFFF2CC' } };
    const t = thumbs.get(x.artwork_id); if (t) { const imageId = wb.addImage({ buffer: t, extension: 'jpeg' }); ws.addImage(imageId, { tl: { col: 0.1, row: r - 1 + 0.08 }, ext: { width: 86, height: 80 }, editAs: 'oneCell' }); embeddedRows.push(r); }
    r++;
  }
  ws.autoFilter = { from: 'A1', to: { row: 1, column: 29 } };
  ws.addConditionalFormatting({ ref: `AA2:AA${RMAX}`, rules: [{ type: 'expression', formulae: ['LEN($AA2)>0'], style: { fill: BAD } }] });

  // Requires Reconciliation
  const rq = wb.addWorksheet('Requires Reconciliation', { properties: { tabColor: { argb: 'FFF4B183' } }, views: [{ state: 'frozen', ySplit: 1, xSplit: 3 }] }); rq.orderNo = orderNo + 0.1;
  setHeader(rq, [['NEW V3: Why this needs reconciliation', 46], ['NEW V3: Blocker?', 14], ['NEW V3: Row in V2', 9], ['NEW V3: Current production records for the SAME Artwork ID (listed for your review; NOT matched automatically)', 60], ['NEW V3: Possible current match (SUGGESTION ONLY, NOT applied: nothing was moved to it)', 52]]);
  const ordered = [...requires].sort((a, b) => (plain(b.r.v[13]) === 'Yes') - (plain(a.r.v[13]) === 'Yes') || (USER_COLS.some((k) => has(plain(b.r.v[k]))) - USER_COLS.some((k) => has(plain(a.r.v[k])))) || a.r.row - b.r.row);
  let q = 2; for (const e of ordered) {
    const row = rq.getRow(q); styleRow(rq, q);
    for (let k = 1; k <= 19; k++) if (k !== 1 && k !== 18 && has(plain(e.r.v[k]))) row.getCell(k).value = e.r.v[k];
    for (const k of [2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 19]) row.getCell(k).fill = STALE;
    setUser(rq, q, e.r.v); setFormulas(rq, q);
    row.getCell(27).value = { formula: `IF($M${q}="Yes","BLOCKER: received, but this Artwork ID / Size ID is not in current production: owner review",IF(COUNTA($T${q}:$X${q},$N${q},$O${q},$P${q},$Q${q})>0,"Has your entries: owner review","No entries: informational"))` };
    row.getCell(28).value = `${e.kind === 'ARTWORK_DELETED' ? 'ARTWORK REMOVED: ' : 'SIZE CHANGED: '}${e.why}`;
    row.getCell(29).value = plain(e.r.v[13]) === 'Yes' ? 'BLOCKER' : (USER_COLS.some((k) => has(plain(e.r.v[k]))) ? 'Has entries' : 'No');
    row.getCell(30).value = e.r.row; row.getCell(31).value = e.current || '(none: the Artwork ID does not exist)';
    row.getCell(32).value = e.cand ? `Candidate: Size ID ${e.cand.x.size_id} "${e.cand.x.size_label}" (${e.how}). To use it, confirm and re-enter the quantities on that row of the Reconciliation sheet.` : 'No candidate (no new size with the same label).';
    if (e.r.photo) { const imageId = wb.addImage({ buffer: e.r.photo, extension: 'jpeg' }); rq.addImage(imageId, { tl: { col: 0.1, row: q - 1 + 0.08 }, ext: { width: 86, height: 80 }, editAs: 'oneCell' }); }
    if (plain(e.r.v[13]) === 'Yes') row.getCell(29).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFF8CBAD' } };
    q++;
  }
  rq.getCell(`A${q + 1}`).value = 'Columns B-L and S on this sheet are the LAST KNOWN V2 values (grey): they are not refreshed because the record no longer exists. Your entries (M-Q, T-X) are exactly as you typed them. Nothing is re-created and no substitute Artwork ID is assigned.';
  rq.getCell(`A${q + 1}`).alignment = { wrapText: true, vertical: 'top' }; rq.mergeCells(`A${q + 1}:L${q + 1}`); rq.getRow(q + 1).height = 48;
  rq.autoFilter = { from: 'A1', to: { row: 1, column: 32 } };

  // Availability review (regenerated from CURRENT production; decisions carried over by Artwork ID + Size ID)
  const av = wb.addWorksheet('Availability review', { views: [{ state: 'frozen', ySplit: 1 }] }); av.orderNo = orders.avail;
  for (let k = 1; k <= 11; k++) { const cell = av.getRow(1).getCell(k); cell.value = availHdr[k].value; cell.style = JSON.parse(JSON.stringify(availHdr[k].style)); av.getColumn(k).width = availHdr[k].width; } av.getRow(1).height = 40;
  const usedDec = new Set(); let avRows = 0; let ar = 2;
  for (const x of rows) if (x.public && x.status === 'IN_STOCK' && x.units_available === 0) {
    const key = keyOf(x.artwork_id, x.size_id == null ? '' : String(x.size_id)); const dec = availDecisions.get(key); if (dec) usedDec.add(key);
    const row = av.getRow(ar); [x.artwork_id, x.sku, x.title, x.category, x.size_label || '(no sizes)', x.size_id || '', '', x.units_by_status, '', dec ? dec.cells[9] : '', dec ? dec.cells[10] : ''].forEach((val, i) => { if (has(val)) row.getCell(i + 1).value = val; });
    row.getCell(10).dataValidation = JSON.parse(JSON.stringify(availDV)); ar++; avRows++;
  }
  for (const [key, dec] of availDecisions) if (!usedDec.has(key)) { const row = av.getRow(ar); dec.cells.forEach((val, i) => { if (has(val)) row.getCell(i + 1).value = val; }); row.getCell(11).value = `${plain(dec.cells[10]) || ''} [V3: no longer in the current availability list]`.trim(); ar++; }

  // Sets and individual (regenerated for the current catalogue; owner decisions/notes carried over)
  const si = wb.addWorksheet('Sets and individual', { properties: { tabColor: { argb: 'FF93C47D' } }, views: [{ state: 'frozen', ySplit: 1 }] }); si.orderNo = orders.sets;
  for (let k = 1; k <= 7; k++) { const cell = si.getRow(1).getCell(k); cell.value = setsHdr[k].value; cell.style = JSON.parse(JSON.stringify(setsHdr[k].style)); si.getColumn(k).width = setsHdr[k].width; } si.getRow(1).height = 40;
  const byArt = new Map(); for (const x of rows) (byArt.get(x.artwork_id) || byArt.set(x.artwork_id, []).get(x.artwork_id)).push(x);
  let sr = 2; const usedSets = new Set(); let setRows = 0;
  for (const [aid, list] of byArt) {
    const hasSet = list.some((x) => isSetSize(x.size_label)); const hasSingle = list.some((x) => !isSetSize(x.size_label) && x.size_label && !/custom/i.test(x.size_label));
    if (!hasSet && !isSetTitle(list[0].title)) continue;
    for (const x of list) {
      let text;
      if (hasSet && hasSingle) text = isSetSize(x.size_label) ? 'Both options exist as SEPARATE size rows. This row is the SET (one unit = one complete set). Stock is kept per size row: split the physical pieces into disjoint pools (for example 4 single pieces + 1 set of 4); never record the same pieces under both rows.' : 'Both options exist as SEPARATE size rows. This row is an INDIVIDUAL piece size (one unit = one piece). Record only the pieces you want to sell singly here, not the ones in a set.';
      else if (hasSet) text = 'The set is a size: one stock unit = one complete set, sold as a SET ONLY. Selling the pieces separately would need a second size row (a catalogue change that needs your approval) and a split of the stock.';
      else if (isMultiTitle(x.title)) text = 'A multi-piece product (the name says so) with no separate set size: one stock unit = one complete multi-piece item. Its pieces cannot be sold separately in the current system. If it arrived as loose pieces, say so in Notes.';
      else text = 'No set size exists for this item: each unit is one piece, sold INDIVIDUALLY. Offering a set as well needs its own size row (catalogue change, your approval) and a separate stock pool.';
      const key = `${x.artwork_id}|${x.size_label || '(no sizes)'}`; const dec = setsDecisions.get(key); if (dec) usedSets.add(key);
      const row = si.addRow([x.artwork_id, x.title, x.size_label || '(no sizes)', pubYN(x.public), text, dec ? dec[5] : null, dec ? dec[6] : null]); row.alignment = { vertical: 'top', wrapText: true };
      row.getCell(6).dataValidation = setsDV ? JSON.parse(JSON.stringify(setsDV)) : { type: 'list', allowBlank: true, formulae: ['"Sell as set only,Sell individually only,Both: separate stock pools (needs size rows),Not sure"'] }; row.getCell(6).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFFFF9E5' } }; sr++; setRows++;
    }
  }
  for (const [key, dec] of setsDecisions) if (!usedSets.has(key)) { const row = si.addRow(dec); row.getCell(7).value = `${plain(dec[6]) || ''} [V3: no longer a current set/individual candidate]`.trim(); row.alignment = { vertical: 'top', wrapText: true }; }
  const sfoot = si.rowCount + 2; si.getCell(`A${sfoot}`).value = 'Rule used everywhere in this workbook'; si.getCell(`A${sfoot}`).font = { bold: true };
  ['Total physical pieces = individual pieces + (complete sets x pieces per set). The two pools never overlap, so a piece is never counted twice just because both selling options exist.',
    'The current system cannot "break" a set into singles or "build" a set from singles: a stock unit has one fixed selling form. Bundle-aware reservation and fulfilment do not exist and are NOT assumed.',
    'Launch-safe approach: pick ONE selling form per stock pool (set-only or individual-only per size row); where you really want both, split the stock between two size rows up front.'].forEach((t, i) => { const cc = si.getCell(`A${sfoot + 1 + i}`); cc.value = t; cc.alignment = { wrapText: true, vertical: 'top' }; si.mergeCells(`A${sfoot + 1 + i}:G${sfoot + 1 + i}`); si.getRow(sfoot + 1 + i).height = 34; });

  // Arrival batches: formulas also count the pieces that moved to Requires Reconciliation (physical goods still belong to their batch)
  const RQ = "'Requires Reconciliation'";
  const patch = (cellRef, from, to) => { const cell = oldAB.getCell(cellRef); const f = cell.formula; if (!f || !from.test(f)) stop(`Arrival batches ${cellRef} does not have the expected V2 formula: refusing to alter it.`); cell.value = { formula: f.replace(from, typeof to === 'function' ? to : () => to) }; };
  for (let rr = 2; rr <= 8; rr++) patch(`G${rr}`, /SUMIFS\(Reconciliation!\$Y\$2:\$Y\$500,Reconciliation!\$T\$2:\$T\$500,(\$A\d+)\)/, (m, a) => `SUMIFS(Reconciliation!$Y$2:$Y$500,Reconciliation!$T$2:$T$500,${a})+SUMIFS(${RQ}!$Y$2:$Y$500,${RQ}!$T$2:$T$500,${a})`);
  patch('B12', /^SUM\(Reconciliation!\$Y\$2:\$Y\$500\)$/, `SUM(Reconciliation!$Y$2:$Y$500)+SUM(${RQ}!$Y$2:$Y$500)`);
  patch('B15', /^SUMPRODUCT\(\(Reconciliation!\$M\$2:\$M\$500="Yes"\)\*\(Reconciliation!\$T\$2:\$T\$500=""\)\)$/, `SUMPRODUCT((Reconciliation!$M$2:$M$500="Yes")*(Reconciliation!$T$2:$T$500=""))+SUMPRODUCT((${RQ}!$M$2:$M$500="Yes")*(${RQ}!$T$2:$T$500=""))`);
  oldAB.getCell('A12').value = 'Physical pieces on rows marked received (Reconciliation + Requires Reconciliation)';

  // Owner confirmations (rebuilt)
  const oc = wb.addWorksheet('Owner confirmations', { properties: { tabColor: { argb: 'FF93C47D' } } }); oc.orderNo = orders.oc;
  for (let k = 1; k <= 3; k++) { const cell = oc.getRow(1).getCell(k); cell.value = ocHdr[k].value; cell.style = JSON.parse(JSON.stringify(ocHdr[k].style)); oc.getColumn(k).width = ocHdr[k].width; }
  const draft = shipments.filter((s) => s.status === 'DRAFT'); const draftRef = draft.length ? draft[0].reference_number : 'the draft shipment';
  const draftText = draft.map((s) => `${s.title}${s.artwork_exists ? '' : ''} (${s.sizes_now ? (s.artwork_size_id ? 'Size ID ' + s.artwork_size_id : 'NO SIZE although the artwork has ' + s.sizes_now + ' size(s)') : 'no sizes'}) x${s.quantity}, units ${s.unit_status || 'none'}`).join('; ');
  const items = [
    ['BLOCKERS: received artworks/sizes that no longer exist in current production', { formula: `COUNTIF(${RQ}!$M$2:$M$${RMAX},"Yes")` }, 'See the sheet "Requires Reconciliation" (top rows). They are NOT recreated and no substitute Artwork ID is assigned. Decide for each: was it deleted by mistake, replaced by another artwork, or is it intentionally gone?'],
    ['Moved to "Requires Reconciliation" (all, incl. no entries)', { formula: `COUNT(${RQ}!$AD$2:$AD$${RMAX})` }, 'Rows whose Artwork ID + Size ID are not in current production.'],
    ['Rows with a flag in "NEW V2: Check" (Reconciliation, column AA)', { formula: `SUMPRODUCT(--(LEN(Reconciliation!$AA$2:$AA$${RMAX})>0))` }, 'Filter column AA for non-blank and resolve each message. Nothing is changed automatically.'],
    ['Received rows with no arrival batch (both sheets)', { formula: `SUMPRODUCT((Reconciliation!$M$2:$M$${RMAX}="Yes")*(Reconciliation!$T$2:$T$${RMAX}=""))+SUMPRODUCT((${RQ}!$M$2:$M$${RMAX}="Yes")*(${RQ}!$T$2:$T$${RMAX}=""))` }, 'Every received artwork needs exactly one batch (COURIER or HAND_CARRIED), or the REVIEW batch while undecided.'],
    ['Rows assigned to the REVIEW batch', { formula: `COUNTIF(Reconciliation!$T$2:$T$${RMAX},"REVIEW")+COUNTIF(${RQ}!$T$2:$T$${RMAX},"REVIEW")` }, 'Decide the real batch before any inventory is recorded.'],
    ['Rows with selling option BOTH', { formula: `COUNTIF(Reconciliation!$U$2:$U$${RMAX},"BOTH")+COUNTIF(${RQ}!$U$2:$U$${RMAX},"BOTH")` }, 'Not supported on one size row today: choose one form, or split the stock into two size rows (see Sets and individual).'],
    ['Arrival batches with incomplete information', { formula: `SUMPRODUCT(('Arrival batches'!$A$2:$A$8<>"")*('Arrival batches'!$M$2:$M$8<>"OK"))` }, 'Carrier, actual cost (or 0), pieces. Dates only if you actually know them.'],
    ['Allocation difference across batches (INR)', { formula: "'Arrival batches'!B18" }, 'Must be 0.00.'],
    ['Set / individual decisions not yet recorded', { formula: `COUNTA('Sets and individual'!$A$2:$A$${1 + setRows})-COUNTA('Sets and individual'!$F$2:$F$${1 + setRows})` }, 'Choose a decision on the Sets and individual sheet (it only records your intent).'],
    [`Existing DRAFT shipment ${draftRef} (${unitsTotal.pending} PENDING_SHIPMENT units)`, draftText || '(none)', `Re-checked against current production in V3: ${draft.every((s) => s.artwork_exists) ? 'all of its artworks still exist' : 'SOME OF ITS ARTWORKS NO LONGER EXIST'}. It is NOT assumed to belong to any arrival batch. A manifest line with NO size on an artwork that now has sizes cannot be offered or reserved: remove and re-add it with the size in the new app.`],
    ['Availability review decisions (sheet "Availability review")', { formula: `COUNTA('Availability review'!$J$2:$J$200)&" of "&COUNTA('Availability review'!$A$2:$A$200)` }, 'Records your intent only: no status is changed without separate approval.'],
  ];
  items.forEach((it) => { const row = oc.addRow(it); row.alignment = { wrapText: true, vertical: 'top' }; });

  // V3 changes sheet
  const ch = wb.addWorksheet('V3 changes', { properties: { tabColor: { argb: 'FFF4B183' } } }); ch.orderNo = orderNo + 0.2;
  ch.columns = [{ width: 30 }, { width: 22 }, { width: 10 }, { width: 52 }, { width: 90 }];
  const L = [];
  L.push(['V3 refresh from CURRENT production (read-only)', '', '', '', ''], ['', '', '', '', '']);
  L.push(['Summary since V2', 'Count', '', '', '']);
  const kinds = { removedArt: requires.filter((e) => e.kind === 'ARTWORK_DELETED'), sizeRel: requires.filter((e) => e.kind === 'SIZE_RELATIONSHIP') };
  L.push(['V2 rows now in production (refreshed)', surviving.length, '', '', ''], ['V2 rows moved to Requires Reconciliation', requires.length, '', '', ''], ['  - artwork removed from production', kinds.removedArt.length, '', `${deletedIds.length} artwork(s)`, ''], ['  - size relationship changed (artwork still exists)', kinds.sizeRel.length, '', '', ''],
    ['  - of which RECEIVED (blockers / manual reconciliation)', blockers.length, '', '', ''], ['  - moved rows with a SUGGESTED current match (not applied)', requires.filter((e) => e.cand).length, '', '', ''], ['New artworks in production', new Set(added.filter((a) => a.kind === 'NEW_ARTWORK').map((a) => a.x.artwork_id)).size, '', '', ''], ['New size rows on artworks already in V2', added.filter((a) => a.kind === 'NEW_SIZE').length, '', '', ''],
    ['Surviving rows hidden since V2 (was public)', hiddenNow.length, '', '', ''], ['Surviving rows published since V2 (was hidden)', publishedNow.length, '', '', ''], ['Surviving rows with any other change', changed.filter((x) => !x.hidden && !x.published).length, '', '', ''], ['V2 rows that held your entries', userRows.length, '', '', ''], ['Entries preserved (cell by cell)', userRows.reduce((n, rr) => n + USER_COLS.filter((k) => has(plain(rr.v[k]))).length, 0), '', '', '']);
  L.push(['', '', '', '', ''], ['Category', 'Artwork ID', 'Size ID', 'Artwork / size (as known)', 'Detail'], );
  for (const e of requires) L.push([e.kind === 'ARTWORK_DELETED' ? 'REMOVED ARTWORK' : 'SIZE RELATIONSHIP CHANGED', e.r.aid, e.r.sid, `${plain(e.r.v[2])} | ${plain(e.r.v[6])}${plain(e.r.v[13]) === 'Yes' ? '  [RECEIVED]' : ''}`, `${e.why} V2 row ${e.r.row}. Current records for this Artwork ID: ${e.current || 'none'}`]);
  for (const a of added) L.push([a.kind === 'NEW_ARTWORK' ? 'NEW ARTWORK' : 'NEW SIZE', a.x.artwork_id, a.x.size_id || '', `${a.x.title} | ${a.x.size_label || '(no sizes)'}`, `${a.x.status}${a.x.public ? '' : ', hidden'}; created ${new Date(a.x.created_at).toISOString().slice(0, 10)}`]);
  for (const x of changes.filter((q) => q.d.length)) L.push([x.hidden ? 'HIDDEN' : x.published ? 'PUBLISHED' : 'CHANGED', x.cur.artwork_id, x.cur.size_id || '', `${x.cur.title} | ${x.cur.size_label || '(no sizes)'}`, x.d.join('; ')]);
  L.push(['', '', '', '', ''], ['Draft shipment and references', '', '', '', '']);
  for (const s of shipments) L.push([`${s.reference_number} (${s.status})`, s.artwork_id || '', s.artwork_size_id || '', s.title, `quantity ${s.quantity}, units ${s.units} (${s.unit_status || 'none'}); artwork ${s.artwork_exists ? 'exists' : 'NO LONGER EXISTS'}; artwork has ${s.sizes_now} size(s) now${s.sizes_now && !s.artwork_size_id ? ' -> line has NO size' : ''}`]);
  L.push(['Customer request lines', orderLines.lines, '', `lines whose artwork no longer exists: ${orderLines.lines_artwork_gone}; reserved lines: ${orderLines.reserved}`, 'Counts only. Same figures as the 2026-12-01 backup audit (4 lines, 4 without an artwork) unless stated otherwise in the report.']);
  L.forEach((line, i) => { const row = ch.addRow(line); row.alignment = { vertical: 'top', wrapText: true }; if (i === 0 || i === 2 || /^Category$|^Draft shipment/.test(String(line[0]))) row.font = { bold: true }; });
  ch.getCell('A1').font = { bold: true, size: 13 };

  // placement of the new sheets and recalculation on open
  wb.calcProperties = { ...(wb.calcProperties || {}), fullCalcOnLoad: true };
  await wb.xlsx.writeFile(outFile);

  // report for the evidence folder (no customer data)
  const report = { generated: new Date().toISOString(), v2: path.basename(v2Path), v2Sha256: v2Hash, v3: path.basename(outFile), production: { artworks: curArtworks.size, rows: rows.length },
    counts: { v2Rows: v2Rows.length, surviving: surviving.length, moved: requires.length, movedArtworkRemoved: kinds.removedArt.length, movedSizeChanged: kinds.sizeRel.length, blockers: blockers.length, newArtworks: new Set(added.filter((a) => a.kind === 'NEW_ARTWORK').map((a) => a.x.artwork_id)).size, newSizes: added.filter((a) => a.kind === 'NEW_SIZE').length, hidden: hiddenNow.length, published: publishedNow.length, otherChanged: changed.filter((x) => !x.hidden && !x.published).length, userEntryRows: userRows.length },
    removedArtworkIds: deletedIds, blockers: blockers.map((b) => ({ v2Row: b.r.row, artworkId: b.r.aid, sizeId: b.r.sid, title: plain(b.r.v[2]), size: plain(b.r.v[6]), kind: b.kind, candidate: b.cand ? { sizeId: b.cand.x.size_id, label: b.cand.x.size_label, how: b.how } : null })), requires: requires.map((e) => ({ v2Row: e.r.row, artworkId: e.r.aid, sizeId: e.r.sid, title: plain(e.r.v[2]), size: plain(e.r.v[6]), kind: e.kind, hasEntries: USER_COLS.some((k) => has(plain(e.r.v[k]))) })),
    added: added.map((a) => ({ artworkId: a.x.artwork_id, sizeId: a.x.size_id, title: a.x.title, size: a.x.size_label, kind: a.kind, status: a.x.status, public: a.x.public })),
    changed: changes.filter((q) => q.d.length).map((x) => ({ artworkId: x.cur.artwork_id, sizeId: x.cur.size_id, title: x.cur.title, detail: x.d })), shipments: shipments.map((s) => ({ ref: s.reference_number, status: s.status, artworkId: s.artwork_id, sizeId: s.artwork_size_id, exists: s.artwork_exists, units: s.units, sizesNow: s.sizes_now })), orderLines, unitsTotal };
  const repDir = require(path.join(SERVER, 'scripts', 'lib', 'artifactPaths')).artifactDir('Reports');
  const repFile = path.join(repDir, `v3_refresh_report_${new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)}.json`); fs.writeFileSync(repFile, JSON.stringify(report, null, 1));
  const v2After = sha(fs.readFileSync(v2Path));
  console.log(`V3 written: ${outFile}\nReport: ${repFile}\nV2 unchanged: ${v2After === v2Hash ? 'YES' : 'NO !!'} (${v2Hash})`);
  console.log(JSON.stringify(report.counts));
  if (v2After !== v2Hash) process.exit(4);
})().catch((e) => { console.error('ERROR:', e.stack || e.message); process.exit(1); });
