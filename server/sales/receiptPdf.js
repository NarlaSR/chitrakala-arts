'use strict';
// ARCH-POS-01 (POS-7): the receipt as a PDF, drawn from the receipt's snapshot alone by the writer the commercial invoice
// uses, so the same snapshot always gives the same bytes. US Letter; long sales run on to further pages. Telugu prints
// as well as Latin and Devanagari. A receipt with any other script is not given out until English wording has been confirmed
// for it (withWording); words in place of what cannot be printed are only the last resort.
const fs = require('node:fs');
const path = require('node:path');
const { createDocument, wrap, unprintable } = require('../invoicing/pdf');
const { withTelugu } = require('../invoicing/pdfFonts');

const LOGO = { data: fs.readFileSync(path.join(__dirname, 'assets', 'receipt-logo.jpg')), width: 274, height: 300 };
const SHEET = { w: 612, h: 792, margin: 40 }; // US Letter
const PAGE = { left: 40, right: 572, top: 756, bottom: 58 };
const GRAY = 0.38;
const PALE = [0.97, 0.94, 0.9]; // a light tint of the site's brown

const dollars = (v) => {
  const s = String(v);
  return `${s.startsWith('-') ? '-' : ''}$${s.replace('-', '').replace(/\B(?=(\d{3})+(?!\d)(?:\.\d+)?$)/g, ',')}`;
};
const NOT_SHOWN = '(text not shown)';
// Words in place of each stretch of characters that cannot be printed. Invisible controls are simply left out.
const readable = (text) => {
  const bad = new Set(unprintable([text]));
  if (!bad.size) return text;
  let out = '';
  let hiding = false;
  let gap = '';
  for (const ch of text) {
    if (bad.has(ch)) {
      if (/[\p{Cc}\p{Cf}]/u.test(ch)) continue;
      if (!hiding) out += gap + NOT_SHOWN;
      hiding = true;
      gap = '';
    } else if (hiding && /\s/.test(ch)) {
      gap += ch; // a space inside an unprintable stretch is part of it
    } else {
      out += gap + ch;
      hiding = false;
      gap = '';
    }
  }
  return out + gap;
};
const readableAll = (value) => {
  if (typeof value === 'string') return readable(value);
  if (Array.isArray(value)) return value.map(readableAll);
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, readableAll(v)]));
  return value;
};
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const day = (value) => {
  if (!value) return '';
  const s = /^\d{4}-\d{2}-\d{2}$/.test(value) ? value : new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York' }).format(new Date(value));
  const [y, m, d] = s.split('-').map(Number);
  return `${MONTHS[m - 1]} ${d}, ${y}`;
};
const METHOD = { CASH: 'Cash', ZELLE: 'Zelle', CHASE: 'Card (Chase)' };
const CHANNEL = { TAP_TO_PAY: 'Tap to Pay', CARD_READER: 'Card reader', PAYMENT_LINK: 'Payment link', MANUAL_ENTRY: 'Keyed in' };

// The text on a receipt that a person or the catalogue supplied, each field passed through "change".
const eachText = (s, change) => {
  const at = (value, what) => (value ? change(value, what) : value);
  return {
    ...s,
    customer: { name: at(s.customer.name, 'Customer’s name'), email: at(s.customer.email, 'Customer’s e-mail'), phone: at(s.customer.phone, 'Customer’s telephone') },
    delivery: at(s.delivery, 'Delivery'),
    sale: { ...s.sale, location: at(s.sale.location, 'Sold at') },
    lines: s.lines.map((l) => ({ ...l, title: at(l.title, 'Item'), size: at(l.size, 'Size'), sku: at(l.sku, 'SKU') })),
    payments: s.payments.map((p) => ({ ...p, reference: at(p.reference, 'Payment reference') })),
  };
};
const cannotPrint = (text) => readable(text) !== text && readable(text).includes(NOT_SHOWN);

