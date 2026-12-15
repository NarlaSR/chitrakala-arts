'use strict';
// ARCH-INV-11: a small PDF writer for the commercial invoice. Western European (Windows-1252) text uses the standard
// Helvetica fonts. Further Latin, Greek, Cyrillic, Devanagari and the rupee sign are printed with embedded fonts (see
// pdfFonts.js). Any other character cannot be printed: issuing is blocked while an invoice contains one, and this writer
// refuses to produce a final document with it. Nothing is ever silently replaced.
// The output depends only on the data passed in, so the same snapshot always produces the same bytes.
const { byteOf, scriptOf, runsOf, shape, utf16, createEmbeddedFonts, forReceipt } = require('./pdfFonts');

// The distinct characters of `strings` that the PDF cannot print.
function unprintable(strings) {
  const bad = new Set();
  for (const s of strings) {
    if (typeof s !== 'string') continue;
    for (const ch of s) {
      if (ch === '\n' || ch === '\r' || ch === '\t') continue;
      if (scriptOf(ch) === null) bad.add(ch);
    }
  }
  return [...bad];
}

const codePoint = (ch) => `U+${ch.codePointAt(0).toString(16).toUpperCase().padStart(4, '0')}`;

// What is actually set on the page. An unprintable character can only reach it on a DRAFT preview, where it shows as its
// code, for example [U+0C15].
const printable = (s) => [...String(s)].map((ch) => (ch === '\t' || ch === '\n' || ch === '\r' ? ' ' : scriptOf(ch) === null ? `[${codePoint(ch)}]` : ch)).join('');

// Helvetica (WinAnsi) bytes of text already known to be Western European.
const encode = (s) => [...s].map((ch) => String.fromCharCode(byteOf(ch.codePointAt(0)))).join('');
const isBuiltin = (s) => [...s].every((ch) => byteOf(ch.codePointAt(0)) !== null);

class UnprintableTextError extends Error {
  constructor(characters) {
    super(`These characters cannot be printed on the PDF: ${characters.map((c) => `${c} (${codePoint(c)})`).join(', ')}.`);
    this.name = 'UnprintableTextError';
    this.characters = characters;
  }
}

// Advance widths (1/1000 em) for ASCII 32..126, from the Adobe core font metrics.
const REGULAR = [278, 278, 355, 556, 556, 889, 667, 191, 333, 333, 389, 584, 278, 333, 278, 278, 556, 556, 556, 556, 556, 556, 556, 556, 556, 556, 278, 278, 584, 584, 584, 556, 1015, 667, 667, 722, 722, 667, 611, 778, 722, 278, 500, 667, 556, 833, 722, 778, 667, 778, 722, 667, 611, 722, 667, 944, 667, 667, 611, 278, 278, 278, 469, 556, 333, 556, 556, 500, 556, 556, 278, 556, 556, 222, 222, 500, 222, 833, 556, 556, 556, 556, 333, 500, 278, 556, 500, 722, 500, 500, 500, 334, 260, 334, 584];
const BOLD = [278, 333, 474, 556, 556, 889, 722, 238, 333, 333, 389, 584, 278, 333, 278, 278, 556, 556, 556, 556, 556, 556, 556, 556, 556, 556, 333, 333, 584, 584, 584, 611, 975, 722, 722, 722, 722, 667, 611, 778, 722, 278, 556, 722, 611, 833, 722, 778, 667, 778, 722, 667, 611, 722, 667, 944, 667, 667, 611, 333, 278, 333, 584, 556, 333, 556, 611, 556, 611, 556, 333, 611, 611, 278, 278, 556, 278, 889, 611, 611, 611, 611, 389, 556, 333, 611, 556, 778, 556, 556, 500, 389, 280, 389, 584];

const builtinWidth = (s, size, bold) => {
  const table = bold ? BOLD : REGULAR;
  let w = 0;
  for (const ch of encode(s)) {
    const c = ch.charCodeAt(0);
    if (c >= 32 && c <= 126) w += table[c - 32];
    else w += forReceipt() && c === 0x97 ? 1000 : forReceipt() && c === 0xB7 ? 278 : 667;
  }
  return (w * size) / 1000;
};

