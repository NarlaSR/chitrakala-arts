'use strict';
// Visual first-shipment RECONCILIATION WORKSHEET (Excel) with the ACTUAL artwork thumbnails read from the database. READ-ONLY.
//   cd tools\worksheet
//   node build_worksheet.js --production-host <host> --production-db <db> --staging-host <staging host> --verified-in-railway --config-file ..\..\server\.env.production.local
//   node build_worksheet.js --rehearsal-local chitrakala_dev          (local rehearsal; cannot reach production)
// Same guard as server\scripts\gate3b\run_production_audit.js: attestation flag, exact host/database match, staging host refused, server-enforced read-only
// session, write probe refused. It SELECTs only; it never creates artwork, shipment or inventory records and never generates a substitute image: an artwork with no
// stored image is flagged ("NO IMAGE" / "URL only - not embedded"). The workbook contains no customer data.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const SERVER = path.join(__dirname, '..', '..', 'server');
const dotenv = require(path.join(SERVER, 'node_modules', 'dotenv'));
const { Client } = require(path.join(SERVER, 'node_modules', 'pg'));
const sharp = require(path.join(SERVER, 'node_modules', 'sharp'));
const ExcelJS = require('exceljs');

const args = process.argv.slice(2);
const get = (n, d = null) => { const i = args.indexOf(`--${n}`); return i >= 0 ? args[i + 1] : d; };
const stop = (m) => { console.error('STOP: ' + m); process.exit(3); };
const rehearsal = get('rehearsal-local');
let url; let dbName;
if (rehearsal) {
  const lu = new URL(dotenv.parse(fs.readFileSync(path.join(SERVER, '.env'))).DATABASE_URL);
  if (!['localhost', '127.0.0.1'].includes(lu.hostname)) stop('rehearsal needs a local server/.env.');
  lu.pathname = '/' + rehearsal; url = lu; dbName = rehearsal;
} else {
  const host = get('production-host'); dbName = get('production-db'); const staging = get('staging-host');
  if (!host || !dbName || !staging) stop('--production-host, --production-db and --staging-host are required.');
  if (!args.includes('--verified-in-railway')) stop('--verified-in-railway is required.');
  const cfg = path.resolve(get('config-file', path.join(SERVER, '.env.production.local')));
  if (!cfg.startsWith(SERVER + path.sep) || spawnSync('git', ['check-ignore', '-q', cfg], { cwd: SERVER }).status !== 0) stop('the config file must be inside server/ and Git-ignored.');
  url = new URL(dotenv.parse(fs.readFileSync(cfg)).DATABASE_URL || 'postgresql://none');
  if (url.hostname !== host || url.pathname.slice(1) !== dbName) stop('the config does not match the stated production host/database.');
  if (url.hostname === staging) stop('the config points at the STAGING host.');
  if (['localhost', '127.0.0.1', '::1'].includes(url.hostname)) stop('a local database is not production.');
}
const isLocal = ['localhost', '127.0.0.1'].includes(url.hostname);