/** The fields the PDF cannot print, once each: [{ original, what }]. English wording is needed for these. */
function wordingNeeded(snapshot) {
  const collect = () => {
    const found = new Map();
    eachText(snapshot, (value, what) => {
      if (cannotPrint(value) && !found.has(value)) found.set(value, what);
      return value;
    });
    return [...found].map(([original, what]) => ({ original, what }));
  };
  // Telugu counts as printable only if this receipt can really be drawn with it.
  try {
    return withTelugu(() => { if (/[\u0C00-\u0C7F]/.test(JSON.stringify(snapshot))) draw(readableAll(snapshot)); return collect(); });
  } catch {
    return collect();
  }
}

/** The receipt as it is given out: the confirmed wording in place of the fields it was confirmed for. */
const withWording = (snapshot, wording) => {
  const english = new Map(wording.map((w) => [w.original, w.english]));
  return eachText(snapshot, (value) => english.get(value) || value);
};

// English wording is Latin letters, figures and punctuation that the standard fonts can print.
const isEnglishWording = (text) => !/[^\p{Script=Latin}\p{Script=Common}\p{Script=Inherited}]/u.test(text) && !cannotPrint(text);

// A fault in shaping Telugu must not leave a receipt without its PDF: it is then drawn with words in place of the Telugu.
function renderReceiptPdf(snapshot) {
  try {
    return withTelugu(() => draw(readableAll(snapshot)));
  } catch (error) {
    console.error(`Receipt ${snapshot.number}: Telugu could not be drawn:`, error.message);
    return draw(readableAll(snapshot));
  }
}

