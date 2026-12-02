'use strict';
// V4 of the first-shipment reconciliation worksheet: applies the OWNER-APPROVED Size ID mappings to V3. LOCAL FILE WORK ONLY (no database, no network).
//   cd tools\worksheet
//   node build_v4.js --v3 "<...>_V3.xlsx"
// V3 is only read (refused while open in Excel; never overwritten; sha256 proved unchanged). Prices are not part of the workbook and are never touched.
// Transfers are MOVES: the six entries are cleared from "Requires Reconciliation" (their original values are kept as text beside the row) and appear once on the
// current Size ID row of "Reconciliation", so no quantity is counted twice. Everything else (other entries, batches, formulas, dropdowns, photographs) is untouched.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const ExcelJS = require('exceljs');
const JSZip = require('jszip');

const args = process.argv.slice(2); const get = (k) => { const i = args.indexOf('--' + k); return i >= 0 ? args[i + 1] : undefined; };
const stop = (m) => { console.error('STOP: ' + m); process.exit(3); };
const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');
const v3Path = get('v3'); if (!v3Path || !/_V3\.xlsx$/i.test(v3Path)) stop('--v3 <path to the ..._V3.xlsx workbook> is required.');
if (!fs.existsSync(v3Path)) stop('V3 workbook not found.');
const dir = path.dirname(path.resolve(v3Path)); const base = path.basename(v3Path);
if (fs.existsSync(path.join(dir, '~$' + base))) stop('V3 is OPEN in Excel (lock file present). Save and close it, then run again. Nothing was read.');
try { fs.closeSync(fs.openSync(v3Path, 'r+')); } catch (e) { stop('V3 cannot be opened exclusively (' + e.code + '): close it in Excel.'); }
const outFile = path.join(path.resolve(get('out-dir') || dir), base.replace(/_V3\.xlsx$/i, '_V4.xlsx'));
if (fs.existsSync(outFile)) stop('the V4 file already exists and will not be overwritten: ' + outFile);

const USER = [13, 14, 15, 16, 17, 20, 21, 22, 23, 24];
const HEAD = { 13: 'Received in first shipment', 14: 'Saleable quantity received', 15: 'Physical pieces per set', 16: 'Condition', 17: 'Notes', 20: 'Arrival batch', 21: 'Selling option', 22: 'Individual pieces received', 23: 'Pieces per complete set', 24: 'Complete sets received' };
const has = (v) => v !== null && v !== undefined && v !== '';
const plain = (v) => (v && typeof v === 'object' ? (v.richText ? v.richText.map((t) => t.text).join('') : v.result !== undefined ? v.result : v.text !== undefined ? v.text : JSON.stringify(v)) : v);
const RMAX = 500;

// ── the owner-approved mappings (2026-12-02). `add` = details the owner stated in the approval; they fill BLANK V2 fields only ──────────────────────────────────
const MAP = [
  { v2row: 2, aid: 'art-1795628187879', oldSize: '966', newSize: '974', name: 'Aqua Radiance', add: {} },
  { v2row: 4, aid: 'art-1795627806852', oldSize: '964', newSize: '975', name: 'Colorful Memories Photo Frame XS', add: { 21: 'INDIVIDUAL', 22: 5 }, addText: 'selling option INDIVIDUAL, 5 individual pieces (five individually saleable XS frames; the separate four-frame "Small" entry is a different artwork and is untouched)' },
  { v2row: 8, aid: 'art-1795571165027', oldSize: '935', newSize: '976', name: 'Blooming Elegance', add: {} },
  { v2row: 9, aid: 'art-1795570677776', oldSize: '933', newSize: '977', name: 'Sweet Elegance', add: {} },
  { v2row: 10, aid: 'art-1795569829570', oldSize: '', newSize: '978', name: 'Royal Peacocks', add: { 21: 'SET_ONLY', 23: 3, 24: 1 }, addText: 'selling option SET_ONLY, 3 pieces per set, 1 complete set (one saleable set of three pieces, combined 4 ft x 2 ft)' },
  { v2row: 41, aid: 'art-1771102194181', oldSize: '949', newSize: '987', name: 'Coaster Set (4 pieces)', add: { 21: 'SET_ONLY', 23: 4, 24: 12 }, addText: 'selling option SET_ONLY, 4 pieces per set, 12 complete sets = 48 physical pieces (six-coaster sets are a separate product, not included)' },
];

