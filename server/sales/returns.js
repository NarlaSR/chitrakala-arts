'use strict';
// ARCH-POS-01 (POS-9): goods taken back from a completed sale, price allowances, deposit terms and kept deposits.
// Nothing here moves money or tells a bank anything: a return records what the customer is owed (the goods, then the sales
// tax on them) and the owner enters each refund against it afterwards (payments.refund). A returned piece goes to
// INSPECTION_REQUIRED and is never offered for sale again until someone has inspected it and made it available.
// Everything is owner-only (the routes) and runs with the sale locked first, like every other sales action.
const returnedWork = require('../finance/returnedWork');
const crypto = require('node:crypto');
const { InvError } = require('../invoicing/validate');
const { toMinor, fromMinor } = require('../invoicing/money');

const refuse = (status, code, message, extra) => { throw new InvError(status, code, message, extra); };
const fingerprint = (value) => crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex');
// a / b rounded half up, for whole non-negative cents
const roundDiv = (a, b) => Number((BigInt(a) * 2n + BigInt(b)) / (2n * BigInt(b)));

/**
 * What taking back part of one line gives back. line = { quantity, net, tax, done: { qty, goods, tax } } in cents (net is
 * the price after the line's discount, tax is the line's share of the sale's tax). ask is { quantity } (pieces taken
 * back) or { amount } (an allowance, goods kept). The last piece takes whatever is left of the price and the tax, so a
 * line that is returned in parts gives back exactly what was charged, never a cent more or less.
 */
function splitLine(line, ask, title = 'This item') {
  const left = { qty: line.quantity - line.done.qty, goods: line.net - line.done.goods, tax: line.tax - line.done.tax };
  if (ask.amount !== undefined) {
    if (left.goods <= 0) refuse(409, 'NOTHING_LEFT', `Nothing is left to give back on ${title}.`);
    if (ask.amount > left.goods) refuse(409, 'ALLOWANCE_TOO_LARGE', `Only ${fromMinor(left.goods)} of the price of ${title} is left to give back.`, { left: fromMinor(left.goods) });
    return { quantity: 0, goods: ask.amount, tax: ask.amount === left.goods ? left.tax : roundDiv(left.tax * ask.amount, left.goods) };
  }
  if (left.qty <= 0) refuse(409, 'ALREADY_RETURNED', `${title} has already been returned.`);
  if (ask.quantity > left.qty) refuse(409, 'RETURN_TOO_MANY', `Only ${left.qty} of ${title} can still be returned.`, { left: left.qty });
  if (ask.quantity === left.qty) return { quantity: ask.quantity, goods: left.goods, tax: left.tax };
  return { quantity: ask.quantity, goods: roundDiv(left.goods * ask.quantity, left.qty), tax: roundDiv(left.tax * ask.quantity, left.qty) };
}

/**
 * The tax inside a refund of `amount`, from what the recorded returns still owe: due (everything owed), back (already
 * refunded), tax (the tax inside due) and taxPaid (the tax already refunded). The share is proportional, the last refund
 * takes whatever tax is left, and the result never leaves more tax than money or more goods than the goods still owed,
 * so the refunds always add up to exactly the tax charged on the goods returned.
 */
function refundTax({ amount, due, back, tax, taxPaid }) {
  const owing = due - back;
  const taxLeft = tax - taxPaid;
  if (amount <= 0 || amount > owing) throw new Error('refund outside what is owed');
  if (amount === owing) return taxLeft;
  const goodsLeft = owing - taxLeft;
  const share = taxLeft <= 0 ? 0 : roundDiv(taxLeft * amount, owing);
  return Math.min(Math.min(amount, taxLeft), Math.max(share, amount - goodsLeft, 0));
}