function draw(s) {
  const part = s.kind === 'DEPOSIT';
  const title = part ? 'PART PAYMENT RECEIPT' : 'SALES RECEIPT';
  const doc = createDocument({ watermark: null, sheet: SHEET });
  const { left, right } = PAGE;
  const need = (space, onNew) => {
    if (doc.y - space >= PAGE.bottom) return;
    doc.newPage();
    doc.text(`${s.business.name}  ·  ${title} ${s.number} (continued)`, left, PAGE.top - 8, { size: 9, gray: GRAY });
    doc.y = PAGE.top - 34;
    if (onNew) onNew();
  };

  // ─── who, and which receipt ────────────────────────────────────────────
  const logoHeight = 66;
  const logoWidth = (logoHeight * LOGO.width) / LOGO.height;
  doc.image(LOGO, left, PAGE.top - logoHeight, logoWidth, logoHeight);
  const x = left + logoWidth + 14;
  doc.text(s.business.name, x, PAGE.top - 16, { size: 15, bold: true });
  [`Operated by ${s.business.operator}`, ...s.business.emails, s.business.website]
    .forEach((v, i) => doc.text(v, x, PAGE.top - 31 - i * 11, { size: 9, gray: GRAY }));
  doc.y = PAGE.top - logoHeight - 12;
  doc.rule(left, doc.y, right, 1);
  doc.y -= 22;

  const meta = [['Receipt number', s.number], ['Issued', day(s.issued_at)], ['Sale number', `#${s.sale.id}`],
    ...(s.sale.date ? [['Sale date', day(s.sale.date)]] : [])];
  const top = doc.y;
  doc.text(title, left, top, { size: 17, bold: true });
  meta.forEach(([k, v], i) => {
    doc.text(k, right - 110, top + 2 - i * 13, { size: 9, gray: GRAY, align: 'right' });
    doc.text(v, right, top + 2 - i * 13, { size: 9, bold: true, align: 'right' });
  });
  doc.y = top - meta.length * 13 - 4;

  doc.fill(left, doc.y - 20, right - left, 28, PALE);
  doc.text(part ? 'PARTIAL PAYMENT — NOT PAID IN FULL' : 'PAID IN FULL', left + 10, doc.y - 10, { size: 11, bold: true });
  doc.text(part ? `Balance due ${dollars(s.money.balance)}` : `Total paid ${dollars(s.money.paid)}`, right - 10, doc.y - 10, { size: 11, bold: true, align: 'right' });
  doc.y -= 38;

  const customer = [s.customer.name, s.customer.email, s.customer.phone, s.delivery ? `Delivery to ${s.delivery}` : null].filter(Boolean)
    .flatMap((v) => wrap(v, 9, 260));
  const where = s.sale.location ? wrap(s.sale.location, 9, 235) : [];
  if (customer.length) doc.text('CUSTOMER', left, doc.y, { size: 8, bold: true, gray: GRAY });
  if (where.length) doc.text('SOLD AT', 330, doc.y, { size: 8, bold: true, gray: GRAY });
  customer.forEach((v, i) => doc.text(v, left, doc.y - 13 - i * 12, { size: 9 }));
  where.forEach((v, i) => doc.text(v, 330, doc.y - 13 - i * 12, { size: 9 }));
  if (customer.length || where.length) doc.y -= 24 + Math.max(customer.length, where.length) * 12;

  // ─── goods ─────────────────────────────────────────────────────────────
  const at = { qty: right - 225, unit: right - 150, discount: right - 80, label: right - 95 };
  const columns = [['Description', left, 'left'], ['Qty', at.qty, 'right'], ['Unit price', at.unit, 'right'], ['Discount', at.discount, 'right'], ['Amount', right, 'right']];
  const header = () => {
    for (const [name, x, align] of columns) doc.text(name, x, doc.y, { size: 8, bold: true, gray: GRAY, align });
    doc.y -= 6;
    doc.rule(left, doc.y, right, 0.8);
    doc.y -= 14;
  };
  need(60);
  header();
  for (const l of s.lines) {
    const name = wrap(l.title, 9.5, 270);
    const facts = [l.size, l.sku ? `SKU ${l.sku}` : null, l.type === 'MADE_TO_ORDER' ? 'Made to order' : null].filter(Boolean).join('  ·  ');
    const detail = facts ? wrap(facts, 8, 270) : [];
    const height = name.length * 12 + detail.length * 10 + 8;
    need(height, header);
    name.forEach((v, i) => doc.text(v, left, doc.y - i * 12, { size: 9.5 }));
    detail.forEach((v, i) => doc.text(v, left, doc.y - name.length * 12 - i * 10 + 1, { size: 8, gray: GRAY }));
    doc.text(String(l.quantity), at.qty, doc.y, { align: 'right' });
    doc.text(dollars(l.unit_price), at.unit, doc.y, { align: 'right' });
    doc.text(Number(l.discount) ? `-${dollars(l.discount)}` : '—', at.discount, doc.y, { align: 'right' });
    doc.text(dollars(l.amount), right, doc.y, { align: 'right' });
    doc.y -= height;
  }
  doc.rule(left, doc.y + 8, right);
  doc.y -= 8;

  // ─── totals ────────────────────────────────────────────────────────────
  const t = s.totals;
  const rates = t.state_percent !== null ? ` (state ${t.state_percent}% + local ${t.local_percent}%)` : '';
  const totals = [
    ['Items', dollars(t.items)],
    ...(Number(t.discount) ? [['Discount', `-${dollars(t.discount)}`]] : []),
    ...(Number(t.delivery) ? [['Delivery charge', dollars(t.delivery)]] : []),
    ['Subtotal before tax', dollars(t.subtotal)],
    [t.tax_exempt ? 'Sales tax (exempt)' : `Sales tax${rates}`, dollars(t.tax)],
  ];
  need(totals.length * 14 + 30);
  for (const [k, v] of totals) {
    doc.text(k, at.label, doc.y, { size: 9.5, align: 'right' });
    doc.text(v, right, doc.y, { size: 9.5, align: 'right' });
    doc.y -= 14;
  }
  doc.rule(316, doc.y + 8, right, 1);
  doc.text('Total', at.label, doc.y - 6, { size: 12, bold: true, align: 'right' });
  doc.text(dollars(t.total), right, doc.y - 6, { size: 12, bold: true, align: 'right' });
  doc.y -= 36;

  // ─── money ─────────────────────────────────────────────────────────────
  const paymentHeader = () => {
    doc.text('PAYMENTS RECEIVED', left, doc.y, { size: 8, bold: true, gray: GRAY });
    doc.text('Net payment', right, doc.y, { size: 8, bold: true, gray: GRAY, align: 'right' });
    doc.y -= 6;
    doc.rule(left, doc.y, right, 0.8);
    doc.y -= 14;
  };
  need(60);
  paymentHeader();
  for (const p of s.payments) {
    const returned = p.kind === 'REFUND';
    const what = [returned ? 'Money returned' : p.kind === 'OVERPAYMENT' ? 'Paid above the total' : null, METHOD[p.method], CHANNEL[p.channel]].filter(Boolean).join('  ·  ');
    const facts = [
      s.money.earlier ? (p.new ? 'New on this receipt' : 'On an earlier receipt') : null,
      p.reference ? `Reference ${p.reference}` : null,
      p.tendered ? `Cash tendered ${dollars(p.tendered)}  ·  Change given ${dollars(p.change_given)}  ·  Net payment ${dollars(p.amount)}` : null,
    ].filter(Boolean).join('  ·  ');
    const detail = facts ? wrap(facts, 8, 390) : [];
    const height = 16 + detail.length * 10;
    need(height, paymentHeader);
    doc.text(day(p.date), left, doc.y, { size: 9 });
    doc.text(what, left + 80, doc.y, { size: 9 });
    detail.forEach((v, i) => doc.text(v, left + 80, doc.y - 11 - i * 10, { size: 8, gray: GRAY }));
    doc.text(`${returned ? '-' : ''}${dollars(p.amount)}`, right, doc.y, { size: 9, align: 'right' });
    doc.y -= height;
  }
  doc.rule(left, doc.y + 8, right);
  doc.y -= 8;
  const { earlier } = s.money;
  const returnedSince = s.money.received.startsWith('-');
  const settled = [
    ...(earlier ? [
      [`Paid on earlier receipts (latest ${earlier.number})`, dollars(earlier.paid), false],
      [returnedSince ? 'Returned since then' : 'New on this receipt', dollars(s.money.received), true],
      ['Total paid to date', dollars(s.money.paid), false],
    ] : [['Paid toward this sale', dollars(s.money.paid), false]]),
    ['Balance due', dollars(s.money.balance), true],
    ...(Number(s.money.held) ? [['Held above the total, to be returned to you', dollars(s.money.held), false]] : [])];
  const removed = earlier && Number(earlier.paid) < Number(earlier.shown);
  need(settled.length * 16 + 26 + (removed ? 14 : 0)); // the balance and the closing words stay together
  for (const [k, v, strong] of settled) {
    doc.text(k, at.label, doc.y, { size: strong ? 11 : 9.5, bold: strong, align: 'right' });
    doc.text(v, right, doc.y, { size: strong ? 11 : 9.5, bold: strong, align: 'right' });
    doc.y -= 16;
  }
  if (removed) {
    doc.text(`An amount shown on receipt ${earlier.number} is no longer counted.`, right, doc.y, { size: 8.5, gray: GRAY, align: 'right' });
    doc.y -= 14;
  }
  doc.y -= 10;
  doc.text(part ? 'This receipt is for part of the price only. The balance shown above has not been paid.' : 'Thank you for your purchase.', left, doc.y, { size: 9, gray: GRAY });

  doc.footer((page, count) => {
    doc.text(`${s.business.name}  ·  Receipt ${s.number}`, left, 30, { size: 8, gray: GRAY });
    doc.text(`Page ${page} of ${count}`, right, 30, { size: 8, gray: GRAY, align: 'right' });
  });
  return doc.build(`Receipt ${s.number}`);
}

module.exports = { renderReceiptPdf, wordingNeeded, withWording, isEnglishWording, readable };
