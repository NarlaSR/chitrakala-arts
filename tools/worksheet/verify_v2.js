'use strict';
// Proves a V2 worksheet preserved the original: node verify_v2.js --original <orig.xlsx> --v2 <orig_V2.xlsx>
// Read-only on both files. Compares: file bytes of the original (hash printed), every cell value/formula/number format on the three original sheets
// (new columns excluded), dropdowns and number validations, column widths, row heights, frozen panes, embedded photographs (same bytes, same anchors),
// and the zip parts of the package.
const fs = require('node:fs');
const crypto = require('node:crypto');
const ExcelJS = require('exceljs');
const JSZip = require('jszip');
const args = process.argv.slice(2); const get = (k) => { const i = args.indexOf('--' + k); return i >= 0 ? args[i + 1] : undefined; };
const A = get('original'); const B = get('v2'); if (!A || !B) { console.error('usage: --original <file> --v2 <file>'); process.exit(2); }
const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');
let fails = 0; const ok = (c, m) => { console.log(`${c ? 'PASS' : 'FAIL'}  ${m}`); if (!c) fails++; };
const norm = (v) => JSON.stringify(v instanceof Date ? v.toISOString() : v);

(async () => {
  const [ba, bb] = [fs.readFileSync(A), fs.readFileSync(B)];
  console.log(`original sha256 ${sha(ba)} (${ba.length} bytes)`);
  const [za, zb] = [await JSZip.loadAsync(ba), await JSZip.loadAsync(bb)];
  // photographs: identical media bytes
  const media = async (z) => { const out = []; for (const n of Object.keys(z.files).filter((x) => /^xl\/media\/.+/.test(x) && !z.files[x].dir)) out.push(sha(await z.files[n].async('nodebuffer'))); return out.sort(); };
  const [ma, mb] = [await media(za), await media(zb)];
  ok(ma.length > 0 && JSON.stringify(ma) === JSON.stringify(mb), `embedded photographs: ${ma.length} in original, ${mb.length} in V2, identical bytes`);
  const partsA = Object.keys(za.files).filter((x) => !za.files[x].dir); const partsB = new Set(Object.keys(zb.files));
  const dropped = partsA.filter((p) => !partsB.has(p) && !/^xl\/(media|drawings)\//.test(p));
  console.log(`      package parts only in the original: ${dropped.length ? dropped.join(', ') : '(none)'}`);

  // photographs at package level (ground truth, independent of any library): each picture anchor (row, col, size) -> sha of the image bytes it points to
  const anchors = async (z) => {
    const out = []; for (const dn of Object.keys(z.files).filter((n) => /^xl\/drawings\/drawing\d+\.xml$/.test(n))) {
      const d = await z.files[dn].async('string'); const rels = await z.files[dn.replace('drawings/', 'drawings/_rels/') + '.rels'].async('string'); const t = {};
      for (const m of rels.matchAll(/<Relationship [^>]*?>/g)) t[/Id="([^"]+)"/.exec(m[0])[1]] = /Target="([^"]+)"/.exec(m[0])[1].replace('../', 'xl/');
      for (const a of d.matchAll(/<xdr:(oneCellAnchor|twoCellAnchor)[^>]*>(.*?)<\/xdr:\1>/gs)) {
        const g = (re) => (re.exec(a[2]) || [])[1]; const part = t[g(/r:embed="([^"]+)"/)];
        out.push(`${dn}|${g(/<xdr:row>(\d+)</)},${g(/<xdr:col>(\d+)</)}|${g(/<xdr:ext cx="(\d+)"/)}x${g(/cy="(\d+)"/)}|${sha(await z.files[part].async('nodebuffer')).slice(0, 12)}`);
      }
    } return out.sort();
  };
  const [pa, pb] = [await anchors(za), await anchors(zb)];
  ok(pa.length > 0 && JSON.stringify(pa) === JSON.stringify(pb), `photograph placements (package level): ${pa.length} in original, ${pb.length} in V2, every one at the same cell, same size, pointing to the same image bytes`);
  const wa = new ExcelJS.Workbook(); await wa.xlsx.readFile(A); const wv = new ExcelJS.Workbook(); await wv.xlsx.readFile(B);
  for (const ws of wa.worksheets) {
    const vs = wv.getWorksheet(ws.name); if (!vs) { ok(false, `sheet "${ws.name}" missing in V2`); continue; }
    const maxCol = ws.columnCount; let diffs = 0; let cells = 0; let dvDiffs = 0; let fmtDiffs = 0;
    ws.eachRow({ includeEmpty: false }, (row, r) => {
      for (let c = 1; c <= maxCol; c++) {
        const x = row.getCell(c); const y = vs.getRow(r).getCell(c); cells++;
        if (norm(x.value) !== norm(y.value)) { diffs++; if (diffs <= 3) console.log(`      diff ${ws.name}!${x.address}: ${norm(x.value)} -> ${norm(y.value)}`); }
        if ((x.numFmt || '') !== (y.numFmt || '')) fmtDiffs++;
        if (norm(x.dataValidation) !== norm(y.dataValidation)) { dvDiffs++; if (dvDiffs <= 3) console.log(`      dropdown diff ${x.address}`); }
      }
    });
    ok(diffs === 0, `${ws.name}: ${cells} cells compared, values/formulas identical`);
    ok(dvDiffs === 0, `${ws.name}: dropdowns/validations identical`);
    ok(fmtDiffs === 0, `${ws.name}: number formats identical`);
    let wd = 0; for (let c = 1; c <= maxCol; c++) if ((ws.getColumn(c).width || 0) !== (vs.getColumn(c).width || 0)) wd++;
    let hd = 0; ws.eachRow((row, r) => { if ((row.height || 0) !== (vs.getRow(r).height || 0)) hd++; });
    ok(wd === 0 && hd === 0, `${ws.name}: column widths and row heights identical`);
    const v1 = (ws.views || [])[0] || {}; const v2 = (vs.views || [])[0] || {};
    ok(v1.state === v2.state && v1.xSplit === v2.xSplit && v1.ySplit === v2.ySplit, `${ws.name}: frozen panes identical`);
  }
  console.log(fails ? `\nRESULT: ${fails} check(s) FAILED` : '\nRESULT: all preservation checks passed');
  process.exit(fails ? 1 : 0);
})().catch((e) => { console.error('ERROR:', e.stack || e.message); process.exit(1); });