const widthOf = (s, size, bold) => {
  const t = printable(s);
  if (isBuiltin(t)) return builtinWidth(t, size, bold);
  return runsOf(t).reduce((a, r) => a + (r.script === 'builtin' ? builtinWidth(r.text, size, bold) : (shape(r.script, bold, r.text).width * size) / 1000), 0);
};

// A word is only ever broken between whole characters as a reader sees them (never inside a Devanagari syllable).
const segmenter = new Intl.Segmenter('en', { granularity: 'grapheme' });

// Greedy wrap to `max` points; a word longer than a whole line is broken.
function wrap(s, size, max, bold) {
  const out = [];
  for (const paragraph of String(s ?? '').split('\n')) {
    let line = '';
    for (let word of paragraph.split(/\s+/).filter(Boolean)) {
      const candidate = line ? `${line} ${word}` : word;
      if (widthOf(candidate, size, bold) <= max) { line = candidate; continue; }
      if (line) out.push(line);
      line = '';
      let parts = [...segmenter.segment(word)].map((x) => x.segment);
      while (widthOf(parts.join(''), size, bold) > max && parts.length > 1) {
        let n = parts.length - 1;
        while (n > 1 && widthOf(parts.slice(0, n).join(''), size, bold) > max) n -= 1;
        out.push(parts.slice(0, n).join(''));
        parts = parts.slice(n);
      }
      line = parts.join('');
    }
    out.push(line);
  }
  while (out.length > 1 && out[out.length - 1] === '') out.pop();
  return out;
}

const PAGE = { w: 595.28, h: 841.89, margin: 40 };
const num = (n) => (Math.round(n * 100) / 100).toString();
const literal = (s) => `(${encode(s).replace(/[\\()]/g, '\\$&')})`;
const textString = (s) => (isBuiltin(s) ? literal(s) : `<FEFF${utf16(s)}>`);

