'use strict';
// ARCH-POS-01 (POS-7): receipts. A receipt is a numbered, unchangeable copy of what the customer is told: the goods, the
// tax and the money seen. It is issued on request for a completed sale, or for a held sale with part of the money in.
// Nothing here changes a sale or its money, so a receipt or e-mail that fails can never undo a sale.
// Costs, margins, processing fees, staff names, discount reasons and notes are never read into a receipt.
const crypto = require('node:crypto');
const V = require('../invoicing/validate');
const { describeError } = require('../contactDelivery');
const { toMinor, fromMinor } = require('../invoicing/money');
const { renderReceiptPdf, wordingNeeded, withWording, isEnglishWording, dollars, depositWords, RECEIPT_WORDING } = require('./receiptPdf');

const { InvError, invalid } = V;
const refuse = (status, code, message, extra) => { throw new InvError(status, code, message, extra); };

// The only business details printed. There is no address or telephone number to print: none has been supplied.
const BUSINESS = { name: 'Sainar Chitrakala Ventures', operator: 'Sainar Ventures Group LLC', website: 'chitrakala-arts.com' };
const SENDER = `${BUSINESS.name} <info@chitrakala-arts.com>`; // the address the site already sends from
const SEND_TIMEOUT_MS = 20000;
const REPEAT_WINDOW_SECONDS = 60;
const MAX_SENDS = 10;

const percent = (fraction) => String(Math.round(Number(fraction) * 1000000) / 10000);
const sum = (rows) => rows.reduce((a, r) => a + toMinor(r.amount), 0);

/** The verified money on a sale: what counts toward it, what is held above the total, and the entries to list. */
function moneyOf(sale) {
  // Money returned for goods taken back from a completed sale is on its own refund receipts, not on the sale's.
  const seen = sale.payments.filter((p) => p.status === 'VERIFIED' && !p.for_return);
  const kindOf = new Map(sale.payments.map((p) => [p.id, p.kind]));
  const returned = (kind) => seen.filter((p) => p.kind === 'REFUND' && kindOf.get(p.refunds_payment_id) === kind);
  const paid = sum(seen.filter((p) => p.kind === 'PAYMENT')) - sum(returned('PAYMENT'));
  const held = sum(seen.filter((p) => p.kind === 'OVERPAYMENT')) - sum(returned('OVERPAYMENT'));
  return { seen, paid, held };
}

/** The kind of receipt the sale can have now; otherwise the reason it can have none. */
function receiptKind(sale) {
  if (sale.status === 'COMPLETED') return 'SALE';
  if (sale.status !== 'OPEN') {
    refuse(409, 'NO_RECEIPT', sale.status === 'DRAFT' ? 'Nothing has been paid on a draft.' : 'A new receipt cannot be issued for this sale.');
  }
  if (sale.pending_approvals.length) refuse(409, 'APPROVAL_PENDING', 'A payment is waiting for the owner to decide. Issue the receipt after that.');
  if (sale.payments.some((p) => p.status === 'RECORDED')) refuse(409, 'UNVERIFIED_PAYMENT', 'Confirm that the unconfirmed payment was received, or void it, first: a receipt lists only money that has been seen.');
  const { paid } = moneyOf(sale);
  if (paid <= 0) refuse(409, 'NOTHING_PAID', 'No payment has been received on this sale.');
  if (paid >= toMinor(sale.total)) refuse(409, 'COMPLETE_FIRST', 'The sale is paid in full. Complete it, then issue the receipt.');
  return 'DEPOSIT';
}

// What is new since the receipts already issued for the sale: earlier = { number, paid, ids } of those, or nothing.
function sinceEarlier(sale, seen, paid, earlier) {
  if (!earlier) return { received: paid, earlier: null };
  const kindOf = new Map(sale.payments.map((p) => [p.id, p.kind]));
  const received = seen.filter((p) => !earlier.ids.has(p.id)).reduce((a, p) => {
    if (p.kind === 'PAYMENT') return a + toMinor(p.amount);
    return p.kind === 'REFUND' && kindOf.get(p.refunds_payment_id) === 'PAYMENT' ? a - toMinor(p.amount) : a;
  }, 0);
  // "paid" is what the earlier entries still count for; "shown" is what the latest earlier receipt said. They differ
  // only when an entry listed there has since been voided.
  return { received, earlier: { number: earlier.number, paid: fromMinor(paid - received), shown: earlier.paid } };
}