function createReturnRepository(core, { rows, first, audit, moveUnits, lockUnits }) {
  const { pool, transaction, view, lockSale, money, paidInFullOnce, enteredMoney, agreedAfterPayment, businessDate, timeZone } = core;

  const saleAudit = (c, entity, action, saleId, id, actor, details) => c.query(
    'INSERT INTO sales_audit (action, sale_id, entity, entity_id, details, created_by) VALUES ($1, $2, $3, $4, $5, $6)',
    [action, saleId, entity, String(id), JSON.stringify(details), actor.username]);

  // A request sent again (lost answer, double tap) finds what it already did; another request id never reuses one.
  async function repeated(c, table, entity, clientRequestId, saleId, hash) {
    const found = await first(c, `SELECT id, sale_id, request_hash FROM ${table} WHERE client_request_id = $1`, [clientRequestId]);
    if (!found) return null;
    if (found.sale_id !== saleId || found.request_hash !== hash) {
      refuse(409, 'IDEMPOTENCY_CONFLICT', 'That request id was already used for something different.', { sale_id: found.sale_id });
    }
    return found;
  }
  // Typed on a screen that has not seen the latest entry: nothing is recorded. Checked after the request id, so the same
  // request sent again still finds what it did.
  async function seen(c, saleId, entriesSeen) {
    if (entriesSeen !== (await view(c, saleId)).entry_count) {
      refuse(409, 'PAYMENTS_CHANGED', 'This sale changed while the entry was being made, so nothing was recorded. Look at it again before entering anything.');
    }
  }
  async function today(c, given) {
    const now = await businessDate(c);
    if (given && given > now) refuse(400, 'FUTURE_DATE', 'That date is in the future.');
    return given || now;
  }

  // ─── returns ───────────────────────────────────────────────────────────
  // What would be returned, from the sale as it stands. Nothing is written.
  async function prepare(c, s, input) {
    const lines = await rows(c,
      `SELECT l.*, coalesce((SELECT sum(r.quantity) FROM sale_return_lines_live r WHERE r.sale_line_id = l.id), 0)::int AS done_qty,
              coalesce((SELECT sum(r.goods_amount) FROM sale_return_lines_live r WHERE r.sale_line_id = l.id), 0) AS done_goods,
              coalesce((SELECT sum(r.tax_amount) FROM sale_return_lines_live r WHERE r.sale_line_id = l.id), 0) AS done_tax
         FROM sale_lines l WHERE l.sale_id = $1 AND l.active ORDER BY l.line_no`, [s.id]);
    const state = (l) => ({ quantity: l.quantity, net: toMinor(l.line_total), tax: toMinor(l.tax_amount),
      done: { qty: l.done_qty, goods: toMinor(l.done_goods), tax: toMinor(l.done_tax) } });
    const byId = new Map(lines.map((l) => [l.id, l]));
    let asked = input.items;
    if (input.kind === 'CORRECTION') {
      // The whole sale reversed: every line takes back whatever it still holds.
      asked = lines.map((l) => ({ line_id: l.id, quantity: l.quantity - l.done_qty })).filter((i) => i.quantity > 0);
      if (!asked.length) refuse(409, 'NOTHING_LEFT', 'Everything on this sale has already been returned.');
    }
    const seenLines = new Set();
    const made = asked.map((item) => {
      const l = byId.get(item.line_id);
      if (!l) refuse(409, 'LINE_NOT_ON_SALE', 'One of the lines is not on this sale, or has already been returned.', { line_id: item.line_id });
      if (seenLines.has(l.id)) refuse(400, 'INVALID_INPUT', 'A line can be listed only once.');
      seenLines.add(l.id);
      const got = splitLine(state(l), item.amount !== undefined ? { amount: item.amount } : { quantity: item.quantity }, `“${l.title}”`);
      return { line: l, ...got };
    });
    const goods = made.reduce((a, m) => a + m.goods, 0);
    const tax = made.reduce((a, m) => a + m.tax, 0);
    return { made, goods, tax, due: goods + tax };
  }
  const shown = (p) => ({
    goods: fromMinor(p.goods), tax: fromMinor(p.tax), refund_due: fromMinor(p.due),
    lines: p.made.map((m) => ({ line_id: m.line.id, title: m.line.title, quantity: m.quantity, goods: fromMinor(m.goods), tax: fromMinor(m.tax),
      is_piece: m.line.line_type === 'UNIT', last_piece: m.line.quantity - m.line.done_qty === m.quantity })),
  });

  async function preview(saleId, input) {
    const s = await first(pool, 'SELECT id, status FROM sales WHERE id = $1', [saleId]);
    if (!s) refuse(404, 'SALE_NOT_FOUND', 'Sale not found.');
    if (s.status !== 'COMPLETED') refuse(409, 'NOT_COMPLETED', returnRefusal(s));
    return shown(await prepare(pool, s, input));
  }
  const returnRefusal = (s) => (s.status === 'REFUNDED' ? 'This sale has already been fully refunded.'
    : 'Only a completed sale takes a return. A sale that is not finished is cancelled instead, and any money on it is returned or retained as a deposit.');

  async function record(saleId, input, actor) {
    const hash = fingerprint({ saleId, kind: input.kind, returned_on: input.returned_on, reason: input.reason, items: [...input.items].sort((a, b) => a.line_id - b.line_id) });
    return transaction(async (c) => {
      const s = await lockSale(c, saleId);
      const again = await repeated(c, 'sale_returns', 'sale_return', input.client_request_id, saleId, hash);
      if (again) return { created: false, return_id: again.id, sale: await view(c, saleId) };
      await seen(c, saleId, input.entries_seen);
      if (s.status !== 'COMPLETED') refuse(409, 'NOT_COMPLETED', returnRefusal(s));
      const day = await today(c, input.returned_on);
      const { sold_on } = await first(c, 'SELECT sale_date::text AS sold_on FROM sales WHERE id = $1', [saleId]);
      if (sold_on && day < sold_on) refuse(400, 'DATE_BEFORE_SALE', 'A return cannot be dated before the sale.');
      const plan = await prepare(c, s, input);
      if (input.kind === 'CORRECTION') await returnedWork.guardCorrection(c, saleId); // POS-10

      const { id } = await first(c,
        `INSERT INTO sale_returns (sale_id, client_request_id, request_hash, kind, returned_on, reason, goods_amount, tax_amount, refund_due, created_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) RETURNING id`,
        [saleId, input.client_request_id, hash, input.kind, day, input.reason, fromMinor(plan.goods), fromMinor(plan.tax), fromMinor(plan.due), actor.username]);
      for (const m of plan.made) {
        await c.query('INSERT INTO sale_return_lines (return_id, sale_line_id, quantity, goods_amount, tax_amount) VALUES ($1, $2, $3, $4, $5)',
          [id, m.line.id, m.quantity, fromMinor(m.goods), fromMinor(m.tax)]);
      }

      // A line whose every piece is back stops being a line of the sale. A returned piece is held for inspection: it is
      // never offered again until it has been inspected and made available by the inventory screens.
      const done = plan.made.filter((m) => m.line.quantity - m.line.done_qty === m.quantity && m.quantity > 0);
      const pieces = done.filter((m) => m.line.line_type === 'UNIT').map((m) => m.line.physical_inventory_id);
      if (pieces.length) await c.query('UPDATE order_request_items SET physical_inventory_id = NULL WHERE physical_inventory_id = ANY($1)', [pieces]);
      const units = await lockUnits(c, [...pieces].sort((a, b) => a - b), 'SOLD');
      await moveUnits(c, units, 'INSPECTION_REQUIRED', 'RETURNED', saleId,
        `Returned from sale #${saleId}: ${input.reason}. It needs an inspection before it can be offered again.`, actor);
      for (const m of done) {
        await c.query('UPDATE sale_lines SET active = false, returned_at = now(), return_reason = $2 WHERE id = $1', [m.line.id, input.reason]);
      }
      await saleAudit(c, 'sale_return', 'SALE_RETURN_RECORDED', saleId, id, actor, {
        request_hash: hash, kind: input.kind, returned_on: day, reason: input.reason, goods: fromMinor(plan.goods), tax: fromMinor(plan.tax),
        refund_due: fromMinor(plan.due), lines: plan.made.map((m) => ({ line_id: m.line.id, quantity: m.quantity, goods: fromMinor(m.goods), tax: fromMinor(m.tax) })),
        pieces: units.map((u) => u.id),
      });
      await settle(c, saleId, actor);
      return { created: true, return_id: id, sale: await view(c, saleId) };
    });
  }

  // A completed sale becomes REFUNDED once every line has been returned and every dollar owed for the returns has gone
  // back (so all of its money and all of its tax). The database refuses it otherwise.
  async function settle(c, saleId, actor) {
    const s = await first(c, 'SELECT status, tax_total FROM sales WHERE id = $1', [saleId]);
    if (!s || s.status !== 'COMPLETED') return false;
    if (await first(c, 'SELECT 1 FROM sale_lines WHERE sale_id = $1 AND active LIMIT 1', [saleId])) return false;
    const m = await money(c, saleId);
    const { taxback } = await first(c, "SELECT coalesce(sum(refund_tax_amount) FILTER (WHERE status = 'VERIFIED'), 0) AS taxback FROM payments WHERE sale_id = $1", [saleId]);
    if (m.due - m.back !== 0 || m.recorded - m.returned !== 0 || toMinor(taxback) !== toMinor(s.tax_total)) return false;
    await c.query("UPDATE sales SET status = 'REFUNDED', version = version + 1 WHERE id = $1", [saleId]);
    await saleAudit(c, 'sale', 'SALE_REFUNDED', saleId, saleId, actor, { reason: 'Every piece returned and every refund recorded.' });
    return true;
  }

  // ─── deposit terms and kept deposits ───────────────────────────────────
  // What the customer was told about money paid in advance. Recorded before money is taken it is simply noted. Once recorded, or
  // once money has been taken, a change is the customer's documented agreement (the day, a new note, the owner's
  // confirmation) and is never silent; the earlier terms stay in the history. Terms are not removed.
  async function sameAsRecorded(c, saleId, { note, agreedOn, evidence }) {
    const r = await first(c, `SELECT s.deposit_terms_note AS note, s.deposit_terms_agreed_on::text AS agreed,
        (SELECT a.details->>'evidence' FROM sales_audit a WHERE a.sale_id = s.id AND a.action = 'DEPOSIT_TERMS_SET' ORDER BY a.id DESC LIMIT 1) AS evidence
      FROM sales s WHERE s.id = $1`, [saleId]);
    return (note || null) === (r.note || null) && (!agreedOn || agreedOn === r.agreed) && (!evidence || evidence === r.evidence);
  }

  async function setTerms(saleId, { terms, note, agreedOn, confirmed, evidence, entries_seen: entriesSeen }, actor) {
    return transaction(async (c) => {
      const s = await lockSale(c, saleId);
      if (s.status !== 'DRAFT' && s.status !== 'OPEN') refuse(409, 'SALE_CLOSED', 'The terms of money paid in advance are set while the sale is still open.');
      if (await first(c, 'SELECT 1 FROM deposit_forfeitures_live WHERE sale_id = $1 LIMIT 1', [saleId])) refuse(409, 'DEPOSIT_KEPT', 'A deposit on this sale has been retained, so its terms are fixed.');
      if ((s.deposit_terms || null) === (terms || null)) {
        // The same request again (its reply was lost) changes nothing. Anything else entered for terms that are already
        // recorded is not saved, and is said not to be.
        if (!terms || await sameAsRecorded(c, saleId, { note, agreedOn, evidence })) return view(c, saleId);
        await seen(c, saleId, entriesSeen);
        refuse(409, 'TERMS_UNCHANGED', 'These terms are already recorded, so nothing was changed. The note, date and evidence you entered were not saved.');
      }
      // Terms recorded from a screen that has since changed would replace what somebody else recorded.
      await seen(c, saleId, entriesSeen);
      if (!terms) refuse(409, 'TERMS_NOT_REMOVED', 'Terms that were recorded are not removed. Record what the customer agreed to instead.');
      const held = toMinor((await first(c, "SELECT coalesce(sum(amount), 0) AS n FROM payments WHERE sale_id = $1 AND kind IN ('PAYMENT', 'OVERPAYMENT') AND status <> 'VOID'", [saleId])).n);
      // Money voided without showing it never arrived was still there when these terms were not.
      const entered = (await enteredMoney(c, saleId)).any;
      const documented = !!s.deposit_terms || entered;
      const day = await today(c, agreedOn);
      if (documented) {
        if (!agreedOn || !confirmed) {
          refuse(409, 'AGREEMENT_REQUIRED', s.deposit_terms
            ? 'The customer was already told these terms. Changing them needs the day the customer agreed to the change, a new note of what was agreed, and your confirmation that they agreed.'
            : 'Money was already entered on this sale. Recording what the customer was told now needs the day they agreed, a note of what was agreed, and your confirmation that they agreed.');
        }
        if (note === s.deposit_terms_note) refuse(409, 'AGREEMENT_REQUIRED', 'Write a new note: what the customer agreed to, and how it was agreed.');
        // Making money already paid non-refundable also needs what shows the customer agreed.
        if (terms === 'NON_REFUNDABLE' && entered && !evidence) {
          refuse(409, 'AGREEMENT_EVIDENCE_REQUIRED', 'Money was already entered on this sale. Making it non-refundable now needs what shows the customer agreed (for example: their message or signed note).');
        }
      }
      await c.query('UPDATE sales SET deposit_terms = $2, deposit_terms_note = $3, deposit_terms_by = $4, deposit_terms_at = now(), deposit_terms_agreed_on = $5 WHERE id = $1',
        [saleId, terms, note, actor.username, day]);
      await saleAudit(c, 'sale', 'DEPOSIT_TERMS_SET', saleId, saleId, actor, {
        before: s.deposit_terms || null, after: terms, note, agreed_on: day, money_held: fromMinor(held), customer_agreed_confirmed: documented,
        ...(evidence ? { evidence } : {}),
        ...(s.deposit_terms === 'REFUNDABLE' && terms === 'NON_REFUNDABLE' ? { converted_to_non_refundable: true } : {}),
      });
      return view(c, saleId);
    });
  }

  async function forfeit(saleId, input, actor) {
    const hash = fingerprint({ saleId, amount: input.amountMinor, reason: input.reason, forfeited_on: input.forfeited_on, override: input.override,
      agreement: input.agreement || undefined });
    return transaction(async (c) => {
      const s = await lockSale(c, saleId);
      const again = await repeated(c, 'deposit_forfeitures', 'forfeiture', input.client_request_id, saleId, hash);
      if (again) return { created: false, sale: await view(c, saleId) };
      await seen(c, saleId, input.entries_seen);
      if (s.status !== 'OPEN') refuse(409, 'NOT_OPEN', 'A deposit can be retained only from a held sale that has not been completed.');
      if (await first(c, "SELECT 1 FROM payment_approvals WHERE sale_id = $1 AND status = 'PENDING' LIMIT 1", [saleId])) {
        refuse(409, 'APPROVAL_PENDING', 'A payment on this sale is waiting for the owner to decide.');
      }
      if (await first(c, "SELECT 1 FROM payments WHERE sale_id = $1 AND status = 'RECORDED' LIMIT 1", [saleId])) {
        refuse(409, 'UNVERIFIED_PAYMENT', 'Confirm that each unconfirmed payment was received, or void it, before retaining a deposit.');
      }
      const m = await money(c, saleId);
      const kept = toMinor((await first(c, 'SELECT coalesce(sum(amount), 0) AS n FROM deposit_forfeitures_live WHERE sale_id = $1', [saleId])).n);
      const available = m.verified - m.refunded - kept;
      if (input.amountMinor > available) refuse(409, 'FORFEIT_TOO_LARGE', `Only ${fromMinor(Math.max(available, 0))} of the money on this sale can be retained.`, { available: fromMinor(Math.max(available, 0)) });
      // A sale that has been paid in full is no deposit waiting on a balance: its money is kept only where the customer was told
      // it is not refundable, and no override replaces that, even after some of it has gone back. A sale only ever paid in part
      // keeps the owner's recorded exception below.
      if (s.deposit_terms !== 'NON_REFUNDABLE' && await paidInFullOnce(c, saleId, toMinor(s.total))) {
        refuse(409, 'PAID_IN_FULL_NOT_DISCLOSED', 'This sale has been paid in full and the customer was not told the money is non-refundable, so it cannot be retained. Complete the sale once it is paid, or return the money and cancel it.');
      }
      const late = s.deposit_terms === 'NON_REFUNDABLE' && await agreedAfterPayment(c, s);
      const exceptional = s.deposit_terms !== 'NON_REFUNDABLE' || late;
      if (exceptional && !input.override) {
        refuse(409, 'TERMS_NOT_NON_REFUNDABLE', s.deposit_terms === 'REFUNDABLE'
          ? 'This deposit was recorded as refundable. Retaining it needs the owner’s approval despite those terms.'
          : late ? 'The non-refundable terms were recorded as agreed after the money was paid, so they do not stand as terms agreed before payment. Retaining it needs the owner’s approval.'
            : 'No deposit terms are recorded for this sale. Retaining the money needs the owner’s approval.');
      }
      // ARCH-POS-14 (D-1): without non-refundable terms agreed before the money was paid, the money is retained only with the
      // customer's recorded agreement to this amount. A note on the sale, or evidence of a change of terms, is not that
      // agreement, and nothing is inferred from it.
      const agreement = input.agreement;
      if (exceptional && !agreement) {
        refuse(409, 'CUSTOMER_AGREEMENT_REQUIRED', 'Non-refundable terms were not agreed before this money was paid. Retaining it needs the customer’s agreement to the amount retained: the date, how they agreed, the amount, and their words or where the evidence is. Without it, the money is due back to the customer if the sale is cancelled.');
      }
      if (agreement) {
        // The agreed figure is everything retained on this sale under the customer's agreement, so that an agreement already
        // used for one amount cannot also stand for a further one.
        const before = toMinor((await first(c,
          `SELECT coalesce(sum(f.amount), 0) AS n FROM deposit_forfeitures_live f WHERE f.sale_id = $1 AND EXISTS (SELECT 1 FROM sales_audit a
             WHERE a.sale_id = f.sale_id AND a.action = 'DEPOSIT_KEPT' AND a.entity_id = f.id::text AND a.details->'customer_agreement' IS NOT NULL)`, [saleId])).n);
        const total = before + input.amountMinor;
        if (agreement.amountMinor !== total) {
          refuse(409, 'AGREEMENT_AMOUNT_MISMATCH', before
            ? `$${fromMinor(before)} is already retained with the customer’s agreement. To retain a further $${fromMinor(input.amountMinor)}, record the customer’s agreement to a total of $${fromMinor(total)}.`
            : `The customer agreed to $${fromMinor(agreement.amountMinor)}, and $${fromMinor(input.amountMinor)} would be retained. Retain only the amount the customer agreed to.`);
        }
        await today(c, agreement.agreed_on);
        const paid = await enteredMoney(c, saleId);
        if (paid.day && agreement.agreed_on < paid.day) {
          refuse(400, 'AGREEMENT_BEFORE_PAYMENT', 'The customer’s agreement to the amount retained cannot be dated before the first payment on this sale. Terms agreed before payment are recorded as deposit terms.');
        }
      }
      const day = await today(c, input.forfeited_on);
      const { id } = await first(c,
        `INSERT INTO deposit_forfeitures (sale_id, client_request_id, request_hash, amount, forfeited_on, reason, terms, overrides_terms, approved_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) RETURNING id`,
        [saleId, input.client_request_id, hash, fromMinor(input.amountMinor), day, input.reason, s.deposit_terms || null,
          exceptional, actor.username]);
      await saleAudit(c, 'forfeiture', 'DEPOSIT_KEPT', saleId, id, actor, {
        request_hash: hash, amount: fromMinor(input.amountMinor), forfeited_on: day, reason: input.reason, terms: s.deposit_terms || null,
        overrides_terms: exceptional, terms_agreed_after_payment: late || undefined,
        customer_agreement: agreement ? { agreed_on: agreement.agreed_on, channel: agreement.channel, amount: fromMinor(agreement.amountMinor),
          words: agreement.words || undefined, evidence_reference: agreement.evidence_reference || undefined } : undefined,
        tax: 'Not adjusted. The owner reviews the tax on a retained deposit; nothing is reversed automatically.',
      });
      return { created: true, sale: await view(c, saleId) };
    });
  }

  // The owner's review of the tax on a kept deposit. The software works nothing out: it keeps what the owner decided.
  async function reviewTax(forfeitureId, { note, adjustmentMinor }, actor) {
    return transaction(async (c) => {
      const found = await first(c, 'SELECT sale_id FROM deposit_forfeitures WHERE id = $1', [forfeitureId]);
      if (!found) refuse(404, 'FORFEITURE_NOT_FOUND', 'That retained deposit was not found.');
      await lockSale(c, found.sale_id);
      const f = await first(c, 'SELECT * FROM deposit_forfeitures WHERE id = $1', [forfeitureId]);
      if (f.tax_review === 'REVIEWED') {
        const same = f.tax_review_note === note && toMinor(f.tax_adjustment || 0) === (adjustmentMinor || 0);
        if (!same) refuse(409, 'ALREADY_REVIEWED', 'The tax on this retained deposit was already reviewed and is not changed.');
        return view(c, f.sale_id);
      }
      if ((adjustmentMinor || 0) > toMinor(f.amount)) {
        refuse(400, 'TAX_ADJUSTMENT_TOO_LARGE', `The tax noted cannot be more than the ${f.amount} that was retained.`);
      }
      await c.query("UPDATE deposit_forfeitures SET tax_review = 'REVIEWED', tax_review_note = $2, tax_adjustment = $3, tax_reviewed_by = $4, tax_reviewed_at = now() WHERE id = $1",
        [forfeitureId, note, adjustmentMinor === null ? null : fromMinor(adjustmentMinor), actor.username]);
      await saleAudit(c, 'forfeiture', 'DEPOSIT_TAX_REVIEWED', f.sale_id, forfeitureId, actor, { note, tax_adjustment: adjustmentMinor === null ? null : fromMinor(adjustmentMinor) });
      return view(c, f.sale_id);
    });
  }

  // ─── corrections of a mistake (owner) ─────────────────────────────────
  // A return or a kept deposit entered by mistake is not edited or deleted: a reversal is recorded beside it, with the reason
  // and what shows it was a mistake. A reversal moves no money. Money that really went back for a return is not undone (the
  // database refuses; a refund entered by mistake is voided first, with evidence). Pieces return to the sale only when they are
  // still exactly where the return left them (held for inspection, nothing since); any other piece is not touched.
  async function reverseReturn(returnId, input, actor) {
    const found = await first(pool, 'SELECT sale_id FROM sale_returns WHERE id = $1', [returnId]);
    if (!found) refuse(404, 'RETURN_NOT_FOUND', 'That return was not found.');
    const saleId = found.sale_id;
    const hash = fingerprint({ returnId, reason: input.reason, evidence: input.evidence });
    return transaction(async (c) => {
      const s = await lockSale(c, saleId);
      const again = await repeated(c, 'sale_return_reversals', 'return_reversal', input.client_request_id, saleId, hash);
      if (again) return { created: false, sale: await view(c, saleId) };
      if (await first(c, 'SELECT 1 FROM sale_return_reversals WHERE return_id = $1', [returnId])) refuse(409, 'ALREADY_REVERSED', 'This return was already reversed.');
      await seen(c, saleId, input.entries_seen);
      // A sale refunded in full stands while money went back for it (a refund entered by mistake is voided first, with the evidence,
      // and the sale is completed again). A refunded sale that took no money (nothing owed, nothing sent) is reversed like any other.
      if (s.status === 'REFUNDED') {
        if (await first(c, "SELECT 1 FROM payments WHERE sale_id = $1 AND for_return AND status <> 'VOID' LIMIT 1", [saleId])) {
          refuse(409, 'NOT_COMPLETED', 'This sale has been fully refunded: money went back for it, so its returns stand. If a refund was entered by mistake, void that refund first (with the evidence).');
        }
      } else if (s.status !== 'COMPLETED') {
        refuse(409, 'NOT_COMPLETED', 'Only a return on a completed sale is reversed.');
      }
      const ret = await first(c, 'SELECT created_at FROM sale_returns WHERE id = $1', [returnId]);
      const sent = await first(c, "SELECT id FROM payments WHERE sale_id = $1 AND for_return AND status <> 'VOID' AND created_at >= $2 LIMIT 1", [saleId, ret.created_at]);
      if (sent) {
        refuse(409, 'MONEY_RETURNED_SINCE', 'Money was returned to the customer after this return was recorded, and a reversal does not undo money that really went back. If that refund entry was made by mistake and no money moved, void it first (with the evidence); otherwise the return stands.');
      }
      await returnedWork.guardReversal(c, returnId); // POS-10
      const lines = await rows(c,
        `SELECT rl.sale_line_id, rl.quantity, l.line_type, l.physical_inventory_id, l.active
           FROM sale_return_lines rl JOIN sale_lines l ON l.id = rl.sale_line_id WHERE rl.return_id = $1 ORDER BY rl.id`, [returnId]);
      // Pieces held for inspection, exactly as this return left them.
      const restorable = [];
      const left = [];
      const toBack = lines.filter((l) => !l.active && l.quantity > 0);
      const unitIds = toBack.filter((l) => l.line_type === 'UNIT').map((l) => l.physical_inventory_id).sort((x, y) => x - y);
      const units = unitIds.length ? await rows(c, 'SELECT id, artwork_id, status FROM physical_inventory WHERE id = ANY($1) ORDER BY id FOR UPDATE', [unitIds]) : [];
      // POS-10: a written-off piece already counts as a loss. Reversing its return would count its cost a second time.
      if (unitIds.length && await first(c, 'SELECT 1 FROM inventory_write_offs WHERE physical_inventory_id = ANY($1) AND reversed_at IS NULL LIMIT 1', [unitIds])) {
        refuse(409, 'UNIT_WRITTEN_OFF', 'A piece of this return is written off as a loss. Reverse the write-off first, or its cost would be counted twice.');
      }
      for (const u of units) {
        const last = await first(c, 'SELECT movement_type, reference_type, reference_id FROM inventory_movements WHERE physical_inventory_id = $1 ORDER BY id DESC LIMIT 1', [u.id]);
        const free = !(await first(c, 'SELECT 1 FROM sale_lines WHERE physical_inventory_id = $1 AND active LIMIT 1', [u.id]));
        const exactly = u.status === 'INSPECTION_REQUIRED' && last && last.movement_type === 'RETURNED' && last.reference_type === 'sale' && String(last.reference_id) === String(saleId);
        (exactly && free ? restorable : left).push(u);
      }
      const backLines = toBack.filter((l) => l.line_type !== 'UNIT' || restorable.some((u) => u.id === l.physical_inventory_id));
      const { id } = await first(c,
        `INSERT INTO sale_return_reversals (return_id, sale_id, client_request_id, request_hash, reason, evidence, units_restored, units_not_restored, created_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) RETURNING id`,
        [returnId, saleId, input.client_request_id, hash, input.reason, input.evidence, restorable.map((u) => u.id), left.map((u) => u.id), actor.username]);
      await moveUnits(c, restorable, 'SOLD', 'ADJUSTED', saleId,
        `Return #${returnId} on sale #${saleId} was reversed as entered by mistake (${input.reason}); the piece is back on the sale.`, actor);
      for (const l of backLines) {
        await c.query('UPDATE sale_lines SET active = true, returned_at = NULL, return_reason = NULL WHERE id = $1', [l.sale_line_id]);
      }
      await saleAudit(c, 'sale_return', 'SALE_RETURN_REVERSED', saleId, returnId, actor, {
        request_hash: hash, reversal_id: id, reason: input.reason, evidence: input.evidence, pieces_back_on_sale: restorable.map((u) => u.id), pieces_not_touched: left.map((u) => u.id),
        money: 'No money was moved or changed by this reversal.',
      });
      if (s.status === 'REFUNDED') {
        await c.query("UPDATE sales SET status = 'COMPLETED', version = version + 1 WHERE id = $1", [saleId]);
        await saleAudit(c, 'sale', 'SALE_REFUND_CORRECTED', saleId, saleId, actor, {
          reason: input.reason, evidence: input.evidence, status_before: 'REFUNDED', status_after: 'COMPLETED', return_id: returnId,
          money: 'No money moved: nothing had been returned for this sale.',
        });
      }
      return { created: true, sale: await view(c, saleId) };
    });
  }

  async function reverseForfeiture(forfeitureId, input, actor) {
    const found = await first(pool, 'SELECT sale_id FROM deposit_forfeitures WHERE id = $1', [forfeitureId]);
    if (!found) refuse(404, 'FORFEITURE_NOT_FOUND', 'That retained deposit was not found.');
    const saleId = found.sale_id;
    const hash = fingerprint({ forfeitureId, reason: input.reason, evidence: input.evidence });
    return transaction(async (c) => {
      const s = await lockSale(c, saleId);
      const again = await repeated(c, 'deposit_forfeiture_reversals', 'forfeiture_reversal', input.client_request_id, saleId, hash);
      if (again) return { created: false, sale: await view(c, saleId) };
      if (await first(c, 'SELECT 1 FROM deposit_forfeiture_reversals WHERE forfeiture_id = $1', [forfeitureId])) refuse(409, 'ALREADY_REVERSED', 'This retained deposit was already reversed.');
      await seen(c, saleId, input.entries_seen);
      if (s.status !== 'OPEN' && s.status !== 'CANCELLED') refuse(409, 'NOT_OPEN', 'A retained deposit is reversed from a held or a cancelled sale.');
      const f = await first(c, 'SELECT tax_review, amount FROM deposit_forfeitures WHERE id = $1', [forfeitureId]);
      const { id } = await first(c,
        `INSERT INTO deposit_forfeiture_reversals (forfeiture_id, sale_id, client_request_id, request_hash, reason, evidence, tax_review_at_reversal, created_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING id`,
        [forfeitureId, saleId, input.client_request_id, hash, input.reason, input.evidence, f.tax_review, actor.username]);
      await saleAudit(c, 'forfeiture', 'DEPOSIT_KEPT_REVERSED', saleId, forfeitureId, actor, {
        request_hash: hash, reversal_id: id, reason: input.reason, evidence: input.evidence, amount: f.amount, tax_review_at_reversal: f.tax_review,
        money: 'No money was moved. The deposit is held for the customer again; return it, or put the sale back to normal.',
        tax: f.tax_review === 'REVIEWED'
          ? 'No tax was changed. The tax on this deposit had been reviewed, so the owner must review the tax adjustment again: it is flagged until the owner records that review.'
          : 'No tax was changed. The tax review of this deposit had not been recorded, so there is nothing to adjust.',
        ...(f.tax_review === 'REVIEWED' ? { tax_adjustment_review: 'PENDING' } : {}),
      });
      return { created: true, sale: await view(c, saleId) };
    });
  }

  // The owner's review of the tax after a kept deposit whose tax had been reviewed was reversed. Recorded once; the software
  // works nothing out. The same note and figure sent again change nothing.
  async function reviewReversalTax(reversalId, { note, adjustmentMinor }, actor) {
    return transaction(async (c) => {
      const found = await first(c, 'SELECT sale_id FROM deposit_forfeiture_reversals WHERE id = $1', [reversalId]);
      if (!found) refuse(404, 'REVERSAL_NOT_FOUND', 'That reversal was not found.');
      await lockSale(c, found.sale_id);
      const v = await first(c, 'SELECT id, forfeiture_id, tax_review_at_reversal FROM deposit_forfeiture_reversals WHERE id = $1', [reversalId]);
      if (v.tax_review_at_reversal !== 'REVIEWED') refuse(409, 'NO_TAX_REVIEW_NEEDED', 'The tax on this deposit had not been reviewed when it was reversed, so there is no tax adjustment to review.');
      const done = await first(c, 'SELECT note, tax_adjustment FROM deposit_reversal_tax_reviews WHERE reversal_id = $1', [reversalId]);
      if (done) {
        const same = done.note === note && toMinor(done.tax_adjustment || 0) === (adjustmentMinor || 0) && (done.tax_adjustment === null) === (adjustmentMinor === null);
        if (!same) refuse(409, 'ALREADY_REVIEWED', 'The tax adjustment after this reversal was already reviewed and is not changed.');
        return view(c, found.sale_id);
      }
      await c.query('INSERT INTO deposit_reversal_tax_reviews (reversal_id, sale_id, note, tax_adjustment, reviewed_by) VALUES ($1, $2, $3, $4, $5)',
        [reversalId, found.sale_id, note, adjustmentMinor === null ? null : fromMinor(adjustmentMinor), actor.username]);
      await saleAudit(c, 'forfeiture', 'DEPOSIT_REVERSAL_TAX_REVIEWED', found.sale_id, v.forfeiture_id, actor, {
        reversal_id: reversalId, note, tax_adjustment: adjustmentMinor === null ? null : fromMinor(adjustmentMinor),
      });
      return view(c, found.sale_id);
    });
  }

  // What became of a request whose answer never arrived (a return, a kept deposit or a reversal). The sale lock makes a request
  // that is still being written finish first. Nothing is changed.
  async function outcome(saleId, requestId) {
    return transaction(async (c) => {
      await lockSale(c, saleId);
      const made = await first(c,
        `SELECT 'RETURN' AS what, kind::text AS kind, NULL::numeric AS amount FROM sale_returns WHERE sale_id = $1 AND client_request_id = $2
          UNION ALL SELECT 'FORFEIT', NULL, amount FROM deposit_forfeitures WHERE sale_id = $1 AND client_request_id = $2
          UNION ALL SELECT 'RETURN_REVERSAL', NULL, NULL FROM sale_return_reversals WHERE sale_id = $1 AND client_request_id = $2
          UNION ALL SELECT 'FORFEIT_REVERSAL', NULL, NULL FROM deposit_forfeiture_reversals WHERE sale_id = $1 AND client_request_id = $2 LIMIT 1`, [saleId, requestId]);
      const recorded = !made ? null : made.what === 'RETURN' ? { kind: made.kind } : made.what === 'FORFEIT' ? { amount: fromMinor(toMinor(made.amount)) } : null;
      return { outcome: made ? 'RECORDED' : 'NOT_RECORDED', what: made ? made.what : null, recorded, sale: await view(c, saleId) };
    });
  }

  // ─── looking ───────────────────────────────────────────────────────────
  // Refunds, returns and kept deposits for a period, by the day the event happened, with the sales tax inside each
  // refund. It is a listing of facts: no tax is worked out here, and kept deposits are shown with their review state.
  // Cash has no bank record, so only Zelle and Chase refunds are counted as waiting to be matched to a bank transaction
  // (matching is on the Bank screen, ARCH-POS-12). Entries voided or reversed are listed apart and
  // are never money returned.
  async function report({ from, to }) {
    const tz = timeZone;
    const day = `(p.received_at AT TIME ZONE '${tz}')::date`;
    const refunds = await rows(pool,
      `SELECT p.id, p.sale_id, ${day}::text AS refunded_on, p.method, p.chase_channel, p.reference, p.amount, p.refund_tax_amount AS tax,
              (p.amount - p.refund_tax_amount) AS goods, p.refund_reason AS reason, p.for_return, o.kind AS against, p.created_by,
              p.method <> 'CASH' AS bank_expected,
              -- Matched means all of it: a refund with only part of it on a bank line is not.
              (p.bank_transaction_id IS NOT NULL AND coalesce((SELECT -sum(i.amount) FROM bank_match_items i JOIN bank_matches m ON m.id = i.match_id AND m.reversed_at IS NULL
                 WHERE i.payment_id = p.id), p.amount) = p.amount) AS bank_matched, p.refund_method_exception AS method_exception,
              p.method <> o.method AS other_method, o.method AS paid_by, s.customer_name,
              (SELECT r.receipt_number FROM receipts r WHERE r.payment_id = p.id AND r.corrects_receipt_id IS NULL) AS receipt_number
         FROM payments p JOIN payments o ON o.id = p.refunds_payment_id JOIN sales s ON s.id = p.sale_id
        WHERE p.kind = 'REFUND' AND p.status = 'VERIFIED' AND ${day} BETWEEN $1 AND $2 ORDER BY p.received_at, p.id`, [from, to]);
    // L1: a voided refund leaves the totals of the days it was recorded for, so it is listed there as well as on the day
    // it was voided, with both dates: a past total never changes without the screen saying why.
    const voidDay = `(p.voided_at AT TIME ZONE '${tz}')::date`;
    const voided = await rows(pool,
      `SELECT p.id, p.sale_id, ${day}::text AS refunded_on, ${voidDay}::text AS voided_on, p.method, p.chase_channel, p.reference, p.amount,
              p.refund_reason, p.created_by, p.void_reason AS reason, p.void_evidence AS evidence, p.voided_by, p.voided_at,
              (SELECT r.receipt_number FROM receipts r WHERE r.payment_id = p.id AND r.corrects_receipt_id IS NULL) AS receipt_number
         FROM payments p WHERE p.kind = 'REFUND' AND p.status = 'VOID' AND (${day} BETWEEN $1 AND $2 OR ${voidDay} BETWEEN $1 AND $2)
        ORDER BY p.received_at, p.id`, [from, to]);
    // Sales dated in these days that were held again after a mistaken payment. While one is not completed again its revenue
    // and tax are not in the totals below; shown so that a change to a past period is never silent.
    const reopened = await rows(pool,
      `SELECT id AS sale_id, sale_date::text AS sale_date, total, tax_total, status, reopened_at FROM sales
        WHERE reopened_at IS NOT NULL AND sale_date BETWEEN $1 AND $2 ORDER BY sale_date, id`, [from, to]);
    const returns = await rows(pool,
      `SELECT r.id, r.sale_id, r.kind, r.returned_on::text AS returned_on, r.reason, r.goods_amount AS goods, r.tax_amount AS tax, r.refund_due, r.created_by,
              v.id IS NOT NULL AS reversed, v.reason AS reversal_reason, v.created_by AS reversed_by
         FROM sale_returns r LEFT JOIN sale_return_reversals v ON v.return_id = r.id WHERE r.returned_on BETWEEN $1 AND $2 ORDER BY r.returned_on, r.id`, [from, to]);
    const kept = await rows(pool,
      `SELECT f.id, f.sale_id, f.forfeited_on::text AS forfeited_on, f.amount, f.reason, f.terms, f.overrides_terms, f.approved_by, f.tax_review, f.tax_adjustment,
              v.id IS NOT NULL AS reversed, v.id AS reversal_id, v.reason AS reversal_reason, v.created_by AS reversed_by,
              CASE WHEN v.id IS NULL OR v.tax_review_at_reversal <> 'REVIEWED' THEN NULL WHEN t.id IS NULL THEN 'PENDING' ELSE 'REVIEWED' END AS tax_adjustment_review
         FROM deposit_forfeitures f LEFT JOIN deposit_forfeiture_reversals v ON v.forfeiture_id = f.id
              LEFT JOIN deposit_reversal_tax_reviews t ON t.reversal_id = v.id WHERE f.forfeited_on BETWEEN $1 AND $2 ORDER BY f.forfeited_on, f.id`, [from, to]);
    // Net figures from the sales and money recorded in the period, so refunds are always shown against what came in. They are
    // not a tax return: the basis on which tax is reported is still to be confirmed with Georgia DOR.
    const received = await first(pool,
      `SELECT coalesce(sum(p.amount), 0) AS n FROM payments p
        WHERE p.kind IN ('PAYMENT', 'OVERPAYMENT') AND p.status = 'VERIFIED' AND ${day} BETWEEN $1 AND $2`, [from, to]);
    const charged = await first(pool,
      `SELECT coalesce(sum(tax_total), 0) AS tax, coalesce(sum(total), 0) AS total, count(*)::int AS sales FROM sales
        WHERE status IN ('COMPLETED', 'REFUNDED') AND sale_date BETWEEN $1 AND $2`, [from, to]);
    const cents = (list, key) => list.reduce((a, r) => a + toMinor(r[key]), 0);
    const sum = (list, key) => fromMinor(cents(list, key));
    const byMethod = {};
    for (const r of refunds) byMethod[r.method] = fromMinor((byMethod[r.method] ? toMinor(byMethod[r.method]) : 0) + toMinor(r.amount));
    const standing = kept.filter((k) => !k.reversed);
    const voidedFromThese = voided.filter((v) => v.refunded_on >= from && v.refunded_on <= to);
    const bankRefunds = refunds.filter((r) => r.bank_expected);
    return {
      from, to, refunds, voided_refunds: voided, returns, kept, reopened_sales: reopened,
      totals: {
        refunded: sum(refunds, 'amount'), tax_refunded: sum(refunds, 'tax'), goods_refunded: sum(refunds, 'goods'), kept: sum(standing, 'amount'),
        by_method: byMethod,
        // Zelle and Chase only: cash leaves no bank transaction to match.
        bank_expected: bankRefunds.length, matched_to_bank: bankRefunds.filter((r) => r.bank_matched).length,
        unmatched_to_bank: bankRefunds.filter((r) => !r.bank_matched).length, cash_refunds: refunds.length - bankRefunds.length,
        other_method_refunds: refunds.filter((r) => r.other_method).length,
        voided: voided.length,
        // Recorded for these days and voided since: what the totals above no longer count.
        voided_from_period: voidedFromThese.length, voided_from_period_amount: sum(voidedFromThese, 'amount'),
        returns_reversed: returns.filter((r) => r.reversed).length, kept_reversed: kept.filter((k) => k.reversed).length,
        tax_reviews_pending: standing.filter((k) => k.tax_review === 'PENDING').length,
        // A reversed deposit whose tax had been reviewed: the owner reviews the tax adjustment again.
        tax_adjustment_reviews_pending: kept.filter((k) => k.tax_adjustment_review === 'PENDING').length,
      },
      net: {
        money_received: fromMinor(toMinor(received.n)), money_returned: sum(refunds, 'amount'),
        net_money: fromMinor(toMinor(received.n) - cents(refunds, 'amount')),
        sales: charged.sales, sales_total: fromMinor(toMinor(charged.total)), sales_tax_charged: fromMinor(toMinor(charged.tax)), sales_tax_refunded: sum(refunds, 'tax'),
        net_sales_tax: fromMinor(toMinor(charged.tax) - cents(refunds, 'tax')),
      },
    };
  }

  // Pieces that came back and are not yet decided: still to be inspected, or inspected but not made available.
  async function pieces() {
    return rows(pool,
      `SELECT u.id, u.artwork_id, a.title, u.status, m.reference_id::int AS sale_id, m.created_at AS returned_at, m.notes
         FROM physical_inventory u JOIN artworks a ON a.id = u.artwork_id
         JOIN LATERAL (SELECT x.reference_id, x.created_at, x.notes FROM inventory_movements x
                        WHERE x.physical_inventory_id = u.id AND x.movement_type = 'RETURNED' ORDER BY x.id DESC LIMIT 1) m ON true
        WHERE u.status IN ('INSPECTION_REQUIRED', 'INSPECTED', 'DAMAGED') ORDER BY m.created_at DESC, u.id`);
  }

  return { preview, record, forfeit, setTerms, reviewTax, reviewReversalTax, reverseReturn, reverseForfeiture, outcome, report, pieces, settle };
}

module.exports = { createReturnRepository, splitLine, refundTax, roundDiv };