// sheet: the paper, in points. The invoice is A4; the receipt asks for US Letter.
function createDocument({ watermark, sheet = PAGE }) {
  const pages = [];
  let ops = null;
  const missing = new Set(); // every character, in any text drawn, that the fonts cannot print
  const fonts = createEmbeddedFonts();
  const images = []; // JPEG pictures, each embedded once
  // One line of text that needs an embedded font: shaped glyphs placed one by one, marked with the text they stand for.
  const mixedText = (t, left, y, size, bold, gray) => {
    let x = left;
    for (const r of runsOf(t)) {
      if (r.script === 'builtin') {
        ops.push(`BT ${num(gray)} g /${bold ? 'F2' : 'F1'} ${size} Tf ${num(x)} ${num(y)} Td ${literal(r.text)} Tj ET`);
        x += builtinWidth(r.text, size, bold);
        continue;
      }
      const shaped = shape(r.script, bold, r.text);
      const { name, codes } = fonts.encode(r.script, bold, shaped.glyphs);
      const scale = (shaped.unit * size) / 1000;
      let pen = x;
      const placed = codes.map((code, i) => {
        const p = shaped.positions[i];
        const at = `1 0 0 1 ${num(pen + p.xOffset * scale)} ${num(y + p.yOffset * scale)} Tm <${code}> Tj`;
        pen += p.xAdvance * scale;
        return at;
      });
      ops.push(`/Span << /ActualText <FEFF${utf16(r.text)}> >> BDC BT ${num(gray)} g /${name} ${size} Tf ${placed.join(' ')} ET EMC`);
      x += (shaped.width * size) / 1000;
    }
  };
  const doc = {
    y: 0,
    pages,
    missing,
    newPage() {
      ops = [];
      pages.push(ops);
      doc.y = sheet.h - sheet.margin;
      if (watermark) {
        ops.push(`q 0.82 g BT /F2 44 Tf 0.7071 0.7071 -0.7071 0.7071 120 230 Tm ${literal(watermark)} Tj ET Q`);
      }
    },
    text(s, x, y, { size = 9, bold = false, align = 'left', gray = 0 } = {}) {
      if (s === null || s === undefined || s === '') return;
      for (const ch of unprintable([String(s)])) missing.add(ch);
      const w = widthOf(s, size, bold);
      const left = align === 'right' ? x - w : align === 'center' ? x - w / 2 : x;
      const t = printable(s);
      if (!isBuiltin(t)) mixedText(t, left, y, size, bold, gray);
      else ops.push(`BT ${num(gray)} g /${bold ? 'F2' : 'F1'} ${size} Tf ${num(left)} ${num(y)} Td ${literal(t)} Tj ET`);
    },
    // picture: { data: JPEG bytes, width, height in pixels }, drawn w by h points with its lower left corner at x, y.
    image(picture, x, y, w, h) {
      let i = images.indexOf(picture);
      if (i < 0) i = images.push(picture) - 1;
      ops.push(`q ${num(w)} 0 0 ${num(h)} ${num(x)} ${num(y)} cm /Im${i + 1} Do Q`);
    },
    fill(x, y, w, h, rgb) {
      ops.push(`q ${rgb.map(num).join(' ')} rg ${num(x)} ${num(y)} ${num(w)} ${num(h)} re f Q`);
    },
    rule(x1, y, x2, weight = 0.5) {
      ops.push(`${num(weight)} w 0.4 G ${num(x1)} ${num(y)} m ${num(x2)} ${num(y)} l S`);
    },
    // Footer text needs the page count, so it is added after layout.
    footer(fn) {
      pages.forEach((page, i) => {
        ops = page;
        fn(i + 1, pages.length);
      });
    },
    build(title) {
      const objects = [
        '<< /Type /Catalog /Pages 2 0 R >>',
        null,
        '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>',
        '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>',
        `<< /Title ${textString(printable(title))} /Producer (Chitrakala Arts) >>`,
      ];
      const embedded = fonts.build(objects);
      const pictures = images.map((p, i) => {
        objects.push(`<< /Type /XObject /Subtype /Image /Width ${p.width} /Height ${p.height} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length ${p.data.length} >>\nstream\n${p.data.toString('latin1')}\nendstream`);
        return `/Im${i + 1} ${objects.length} 0 R`;
      });
      const xobjects = pictures.length ? ` /XObject << ${pictures.join(' ')} >>` : '';
      const kids = [];
      for (const page of pages) {
        const stream = page.join('\n');
        const contentId = objects.length + 2;
        kids.push(`${objects.length + 1} 0 R`);
        objects.push(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${sheet.w} ${sheet.h}] /Resources << /Font << ${['/F1 3 0 R /F2 4 0 R', ...embedded].join(' ')} >>${xobjects} >> /Contents ${contentId} 0 R >>`);
        objects.push(`<< /Length ${Buffer.byteLength(stream, 'latin1')} >>\nstream\n${stream}\nendstream`);
      }
      objects[1] = `<< /Type /Pages /Count ${pages.length} /Kids [${kids.join(' ')}] >>`;
      let out = '%PDF-1.4\n%âãÏÓ\n';
      const offsets = objects.map((body, i) => {
        const at = Buffer.byteLength(out, 'latin1');
        out += `${i + 1} 0 obj\n${body}\nendobj\n`;
        return at;
      });
      const xref = Buffer.byteLength(out, 'latin1');
      out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
      out += offsets.map((o) => `${String(o).padStart(10, '0')} 00000 n \n`).join('');
      out += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R /Info 5 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
      return Buffer.from(out, 'latin1');
    },
  };
  doc.newPage();
  return doc;
}

// 1234567.50 -> "1,234,567.50" (the currency code is printed in the column headings and totals).
const grouped = (s) => (s === null || s === undefined ? '' : String(s).replace(/\B(?=(\d{3})+(?!\d)(?:\.\d+)?$)/g, ','));

const partyLines = (p) => (p ? [p.name, p.trade_name ? `DBA ${p.trade_name}` : null, ...(p.address_lines || []), p.country, p.tax_id ? `Tax / registration ID: ${p.tax_id}` : null, p.contact].filter(Boolean) : []);

const COLUMNS = [
  { key: 'no', title: '#', x: 40, w: 18, align: 'left' },
  { key: 'description', title: 'Description of goods', x: 60, w: 192, align: 'left' },
  { key: 'sku', title: 'SKU / size', x: 256, w: 82, align: 'left' },
  { key: 'quantity', title: 'Sets', x: 368, w: 28, align: 'right' },
  { key: 'per', title: 'Pcs/set', x: 408, w: 36, align: 'right' },
  { key: 'pieces', title: 'Pieces', x: 442, w: 32, align: 'right' },
  { key: 'unit', title: 'Unit value', x: 500, w: 52, align: 'right' },
  { key: 'total', title: 'Amount', x: 555, w: 52, align: 'right' },
];

/**
 * model: { invoice_number, issue_date, currency, revision, revision_type, supplier_approval_reference, header,
 *          lines: [{description, sku, size_label, quantity, components_per_set, total_components, unit_value, line_total, unresolved, unresolved_note}],
 *          totals: {merchandise, charges: {...}, total, sets, pieces}, shipment_departed, issuer_type, intended_use,
 *          condition: {completeness: 'COMPLETE'|'INCOMPLETE'|'NOT_VERIFIED', verified, counts, notes} (see invoiceModel) }
 */
// What a document may claim. A buyer-prepared record says so on every page and never looks like the seller's own invoice.
function provenance(model) {
  const h = model.header || {};
  if (model.issuer_type === 'SUPPLIER_AUTHORIZED') {
    return {
      subtitle: null,
      footer: '',
      statement: model.revision > 0 ? null : `Issued with the seller's authorization. Authorization reference: ${model.supplier_approval_reference || '(missing)'}.`,
      signature: 'Authorised signature',
    };
  }
  const buyer = h.buyer && h.buyer.name ? `, ${h.buyer.name},` : '';
  return {
    subtitle: 'BUYER-PREPARED RECORD - NOT ISSUED BY THE SELLER',
    footer: 'Buyer-prepared record  ·  ',
    statement: `Prepared by the buyer${buyer} as an internal record from information supplied by the seller. It is not issued, signed or authorized by the seller, and it is not a customs or shipping document.`,
    signature: 'Prepared by (buyer)',
  };
}

// B3: every generated document that is not a customs invoice says so on the page, and says how much of the shipment it
// covers when that is not all of it. The same words go in the footer of every page.
function useLabels(model) {
  if (model.intended_use === 'CUSTOMS') return null;
  const labels = [{ headline: 'INTERNAL RECORD — NOT FOR CUSTOMS USE', detail: null }];
  const c = model.coverage;
  if (c && c.state !== 'FULL') {
    const extra = [
      c.unmatched_lines ? `${c.unmatched_lines} invoice line(s) not matched to a shipment line` : null,
      c.sets_extra ? `${c.sets_extra} artwork(s) / set(s) more than the shipment records` : null,
    ].filter(Boolean);
    const of = `${c.sets_covered} of ${c.sets_total} artworks / sets of the shipment`;
    const lines = `${c.lines_full} of ${c.lines_total} shipment line(s) in full${c.lines_part ? `, ${c.lines_part} in part` : ''}`;
    if (c.state === 'PARTIAL') labels.push({ headline: 'PARTIAL RECORD — DOES NOT COVER THE COMPLETE SHIPMENT', detail: `Covers ${lines}; ${of}.${extra.length ? ` ${extra.join('; ')}.` : ''}` });
    else if (c.state === 'NOT_ESTABLISHED') labels.push({ headline: 'COVERAGE OF THE SHIPMENT NOT ESTABLISHED', detail: `${extra.join('; ')}. The matched lines cover ${lines}; ${of}.` });
    else labels.push({ headline: 'QUANTITIES DIFFER FROM THE SHIPMENT', detail: `Covers ${lines}; ${of}${extra.length ? `; ${extra.join('; ')}` : ''}.` });
  }
  return labels;
}

function renderInvoicePdf(model, { draft = false } = {}) {
  const h = model.header || {};
  const cur = model.currency;
  const doc = createDocument({ watermark: draft ? 'DRAFT — NOT ISSUED' : null });
  const right = PAGE.w - PAGE.margin;
  const bottom = 70;
  const need = (space, onNew) => {
    if (doc.y - space >= bottom) return;
    doc.newPage();
    if (onNew) onNew();
  };
  const block = (s, x, width, opts = {}) => {
    const size = opts.size || 9;
    for (const line of wrap(s, size, width, opts.bold)) {
      need(size + 3);
      doc.text(line, x, doc.y, opts);
      doc.y -= size + 3;
    }
  };

  const origin = provenance(model);
  const top = doc.y;
  doc.text('COMMERCIAL INVOICE', PAGE.margin, top - 8, { size: 17, bold: true });
  if (origin.subtitle) doc.text(origin.subtitle, PAGE.margin, top - 26, { size: 9, bold: true });
  const meta = [
    ['Invoice number', model.invoice_number || '(not assigned)'],
    ['Issue date', model.issue_date || '(not set)'],
    ['Currency', cur],
    ...(model.revision > 0 ? [['Revision', String(model.revision)]] : []),
  ];
  meta.forEach(([k, v], i) => {
    doc.text(`${k}:`, right - 160, top - 4 - i * 13, { size: 9, gray: 0.35 });
    doc.text(v, right, top - 4 - i * 13, { size: 9, bold: true, align: 'right' });
  });
  doc.y = Math.min(top - 16 - meta.length * 13, top - 36);
  doc.rule(PAGE.margin, doc.y, right, 1);
  doc.y -= 16;
  const labels = useLabels(model);
  if (labels) {
    for (const l of labels) {
      block(l.headline, PAGE.margin, right - PAGE.margin, { size: 11, bold: true });
      if (l.detail) block(l.detail, PAGE.margin, right - PAGE.margin, { size: 9 });
    }
    doc.y -= 8;
  }

  const half = (right - PAGE.margin) / 2 - 8;
  const partyRow = (pairs) => {
    const shown = pairs.filter(([, p]) => partyLines(p).length);
    if (!shown.length) return;
    const columns = shown.map(([title, p]) => ({ title, lines: partyLines(p).flatMap((l) => wrap(l, 9, half)) }));
    const rows = Math.max(...columns.map((c) => c.lines.length));
    need(rows * 12 + 26);
    const start = doc.y;
    columns.forEach((c, i) => {
      const x = PAGE.margin + i * (half + 16);
      doc.text(c.title, x, start, { size: 8, bold: true, gray: 0.35 });
      c.lines.forEach((l, j) => doc.text(l, x, start - 13 - j * 12, { size: 9, bold: j === 0 }));
    });
    doc.y = start - 13 - rows * 12 - 8;
  };
  partyRow([['SELLER / EXPORTER', h.seller], ['BUYER / BILL TO', h.buyer]]);
  partyRow([['CONSIGNEE', h.consignee], ['SHIP TO', h.ship_to]]);
  partyRow([['IMPORTER OF RECORD', h.importer_of_record]]);

  const s = h.shipment || {};
  const facts = [
    ['Shipment reference', s.reference], ['Carrier', s.carrier], ['Tracking / AWB', s.tracking], ['Shipment date', s.shipment_date],
    ['Delivery date', s.delivery_date], ['Origin', s.origin], ['Destination', s.destination], ['Payment terms', h.payment_terms],
    ['Delivery terms', h.incoterms ? `${h.incoterms}${h.incoterms_place ? ` ${h.incoterms_place}` : ''} (Incoterms 2020)` : null],
    ['Shipping packages', h.packages ? String(h.packages) : null],
    ['Gross weight', h.gross_weight ? `${h.gross_weight} ${h.gross_weight_unit || ''}`.trim() : null],
  ].filter(([, v]) => v);
  if (facts.length) {
    need(facts.length * 12 + 10);
    for (const [k, v] of facts) {
      doc.text(`${k}:`, PAGE.margin, doc.y, { size: 9, gray: 0.35 });
      block(v, PAGE.margin + 105, right - PAGE.margin - 105);
    }
    doc.y -= 4;
  }

  const tableHeader = () => {
    doc.rule(PAGE.margin, doc.y + 11, right);
    for (const c of COLUMNS) doc.text(c.title, c.x, doc.y, { size: 8, bold: true, align: c.align });
    doc.y -= 5;
    doc.rule(PAGE.margin, doc.y, right);
    doc.y -= 12;
  };
  need(60);
  tableHeader();

  const aggregated = h.presentation === 'AGGREGATED';
  const rows = aggregated
    ? [{ description: h.aggregate_description || '', quantity: model.totals.sets, total_components: model.totals.pieces, line_total: model.totals.merchandise }]
    : model.lines;
  rows.forEach((line, i) => {
    const customs = [line.hs_code ? `HS ${line.hs_code}` : null, line.country_of_origin ? `Origin: ${line.country_of_origin}` : null].filter(Boolean).join('  ·  ');
    const description = [line.description || '', customs || null, line.unresolved ? `UNRESOLVED: ${line.unresolved_note || 'details to be confirmed'}` : null]
      .filter((x) => x !== null).join('\n');
    const cells = {
      no: [String(i + 1)],
      description: wrap(description, 8.5, COLUMNS[1].w),
      sku: [line.sku, line.size_label].filter(Boolean).flatMap((v) => wrap(v, 8.5, COLUMNS[2].w)),
      quantity: [line.quantity ? String(line.quantity) : ''],
      per: [line.components_per_set ? String(line.components_per_set) : ''],
      pieces: [line.total_components ? String(line.total_components) : ''],
      unit: [grouped(line.unit_value)],
      total: [grouped(line.line_total)],
    };
    const height = Math.max(...Object.values(cells).map((c) => c.length || 1)) * 11;
    need(height + 4, tableHeader);
    for (const c of COLUMNS) cells[c.key].forEach((v, j) => doc.text(v, c.x, doc.y - j * 11, { size: 8.5, align: c.align }));
    doc.y -= height + 4;
  });
  doc.rule(PAGE.margin, doc.y + 8, right);

  const charges = model.totals.charges || {};
  const totalRows = [
    [`Merchandise value (${cur})`, model.totals.merchandise],
    ...[['Packaging', charges.packaging], ['Shipping', charges.shipping], ['Insurance', charges.insurance], [h.other_charges_label || 'Other charges', charges.other]]
      .filter(([, v]) => v !== null && v !== undefined)
      .map(([k, v]) => [`${k} (${cur})`, v]),
  ];
  need((totalRows.length + 3) * 13);
  doc.y -= 6;
  for (const [k, v] of totalRows) {
    doc.text(k, 490, doc.y, { size: 9, align: 'right' });
    doc.text(grouped(v), 555, doc.y, { size: 9, align: 'right' });
    doc.y -= 13;
  }
  doc.rule(360, doc.y + 9, right, 1);
  doc.text(`TOTAL (${cur})`, 490, doc.y - 3, { size: 11, bold: true, align: 'right' });
  doc.text(model.totals.total === null ? 'incomplete' : grouped(model.totals.total), 555, doc.y - 3, { size: 11, bold: true, align: 'right' });
  // "Complete" is printed only when the condition record says so; otherwise the quantities are stated without that claim.
  const condition = model.condition || { completeness: 'NOT_VERIFIED', verified: false, counts: null, notes: [] };
  const setsLabel = condition.completeness === 'COMPLETE' ? 'Complete artworks / sets' : 'Artworks / sets';
  const setsNote = condition.completeness === 'NOT_VERIFIED' ? ' (completeness not verified)'
    : condition.completeness === 'INCOMPLETE' ? (condition.counts ? `, of which incomplete or damaged: ${condition.counts.sets_incomplete_or_damaged}` : ' (includes incomplete or damaged sets, see below)')
      : '';
  // B4: missing pieces were not shipped and damaged ones were, but the packing record counts them together. The PDF never
  // states either number as shipped, and never calls the listed pieces "physical" once any are recorded missing or damaged.
  const incomplete = condition.completeness === 'INCOMPLETE';
  const piecesLabel = incomplete ? 'Pieces on the packing list' : 'Physical pieces';
  const piecesNote = condition.counts ? `, of which recorded as missing or damaged: ${condition.counts.pieces_missing_or_damaged}`
    : incomplete ? ' (not all confirmed as shipped, see below)' : condition.verified ? '' : ' (not verified)';
  const counts = [
    model.totals.sets ? `${setsLabel}: ${model.totals.sets}${setsNote}` : null,
    model.totals.pieces ? `${piecesLabel}: ${model.totals.pieces}${piecesNote}` : null,
  ].filter(Boolean).flatMap((c) => wrap(c, 9, right - PAGE.margin));
  if (incomplete) counts.push('Missing and damaged pieces are counted together: the record does not show which were shipped.');
  counts.forEach((c, i) => doc.text(c, PAGE.margin, doc.y - 3 - i * 12, { size: i === counts.length - 1 && incomplete ? 8 : 9, gray: i === counts.length - 1 && incomplete ? 0.35 : 0 }));
  doc.y -= Math.max(30, counts.length * 12 + 12);

  if (condition.notes.length) {
    need(40);
    block('Condition of goods', PAGE.margin, 300, { size: 8, bold: true, gray: 0.35 });
    for (const n of condition.notes) block(`${aggregated ? '' : `Line ${n.line_no}, `}${n.description}: ${n.text}`, PAGE.margin, right - PAGE.margin);
    doc.y -= 6;
  }

  if (h.notes) {
    need(30);
    block('Notes', PAGE.margin, 300, { size: 8, bold: true, gray: 0.35 });
    block(h.notes, PAGE.margin, right - PAGE.margin);
    doc.y -= 6;
  }

  const statements = [];
  if (origin.statement) statements.push(origin.statement);
  if (model.revision > 0) statements.push(`Revision ${model.revision} of invoice ${model.invoice_number || ''}; it replaces the earlier version.`);
  if (model.revision_type === 'INTERNAL_CORRECTION') statements.push('Internal accounting correction by the buyer. This is not a supplier-issued amendment.');
  if (model.revision_type === 'SUPPLIER_AMENDMENT') statements.push(`Amendment approved by the supplier. Approval reference: ${model.supplier_approval_reference || '(missing)'}.`);
  if (model.shipment_departed) statements.push('Prepared after the shipment departed. This document does not by itself amend any customs filing or shipping document.');
  for (const st of statements) block(st, PAGE.margin, right - PAGE.margin, { size: 8, gray: 0.35 });

  const sign = h.signatory || {};
  need(80);
  doc.y -= 40;
  doc.rule(360, doc.y, right);
  doc.text(origin.signature, 360, doc.y - 11, { size: 8, gray: 0.35 });
  [sign.name, sign.title, sign.date ? `Date: ${sign.date}` : null].filter(Boolean)
    .forEach((v, i) => doc.text(v, 360, doc.y - 23 - i * 11, { size: 9 }));

  doc.footer((page, count) => {
    doc.text(`${draft ? 'DRAFT — NOT ISSUED  ·  ' : ''}${origin.footer}Invoice ${model.invoice_number || '(not assigned)'}${model.revision > 0 ? ` rev ${model.revision}` : ''}`, PAGE.margin, 34, { size: 8, gray: 0.35 });
    doc.text(`Page ${page} of ${count}`, right, 34, { size: 8, gray: 0.35, align: 'right' });
    if (labels) doc.text(labels.map((l) => l.headline).join('  ·  '), PAGE.margin, 22, { size: 8, bold: true });
  });
  for (const ch of unprintable([model.invoice_number])) doc.missing.add(ch); // also the document title
  if (!draft && doc.missing.size) throw new UnprintableTextError([...doc.missing]);
  return doc.build(`Commercial Invoice ${model.invoice_number || 'draft'}`);
}

module.exports = { renderInvoicePdf, createDocument, unprintable, codePoint, UnprintableTextError, wrap, widthOf };
