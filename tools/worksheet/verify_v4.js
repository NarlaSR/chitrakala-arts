'use strict';
// Proves V4 differs from V3 ONLY by the approved transfers: node verify_v4.js --v3 <V3.xlsx> --v4 <V4.xlsx>   (read-only on both files, no database)
const fs = require('node:fs');
const crypto = require('node:crypto');
const ExcelJS = require('exceljs');
const JSZip = require('jszip');
const args = process.argv.slice(2); const get = (k) => { const i = args.indexOf('--' + k); return i >= 0 ? args[i + 1] : undefined; };
const A = get('v3'); const B = get('v4'); if (!A || !B) { console.error('usage: --v3 <file> --v4 <file>'); process.exit(2); }
const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');
let fails = 0; const ok = (c, m) => { console.log(`${c ? 'PASS' : 'FAIL'}  ${m}`); if (!c) fails++; };
const has = (v) => v !== null && v !== undefined && v !== '';
const plain = (v) => (v && typeof v === 'object' ? (v.richText ? v.richText.map((t) => t.text).join('') : v.result !== undefined ? v.result : v.text !== undefined ? v.text : JSON.stringify(v)) : v);
const norm = (v) => { const p = v instanceof Date ? v.toISOString() : (v && typeof v === 'object' && v.formula ? 'F:' + v.formula : plain(v)); return JSON.stringify(has(p) ? p : null); };
const USER = [13, 14, 15, 16, 17, 20, 21, 22, 23, 24];
const APPROVED = { '974': { aid: 'art-1795628187879', old: '966', src: 2 }, '975': { aid: 'art-1795627806852', old: '964', src: 4, add: { 21: 'INDIVIDUAL', 22: 5 } }, '976': { aid: 'art-1795571165027', old: '935', src: 8 },
  '977': { aid: 'art-1795570677776', old: '933', src: 9 }, '978': { aid: 'art-1795569829570', old: '', src: 10, add: { 21: 'SET_ONLY', 23: 3, 24: 1 } }, '987': { aid: 'art-1771102194181', old: '949', src: 41, add: { 21: 'SET_ONLY', 23: 4, 24: 12 } } };

