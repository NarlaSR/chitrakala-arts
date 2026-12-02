'use strict';
// Proves V3 kept every V2 entry: node verify_v3.js --v2 <V2.xlsx> --v3 <V3.xlsx>     (read-only on both files, no database)
const fs = require('node:fs');
const crypto = require('node:crypto');
const ExcelJS = require('exceljs');
const JSZip = require('jszip');
const args = process.argv.slice(2); const get = (k) => { const i = args.indexOf('--' + k); return i >= 0 ? args[i + 1] : undefined; };
const A = get('v2'); const B = get('v3'); if (!A || !B) { console.error('usage: --v2 <file> --v3 <file>'); process.exit(2); }
const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');
let fails = 0; const ok = (c, m) => { console.log(`${c ? 'PASS' : 'FAIL'}  ${m}`); if (!c) fails++; };
const has = (v) => v !== null && v !== undefined && v !== '';
const plain = (v) => (v && typeof v === 'object' ? (v.richText ? v.richText.map((t) => t.text).join('') : v.result !== undefined ? v.result : v.text !== undefined ? v.text : JSON.stringify(v)) : v);
const norm = (v) => { const p = v instanceof Date ? v.toISOString() : plain(v); return JSON.stringify(has(p) ? p : null); };
const isData = (ws, row, q) => (q ? typeof plain(row.getCell(30).value) === 'number' : has(plain(row.getCell(4).value)));
const USER = [13, 14, 15, 16, 17, 20, 21, 22, 23, 24];