function snapshotOf(sale, kind, { number, issuedAt, location, emails, earlier }) {
  const { seen, paid, held } = moneyOf(sale);
  const since = sinceEarlier(sale, seen, paid, earlier);
  const lines = sale.lines.map((l) => ({
    type: l.line_type, title: l.title, size: l.size_label || null, sku: l.sku || null, quantity: l.quantity,
    unit_price: l.unit_price, discount: l.discount_amount, amount: fromMinor(toMinor(l.unit_price) * l.quantity - toMinor(l.discount_amount)),
  }));
  const goods = lines.filter((l) => l.type !== 'DELIVERY');
  const itemsMinor = goods.reduce((a, l) => a + toMinor(l.unit_price) * l.quantity, 0);
  const discountMinor = goods.reduce((a, l) => a + toMinor(l.discount), 0);
  const deliveryMinor = lines.filter((l) => l.type === 'DELIVERY').reduce((a, l) => a + toMinor(l.amount), 0);
  const subtotalMinor = toMinor(sale.total) - toMinor(sale.tax_total);
  // The figures printed must add up to the figures of the sale, or nothing is printed.
  if (itemsMinor - discountMinor + deliveryMinor !== subtotalMinor) {
    refuse(500, 'RECEIPT_TOTALS', 'The lines of this sale do not add up to its total, so no receipt was issued. Tell the owner.');
  }
  const rated = sale.state_rate !== null && sale.state_rate !== undefined && !sale.tax_exempt;
  return {
    version: RECEIPT_WORDING,
    kind,
    number,
    issued_at: issuedAt,
    business: { ...BUSINESS, emails },
    sale: { id: sale.id, date: sale.sale_date || null, location },
    customer: { name: sale.customer_name || null, email: sale.customer_email || null, phone: sale.customer_phone || null },
    delivery: sale.ship_to_state ? [sale.ship_to_state, sale.ship_to_postal].filter(Boolean).join(' ') : null,
    lines,
    totals: {
      items: fromMinor(itemsMinor), discount: fromMinor(discountMinor), delivery: fromMinor(deliveryMinor),
      // Receipts issued from now say that "items" is before the discount; one already issued prints as it did.
      items_before_discount: discountMinor > 0,
      subtotal: fromMinor(subtotalMinor), tax: sale.tax_total, total: sale.total, tax_exempt: !!sale.tax_exempt,
      state_percent: rated ? percent(sale.state_rate) : null, local_percent: rated ? percent(sale.local_rate) : null,
    },
    // D-9: a partial payment receipt states the deposit terms as recorded, or that none were.
    ...(kind === 'DEPOSIT' ? { deposit: { terms: sale.deposit_terms || null, agreed_on: sale.deposit_terms_agreed_on || null } } : {}),
    // "amount" is the net payment. Where change was handed back, what the customer handed over is stated too.
    payments: seen.map((p) => ({
      id: p.id, date: p.received_at, kind: p.kind, method: p.method, channel: p.chase_channel || null, reference: p.reference || null,
      amount: p.amount, change_given: p.change_given || null,
      tendered: p.change_given ? fromMinor(toMinor(p.amount) + toMinor(p.change_given)) : null,
      new: earlier ? !earlier.ids.has(p.id) : true,
    })),
    money: {
      paid: fromMinor(paid), balance: fromMinor(Math.max(toMinor(sale.total) - paid, 0)), held: fromMinor(held),
      received: fromMinor(since.received), earlier: since.earlier,
    },
  };
}

/**
 * A refund receipt: one refund entry, what it was for, and the receipts it relates to. It repeats nothing that is private
 * (no reason, no cost, no staff name) and it never changes the receipts it refers to.
 */
function refundSnapshot(sale, p, { number, issuedAt, location, emails, originals }) {
  const against = sale.payments.find((x) => x.id === p.refunds_payment_id);
  const purpose = p.for_return ? 'RETURN' : against && against.kind === 'OVERPAYMENT' ? 'OVERPAYMENT' : 'DEPOSIT';
  const byLine = new Map(sale.lines.map((l) => [l.id, l]));
  const upTo = (row) => new Date(row.created_at) <= new Date(p.created_at);
  const returns = purpose === 'RETURN' ? sale.returns.filter((r) => upTo(r) && !r.reversal_id) : [];
  const lines = returns.flatMap((r) => r.lines.map((l) => ({
    type: l.line_type, title: l.title, size: l.size_label || null, sku: (byLine.get(l.sale_line_id) || {}).sku || null,
    quantity: l.quantity, allowance: l.quantity === 0, goods: l.goods_amount, tax: l.tax_amount, date: r.returned_on,
  })));
  const owedMinor = returns.reduce((a, r) => a + toMinor(r.refund_due), 0);
  const refundedMinor = purpose === 'RETURN'
    ? sale.payments.filter((x) => x.kind === 'REFUND' && x.status === 'VERIFIED' && x.for_return && x.id <= p.id).reduce((a, x) => a + toMinor(x.amount), 0) : toMinor(p.amount);
  const kindOf = new Map(sale.payments.map((x) => [x.id, x.kind]));
  const kept = sale.payments.filter((x) => x.status === 'VERIFIED' && x.id <= p.id)
    .reduce((a, x) => a + (x.kind === 'PAYMENT' ? toMinor(x.amount) : x.kind === 'REFUND' && kindOf.get(x.refunds_payment_id) === 'PAYMENT' ? -toMinor(x.amount) : 0), 0);
  const amount = toMinor(p.amount);
  const tax = toMinor(p.refund_tax_amount || 0);
  return {
    version: RECEIPT_WORDING,
    kind: 'REFUND',
    number,
    issued_at: issuedAt,
    business: { ...BUSINESS, emails },
    sale: { id: sale.id, date: sale.sale_date || null, location },
    customer: { name: sale.customer_name || null, email: sale.customer_email || null, phone: sale.customer_phone || null },
    delivery: sale.ship_to_state ? [sale.ship_to_state, sale.ship_to_postal].filter(Boolean).join(' ') : null,
    lines,
    totals: { total: sale.total, tax: sale.tax_total, tax_exempt: !!sale.tax_exempt },
    payments: [{ id: p.id, date: p.received_at, kind: 'REFUND', method: p.method, channel: null, reference: p.reference || null, amount: p.amount, tax: p.refund_tax_amount, new: true }],
    refund: {
      purpose, amount: p.amount, tax: p.refund_tax_amount || '0.00', goods: fromMinor(amount - tax), date: p.received_at, method: p.method, reference: p.reference || null,
      owed_to_date: purpose === 'RETURN' ? fromMinor(owedMinor) : null,
      still_to_return: purpose === 'RETURN' ? fromMinor(Math.max(owedMinor - refundedMinor, 0)) : '0.00',
      refunded_to_date: fromMinor(refundedMinor),
      sale_cancelled: purpose === 'DEPOSIT' && sale.status === 'CANCELLED',
    },
    originals,
    money: { paid: fromMinor(Math.max(kept, 0)), balance: '0.00', held: '0.00', received: fromMinor(amount), earlier: null },
  };
}

