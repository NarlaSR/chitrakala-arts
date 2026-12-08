'use strict';
// ARCH-INV-11: a small PDF writer for the commercial invoice. No third-party package: the standard Helvetica fonts with
// WinAnsi (Windows-1252) text only. Characters outside that set (for example Devanagari or the rupee sign) cannot be
// printed: issuing is blocked while an invoice contains them, and this writer refuses to produce a final document with one.
// Nothing is ever silently replaced.
// The output depends only on the data passed in, so the same snapshot always produces the same bytes.

// Unicode -> Windows-1252 byte for the 0x80-0x9F range (Latin-1 0xA0-0xFF maps to itself).
const CP1252 = new Map([
  [0x20AC, 0x80], [0x201A, 0x82], [0x0192, 0x83], [0x201E, 0x84], [0x2026, 0x85], [0x2020, 0x86], [0x2021, 0x87],
  [0x02C6, 0x88], [0x2030, 0x89], [0x0160, 0x8A], [0x2039, 0x8B], [0x0152, 0x8C], [0x017D, 0x8E], [0x2018, 0x91],
  [0x2019, 0x92], [0x201C, 0x93], [0x201D, 0x94], [0x2022, 0x95], [0x2013, 0x96], [0x2014, 0x97], [0x02DC, 0x98],
  [0x2122, 0x99], [0x0161, 0x9A], [0x203A, 0x9B], [0x0153, 0x9C], [0x017E, 0x9E], [0x0178, 0x9F],
]);

const byteOf = (code) => {
  if (code >= 0x20 && code <= 0x7E) return code;
  if (code >= 0xA0 && code <= 0xFF) return code;
  return CP1252.get(code) ?? null;
};

// The distinct characters of `strings` that the PDF cannot print.
function unprintable(strings) {
  const bad = new Set();
  for (const s of strings) {
    if (typeof s !== 'string') continue;
    for (const ch of s) {
      if (ch === '\n' || ch === '\r' || ch === '\t') continue;
      if (byteOf(ch.codePointAt(0)) === null) bad.add(ch);
    }
  }
  return [...bad];
}

const codePoint = (ch) => `U+${ch.codePointAt(0).toString(16).toUpperCase().padStart(4, '0')}`;

// An unprintable character can only reach the page on a DRAFT preview, where it shows as its code, for example [U+0915].
function encode(s) {
  let out = '';
  for (const ch of String(s)) {
    const b = ch === '\t' || ch === '\n' || ch === '\r' ? 0x20 : byteOf(ch.codePointAt(0));
    out += b === null ? `[${codePoint(ch)}]` : String.fromCharCode(b);
  }
  return out;
}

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

const widthOf = (s, size, bold) => {
  const table = bold ? BOLD : REGULAR;
  let w = 0;
  for (const ch of encode(s)) {
    const c = ch.charCodeAt(0);
    w += c >= 32 && c <= 126 ? table[c - 32] : 667;
  }
  return (w * size) / 1000;
};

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
      while (widthOf(word, size, bold) > max && word.length > 1) {
        let n = word.length - 1;
        while (n > 1 && widthOf(word.slice(0, n), size, bold) > max) n -= 1;
        out.push(word.slice(0, n));
        word = word.slice(n);
      }
      line = word;
    }
    out.push(line);
  }
  while (out.length > 1 && out[out.length - 1] === '') out.pop();
  return out;
}

const PAGE = { w: 595.28, h: 841.89, margin: 40 };
const num = (n) => (Math.round(n * 100) / 100).toString();
const literal = (s) => `(${encode(s).replace(/[\\()]/g, '\\$&')})`;

function createDocument({ watermark }) {
  const pages = [];
  let ops = null;
  const missing = new Set(); // every character, in any text drawn, that the fonts cannot print
  const doc = {
    y: 0,
    pages,
    missing,
    newPage() {
      ops = [];
      pages.push(ops);
      doc.y = PAGE.h - PAGE.margin;
      if (watermark) {
        ops.push(`q 0.82 g BT /F2 44 Tf 0.7071 0.7071 -0.7071 0.7071 120 230 Tm ${literal(watermark)} Tj ET Q`);
      }
    },
    text(s, x, y, { size = 9, bold = false, align = 'left', gray = 0 } = {}) {
      if (s === null || s === undefined || s === '') return;
      for (const ch of unprintable([String(s)])) missing.add(ch);
      const w = widthOf(s, size, bold);
      const left = align === 'right' ? x - w : align === 'center' ? x - w / 2 : x;
      ops.push(`BT ${num(gray)} g /${bold ? 'F2' : 'F1'} ${size} Tf ${num(left)} ${num(y)} Td ${literal(s)} Tj ET`);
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
        `<< /Title ${literal(title)} /Producer (Chitrakala Arts) >>`,
      ];
      const kids = [];
      for (const page of pages) {
        const stream = page.join('\n');
        const contentId = objects.length + 2;
        kids.push(`${objects.length + 1} 0 R`);
        objects.push(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${PAGE.w} ${PAGE.h}] /Resources << /Font << /F1 3 0 R /F2 4 0 R >> >> /Contents ${contentId} 0 R >>`);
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
  const piecesNote = condition.counts ? `, of which missing or damaged: ${condition.counts.pieces_missing_or_damaged}` : condition.verified ? '' : ' (not verified)';
  const counts = [
    model.totals.sets ? `${setsLabel}: ${model.totals.sets}${setsNote}` : null,
    model.totals.pieces ? `${condition.counts ? 'Pieces listed' : 'Physical pieces'}: ${model.totals.pieces}${piecesNote}` : null,
  ].filter(Boolean).flatMap((c) => wrap(c, 9, 300));
  counts.forEach((c, i) => doc.text(c, PAGE.margin, doc.y - 3 - i * 12, { size: 9 }));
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
  });
  for (const ch of unprintable([model.invoice_number])) doc.missing.add(ch); // also the document title
  if (!draft && doc.missing.size) throw new UnprintableTextError([...doc.missing]);
  return doc.build(`Commercial Invoice ${model.invoice_number || 'draft'}`);
}

module.exports = { renderInvoicePdf, unprintable, codePoint, UnprintableTextError, wrap, widthOf };