(async () => {
  const c = new Client({ connectionString: url.toString(), options: '-c default_transaction_read_only=on -c statement_timeout=120000', ...(isLocal ? {} : { ssl: { rejectUnauthorized: false } }) });
  await c.connect();
  const id = (await c.query("select current_database() d, current_setting('transaction_read_only') ro")).rows[0];
  if (id.d !== dbName || id.ro !== 'on') stop('identity or read-only check failed.');
  let refused = false; try { await c.query('create temp table _probe(x int)'); } catch (e) { refused = /read-only transaction/i.test(e.message); }
  if (!refused) stop('the write probe was NOT refused.');
  await c.query('BEGIN READ ONLY');
  const rows = (await c.query(`
    SELECT a.id AS artwork_id, coalesce(a.sku,'') AS sku, a.title, a.category, a.status, a.show_on_website AS public, a.created_at, a.image_data, a.image,
           s.id AS size_id, coalesce(s.size_label,'') AS size_label,
           (SELECT count(*) FROM physical_inventory p WHERE p.artwork_id = a.id AND p.artwork_size_id IS NOT DISTINCT FROM s.id AND p.status <> 'ARCHIVED')::int AS units_active,
           coalesce((SELECT string_agg(st || ':' || n, ' ' ORDER BY st) FROM (SELECT p.status st, count(*) n FROM physical_inventory p WHERE p.artwork_id = a.id AND p.artwork_size_id IS NOT DISTINCT FROM s.id GROUP BY p.status) x), '') AS units_by_status,
           (SELECT count(*) FROM physical_inventory p WHERE p.artwork_id = a.id AND p.artwork_size_id IS NOT DISTINCT FROM s.id AND p.status = 'AVAILABLE')::int AS units_available
    FROM artworks a LEFT JOIN artwork_sizes s ON s.artwork_id = a.id
    ORDER BY a.created_at DESC, a.id, s.price, s.id`)).rows;
  await c.query('ROLLBACK'); await c.end();

  const wb = new ExcelJS.Workbook(); wb.creator = 'Chitrakala Arts reconciliation worksheet'; wb.created = new Date();
  const inst = wb.addWorksheet('Instructions');
  [['First-shipment reconciliation worksheet', true], ['Generated from a READ-ONLY look at the ' + (rehearsal ? 'LOCAL REHEARSAL' : 'PRODUCTION') + ' catalogue. Nothing was created, changed or removed. The pictures are the actual stored artwork images.', false], ['', false],
    ['What to do', true], ['1. On the "Reconciliation" sheet, find the artworks that arrived in the first shipment (newest catalogue entries are first).', false],
    ['2. For each size row that arrived: set "Received in first shipment" to Yes, enter the saleable quantity and the number of physical pieces in one set.', false],
    ['3. A three-piece set sold together is ONE saleable unit: quantity 1, pieces per set 3.', false], ['4. Choose a Condition and add Notes. Leave rows that did not arrive as No (or blank).', false],
    ['5. "Proposed missing units" is a suggestion only (quantity minus the units already recorded). No unit is created from this worksheet.', false],
    ['6. The "Availability review" sheet lists public In Stock artworks/sizes with no Available unit; they would show "Currently Unavailable" after the new release. Record your preferred handling; NO status is changed without a separate approval.', false],
    ['', false], ['Rules', true], ['Existing artworks, SKUs, images, descriptions and prices are never changed by this process. Real shipment and inspection dates are never invented.', false]]
    .forEach(([t, b], i) => { const r = inst.getRow(i + 1); r.getCell(1).value = t; r.getCell(1).font = { bold: b, size: b ? 13 : 11 }; r.getCell(1).alignment = { wrapText: true, vertical: 'top' }; });
  inst.getColumn(1).width = 120;

  const ws = wb.addWorksheet('Reconciliation', { views: [{ state: 'frozen', ySplit: 1, xSplit: 3 }] });
  const cols = [['Photo', 14], ['Artwork', 36], ['Category', 14], ['Artwork ID', 22], ['SKU', 22], ['Size', 16], ['Size ID', 9], ['Catalog status', 14], ['Public', 8], ['Entered in catalogue', 14],
    ['Existing physical units (active)', 12], ['Existing units by status', 22], ['Received in first shipment? (Yes/No)', 14], ['Saleable quantity received', 12], ['Physical pieces per set', 12], ['Condition', 16], ['Notes', 34],
    ['Proposed missing units (suggestion)', 14], ['Image', 22]];
  ws.columns = cols.map(([header, width]) => ({ header, width }));
  ws.getRow(1).font = { bold: true }; ws.getRow(1).alignment = { wrapText: true, vertical: 'middle' }; ws.getRow(1).height = 48;
  ws.getRow(1).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFEFE6DC' } };

  const imageIds = new Map(); let embedded = 0; const flags = { noImage: 0, urlOnly: 0, unreadable: 0 };
  let r = 2;
  for (const x of rows) {
    let imgNote = '';
    if (!imageIds.has(x.artwork_id)) {
      let imageId = null;
      if (x.image_data) { try { const buf = await sharp(x.image_data).rotate().resize(110, 110, { fit: 'inside', background: '#ffffff' }).jpeg({ quality: 70 }).toBuffer(); imageId = wb.addImage({ buffer: buf, extension: 'jpeg' }); embedded++; } catch { flags.unreadable++; } }
      imageIds.set(x.artwork_id, { imageId, note: imageId !== null ? 'embedded (stored image)' : x.image_data ? 'IMAGE UNREADABLE' : /^https?:/.test(x.image || '') ? 'URL only - not embedded' : 'NO IMAGE' });
      if (imageId === null) { if (/UNREADABLE/.test(imageIds.get(x.artwork_id).note)) {} else if (/URL/.test(imageIds.get(x.artwork_id).note)) flags.urlOnly++; else flags.noImage++; }
    }
    const im = imageIds.get(x.artwork_id); imgNote = im.note;
    ws.addRow([null, x.title, x.category, x.artwork_id, x.sku, x.size_label || '(no sizes)', x.size_id || '', x.status, x.public ? 'Yes' : 'No', x.created_at ? new Date(x.created_at).toISOString().slice(0, 10) : '',
      x.units_active, x.units_by_status, '', '', '', '', '', null, imgNote]);
    const row = ws.getRow(r); row.height = 84; row.alignment = { vertical: 'middle', wrapText: true };
    row.getCell(18).value = { formula: `IF(M${r}="Yes",MAX(0,N${r}-K${r}),0)` };
    row.getCell(13).dataValidation = { type: 'list', allowBlank: true, formulae: ['"Yes,No"'] };
    row.getCell(16).dataValidation = { type: 'list', allowBlank: true, formulae: ['"Good,Needs inspection,Damaged,Unknown"'] };
    row.getCell(14).dataValidation = { type: 'whole', operator: 'greaterThanOrEqual', allowBlank: true, formulae: [0] };
    row.getCell(15).dataValidation = { type: 'whole', operator: 'greaterThanOrEqual', allowBlank: true, formulae: [1] };
    if (im.imageId !== null) ws.addImage(im.imageId, { tl: { col: 0.1, row: r - 1 + 0.08 }, ext: { width: 86, height: 80 }, editAs: 'oneCell' });
    r++;
  }
  ws.autoFilter = { from: 'A1', to: { row: 1, column: cols.length } };

  const rv = wb.addWorksheet('Availability review', { views: [{ state: 'frozen', ySplit: 1 }] });
  rv.columns = [['Artwork ID', 22], ['SKU', 22], ['Artwork', 40], ['Category', 14], ['Size', 16], ['Size ID', 9], ['Published prices (INR / USD)', 22], ['Existing units by status', 22], ['Open request lines', 10], ['Owner decision (record only: nothing is changed by it)', 34], ['Notes', 34]].map(([header, width]) => ({ header, width }));
  rv.getRow(1).font = { bold: true }; rv.getRow(1).alignment = { wrapText: true }; rv.getRow(1).height = 40;
  let review = 0;
  for (const x of rows) if (x.public && x.status === 'IN_STOCK' && x.units_available === 0) {
    const row = rv.addRow([x.artwork_id, x.sku, x.title, x.category, x.size_label || '(no sizes)', x.size_id || '', '', x.units_by_status, '', '', '']); review++;
    row.getCell(10).dataValidation = { type: 'list', allowBlank: true, formulae: ['"Stock will be recorded (received),Physically held - review,Reproducible - candidate for Made to Order (needs separate approval),Not physically held - review,Keep as is"'] };
  }
  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  const outDir = require(path.join(SERVER, 'scripts', 'lib', 'artifactPaths')).artifactDir('Worksheets', get('out-dir'));   // standard artifact location
  const file = path.join(outDir, `${rehearsal ? 'rehearsal' : 'production'}_first_shipment_reconciliation_worksheet_${stamp}.xlsx`);
  await wb.xlsx.writeFile(file);
  console.log(`Worksheet written: ${file}`);
  console.log(`Rows: ${rows.length} (artwork x size); artworks with an embedded real image: ${embedded} of ${imageIds.size}; flagged: no image ${flags.noImage}, URL only ${flags.urlOnly}, unreadable ${flags.unreadable}; availability review rows: ${review}. Nothing was changed.`);
})().catch((e) => { console.error('ERROR:', e.message); process.exit(1); });