function emailAddress(value) {
  const s = typeof value === 'string' ? value.trim() : '';
  if (s.length > 254 || !/^[^\s@<>(),;:"\\]+@[^\s@<>(),;:"\\]+\.[^\s@<>(),;:"\\]{2,}$/.test(s)) throw invalid('Enter one email address.', 'to');
  return s;
}

const escapeHtml = (s) => String(s).replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));

// A reply reaches the business only where the message carries a reply address, so it is only then invited.
const closing = (snapshot) => [snapshot.business.emails[0] ? 'Thank you. If you have questions about this receipt, please reply to this email.' : 'Thank you.'];

function message(snapshot, to, pdf) {
  const part = snapshot.kind === 'DEPOSIT';
  const { money } = snapshot;
  if (snapshot.kind === 'REFUND') {
    const lines = [
      snapshot.customer.name ? `Hello ${snapshot.customer.name},` : 'Hello,',
      `Your refund receipt ${snapshot.number} is attached. Refund amount: ${dollars(snapshot.refund.amount)}.${snapshot.refund.purpose === 'RETURN' && Number(snapshot.refund.still_to_return) > 0 ? ` Refund due to customer: ${dollars(snapshot.refund.still_to_return)}.` : ''}`,
      ...closing(snapshot),
      `${BUSINESS.name}, operated by ${BUSINESS.operator}`,
    ];
    return {
      from: SENDER,
      to: [to],
      ...(snapshot.business.emails[0] ? { replyTo: snapshot.business.emails[0] } : {}),
      subject: `Refund receipt ${snapshot.number} from ${BUSINESS.name}`,
      text: lines.join('\n\n'),
      html: lines.map((l) => `<p>${escapeHtml(l)}</p>`).join(''),
      attachments: [{ filename: `${snapshot.number}.pdf`, content: pdf.toString('base64') }],
    };
  }
  const partWords = money.earlier
    // Money that went back since the last receipt is said as a refund, as on the receipt, never as a negative payment.
    ? `${money.received.startsWith('-') ? `Refunded since your last receipt: ${dollars(money.received.slice(1))}` : `Amount paid since your last receipt: ${dollars(money.received)}`}. Amount paid to date: ${dollars(money.paid)}. Balance due: ${dollars(money.balance)}.${
      Number(money.earlier.paid) < Number(money.earlier.shown) ? ` The amount of ${dollars(money.earlier.shown)} shown on receipt ${money.earlier.number} is no longer counted; this receipt replaces it.` : ''}`
    : `Amount paid: ${dollars(money.paid)}. Balance due: ${dollars(money.balance)}.`;
  const lines = [
    snapshot.customer.name ? `Hello ${snapshot.customer.name},` : 'Hello,',
    part
      ? `Your partial payment receipt ${snapshot.number} is attached. ${partWords}${snapshot.deposit ? ` ${depositWords(snapshot.deposit)}` : ''}`
      : `Your receipt ${snapshot.number} for ${dollars(snapshot.totals.total)} is attached.`,
    ...closing(snapshot),
      `${BUSINESS.name}, operated by ${BUSINESS.operator}`,
  ];
  return {
    from: SENDER,
    to: [to],
    ...(snapshot.business.emails[0] ? { replyTo: snapshot.business.emails[0] } : {}),
    subject: `${part ? 'Partial payment receipt' : 'Your receipt'} ${snapshot.number} from ${BUSINESS.name}`,
    text: lines.join('\n\n'),
    html: lines.map((l) => `<p>${escapeHtml(l)}</p>`).join(''),
    attachments: [{ filename: `${snapshot.number}.pdf`, content: pdf.toString('base64') }],
  };
}

