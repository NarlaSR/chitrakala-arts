'use strict';
// Builds the V2 first-shipment reconciliation worksheet from the owner's existing workbook. LOCAL FILE WORK ONLY: no database, no network.
//   cd tools\worksheet
//   node build_v2.js --input "<...>\production_first_shipment_reconciliation_worksheet_<stamp>.xlsx"
//
// * The input is only READ. Refuses to run while the workbook is open in Excel (lock file or exclusive handle), never overwrites anything,
//   writes "<name>_V2.xlsx" beside the input, and proves afterwards that the input file is byte-identical.
// * Every existing cell, formula, dropdown, photograph (same bytes, same anchor), the Instructions and Availability review sheets are kept;
//   the new columns are APPENDED after the existing ones (T..AA) so existing column letters do not move.
// * New: arrival batch / selling option / piece-count columns, "Arrival batches", "Sets and individual", "Owner confirmations", "V2 Read me".
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const ExcelJS = require('exceljs');
const JSZip = require('jszip');

const args = process.argv.slice(2);
const get = (k) => { const i = args.indexOf('--' + k); return i >= 0 ? args[i + 1] : undefined; };
const input = get('input');
const stop = (m) => { console.error('STOP: ' + m); process.exit(3); };
if (!input) stop('--input <path to the existing .xlsx> is required.');
const sha = (f) => crypto.createHash('sha256').update(fs.readFileSync(f)).digest('hex');
const inDir = path.dirname(path.resolve(input)); const inBase = path.basename(input);
if (!fs.existsSync(input)) stop('input not found: ' + input);
if (fs.existsSync(path.join(inDir, '~$' + inBase))) stop('the workbook is OPEN in Excel (lock file "~$' + inBase + '" exists). Save and close it, then run this again. Nothing was read or written.');
try { fs.closeSync(fs.openSync(input, 'r+')); } catch (e) { stop('the workbook cannot be opened exclusively (' + e.code + '): it is open in another program. Close it, then run again.'); }
const outFile = path.join(path.resolve(get('out-dir') || inDir), inBase.replace(/\.xlsx$/i, '') + '_V2.xlsx');
if (fs.existsSync(outFile)) stop('the V2 file already exists and will not be overwritten: ' + outFile);

const L = { batch: 'T', sell: 'U', pieces: 'V', perSet: 'W', sets: 'X', total: 'Y', units: 'Z', check: 'AA' };
const RMAX = 500;                                         // formulas cover rows 2..500 so rows added later are still counted

const isSetSize = (s) => /set of \d+|\d+[- ]piece|\bset\b|\bpair\b/i.test(s || '');
const isMultiTitle = (s) => /\d[- ]piece|\d[- ]panel|\bset of \d+|\bset\b|\bpair\b/i.test(s || '');
const isSetTitle = (s) => isMultiTitle(s) || /coaster|tray/i.test(s || '');