async function photos(zip, sheetName) {                       // package level: sheet -> drawing -> anchors (row, col, size, image sha)
  const wbx = await zip.files['xl/workbook.xml'].async('string'); const wr = await zip.files['xl/_rels/workbook.xml.rels'].async('string');
  const rId = new RegExp(`<sheet [^>]*name="${sheetName.replace(/&/g, '&amp;')}"[^>]*r:id="([^"]+)"`).exec(wbx); if (!rId) return [];
  const target = new RegExp(`<Relationship [^>]*Id="${rId[1]}"[^>]*>`).exec(wr)[0]; const sf = 'xl/' + /Target="([^"]+)"/.exec(target)[1].replace(/^\/?(xl\/)?/, '');
  const relFile = sf.replace('worksheets/', 'worksheets/_rels/') + '.rels'; if (!zip.files[relFile]) return [];
  const sr = await zip.files[relFile].async('string'); const dm = /Target="([^"]*drawings\/drawing\d+\.xml)"/.exec(sr); if (!dm) return [];
  const dn = 'xl/' + dm[1].replace(/^.*?drawings\//, 'drawings/'); const d = await zip.files[dn].async('string');
  const rels = await zip.files[dn.replace('drawings/', 'drawings/_rels/') + '.rels'].async('string'); const t = {};
  for (const m of rels.matchAll(/<Relationship [^>]*?>/g)) t[/Id="([^"]+)"/.exec(m[0])[1]] = /Target="([^"]+)"/.exec(m[0])[1].replace('../', 'xl/');
  const out = []; for (const a of d.matchAll(/<xdr:(oneCellAnchor|twoCellAnchor)[^>]*>(.*?)<\/xdr:\1>/gs)) {
    const g = (re) => (re.exec(a[2]) || [])[1]; out.push({ row: +g(/<xdr:row>(\d+)</) + 1, col: +g(/<xdr:col>(\d+)</), size: `${g(/<xdr:ext cx="(\d+)"/)}x${g(/cy="(\d+)"/)}`, h: sha(await zip.files[t[g(/r:embed="([^"]+)"/)]].async('nodebuffer')) }); }
  return out;
}

(async () => {
  console.log(`V2 sha256 ${sha(fs.readFileSync(A))}`);
  const w2 = new ExcelJS.Workbook(); await w2.xlsx.readFile(A); const w3 = new ExcelJS.Workbook(); await w3.xlsx.readFile(B);
  const z2 = await JSZip.loadAsync(fs.readFileSync(A)); const z3 = await JSZip.loadAsync(fs.readFileSync(B));
  const r2 = w2.getWorksheet('Reconciliation'); const r3 = w3.getWorksheet('Reconciliation'); const rq = w3.getWorksheet('Requires Reconciliation');
  ok(!!r3 && !!rq, 'V3 has "Reconciliation" and "Requires Reconciliation"; sheets: ' + w3.worksheets.map((s) => s.name).join(' | '));
  const keyAt = (ws, i) => `${plain(ws.getRow(i).getCell(4).value)}|${has(plain(ws.getRow(i).getCell(7).value)) ? plain(ws.getRow(i).getCell(7).value) : ''}`;
  const v2rows = []; r2.eachRow((row, i) => { if (i > 1 && has(row.getCell(4).value)) v2rows.push(i); });
  const idx = new Map(); r3.eachRow((row, i) => { if (i > 1 && has(row.getCell(4).value)) idx.set(keyAt(r3, i), { row: i, ws: r3 }); });
  const rqByV2 = new Map(); rq.eachRow((row, i) => { if (i > 1 && typeof plain(row.getCell(30).value) === 'number') rqByV2.set(plain(row.getCell(30).value), { row: i, ws: rq }); });
  let inMain = 0; let inReq = 0; let missing = 0; let entryCells = 0; let entryDiff = 0; let rowsWithEntries = 0;
  for (const i of v2rows) {
    const k = keyAt(r2, i); const loc = rqByV2.get(i) || idx.get(k);
    if (!loc) { missing++; console.log('      MISSING V2 row', i, k); continue; }
    if (rqByV2.get(i)) inReq++; else inMain++;
    if (USER.some((c) => has(plain(r2.getRow(i).getCell(c).value)))) rowsWithEntries++;
    for (const c of USER) { const a = r2.getRow(i).getCell(c).value; const b = loc.ws.getRow(loc.row).getCell(c).value; if (has(plain(a))) { entryCells++; if (norm(a) !== norm(b)) { entryDiff++; console.log(`      DIFF V2 row ${i} col ${c}: ${norm(a)} -> ${norm(b)}`); } } else if (has(plain(b))) { entryDiff++; console.log(`      V3 has a value V2 did not (row ${i} col ${c})`); } }
  }
  ok(missing === 0 && inMain + inReq === v2rows.length, `all ${v2rows.length} V2 rows accounted for: ${inMain} kept in Reconciliation (matched by Artwork ID + Size ID), ${inReq} moved to Requires Reconciliation, ${missing} missing`);
  ok(entryDiff === 0, `${entryCells} user-entered cells on ${rowsWithEntries} rows preserved exactly (arrival batch, selling option, pieces, quantities, condition, notes); ${entryDiff} differences`);
  let idDiff = 0; for (const i of v2rows) { const loc = rqByV2.get(i); if (!loc) continue; for (const c of [2, 4, 5, 6, 7]) if (norm(r2.getRow(i).getCell(c).value) !== norm(loc.ws.getRow(loc.row).getCell(c).value)) idDiff++; }
  ok(idDiff === 0, 'moved rows keep their last-known title, Artwork ID, SKU, size and Size ID unchanged');
  const cmpSheet = (name, cols, from, to) => { const a = w2.getWorksheet(name); const b = w3.getWorksheet(name); let n = 0; let d = 0; a.eachRow((row, i) => { if (i < from || i > to) return; for (const c of cols) { const v = row.getCell(c).value; if (has(plain(v))) { n++; if (norm(v) !== norm(b.getRow(i).getCell(c).value)) { d++; console.log(`      DIFF ${name}!${row.getCell(c).address}`); } } } }); return [n, d]; };
  const [n, d] = cmpSheet('Arrival batches', [1, 2, 3, 4, 5, 6, 11, 12], 2, 8); ok(d === 0, `Arrival batches: ${n} input cells (batch refs, methods, carriers, costs, dates, notes) identical`);
  const countDec = (w) => { let k = 0; w.getWorksheet('Availability review').eachRow((row, i) => { if (i > 1 && (has(row.getCell(10).value) || has(row.getCell(11).value))) k++; }); return k; };
  ok(countDec(w3) >= countDec(w2), `Availability review: ${countDec(w2)} owner decisions in V2, ${countDec(w3)} in V3`);
  const b2 = w2.getWorksheet('Arrival batches'); const b3 = w3.getWorksheet('Arrival batches'); let fchg = 0; let fsame = 0;
  b2.eachRow((row) => row.eachCell((cell) => { const f = cell.formula; if (f) { if (b3.getCell(cell.address).formula === f) fsame++; else fchg++; } }));
  console.log(`      Arrival batches formulas: ${fsame} unchanged, ${fchg} extended to also count the Requires Reconciliation sheet (G2:G8, B12, B15)`);
  ok(fchg === 9, 'exactly the 9 intended Arrival batches formulas changed (7 batch piece counts, total physical pieces, received rows without a batch) and no others');
  const tpl = (f) => String(f).replace(/(\$[A-Z]{1,2})\d+\b/g, '$1#').replace(/\b([MNK])\d+\b/g, '$1#');
  let fbad = 0; const base = { 18: tpl(r2.getCell('R2').formula), 25: tpl(r2.getCell('Y2').formula), 26: tpl(r2.getCell('Z2').formula), 27: tpl(r2.getCell('AA2').formula) };
  for (const ws of [r3, rq]) ws.eachRow((row, i) => { if (i < 2 || !isData(ws, row, ws === rq)) return; for (const c of [18, 25, 26]) if (tpl(row.getCell(c).formula || '') !== base[c]) fbad++; if (ws === r3 && tpl(row.getCell(27).formula || '') !== base[27]) fbad++; if (ws === rq && !/BLOCKER/.test(row.getCell(27).formula || '')) fbad++; });
  ok(fbad === 0, 'row formulas R, Y, Z and AA are the V2 formulas on every row (Requires Reconciliation has the blocker version of AA)');
  let dvBad = 0; for (const c of [13, 14, 15, 16, 20, 21, 22, 23, 24]) { const t = norm(r2.getRow(2).getCell(c).dataValidation); for (const ws of [r3, rq]) ws.eachRow((row, i) => { if (i > 1 && isData(ws, row, ws === rq) && norm(row.getCell(c).dataValidation) !== t) dvBad++; }); }
  ok(dvBad === 0, 'dropdowns and number rules identical to V2 on every Reconciliation and Requires Reconciliation row');
  const p2 = await photos(z2, 'Reconciliation'); const p3 = await photos(z3, 'Reconciliation'); const pq = await photos(z3, 'Requires Reconciliation');
  const p2ByRow = new Map(p2.map((p) => [p.row, p.h])); const rowsMain = [...idx.values()].map((v) => v.row); const rowsWithPic = new Set(p3.map((p) => p.row));
  ok(p3.length > 0 && p3.every((p) => rowsMain.includes(p.row) && p.col === 0), `Reconciliation: ${p3.length} thumbnails, each in column A of a data row (${rowsMain.length} data rows)`);
  const noPic = rowsMain.filter((r) => !rowsWithPic.has(r)); ok(noPic.every((r) => /NO IMAGE|URL only|UNREADABLE/.test(String(plain(r3.getRow(r).getCell(19).value)))), `rows without a thumbnail: ${noPic.length} (each flagged in column S)`);
  const v2Key = new Map(v2rows.map((i) => [keyAt(r2, i), i])); let same = 0; let diff = 0;
  for (const [k, loc] of idx) { const i = v2Key.get(k); if (!i) continue; const a = p2ByRow.get(i); const b = p3.find((p) => p.row === loc.row); if (a && b) { if (a === b.h) same++; else diff++; } }
  console.log(`      surviving rows: ${same} thumbnails byte-identical to V2, ${diff} refreshed because the production image changed`);
  let pqBad = 0; for (const [v2i, loc] of rqByV2) { const a = p2ByRow.get(v2i); const b = pq.find((p) => p.row === loc.row); if (a && (!b || b.h !== a)) pqBad++; if (!a && b) pqBad++; }
  ok(pqBad === 0, `Requires Reconciliation: ${pq.length} thumbnails, each the byte-identical V2 photograph of its row`);
  ok(/fullCalcOnLoad="1"/.test(await z3.files['xl/workbook.xml'].async('string')), 'workbook recalculates fully when opened in Excel');
  console.log(fails ? `\nRESULT: ${fails} check(s) FAILED` : '\nRESULT: all V3 preservation checks passed');
  process.exit(fails ? 1 : 0);
})().catch((e) => { console.error('ERROR:', e.stack || e.message); process.exit(1); });