(async () => {
  const v3Hash = sha(fs.readFileSync(v3Path));
  const wb = new ExcelJS.Workbook(); await wb.xlsx.readFile(v3Path);
  const rec = wb.getWorksheet('Reconciliation'); const rq = wb.getWorksheet('Requires Reconciliation'); const v3ch = wb.getWorksheet('V3 changes'); const oc = wb.getWorksheet('Owner confirmations');
  if (!rec || !rq || !v3ch || !oc) stop('this is not a V3 workbook (sheet missing).');
  const idOf = (ws, i) => ({ aid: String(plain(ws.getRow(i).getCell(4).value) ?? ''), sid: has(plain(ws.getRow(i).getCell(7).value)) ? String(plain(ws.getRow(i).getCell(7).value)) : '' });
  const rows = (ws, isRq) => { const out = []; ws.eachRow((row, i) => { if (i < 2) return; if (isRq ? typeof plain(row.getCell(30).value) === 'number' : has(plain(row.getCell(4).value))) out.push(i); }); return out; };
  const recRows = rows(rec, false); const rqRows = rows(rq, true);
  const hasEntries = (ws, i) => USER.some((c) => has(plain(ws.getRow(i).getCell(c).value)));

  // ── 1. validate every mapping against the workbook BEFORE changing anything ──────────────────────────────────────────────
  const plan = [];
  for (const m of MAP) {
    const src = rqRows.filter((i) => plain(rq.getRow(i).getCell(30).value) === m.v2row);
    if (src.length !== 1) stop(`${m.name}: expected exactly one Requires Reconciliation row from V2 row ${m.v2row}, found ${src.length}.`);
    const s = idOf(rq, src[0]); if (s.aid !== m.aid || s.sid !== m.oldSize) stop(`${m.name}: the source row has ${s.aid}/${s.sid}, not the approved ${m.aid}/${m.oldSize}.`);
    if (plain(rq.getRow(src[0]).getCell(13).value) !== 'Yes') stop(`${m.name}: the source row is not marked received; nothing to transfer.`);
    const dst = recRows.filter((i) => { const d = idOf(rec, i); return d.aid === m.aid && d.sid === m.newSize; });
    if (dst.length !== 1) stop(`${m.name}: expected exactly one current row ${m.aid} / Size ID ${m.newSize} on Reconciliation, found ${dst.length}. The Size ID may have changed again: re-check production (read-only) first.`);
    if (hasEntries(rec, dst[0])) stop(`${m.name}: the target row already has entries (row ${dst[0]}). Refusing to overwrite or double count.`);
    for (const c of Object.keys(m.add)) if (has(plain(rq.getRow(src[0]).getCell(+c).value))) stop(`${m.name}: the owner-approved detail would overwrite an existing entry (column ${c}).`);
    plan.push({ m, src: src[0], dst: dst[0] });
  }
  if (new Set(plan.map((p) => p.dst)).size !== plan.length || new Set(plan.map((p) => p.src)).size !== plan.length) stop('two mappings share a row.');

  // ── 2. apply: move entries (once), add the owner-approved details, annotate ─────────────────────────────────────────────
  const GREEN = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFD9EAD3' } };
  const NEWFILL = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFDDEBF7' } };
  const hc = rq.getRow(1).getCell(33); hc.value = 'NEW V4: Entries moved out of this row (original values, kept as text; not counted here)'; hc.font = { bold: true }; hc.alignment = { wrapText: true, vertical: 'middle' }; hc.fill = NEWFILL; rq.getColumn(33).width = 60;
  rq.autoFilter = { from: 'A1', to: { row: 1, column: 33 } };
  const moved = [];
  for (const { m, src, dst } of plan) {
    const sRow = rq.getRow(src); const dRow = rec.getRow(dst); const orig = {};
    for (const c of USER) { const v = sRow.getCell(c).value; if (has(plain(v))) { orig[c] = v; dRow.getCell(c).value = v; sRow.getCell(c).value = null; } }
    for (const [c, v] of Object.entries(m.add)) dRow.getCell(+c).value = v;
    const text = Object.entries(orig).map(([c, v]) => `${HEAD[c]} = ${plain(v)}`).join('; ');
    sRow.getCell(33).value = text; sRow.getCell(33).alignment = { wrapText: true, vertical: 'middle' };
    sRow.getCell(27).value = `Transferred in V4 to Size ID ${m.newSize}: nothing to reconcile on this row`;
    sRow.getCell(28).value = `TRANSFERRED (owner-approved 2026-12-02) to the current row ${m.aid} / Size ID ${m.newSize} on Reconciliation. ` + String(plain(sRow.getCell(28).value) || '');
    sRow.getCell(29).value = 'Transferred'; sRow.getCell(29).fill = GREEN;
    const cell = dRow.getCell(28); cell.value = `Entries transferred in V4 from V2 row ${m.v2row} (old Size ID ${m.oldSize || 'none'}), owner-approved 2026-12-02` + (m.addText ? `; details from the approval: ${m.addText}` : ''); cell.fill = GREEN;
    moved.push({ ...m, srcRow: src, dstRow: dst, orig: text });
  }

  // ── 3. V3 changes sheet: mark historical ; Owner confirmations: two extra live items ─────────────────────────────────────────
  v3ch.getCell('A1').value = "V3 refresh from CURRENT production (read-only): HISTORICAL snapshot. The six received entries it listed as blockers were transferred in V4 (see 'V4 changes').";
  const addItem = (label, formula, text) => { const row = oc.addRow([label, formula, text]); row.alignment = { wrapText: true, vertical: 'top' }; };
  addItem('Received rows without a selling option (both sheets)', { formula: `SUMPRODUCT((Reconciliation!$M$2:$M$${RMAX}="Yes")*(Reconciliation!$U$2:$U$${RMAX}=""))+SUMPRODUCT(('Requires Reconciliation'!$M$2:$M$${RMAX}="Yes")*('Requires Reconciliation'!$U$2:$U$${RMAX}=""))` }, 'Choose INDIVIDUAL, SET_ONLY or BOTH (column U). V4 filled it only where you stated it in the 2026-12-02 approval (Colorful Memories XS, Royal Peacocks, Coaster Set of 4).');
  addItem('Size ID validity before ANY production inventory write', 'RE-CHECK REQUIRED', 'Size IDs are only valid until the next artwork save in the production admin (the current production code deletes and re-creates sizes on every save). Re-read the current Size IDs (read-only) immediately before recording stock, or record only after the corrected application is live.');

  // ── 4. V4 changes sheet ────────────────────────────────────────────────────────────────────────────────────────────────
  const vs = wb.addWorksheet('V4 changes', { properties: { tabColor: { argb: 'FF6AA84F' } } }); vs.orderNo = v3ch.orderNo - 0.05;
  vs.columns = [{ width: 46 }, { width: 18 }, { width: 18 }, { width: 28 }, { width: 70 }, { width: 62 }];
  const L = []; const add = (...r) => { const row = vs.addRow(r); row.alignment = { vertical: 'top', wrapText: true }; return row; };
  add('V4: owner-approved Size ID transfers (2026-12-02)').font = { bold: true, size: 13 };
  add('The six received entries below were MOVED (not copied) from "Requires Reconciliation" to the current Size ID row on "Reconciliation". Prices are not part of this workbook and were not touched. Six-coaster sets are a separate product, handled after the corrected application is live; they are not in the received inventory.');
  add(); const th = add('Artwork', 'Old Size ID', 'New Size ID', 'Entries moved', 'Original values (kept as text on the old row)', 'Details added from your approval'); th.font = { bold: true };
  for (const x of moved) add(x.name, x.oldSize || 'none (unsized)', x.newSize, `${x.aid}`, x.orig, x.addText || '(none added)');
  add(); add('Live totals (both sheets)').font = { bold: true };
  const tot = (label, f, note) => add(label, { formula: f }, '', '', note || '');
  tot('Received rows', `COUNTIF(Reconciliation!$M$2:$M$${RMAX},"Yes")+COUNTIF('Requires Reconciliation'!$M$2:$M$${RMAX},"Yes")`, 'V3 had 22');
  tot('Saleable units under the current system', `SUM(Reconciliation!$Z$2:$Z$${RMAX})+SUM('Requires Reconciliation'!$Z$2:$Z$${RMAX})`, 'V3 had 45 (sets and individual items each count as one saleable unit)');
  tot('Total physical pieces', `SUM(Reconciliation!$Y$2:$Y$${RMAX})+SUM('Requires Reconciliation'!$Y$2:$Y$${RMAX})`, 'V3 had 93');
  tot('Received rows still on "Requires Reconciliation" (must be 0)', `COUNTIF('Requires Reconciliation'!$M$2:$M$${RMAX},"Yes")`, 'A non-zero value would mean a received entry still sits on a row that no longer exists in production.');
  tot('Received rows without an arrival batch', `SUMPRODUCT((Reconciliation!$M$2:$M$${RMAX}="Yes")*(Reconciliation!$T$2:$T$${RMAX}=""))+SUMPRODUCT(('Requires Reconciliation'!$M$2:$M$${RMAX}="Yes")*('Requires Reconciliation'!$T$2:$T$${RMAX}=""))`, 'Outstanding decision');
  tot('Received rows without a selling option', `SUMPRODUCT((Reconciliation!$M$2:$M$${RMAX}="Yes")*(Reconciliation!$U$2:$U$${RMAX}=""))+SUMPRODUCT(('Requires Reconciliation'!$M$2:$M$${RMAX}="Yes")*('Requires Reconciliation'!$U$2:$U$${RMAX}=""))`, 'Outstanding decision');
  tot('Rows still flagged in column AA of Reconciliation', `SUMPRODUCT(--(LEN(Reconciliation!$AA$2:$AA$${RMAX})>0))`, '');
  add(); add('Before ANY production inventory write').font = { bold: true };
  add('Size IDs in this workbook are a snapshot. The current production admin deletes and re-creates all sizes of an artwork whenever it is saved, so a Size ID can change again at any time. Re-read the current Size IDs read-only immediately before recording stock (or record only after the corrected application, which keeps size IDs, is live).');
  add(); add('Not in the received inventory').font = { bold: true };
  add('Coaster Set (6 pieces), art-1796184641470 (new artwork, Size ID 989), and the removed "set of 6" and "set of 6 with stand" sizes of Coaster Set (4 pieces) carry no received quantity. Six-coaster sets will be handled after the corrected application is live in production.');

  wb.calcProperties = { ...(wb.calcProperties || {}), fullCalcOnLoad: true };
  await wb.xlsx.writeFile(outFile);

  // ── 5. restore the photographs byte for byte from V3 (exceljs can re-number shared pictures on a round trip) ───────────────────
  const zo = await JSZip.loadAsync(fs.readFileSync(v3Path)); const zn = await JSZip.loadAsync(fs.readFileSync(outFile));
  const drawingOf = async (z, sheetName) => {
    const wbx = await z.files['xl/workbook.xml'].async('string'); const wr = await z.files['xl/_rels/workbook.xml.rels'].async('string');
    const rid = new RegExp(`<sheet [^>]*name="${sheetName}"[^>]*r:id="([^"]+)"`).exec(wbx)[1]; const tg = /Target="([^"]+)"/.exec(new RegExp(`<Relationship [^>]*Id="${rid}"[^>]*>`).exec(wr)[0])[1];
    const sf = 'xl/' + tg.replace(/^\/?(xl\/)?/, ''); const sr = await z.files[sf.replace('worksheets/', 'worksheets/_rels/') + '.rels'].async('string'); return 'xl/drawings/' + /drawings\/(drawing\d+\.xml)/.exec(sr)[1];
  };
  for (const sn of ['Reconciliation', 'Requires Reconciliation']) {
    const a = await drawingOf(zo, sn); const b = await drawingOf(zn, sn); if (a !== b) stop(`drawing part for "${sn}" is ${a} in V3 but ${b} in V4: cannot restore photographs safely (${outFile} left for inspection).`);
  }
  for (const n of Object.keys(zn.files).filter((x) => /^xl\/media\/.+/.test(x) && !zn.files[x].dir)) zn.remove(n);
  for (const n of Object.keys(zo.files).filter((x) => /^xl\/(media\/.+|drawings\/(drawing\d+\.xml|_rels\/drawing\d+\.xml\.rels))$/.test(x) && !zo.files[x].dir)) zn.file(n, await zo.files[n].async('nodebuffer'));
  const ct = await zn.files['[Content_Types].xml'].async('string'); if (!/Extension="jpeg"/i.test(ct)) stop('jpeg content type missing in V4.');
  fs.writeFileSync(outFile, await zn.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' }));

  const v3After = sha(fs.readFileSync(v3Path));
  console.log(`V4 written: ${outFile}\nV3 unchanged: ${v3After === v3Hash ? 'YES' : 'NO !!'} (${v3Hash})`);
  for (const x of moved) console.log(`  ${x.name}: Size ${x.oldSize || 'none'} -> ${x.newSize}  (Requires row ${x.srcRow} -> Reconciliation row ${x.dstRow})  ${x.orig}`);
  if (v3After !== v3Hash) process.exit(4);
})().catch((e) => { console.error('ERROR:', e.stack || e.message); process.exit(1); });