(async () => {
  const hashBefore = sha(input);
  const wb = new ExcelJS.Workbook(); await wb.xlsx.readFile(input);
  const ws = wb.getWorksheet('Reconciliation'); if (!ws) stop('no "Reconciliation" sheet in the input.');
  const hdr = ws.getRow(1).values.slice(1);
  if (!/Received in first shipment/i.test(String(hdr[12] || '')) || hdr.length !== 19) stop(`unexpected Reconciliation layout (${hdr.length} columns, M="${hdr[12]}"): refusing to guess.`);
  if (hdr.some((h) => /arrival batch|selling option/i.test(String(h || '')))) stop('this workbook already looks like a V2.');

  // data rows = rows with an Artwork ID (column D)
  const rows = []; ws.eachRow((row, i) => { if (i > 1 && row.getCell(4).value) rows.push(i); });
  const lastRow = Math.max(...rows);

  // ── new columns on Reconciliation (appended; existing columns untouched) ────────────────────────────────────────────────
  const NEWFILL = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFD9EAD3' } };
  const INFILL = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFFFF9E5' } };
  const newCols = [[20, 'NEW V2: Arrival batch', 16], [21, 'NEW V2: Selling option', 14], [22, 'NEW V2: Individual pieces received (sold singly)', 16], [23, 'NEW V2: Pieces required for a complete set', 14],
    [24, 'NEW V2: Complete sets received', 12], [25, 'NEW V2: Total physical pieces (calculated)', 13], [26, 'NEW V2: Saleable units under the current system (calculated)', 16], [27, 'NEW V2: Check / owner confirmation needed (calculated)', 46]];
  for (const [c, text, w] of newCols) { const cell = ws.getRow(1).getCell(c); cell.value = text; cell.font = { bold: true }; cell.alignment = { wrapText: true, vertical: 'middle' }; cell.fill = NEWFILL; ws.getColumn(c).width = w; }
  const BATCH_RANGE = "'Arrival batches'!$A$2:$A$8";
  const f = (r) => ({
    total: `IF($M${r}<>"Yes",0,IF(COUNT($V${r},$X${r})>0,N($V${r})+N($X${r})*N($W${r}),N($N${r})*MAX(1,N($O${r}))))`,
    units: `IF($M${r}<>"Yes",0,IF($U${r}="INDIVIDUAL",N($V${r}),IF(OR($U${r}="SET_ONLY",$U${r}="BOTH"),N($X${r}),N($N${r}))))`,
    check: `IF($M${r}<>"Yes",IF(COUNTA($T${r}:$X${r})>0,"Not marked received but has V2 data",""),`
      + `IF($T${r}="","Assign an arrival batch",IF($T${r}="REVIEW","Batch undecided: owner confirmation needed",IF($U${r}="","Choose a selling option",`
      + `IF(AND($U${r}="SET_ONLY",OR(N($W${r})<2,N($X${r})<1)),"Enter pieces per set (2 or more) and complete sets",`
      + `IF(AND($U${r}="INDIVIDUAL",N($V${r})<1),"Enter individual pieces received",`
      + `IF($U${r}="BOTH",IF(OR(N($V${r})<1,N($X${r})<1,N($W${r})<2),"BOTH: enter singles, sets and pieces per set (separate stock pools)","BOTH: needs two size rows - see Sets and individual"),`
      + `IF(AND(COUNT($V${r},$X${r})>0,N($N${r})>0,N($N${r})*MAX(1,N($O${r}))<>$Y${r}),"Saleable qty x pieces per set differs from the V2 pieces: confirm",`
      + `IF(N($K${r})>0,"Units already recorded ("&$K${r}&"): confirm no duplicates","")))))))))`,
  });
  for (const r of rows) {
    const row = ws.getRow(r); const x = f(r);
    row.getCell(20).dataValidation = { type: 'list', allowBlank: true, formulae: [BATCH_RANGE] };
    row.getCell(21).dataValidation = { type: 'list', allowBlank: true, formulae: ['"INDIVIDUAL,SET_ONLY,BOTH"'] };
    row.getCell(22).dataValidation = { type: 'whole', operator: 'greaterThanOrEqual', allowBlank: true, formulae: [0] };
    row.getCell(23).dataValidation = { type: 'whole', operator: 'greaterThanOrEqual', allowBlank: true, formulae: [2] };
    row.getCell(24).dataValidation = { type: 'whole', operator: 'greaterThanOrEqual', allowBlank: true, formulae: [0] };
    for (const c of [20, 21, 22, 23, 24]) row.getCell(c).fill = INFILL;
    row.getCell(25).value = { formula: x.total }; row.getCell(26).value = { formula: x.units }; row.getCell(27).value = { formula: x.check };
    row.getCell(27).alignment = { wrapText: true, vertical: 'middle' };
  }
  ws.addConditionalFormatting({ ref: `AA2:AA${RMAX}`, rules: [{ type: 'expression', formulae: ['LEN($AA2)>0'], style: { fill: { type: 'pattern', pattern: 'solid', bgColor: { argb: 'FFFCE4D6' } } } }] });
  ws.autoFilter = { from: 'A1', to: { row: 1, column: 27 } };

  // ── Arrival batches ───────────────────────────────────────────────────────────────────────────────────────────────────────
  const ab = wb.addWorksheet('Arrival batches', { properties: { tabColor: { argb: 'FF93C47D' } }, views: [{ state: 'frozen', ySplit: 1 }] });
  const abCols = [['Batch reference (rename before use)', 26], ['Arrival method', 16], ['Carrier (courier only)', 22], ['Actual shipping cost (INR; 0 if none)', 16], ['Shipped / departed date (known only)', 16], ['Arrived in USA date (known only)', 16],
    ['Total physical pieces (calculated)', 14], ['Allocated shipping cost per piece, INR (calculated)', 16], ['Allocated total, INR (calculated)', 14], ['Difference vs actual cost (must be 0.00)', 14], ['Existing app shipment record, if any (e.g. SHIP-2026-001)', 24], ['Notes', 36], ['Check (calculated)', 46]];
  ab.columns = abCols.map(([header, width]) => ({ header, width }));
  ab.getRow(1).font = { bold: true }; ab.getRow(1).alignment = { wrapText: true, vertical: 'middle' }; ab.getRow(1).height = 62; ab.getRow(1).fill = NEWFILL;
  ab.addRow(['ARRIVAL-COURIER-1', 'COURIER', null, null, null, null, null, null, null, null, null, 'Courier shipment (mainly larger artworks).']);
  ab.addRow(['ARRIVAL-HAND-1', 'HAND_CARRIED', 'n/a (hand-carried)', null, null, null, null, null, null, null, null, 'Personally hand-carried (coasters, trays, frames, smaller artworks). Cost can stay blank or 0 if no separate freight expense.']);
  for (let i = 0; i < 4; i++) ab.addRow([null, null, null, null, null, null, null, null, null, null, null, i === 0 ? 'Spare rows: add another batch only if there really was another arrival.' : null]);
  ab.addRow(['REVIEW', '(undecided)', null, null, null, null, null, null, null, null, null, 'Fixed row: use only for artwork whose batch you cannot yet say; it must be empty before inventory is recorded.']);
  for (let r = 2; r <= 8; r++) {
    const row = ab.getRow(r);
    if (r < 8) {
      row.getCell(2).dataValidation = { type: 'list', allowBlank: true, formulae: ['"COURIER,HAND_CARRIED"'] };
      row.getCell(4).dataValidation = { type: 'decimal', operator: 'greaterThanOrEqual', allowBlank: true, formulae: [0] };
      for (const c of [1, 2, 3, 4, 5, 6, 11, 12]) row.getCell(c).fill = INFILL;
    }
    for (const c of [5, 6]) { row.getCell(c).numFmt = 'yyyy-mm-dd'; row.getCell(c).dataValidation = { type: 'date', operator: 'greaterThan', allowBlank: true, formulae: [new Date(Date.UTC(2020, 0, 1))] }; if (r === 8) row.getCell(c).dataValidation = undefined; }
    row.getCell(7).value = { formula: `IF($A${r}="","",SUMIFS(Reconciliation!$Y$2:$Y$${RMAX},Reconciliation!$T$2:$T$${RMAX},$A${r}))` };
    row.getCell(8).value = { formula: `IF($A${r}="","",IF(N($G${r})=0,0,N($D${r})/$G${r}))` }; row.getCell(8).numFmt = '#,##0.00';
    row.getCell(9).value = { formula: `IF($A${r}="","",ROUND(N($H${r})*N($G${r}),2))` }; row.getCell(9).numFmt = '#,##0.00';
    row.getCell(10).value = { formula: `IF($A${r}="","",ROUND(N($D${r})-N($I${r}),2))` }; row.getCell(10).numFmt = '#,##0.00';
    row.getCell(4).numFmt = '#,##0.00';
    row.getCell(13).value = { formula: r === 8
      ? `IF(N($G8)>0,"Rows need an owner decision: assign a real batch","OK")`
      : `IF($A${r}="","",IF($B${r}="","Choose arrival method",IF(AND($B${r}="COURIER",$C${r}=""),"Enter the carrier",IF(AND($B${r}="COURIER",$D${r}=""),"Enter the actual courier cost in INR (0 if none)",IF(AND($B${r}="HAND_CARRIED",N($D${r})>0),"Hand-carried cost entered: confirm it was a real separate expense",IF(AND(N($D${r})>0,N($G${r})=0),"Cost entered but no pieces assigned",IF(N($G${r})=0,"No pieces assigned yet","OK")))))))` };
    row.alignment = { vertical: 'middle', wrapText: true };
  }
  ab.addConditionalFormatting({ ref: 'M2:M8', rules: [{ type: 'expression', formulae: ['AND(LEN($M2)>0,$M2<>"OK")'], style: { fill: { type: 'pattern', pattern: 'solid', bgColor: { argb: 'FFFCE4D6' } } } }] });
  ab.getCell('A10').value = 'Totals'; ab.getRow(10).font = { bold: true };
  ab.getCell('D10').value = { formula: 'SUM(D2:D8)' }; ab.getCell('G10').value = { formula: 'SUM(G2:G8)' }; ab.getCell('I10').value = { formula: 'SUM(I2:I8)' }; ab.getCell('J10').value = { formula: 'ROUND(D10-I10,2)' };
  for (const a of ['D10', 'I10', 'J10']) ab.getCell(a).numFmt = '#,##0.00';
  const checks = [
    ['Physical pieces on rows marked received (all rows)', `SUM(Reconciliation!$Y$2:$Y$${RMAX})`, ''],
    ['Pieces assigned to a batch (incl. REVIEW)', 'G10', ''],
    ['Pieces with NO batch (must be 0)', 'B12-B13', 'Each received artwork belongs to exactly one batch.'],
    ['Received rows with no batch (must be 0)', `SUMPRODUCT((Reconciliation!$M$2:$M$${RMAX}="Yes")*(Reconciliation!$T$2:$T$${RMAX}=""))`, ''],
    ['Total actual shipping cost entered, INR', 'D10', ''],
    ['Total allocated to pieces, INR', 'I10', ''],
    ['Allocation difference, INR (must be 0.00)', 'ROUND(B16-B17,2)', 'Allocation is per batch and uses only that batch\'s own pieces; courier cost is never spread over hand-carried pieces.'],
    ['Physical units already recorded in the app (all artworks)', `SUM(Reconciliation!$K$2:$K$${RMAX})`, 'Existing draft shipment SHIP-2026-001 holds 4 PENDING units: its batch is NOT assumed (see Owner confirmations).'],
  ];
  ab.getCell('A11').value = 'Reconciliation checks'; ab.getCell('A11').font = { bold: true, size: 12 };
  checks.forEach(([label, formula, note], i) => { const r = 12 + i; ab.getCell(`A${r}`).value = label; ab.getCell(`B${r}`).value = { formula }; ab.getCell(`C${r}`).value = note; ab.getCell(`B${r}`).numFmt = /INR/.test(label) ? '#,##0.00' : '0'; ab.getCell(`B${r}`).alignment = { horizontal: 'right' }; });
  ab.mergeCells('C14:L14'); ab.mergeCells('C18:L18'); ab.mergeCells('C19:L19');

  // ── Sets and individual ──────────────────────────────────────────────────────────────────────────────────────────────────
  const si = wb.addWorksheet('Sets and individual', { properties: { tabColor: { argb: 'FF93C47D' } }, views: [{ state: 'frozen', ySplit: 1 }] });
  si.columns = [['Artwork ID', 22], ['Artwork', 40], ['Size', 22], ['Public', 8], ['How the current system represents it', 70], ['Owner decision (record only: nothing changes)', 40], ['Notes', 30]].map(([header, width]) => ({ header, width }));
  si.getRow(1).font = { bold: true }; si.getRow(1).alignment = { wrapText: true, vertical: 'middle' }; si.getRow(1).height = 40; si.getRow(1).fill = NEWFILL;
  const byArt = new Map();
  for (const r of rows) { const v = ws.getRow(r).values; const id = String(v[4]); (byArt.get(id) || byArt.set(id, []).get(id)).push({ r, title: String(v[2] || ''), size: String(v[6] || ''), pub: v[9] }); }
  let candidates = 0;
  for (const [id, list] of byArt) {
    const hasSet = list.some((x) => isSetSize(x.size)); const hasSingle = list.some((x) => !isSetSize(x.size) && !/\(no sizes\)|custom/i.test(x.size));
    if (!hasSet && !isSetTitle(list[0].title)) continue;
    for (const x of list) {
      let text;
      if (hasSet && hasSingle) text = isSetSize(x.size) ? 'Both options exist as SEPARATE size rows. This row is the SET (one unit = one complete set). Stock is kept per size row: split the physical pieces into disjoint pools (for example 4 single pieces + 1 set of 4); never record the same pieces under both rows.' : 'Both options exist as SEPARATE size rows. This row is an INDIVIDUAL piece size (one unit = one piece). Record only the pieces you want to sell singly here, not the ones in a set.';
      else if (hasSet) text = 'The set is a size: one stock unit = one complete set, sold as a SET ONLY. Selling the pieces separately would need a second size row (a catalogue change that needs your approval) and a split of the stock.';
      else if (isMultiTitle(x.title)) text = 'A multi-piece product (the name says so) with no separate set size: one stock unit = one complete multi-piece item. Its pieces cannot be sold separately in the current system. If it arrived as loose pieces, say so in Notes.';
      else text = 'No set size exists for this item: each unit is one piece, sold INDIVIDUALLY. Offering a set as well needs its own size row (catalogue change, your approval) and a separate stock pool.';
      const row = si.addRow([id, x.title, x.size, x.pub, text, null, null]); row.alignment = { vertical: 'top', wrapText: true }; candidates++;
      row.getCell(6).dataValidation = { type: 'list', allowBlank: true, formulae: ['"Sell as set only,Sell individually only,Both: separate stock pools (needs size rows),Not sure"'] }; row.getCell(6).fill = INFILL;
    }
  }
  const sr = si.rowCount + 2;
  si.getCell(`A${sr}`).value = 'Rule used everywhere in this workbook'; si.getCell(`A${sr}`).font = { bold: true };
  ['Total physical pieces = individual pieces + (complete sets x pieces per set). The two pools never overlap, so a piece is never counted twice just because both selling options exist.',
    'The current system cannot "break" a set into singles or "build" a set from singles: a stock unit has one fixed selling form. Bundle-aware reservation and fulfilment do not exist and are NOT assumed.',
    'Launch-safe approach: pick ONE selling form per stock pool (set-only or individual-only per size row); where you really want both, split the stock between two size rows up front.'].forEach((t, i) => { const c = si.getCell(`A${sr + 1 + i}`); c.value = t; c.alignment = { wrapText: true, vertical: 'top' }; si.mergeCells(`A${sr + 1 + i}:G${sr + 1 + i}`); si.getRow(sr + 1 + i).height = 34; });

  // ── Owner confirmations ──────────────────────────────────────────────────────────────────────────────────────────────────
  const oc = wb.addWorksheet('Owner confirmations', { properties: { tabColor: { argb: 'FF93C47D' } } });
  oc.columns = [['Item needing your confirmation', 56], ['Count / detail (live)', 22], ['What to do', 80]].map(([header, width]) => ({ header, width }));
  oc.getRow(1).font = { bold: true }; oc.getRow(1).fill = NEWFILL;
  const existing = rows.filter((r) => Number(ws.getRow(r).getCell(11).value) > 0).map((r) => { const v = ws.getRow(r).values; return `${v[2]} (${v[6]}) x${v[11]}`; });
  const items = [
    ['Rows with a flag in "NEW V2: Check" (Reconciliation, column AA)', { formula: `SUMPRODUCT(--(LEN(Reconciliation!$AA$2:$AA$${RMAX})>0))` }, 'Filter column AA for non-blank and resolve each message. Nothing is changed automatically.'],
    ['Received rows with no arrival batch', { formula: `SUMPRODUCT((Reconciliation!$M$2:$M$${RMAX}="Yes")*(Reconciliation!$T$2:$T$${RMAX}=""))` }, 'Every received artwork needs exactly one batch (COURIER or HAND_CARRIED), or the REVIEW batch while undecided.'],
    ['Rows assigned to the REVIEW batch', { formula: `COUNTIF(Reconciliation!$T$2:$T$${RMAX},"REVIEW")` }, 'Decide the real batch before any inventory is recorded.'],
    ['Rows with selling option BOTH', { formula: `COUNTIF(Reconciliation!$U$2:$U$${RMAX},"BOTH")` }, 'Not supported on one size row today: choose one form, or split the stock into two size rows (see Sets and individual).'],
    ['Arrival batches with incomplete information', { formula: `SUMPRODUCT(('Arrival batches'!$A$2:$A$8<>"")*('Arrival batches'!$M$2:$M$8<>"OK"))` }, 'Carrier, actual cost (or 0), pieces. Dates only if you actually know them.'],
    ['Allocation difference across batches (INR)', { formula: "'Arrival batches'!B18" }, 'Must be 0.00.'],
    ['Set / individual decisions not yet recorded', { formula: `COUNTA('Sets and individual'!$A$2:$A$${1 + candidates})-COUNTA('Sets and individual'!$F$2:$F$${1 + candidates})` }, 'Choose a decision on the Sets and individual sheet (it only records your intent).'],
    ['Existing DRAFT shipment SHIP-2026-001 (4 PENDING_SHIPMENT units)', existing.join('; ') || '(no existing units in rows)', 'Which arrival batch does it belong to, or neither / not yet received? It is NOT assumed to belong to any batch. Enter its reference in "Existing app shipment record" of the right batch only when you are sure. The artwork rows here account for only 3 of its 4 units: the 4th has NO size on the sized artwork "Timeless Tribal Harmony - Handcrafted Warli Art" (18" round), so it appears under no size row; it must be removed and re-added with the size in the new app.'],
    ['Availability review decisions (sheet "Availability review")', { formula: `COUNTA('Availability review'!$J$2:$J$200)&" of "&COUNTA('Availability review'!$A$2:$A$200)` }, 'Records your intent only: no status is changed without separate approval.'],
  ];
  items.forEach((it) => { const row = oc.addRow(it); row.alignment = { wrapText: true, vertical: 'top' }; });

  // ── V2 Read me ───────────────────────────────────────────────────────────────────────────────────────────────────────────
  const rm = wb.addWorksheet('V2 Read me', { properties: { tabColor: { argb: 'FF93C47D' } } });
  const lines = [['V2 additions to the first-shipment reconciliation worksheet', 'h'], ['Everything from the original workbook (your entries, photographs, Artwork IDs, SKUs, Size IDs, formulas, dropdowns, the Instructions and Availability review sheets) is kept unchanged. Green headers and green tabs mark what is NEW. Nothing here creates inventory or changes prices.', ''], ['', ''],
    ['New columns on "Reconciliation" (appended after "Image")', 'h'],
    ['T  Arrival batch: choose the batch the artwork arrived in (dropdown from "Arrival batches").', ''], ['U  Selling option: INDIVIDUAL, SET_ONLY or BOTH.', ''], ['V  Individual pieces received (sold singly): INDIVIDUAL = all pieces; BOTH = the pieces kept for single sale; SET_ONLY = leave blank.', ''],
    ['W  Pieces required for a complete set (2 or more). X  Complete sets received.', ''], ['Y  Total physical pieces (calculated) = V + X x W. If V, W and X are blank it falls back to your existing "Saleable quantity received" x "Physical pieces per set". Counted only when "Received" = Yes.', ''],
    ['Z  Saleable units under the current system (calculated): INDIVIDUAL = pieces; SET_ONLY or BOTH = complete sets (singles of a BOTH row need their own size row).', ''], ['AA Check (calculated): a message here means something needs your confirmation; blank means complete.', ''], ['Your existing quantities in M, N, O are never changed or overwritten.', ''], ['', ''],
    ['Arrival batches and shipping cost', 'h'], ['Each received artwork belongs to exactly one batch. Cost per piece = that batch\'s actual cost in INR / that batch\'s own physical pieces. Courier cost is never spread over hand-carried pieces; hand-carried can be 0. This is a worksheet calculation only: it is not stored in the website and changes no retail price.', ''], ['', ''],
    ['Representing the two arrivals in the existing shipment workflow (recommendation, no application change)', 'h'],
    ['The app has no arrival-method field, and a shipment must pass SHIPPED -> IN_TRANSIT -> CUSTOMS -> DELIVERED in order; the carrier is required at SHIPPED. Units become receivable only through DELIVERED. So: one shipment per batch; for the hand-carried batch enter the truthful carrier text "Hand-carried (personal baggage)", leave tracking blank, enter the REAL departure and arrival dates, and step the status forward on the day you record it. The intermediate IN_TRANSIT and CUSTOMS steps write no movements and no dates. Prefer this for launch; an explicit arrival-method field with a shorter path is a post-launch improvement.', ''],
    ['', ''], ['Deferred until after launch', 'h'], ['Bundle-aware stock (building sets from singles or breaking sets), bundle reservations, arrival-method field and a shorter hand-carried path, storing batch cost and landed-cost allocation (P1 deferred).', '']];
  lines.forEach(([t, k], i) => { const c = rm.getCell(`A${i + 1}`); c.value = t; c.font = { bold: k === 'h', size: k === 'h' ? 13 : 11 }; c.alignment = { wrapText: true, vertical: 'top' }; });
  rm.getColumn(1).width = 140;

  await wb.xlsx.writeFile(outFile);

  // exceljs re-numbers shared pictures on a round trip and can point a placement at the wrong image (seen on two rows of an Excel-saved file).
  // The photographs are therefore restored at package level: the ORIGINAL drawing part, its relationships and every image file are copied byte for byte.
  const zo = await JSZip.loadAsync(fs.readFileSync(input)); const zn = await JSZip.loadAsync(fs.readFileSync(outFile));
  const drawings = (z) => Object.keys(z.files).filter((n) => /^xl\/drawings\/drawing\d+\.xml$/.test(n));
  if (drawings(zo).length !== 1 || drawings(zn).length !== 1 || drawings(zo)[0] !== drawings(zn)[0]) stop('unexpected drawing layout; V2 NOT trusted (' + outFile + ' left for inspection).');
  const dName = drawings(zo)[0]; const rName = dName.replace('drawings/', 'drawings/_rels/') + '.rels';
  const relsOrig = await zo.files[rName].async('string');
  if (/Type="(?!http:\/\/schemas\.openxmlformats\.org\/officeDocument\/2006\/relationships\/image")/.test(relsOrig)) stop('the original drawing has non-image relationships; V2 NOT trusted.');
  for (const n of Object.keys(zn.files).filter((x) => /^xl\/media\//.test(x))) zn.remove(n);
  zn.file(dName, await zo.files[dName].async('nodebuffer')); zn.file(rName, await zo.files[rName].async('nodebuffer'));
  for (const n of Object.keys(zo.files).filter((x) => /^xl\/media\/.+/.test(x) && !zo.files[x].dir)) zn.file(n, await zo.files[n].async('nodebuffer'));
  const ct = await zn.files['[Content_Types].xml'].async('string'); const need = new Set([...relsOrig.matchAll(/media\/image\d+\.(\w+)/g)].map((m) => m[1].toLowerCase()));
  for (const ext of need) if (!new RegExp(`Extension="${ext}"`, 'i').test(ct)) stop('content type for .' + ext + ' missing in V2.');
  fs.writeFileSync(outFile, await zn.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' }));
  const hashAfter = sha(input);
  console.log(`V2 written: ${outFile}`);
  console.log(`Input unchanged: ${hashBefore === hashAfter ? 'YES' : 'NO !!'} (sha256 ${hashBefore})`);
  console.log(`Reconciliation data rows: ${rows.length} (rows 2..${lastRow}); set-related rows listed: ${candidates}`);
  if (hashBefore !== hashAfter) process.exit(4);
})().catch((e) => { console.error('ERROR:', e.stack || e.message); process.exit(1); });