async function photos(zip, sheetName) {
  const wbx = await zip.files['xl/workbook.xml'].async('string'); const wr = await zip.files['xl/_rels/workbook.xml.rels'].async('string');
  const rId = new RegExp(`<sheet [^>]*name="${sheetName}"[^>]*r:id="([^"]+)"`).exec(wbx); if (!rId) return [];
  const sf = 'xl/' + /Target="([^"]+)"/.exec(new RegExp(`<Relationship [^>]*Id="${rId[1]}"[^>]*>`).exec(wr)[0])[1].replace(/^\/?(xl\/)?/, '');
  const sr = await zip.files[sf.replace('worksheets/', 'worksheets/_rels/') + '.rels'].async('string'); const dn = 'xl/drawings/' + /drawings\/(drawing\d+\.xml)/.exec(sr)[1]; const d = await zip.files[dn].async('string');
  const rels = await zip.files[dn.replace('drawings/', 'drawings/_rels/') + '.rels'].async('string'); const t = {}; for (const m of rels.matchAll(/<Relationship [^>]*?>/g)) t[/Id="([^"]+)"/.exec(m[0])[1]] = /Target="([^"]+)"/.exec(m[0])[1].replace('../', 'xl/');
  const out = []; for (const a of d.matchAll(/<xdr:(oneCellAnchor|twoCellAnchor)[^>]*>(.*?)<\/xdr:\1>/gs)) { const g = (re) => (re.exec(a[2]) || [])[1]; out.push(`${+g(/<xdr:row>(\d+)</) + 1},${g(/<xdr:col>(\d+)</)},${g(/<xdr:ext cx="(\d+)"/)}x${g(/cy="(\d+)"/)},${sha(await zip.files[t[g(/r:embed="([^"]+)"/)]].async('nodebuffer')).slice(0, 16)}`); }
  return out.sort();
}

(async () => {
  const h3 = sha(fs.readFileSync(A)); console.log(`V3 sha256 ${h3}`);
  const w3 = new ExcelJS.Workbook(); await w3.xlsx.readFile(A); const w4 = new ExcelJS.Workbook(); await w4.xlsx.readFile(B);
  const z3 = await JSZip.loadAsync(fs.readFileSync(A)); const z4 = await JSZip.loadAsync(fs.readFileSync(B));
  const names3 = w3.worksheets.map((s) => s.name); const names4 = w4.worksheets.map((s) => s.name);
  ok(names3.every((n) => names4.includes(n)) && names4.filter((n) => !names3.includes(n)).join() === 'V4 changes', `all ${names3.length} V3 sheets present in V4; only new sheet: ${names4.filter((n) => !names3.includes(n)).join()}`);
  const ocRows3 = w3.getWorksheet('Owner confirmations').rowCount;      // read BEFORE the diff loop (getRow() would create rows)
  // ---- generic diff of every V3 cell
  const diffs = []; let compared = 0; let dvDiff = 0;
  for (const s3 of w3.worksheets) { const s4 = w4.getWorksheet(s3.name); const maxC = Math.max(s3.columnCount, s4.columnCount); const maxR = Math.max(s3.rowCount, s4.rowCount);
    for (let r = 1; r <= maxR; r++) for (let c = 1; c <= maxC; c++) { const a = s3.getRow(r).getCell(c); const b = s4.getRow(r).getCell(c); compared++;
      if (norm(a.value) !== norm(b.value)) diffs.push({ sheet: s3.name, r, c, a: plain(a.value), b: plain(b.value) });
      if (norm(a.dataValidation) !== norm(b.dataValidation)) dvDiff++; } }
  ok(dvDiff === 0, `dropdowns and number rules identical on every cell of every V3 sheet (${compared} cells compared)`);
  // ---- classify allowed differences
  const rec3 = w3.getWorksheet('Reconciliation'); const rq3 = w3.getWorksheet('Requires Reconciliation'); const rec4 = w4.getWorksheet('Reconciliation'); const rq4 = w4.getWorksheet('Requires Reconciliation');
  const rowBySize = (ws, size) => { let x = null; ws.eachRow((row, i) => { if (i > 1 && String(plain(row.getCell(7).value)) === size && has(plain(row.getCell(4).value))) x = i; }); return x; };
  const rqRowByV2 = (ws, v2) => { let x = null; ws.eachRow((row, i) => { if (i > 1 && plain(row.getCell(30).value) === v2) x = i; }); return x; };
  const allowed = new Set(); const note = [];
  let moved = 0; let movedCells = 0; let bad = 0; let added = 0;
  for (const [size, m] of Object.entries(APPROVED)) {
    const dst = rowBySize(rec3, size); const src = rqRowByV2(rq3, m.src); if (!dst || !src) { ok(false, `rows for Size ID ${size} not found in V3`); continue; }
    if (String(plain(rec3.getRow(dst).getCell(4).value)) !== m.aid || String(plain(rq3.getRow(src).getCell(4).value)) !== m.aid) { ok(false, `Artwork ID mismatch for Size ${size}`); continue; }
    if (has(plain(rq3.getRow(src).getCell(7).value)) ? String(plain(rq3.getRow(src).getCell(7).value)) !== m.old : m.old !== '') { ok(false, `old Size ID mismatch for ${size}`); continue; }
    if (USER.some((c) => has(plain(rec3.getRow(dst).getCell(c).value)))) { ok(false, `V3 target row for ${size} was not empty`); continue; }
    const srcCells = []; const srcText = String(plain(rq4.getRow(src).getCell(33).value) || '');
    for (const c of USER) { const v3 = rq3.getRow(src).getCell(c).value; const v4s = rq4.getRow(src).getCell(c).value; const v4d = rec4.getRow(dst).getCell(c).value;
      if (has(plain(v3))) { movedCells++; srcCells.push(c); if (norm(v3) !== norm(v4d)) { bad++; console.log(`      value differs on target (${size}, col ${c})`); } if (has(plain(v4s))) { bad++; console.log(`      source NOT cleared (${size}, col ${c})`); } if (!srcText.includes(String(plain(v3)))) { bad++; console.log(`      original value missing from the text record (${size}, col ${c})`); } allowed.add(`Requires Reconciliation|${src}|${c}`); allowed.add(`Reconciliation|${dst}|${c}`); }
      else if (m.add && m.add[c] !== undefined) { added++; if (norm(m.add[c]) !== norm(v4d)) { bad++; console.log(`      owner-approved detail wrong (${size}, col ${c})`); } allowed.add(`Reconciliation|${dst}|${c}`); }
      else if (has(plain(v4d)) || has(plain(v4s))) { bad++; console.log(`      unexpected value (${size}, col ${c})`); } }
    for (const c of [27, 28, 29, 33]) allowed.add(`Requires Reconciliation|${src}|${c}`); allowed.add(`Reconciliation|${dst}|28`); moved++;
  }
  allowed.add('Requires Reconciliation|1|33'); allowed.add('V3 changes|1|1');
  for (let r = ocRows3 + 1; r <= ocRows3 + 3; r++) for (let c = 1; c <= 3; c++) allowed.add(`Owner confirmations|${r}|${c}`);
  const unexpected = diffs.filter((d) => !allowed.has(`${d.sheet}|${d.r}|${d.c}`));
  ok(moved === 6 && bad === 0, `6 approved transfers verified: ${movedCells} entry cells moved (target equals V3 source, source cleared, original kept as text) and ${added} owner-approved details added to blank cells; ${bad} problems`);
  ok(unexpected.length === 0, `no other cell differs between V3 and V4 (${diffs.length} differences, all inside the approved transfer cells, their annotation columns, the V3-changes title, and the 2 appended Owner-confirmations rows)`);
  unexpected.slice(0, 8).forEach((d) => console.log(`      UNEXPECTED ${d.sheet}!R${d.r}C${d.c}: ${JSON.stringify(d.a)} -> ${JSON.stringify(d.b)}`));
  // ---- no double counting and totals
  const recvKeys = new Map(); let dupes = 0; let recvRows = 0; let units = 0; let pieces = 0; let sumN = 0;
  const calc = (ws, isRq) => ws.eachRow((row, i) => { if (i < 2 || (isRq ? typeof plain(row.getCell(30).value) !== 'number' : !has(plain(row.getCell(4).value)))) return; if (plain(row.getCell(13).value) !== 'Yes') return; recvRows++;
    const k = `${plain(row.getCell(4).value)}|${has(plain(row.getCell(7).value)) ? plain(row.getCell(7).value) : ''}`; if (recvKeys.has(k)) dupes++; recvKeys.set(k, 1);
    const g = (c) => Number(plain(row.getCell(c).value)) || 0; const V = row.getCell(22).value; const X = row.getCell(24).value; const U = plain(row.getCell(21).value);
    pieces += (has(plain(V)) || has(plain(X))) ? g(22) + g(24) * g(23) : g(14) * Math.max(1, g(15)); units += U === 'INDIVIDUAL' ? g(22) : (U === 'SET_ONLY' || U === 'BOTH') ? g(24) : g(14); sumN += g(14); });
  calc(rec4, false); calc(rq4, true);
  ok(dupes === 0, `no (Artwork ID, Size ID) is received twice across both sheets (${recvRows} received rows)`);
  let stillRq = 0; rq4.eachRow((row, i) => { if (i > 1 && typeof plain(row.getCell(30).value) === 'number' && plain(row.getCell(13).value) === 'Yes') stillRq++; }); ok(stillRq === 0, 'no received row remains on Requires Reconciliation (all 6 blockers resolved)');
  const sum3 = { rows: 0, pieces: 0 }; const cnt3 = (ws, isRq) => ws.eachRow((row, i) => { if (i < 2 || (isRq ? typeof plain(row.getCell(30).value) !== 'number' : !has(plain(row.getCell(4).value)))) return; if (plain(row.getCell(13).value) !== 'Yes') return; sum3.rows++; const g = (c) => Number(plain(row.getCell(c).value)) || 0; sum3.pieces += (has(plain(row.getCell(22).value)) || has(plain(row.getCell(24).value))) ? g(22) + g(24) * g(23) : g(14) * Math.max(1, g(15)); }); cnt3(rec3, false); cnt3(rq3, true);
  ok(sum3.rows === recvRows && sum3.pieces === pieces, `totals unchanged by the move: received rows ${sum3.rows} -> ${recvRows}; physical pieces ${sum3.pieces} -> ${pieces}`);
  console.log(`      FINAL: received rows ${recvRows}; saleable units (current system) ${units}; physical pieces ${pieces}; sum of "saleable quantity received" ${sumN}`);
  // ---- photographs (package level)
  for (const sn of ['Reconciliation', 'Requires Reconciliation']) { const a = await photos(z3, sn); const b = await photos(z4, sn); ok(a.length > 0 && JSON.stringify(a) === JSON.stringify(b), `${sn}: ${a.length} photographs in V3, ${b.length} in V4, each at the same cell, same size, byte-identical image`); }
  ok(/fullCalcOnLoad="1"/.test(await z4.files['xl/workbook.xml'].async('string')), 'workbook recalculates fully when opened in Excel');
  console.log(fails ? `\nRESULT: ${fails} check(s) FAILED` : '\nRESULT: all V4 checks passed');
  process.exit(fails ? 1 : 0);
})().catch((e) => { console.error('ERROR:', e.stack || e.message); process.exit(1); });