function createReceiptRepository({ pool, transaction, view, lockSale, businessDate, isOwner }, { sendEmail, contact }) {
  const rows = async (executor, sql, params) => (await executor.query(sql, params)).rows;
  const first = async (executor, sql, params) => (await rows(executor, sql, params))[0];
  const audit = (executor, action, saleId, receiptId, actor, details) => executor.query(
    "INSERT INTO sales_audit (action, sale_id, entity, entity_id, details, created_by) VALUES ($1, $2, 'receipt', $3, $4, $5)",
    [action, saleId, String(receiptId), JSON.stringify(details), actor.username]);
  const HEAD = 'id, sale_id, receipt_number, kind, snapshot, created_at';
  const found = async (id) => (await first(pool, `SELECT ${HEAD} FROM receipts WHERE id = $1`, [id])) || refuse(404, 'RECEIPT_NOT_FOUND', 'Receipt not found.');

  // English wording confirmed for fields the PDF cannot print. It is recorded beside the receipt; the receipt's own copy
  // of the sale stays as entered.
  const confirmedWording = async (executor, id) => {
    const row = await first(executor,
      `SELECT details, created_at, created_by FROM sales_audit
        WHERE entity = 'receipt' AND entity_id = $1 AND action = 'RECEIPT_WORDING' ORDER BY id LIMIT 1`, [String(id)]);
    return row ? { entries: row.details.wording, by: row.created_by, at: row.created_at } : null;
  };
  // The receipt as it may be given out, or a refusal while wording is still needed.
  async function givenOut(id, snapshot) {
    const needed = wordingNeeded(snapshot);
    if (!needed.length) return snapshot;
    const confirmed = await confirmedWording(pool, id);
    if (!confirmed) refuse(409, 'WORDING_NEEDED', 'Parts of this receipt cannot be printed as entered. Confirm English wording for them first.');
    return withWording(snapshot, confirmed.entries);
  }

  // The PDF is made once from the snapshot and stored. If that fails, the receipt stands and the next request makes it.
  async function pdfOf(id) {
    const r = await first(pool, 'SELECT receipt_number, snapshot, pdf FROM receipts WHERE id = $1', [id]);
    if (!r) refuse(404, 'RECEIPT_NOT_FOUND', 'Receipt not found.');
    const snapshot = await givenOut(id, r.snapshot);
    if (r.pdf) return { number: r.receipt_number, pdf: r.pdf, snapshot };
    const pdf = renderReceiptPdf(snapshot);
    await pool.query('UPDATE receipts SET pdf = $2, sha256 = $3 WHERE id = $1 AND pdf IS NULL',
      [id, pdf, crypto.createHash('sha256').update(pdf).digest('hex')]);
    return { number: r.receipt_number, pdf: (await first(pool, 'SELECT pdf FROM receipts WHERE id = $1', [id])).pdf, snapshot };
  }

  // Confirmed once, for every field that needs it, and then as fixed as the rest of the receipt.
  async function confirmWording(id, { wording, confirmed }, actor) {
    const r = await found(id);
    const needed = wordingNeeded(r.snapshot);
    if (!needed.length) refuse(409, 'NO_WORDING_NEEDED', 'This receipt prints as it is.');
    if (confirmed !== true) throw invalid('Confirm that you have checked the English wording.', 'confirmed');
    const given = new Map((Array.isArray(wording) ? wording : []).map((w) => [w && w.original, w && w.english]));
    const entries = needed.map(({ original }) => {
      const english = V.text(given.get(original), 'English wording', 300, { required: true });
      if (!isEnglishWording(english)) throw invalid('Write the wording in English letters.', 'wording');
      return { original, english };
    });
    await transaction(async (c) => {
      await lockSale(c, r.sale_id);
      const before = await confirmedWording(c, id);
      if (!before) return audit(c, 'RECEIPT_WORDING', r.sale_id, id, actor, { wording: entries });
      const same = entries.every((e) => before.entries.some((b) => b.original === e.original && b.english === e.english));
      if (!same) refuse(409, 'WORDING_CONFIRMED', 'Wording was already confirmed for this receipt and cannot be changed.');
      return null;
    });
    try { await pdfOf(id); } catch (error) { console.error(`Receipt ${id}: PDF not made yet:`, error.message); }
    return get(id);
  }

  // One receipt per state of the money: asking again, at the same moment or later, gives the one already issued.
  async function issue(saleId, actor) {
    let emails = [];
    try { emails = ((await contact())?.emails || []).filter(Boolean).slice(0, 2); } catch { /* printed without */ }
    const made = await transaction(async (c) => {
      await lockSale(c, saleId);
      const sale = await view(c, saleId);
      const kind = receiptKind(sale);
      const fingerprint = kind === 'SALE' ? 'sale' : crypto.createHash('sha256')
        .update(JSON.stringify([sale.total, moneyOf(sale).seen.map((p) => [p.id, p.amount])])).digest('hex');
      const same = await first(c,
        `SELECT r.id FROM receipts r JOIN sales_audit a ON a.entity = 'receipt' AND a.entity_id = r.id::text AND a.action = 'RECEIPT_ISSUED'
          WHERE r.sale_id = $1 AND r.kind = $2 AND a.details->>'fingerprint' = $3`, [saleId, kind, fingerprint]);
      if (same && !(await notCurrent(same.id))) return { id: same.id, created: false };
      const today = await businessDate(c);
      const year = today.slice(0, 4);
      const { last_number: n } = await first(c,
        `INSERT INTO receipt_counters (series, last_number) VALUES ($1, 1)
           ON CONFLICT (series) DO UPDATE SET last_number = receipt_counters.last_number + 1 RETURNING last_number`, [`R${year}`]);
      const number = `SCV-${year}-${String(n).padStart(5, '0')}`;
      const place = sale.tax_location_id ? await first(c, 'SELECT name FROM tax_locations WHERE id = $1', [sale.tax_location_id]) : null;
      const before = [];
      for (const r of await rows(c, "SELECT id, receipt_number, kind, snapshot FROM receipts WHERE sale_id = $1 AND kind <> 'REFUND' ORDER BY id", [saleId])) {
        const retired = await notCurrent(r.id);
        // A withdrawn part-payment receipt is still named on the next one, which says its amount is no longer counted: the
        // customer may hold the earlier one.
        if (!retired || (r.kind === 'DEPOSIT' && retired.reason === 'PAYMENT_VOIDED')) before.push(r);
      }
      const earlier = before.length ? {
        number: before[before.length - 1].receipt_number,
        paid: before[before.length - 1].snapshot.money.paid,
        ids: new Set(before.flatMap((r) => r.snapshot.payments.map((p) => p.id))),
      } : null;
      const snapshot = snapshotOf(sale, kind, { number, issuedAt: today, location: place ? place.name : null, emails, earlier });
      const { id } = await first(c,
        'INSERT INTO receipts (sale_id, receipt_number, kind, snapshot, created_by) VALUES ($1, $2, $3, $4, $5) RETURNING id',
        [saleId, number, kind, JSON.stringify(snapshot), actor.username]);
      await audit(c, 'RECEIPT_ISSUED', saleId, id, actor, { number, kind, fingerprint });
      return { id, created: true };
    });
    // A receipt that needs English wording gets its PDF when that is confirmed.
    try { await pdfOf(made.id); } catch (error) { if (error.code !== 'WORDING_NEEDED') console.error(`Receipt ${made.id}: PDF not made yet:`, error.message); }
    return { created: made.created, receipt: await get(made.id) };
  }

  const nextNumber = async (c) => {
    const today = await businessDate(c);
    const year = today.slice(0, 4);
    const { last_number: n } = await first(c,
      `INSERT INTO receipt_counters (series, last_number) VALUES ($1, 1)
         ON CONFLICT (series) DO UPDATE SET last_number = receipt_counters.last_number + 1 RETURNING last_number`, [`R${year}`]);
    return { today, number: `SCV-${year}-${String(n).padStart(5, '0')}` };
  };
  const contactEmails = async () => {
    try { return ((await contact())?.emails || []).filter(Boolean).slice(0, 2); } catch { return []; }
  };

  // One refund receipt per refund entry: asked again, at the same moment or later, it gives the one already issued. It
  // lists the receipts it relates to and changes none of them.
  async function issueRefund(paymentId, actor) {
    const emails = await contactEmails();
    const made = await transaction(async (c) => {
      const found = await first(c, 'SELECT sale_id FROM payments WHERE id = $1', [paymentId]);
      if (!found) refuse(404, 'PAYMENT_NOT_FOUND', 'Payment not found.');
      await lockSale(c, found.sale_id);
      const p = await first(c, 'SELECT * FROM payments WHERE id = $1', [paymentId]);
      if (p.kind !== 'REFUND' || p.status !== 'VERIFIED') refuse(409, 'NO_RECEIPT', 'A refund receipt is for money that was returned and recorded.');
      const same = await first(c, 'SELECT id FROM receipts WHERE payment_id = $1 AND corrects_receipt_id IS NULL', [paymentId]);
      if (same) return { id: same.id, created: false };
      const sale = await view(c, p.sale_id);
      const { today, number } = await nextNumber(c);
      const place = sale.tax_location_id ? await first(c, 'SELECT name FROM tax_locations WHERE id = $1', [sale.tax_location_id]) : null;
      const originals = (await rows(c,
        `SELECT r.receipt_number AS number, r.kind, r.snapshot->>'issued_at' AS issued_at FROM receipts r
          WHERE r.sale_id = $1 AND r.kind IN ('SALE', 'DEPOSIT') AND NOT EXISTS (SELECT 1 FROM receipts x WHERE x.corrects_receipt_id = r.id) ORDER BY r.id`, [p.sale_id]));
      const snapshot = refundSnapshot(sale, p, { number, issuedAt: today, location: place ? place.name : null, emails, originals });
      const { id } = await first(c,
        'INSERT INTO receipts (sale_id, receipt_number, kind, snapshot, created_by, payment_id) VALUES ($1, $2, $3, $4, $5, $6) RETURNING id',
        [p.sale_id, number, 'REFUND', JSON.stringify(snapshot), actor.username, paymentId]);
      await audit(c, 'RECEIPT_ISSUED', p.sale_id, id, actor, { number, kind: 'REFUND', payment_id: paymentId });
      return { id, created: true };
    });
    try { await pdfOf(made.id); } catch (error) { if (error.code !== 'WORDING_NEEDED') console.error(`Receipt ${made.id}: PDF not made yet:`, error.message); }
    return { created: made.created, receipt: await get(made.id) };
  }
  // Called once a refund is saved: nothing that goes wrong here can undo it, and the receipt can still be issued from the sale.
  async function issueOnRefund(paymentId, actor) {
    try { await issueRefund(paymentId, actor); } catch (error) { console.error(`Refund ${paymentId}: recorded, but no receipt yet:`, error.message); }
  }

  // A corrected receipt replaces one whose confirmed English wording was wrong. It is a new, numbered receipt that says
  // which one it replaces; the earlier receipt is not changed, only marked in listings as replaced. Owner only.
  async function correct(id, { reason, wording, confirmed }, actor) {
    const r = await first(pool, 'SELECT id, sale_id, receipt_number, kind, snapshot, payment_id FROM receipts WHERE id = $1', [id]);
    if (!r) refuse(404, 'RECEIPT_NOT_FOUND', 'Receipt not found.');
    const needed = wordingNeeded(r.snapshot);
    if (!needed.length) refuse(409, 'NO_WORDING_NEEDED', 'This receipt prints as it is, so it has no English wording to correct. A mistake in the money is corrected with a refund or a return.');
    const before = await confirmedWording(pool, id);
    if (!before) refuse(409, 'WORDING_NOT_CONFIRMED', 'No English wording has been confirmed for this receipt yet. Confirm it; a correction replaces wording already confirmed.');
    if (confirmed !== true) throw invalid('Confirm that you have checked the corrected English wording.', 'confirmed');
    const given = new Map(wording.map((w) => [w.original, w.english]));
    const entries = needed.map(({ original }) => {
      const english = V.text(given.get(original), 'English wording', 300, { required: true });
      if (!isEnglishWording(english)) throw invalid('Write the wording in English letters.', 'wording');
      return { original, english };
    });
    const same = (a, b) => a.length === b.length && a.every((e) => b.some((x) => x.original === e.original && x.english === e.english));
    const emails = await contactEmails();
    const made = await transaction(async (c) => {
      await lockSale(c, r.sale_id);
      const earlier = await first(c, 'SELECT id, correction_reason FROM receipts WHERE corrects_receipt_id = $1', [id]);
      if (earlier) {
        const then = await confirmedWording(c, earlier.id);
        if (then && same(entries, then.entries) && earlier.correction_reason === reason) return { id: earlier.id, created: false };
        refuse(409, 'ALREADY_CORRECTED', 'This receipt has already been replaced by a corrected receipt. Correct that one instead.');
      }
      if (same(entries, before.entries)) refuse(409, 'NOTHING_CHANGED', 'That is the wording already confirmed for this receipt.');
      const { today, number } = await nextNumber(c);
      // A corrected receipt is a new document, so it prints in the current wording; the one it replaces stays as it was.
      const snapshot = { ...r.snapshot, version: RECEIPT_WORDING, number, issued_at: today, business: { ...r.snapshot.business, emails: emails.length ? emails : r.snapshot.business.emails },
        correction: { replaces: { number: r.receipt_number, issued_at: r.snapshot.issued_at } } };
      const { id: newId } = await first(c,
        'INSERT INTO receipts (sale_id, receipt_number, kind, snapshot, created_by, payment_id, corrects_receipt_id, correction_reason) VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING id',
        [r.sale_id, number, r.kind, JSON.stringify(snapshot), actor.username, r.payment_id, id, reason]);
      await audit(c, 'RECEIPT_ISSUED', r.sale_id, newId, actor, { number, kind: r.kind, corrects: id, replaces: r.receipt_number });
      await audit(c, 'RECEIPT_WORDING', r.sale_id, newId, actor, { wording: entries });
      await audit(c, 'RECEIPT_CORRECTED', r.sale_id, id, actor, { replaced_by: newId, number, reason, before: before.entries, after: entries });
      return { id: newId, created: true };
    });
    try { await pdfOf(made.id); } catch (error) { console.error(`Receipt ${made.id}: PDF not made yet:`, error.message); }
    return { created: made.created, receipt: await get(made.id) };
  }

  // Called once a sale has been completed, which is already saved by then: nothing that goes wrong here can undo it, and
  // the receipt can still be issued from the sale. A past sale entered afterwards gets one only when asked for.
  async function issueOnCompletion(saleId, actor) {
    try {
      const sale = await first(pool, 'SELECT status, channel FROM sales WHERE id = $1', [saleId]);
      if (sale && sale.status === 'COMPLETED' && sale.channel !== 'HISTORICAL') await issue(saleId, actor);
    } catch (error) {
      console.error(`Sale ${saleId}: completed, but no receipt yet:`, error.message);
    }
  }

  // Each send attempt with its latest state. SENDING with nothing after it means the result was never written.
  async function deliveries(receiptId) {
    const all = await rows(pool,
      `SELECT DISTINCT ON (details->>'request_id') details->>'to' AS "to", details->>'status' AS status, created_at AS at, created_by AS by,
              COALESCE((details->>'override')::boolean, false) AS override
         FROM sales_audit WHERE entity = 'receipt' AND entity_id = $1 AND action = 'RECEIPT_EMAIL'
        ORDER BY details->>'request_id', id DESC`, [String(receiptId)]);
    return all.sort((a, b) => b.at - a.at);
  }

  // Why a receipt is no longer the one to give to a customer, or null while it is. The receipt and its PDF stay on file as issued.
  async function notCurrent(id) {
    const link = await first(pool,
      `SELECT (SELECT x.id FROM receipts x WHERE x.corrects_receipt_id = r.id) AS replaced_by_id,
              (SELECT x.receipt_number FROM receipts x WHERE x.corrects_receipt_id = r.id) AS replaced_by_number,
              (SELECT p.status FROM payments p WHERE p.id = r.payment_id) AS payment_status,
              (SELECT p.id FROM payments p WHERE p.sale_id = r.sale_id AND r.kind IN ('SALE', 'DEPOSIT') AND p.kind IN ('PAYMENT', 'OVERPAYMENT') AND p.status = 'VOID'
                  AND p.voided_at > r.created_at AND p.created_at <= r.created_at LIMIT 1) AS voided_payment_id
         FROM receipts r WHERE r.id = $1`, [id]);
    if (!link) return null;
    if (link.replaced_by_id) return { reason: 'REPLACED', replaced_by: { id: link.replaced_by_id, number: link.replaced_by_number },
      message: `This receipt was replaced by ${link.replaced_by_number}. Give the customer ${link.replaced_by_number}; this one stays on file for the record.` };
    if (link.payment_status === 'VOID') return { reason: 'REFUND_VOIDED', replaced_by: null,
      message: 'The refund this receipt was made for was voided: no money was returned. This receipt is not to be given to the customer; it stays on file for the record.' };
    // A payment it shows was entered by mistake and voided afterwards: the receipt acknowledged money that was never received.
    if (link.voided_payment_id) return { reason: 'PAYMENT_VOIDED', replaced_by: null,
      message: 'A payment this receipt shows was entered by mistake and voided: no money was received for it. This receipt is not to be given to the customer; it stays on file for the record.' };
    return null;
  }

  async function get(id) {
    const r = await found(id);
    const sale = await first(pool, 'SELECT status FROM sales WHERE id = $1', [r.sale_id]);
    const needed = wordingNeeded(r.snapshot);
    const confirmed = needed.length ? await confirmedWording(pool, r.id) : null;
    const link = await first(pool,
      `SELECT (SELECT x.id FROM receipts x WHERE x.corrects_receipt_id = r.id) AS replaced_by_id,
              (SELECT x.receipt_number FROM receipts x WHERE x.corrects_receipt_id = r.id) AS replaced_by_number,
              r.corrects_receipt_id, (SELECT x.receipt_number FROM receipts x WHERE x.id = r.corrects_receipt_id) AS corrects_number,
              r.correction_reason, r.payment_id, (SELECT p.status FROM payments p WHERE p.id = r.payment_id) AS payment_status
         FROM receipts r WHERE r.id = $1`, [r.id]);
    return {
      id: r.id, sale_id: r.sale_id, number: r.receipt_number, kind: r.kind, issued_at: r.created_at, sale_status: sale.status,
      payment_id: link.payment_id,
      // A refund entry made by mistake is voided, never deleted; its receipt is not changed, but it is not to be sent.
      entry_voided: link.payment_status === 'VOID',
      // Not the receipt to hand over any more: kept for audit only (replaced, or its refund was voided).
      not_current: await notCurrent(r.id),
      replaced_by: link.replaced_by_id ? { id: link.replaced_by_id, number: link.replaced_by_number } : null,
      corrects: link.corrects_receipt_id ? { id: link.corrects_receipt_id, number: link.corrects_number, reason: link.correction_reason } : null,
      // "snapshot" is the sale as entered; "printed" is what the customer is given.
      snapshot: r.snapshot, printed: confirmed ? withWording(r.snapshot, confirmed.entries) : r.snapshot,
      wording: { needed, confirmed }, deliveries: await deliveries(r.id),
    };
  }

  async function list(saleId) {
    await view(pool, saleId); // 404 for an unknown sale
    const all = await rows(pool, `SELECT ${HEAD} FROM receipts WHERE sale_id = $1 ORDER BY id DESC`, [saleId]);
    return {
      receipts: await Promise.all(all.map(async (r) => ({
        id: r.id, number: r.receipt_number, kind: r.kind, issued_at: r.created_at,
        refunded: r.kind === 'REFUND' ? r.snapshot.refund.amount : null,
        replaced_by: (await first(pool, 'SELECT id, receipt_number AS number FROM receipts WHERE corrects_receipt_id = $1', [r.id])) || null,
        not_current: await notCurrent(r.id),
        corrects: r.snapshot.correction ? r.snapshot.correction.replaces.number : null,
        paid: r.snapshot.money.paid, balance: r.snapshot.money.balance,
        received: r.snapshot.money.earlier ? r.snapshot.money.received : null, deliveries: await deliveries(r.id),
        needs_wording: wordingNeeded(r.snapshot).length > 0 && !(await confirmedWording(pool, r.id)),
      }))),
    };
  }

  // The two safeguards (a minute between sends to one address, ten sends per receipt) can be passed only by the owner,
  // giving a reason, which is recorded with the attempt.
  async function email(id, { requestId, to, overrideReason }, actor) {
    if (overrideReason && !isOwner(actor)) refuse(403, 'OWNER_ONLY', 'Only the owner can send it again past the limit.');
    const override = overrideReason ? { override: true, reason: overrideReason } : {};
    const r = await found(id);
    const file = await pdfOf(id);
    // The attempt is written before anything is sent, under the sale lock, so the same tap cannot send twice.
    const started = await transaction(async (c) => {
      await lockSale(c, r.sale_id);
      const before = await first(c,
        `SELECT details FROM sales_audit WHERE entity = 'receipt' AND entity_id = $1 AND action = 'RECEIPT_EMAIL' AND details->>'request_id' = $2
          ORDER BY id DESC LIMIT 1`, [String(id), requestId]);
      if (before) {
        if (before.details.to !== to) refuse(409, 'IDEMPOTENCY_CONFLICT', 'That request id was already used for another address.');
        return { repeated: before.details };
      }
      const sale = await first(c, 'SELECT status FROM sales WHERE id = $1', [r.sale_id]);
      if (sale.status === 'CANCELLED' && r.kind !== 'REFUND') refuse(409, 'SALE_CANCELLED', 'This sale was cancelled, so its receipt is not emailed.');
      const replacement = await first(c, 'SELECT receipt_number FROM receipts WHERE corrects_receipt_id = $1', [id]);
      if (replacement) refuse(409, 'SUPERSEDED', `This receipt was replaced by ${replacement.receipt_number}. Send that one.`);
      const retired = await notCurrent(id);
      if (retired && retired.reason === 'PAYMENT_VOIDED') refuse(409, 'ENTRY_VOIDED', 'A payment this receipt shows was voided, so the receipt is not sent.');
      if (await first(c, "SELECT 1 FROM receipts x JOIN payments p ON p.id = x.payment_id WHERE x.id = $1 AND p.status = 'VOID'", [id])) {
        refuse(409, 'ENTRY_VOIDED', 'The refund this receipt is for was voided, so the receipt is not sent.');
      }
      // Per request, its latest state; a failed attempt does not count as just sent.
      const { recent, accepted, total } = await first(c,
        `SELECT count(*) FILTER (WHERE at > now() - make_interval(secs => $3) AND lower(address) = lower($2) AND status <> 'FAILED')::int AS recent,
                count(*) FILTER (WHERE at > now() - make_interval(secs => $3) AND lower(address) = lower($2) AND status = 'ACCEPTED')::int AS accepted,
                count(*)::int AS total
           FROM (SELECT DISTINCT ON (details->>'request_id') details->>'to' AS address, details->>'status' AS status, created_at AS at
                   FROM sales_audit WHERE entity = 'receipt' AND entity_id = $1 AND action = 'RECEIPT_EMAIL'
                  ORDER BY details->>'request_id', id DESC) latest`,
        [String(id), to, REPEAT_WINDOW_SECONDS]);
      if (!overrideReason) {
        if (recent) {
          refuse(409, 'RECENTLY_SENT', `${accepted
            ? 'The email service accepted this receipt for that address less than a minute ago. That does not confirm it arrived.'
            : 'A send to that address was started less than a minute ago, and it is not known whether the email service accepted it.'} Wait a minute before sending it again.`);
        }
        if (total >= MAX_SENDS) refuse(429, 'SEND_LIMIT', `There have been ${MAX_SENDS} attempts to email this receipt, the most allowed. Download it and send it yourself.`);
      }
      await audit(c, 'RECEIPT_EMAIL', r.sale_id, id, actor, { request_id: requestId, to, status: 'SENDING', ...override });
      return {};
    });
    if (started.repeated) return { delivery: { to, status: started.repeated.status }, receipt: await get(id) };

    let status = 'FAILED';
    let problem = null;
    let timer;
    try {
      const answer = await Promise.race([
        sendEmail(message(file.snapshot, to, file.pdf), { idempotencyKey: `receipt-${id}-${requestId}` }),
        new Promise((resolve) => { timer = setTimeout(() => resolve({ error: { name: 'application_error', message: 'timed out' } }), SEND_TIMEOUT_MS); }),
      ]);
      // "application_error" is the e-mail library's word for no usable answer: the message may have gone.
      // Accepted by the e-mail service is all that is known: not that it reached anyone.
      if (!answer.error) status = 'ACCEPTED';
      else { status = answer.error.name === 'application_error' ? 'UNKNOWN' : 'FAILED'; problem = answer.error.message; }
    } catch (error) {
      problem = error.message;
    } finally { clearTimeout(timer); }
    if (problem) console.warn(`Receipt ${id}: email ${status}:`, describeError({ message: problem }).slice(0, 200));
    await audit(pool, 'RECEIPT_EMAIL', r.sale_id, id, actor, { request_id: requestId, to, status, ...override });
    return { delivery: { to, status }, receipt: await get(id) };
  }

  return { issue, issueOnCompletion, issueRefund, issueOnRefund, correct, get, list, pdf: pdfOf, notCurrent, email, confirmWording };
}

module.exports = { createReceiptRepository, emailAddress, snapshotOf, receiptKind, refundSnapshot };
