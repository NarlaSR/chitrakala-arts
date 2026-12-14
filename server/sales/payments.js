'use strict';
// ARCH-POS-01 (POS-4): the record of money received and returned. Nothing here moves money or talks to a bank, and
// nothing here moves a piece: a sale is completed or cancelled only by its own action.
// Every action locks the sale first, so payments, completion and cancellation of one sale happen one after another.
const crypto = require('node:crypto');
const { InvError } = require('../invoicing/validate');
const { toMinor, fromMinor } = require('../invoicing/money');
const { estimateFee } = require('./fees');

const refuse = (status, code, message, extra) => { throw new InvError(status, code, message, extra); };
const sameAs = (column, value) => `upper(regexp_replace(${column}, '\\s', '', 'g')) = upper(regexp_replace(${value}, '\\s', '', 'g'))`;
const normal = (reference) => String(reference).replace(/\s/g, '').toUpperCase();
const fingerprint = (value) => crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex');
// A transfer larger than the balance is kept as two rows: the payment and, under this suffix, the money beyond it.
const OVER = '.over';
const transferId = (p) => p.client_request_id.replace(/\.over$/, '');

function createPaymentRepository({ pool, transaction, view, lockSale, money, businessDate, isOwner, shownLines, timeZone }) {
  const rows = async (executor, sql, params) => (await executor.query(sql, params)).rows;
  const first = async (executor, sql, params) => (await rows(executor, sql, params))[0];
  const audit = (executor, action, saleId, paymentId, actor, details) => executor.query(
    "INSERT INTO sales_audit (action, sale_id, entity, entity_id, details, created_by) VALUES ($1, $2, 'payment', $3, $4, $5)",
    [action, saleId, String(paymentId), JSON.stringify(details), actor.username]);

  // A request sent again (lost connection, double tap) finds what it already did.
  async function repeated(executor, clientRequestId, saleId, hash) {
    const p = await first(executor, 'SELECT id, sale_id FROM payments WHERE client_request_id = $1', [clientRequestId]);
    if (!p) return false;
    const made = await first(executor,
      "SELECT details->>'request_hash' AS hash FROM sales_audit WHERE sale_id = $1 AND entity = 'payment' AND entity_id = $2 ORDER BY id LIMIT 1",
      [p.sale_id, String(p.id)]);
    if (p.sale_id !== saleId || !made || made.hash !== hash) refuse(409, 'IDEMPOTENCY_CONFLICT', 'That request id was already used for a different payment.', { sale_id: p.sale_id });
    return true;
  }

  // Money in and money out keep separate references; a voided entry frees its reference.
  async function referenceUsed(executor, method, reference, { returned = false, except = [] } = {}) {
    return !!await first(executor,
      `SELECT 1 FROM payments WHERE method = $1 AND status <> 'VOID' AND (kind = 'REFUND') = $3 AND NOT (id = ANY($4))
          AND reference IS NOT NULL AND ${sameAs('reference', '$2')} LIMIT 1`,
      [method, reference, returned, except]);
  }
  const usedMessage = 'That payment reference is already recorded.';

  // Runs one action on a payment with its sale locked.
  const withPayment = (paymentId, work) => transaction(async (c) => {
    const found = await first(c, 'SELECT sale_id FROM payments WHERE id = $1', [paymentId]);
    if (!found) refuse(404, 'PAYMENT_NOT_FOUND', 'Payment not found.');
    const sale = await lockSale(c, found.sale_id);
    return work(c, sale, await first(c, 'SELECT * FROM payments WHERE id = $1', [paymentId]));
  });
  const transfer = (executor, p) => (p.kind === 'REFUND' ? [p] : rows(executor,
    "SELECT * FROM payments WHERE sale_id = $1 AND kind <> 'REFUND' AND client_request_id IN ($2, $3) ORDER BY id",
    [p.sale_id, transferId(p), transferId(p) + OVER]));

  // ─── receiving ─────────────────────────────────────────────────────────
  // Entries this one could be a second copy of: recorded, or waiting for the owner, with the same method and amount, and
  // no two different references to tell them apart.
  const lookAlikes = async (executor, saleId, { method, amountMinor, reference }) => (await rows(executor,
    `SELECT t.source, t.id FROM (
        SELECT 'payment' AS source, min(id) AS id, sum(amount) AS total, bool_or(reference IS NULL) AS unreferenced FROM payments
         WHERE sale_id = $1 AND method = $2 AND kind <> 'REFUND' AND status <> 'VOID'
         GROUP BY regexp_replace(client_request_id, '\\.over$', '')
        UNION ALL
        SELECT 'request', id, amount, request->>'reference' IS NULL FROM payment_approvals
         WHERE sale_id = $1 AND method = $2 AND status = 'PENDING') t
      WHERE t.total = $3 AND (t.unreferenced OR $4::boolean) ORDER BY t.source, t.id`,
    [saleId, method, fromMinor(amountMinor), !reference]));

  // Writes the money: the payment, anything beyond the balance as owed back, and the fee expected on the transfer.
  async function enter(c, s, input, { hash, createdBy, receivedAt = null, actor, details }) {
    const { method, amountMinor, reference, received_date, note, changeMinor } = input;
    const channel = input.chase_channel || null;
    const m = await money(c, s.id);
    const toCollect = s.status === 'OPEN' ? Math.max(toMinor(s.total) - (m.recorded - m.returned), 0) : 0;
    const excess = Math.max(amountMinor - toCollect, 0);
    if (excess && !input.recordExcess) {
      const change = method === 'CASH' ? ' If change was handed back, enter cash_tendered with the amount kept.' : '';
      refuse(409, 'AMOUNT_EXCEEDS_BALANCE', `This is more than is still to be collected. Confirm to record the excess as money owed back to the customer.${change}`,
        { to_collect: fromMinor(toCollect), excess: fromMinor(excess) });
    }
    const day = received_date || (await first(c, `SELECT (coalesce($1::timestamptz, now()) AT TIME ZONE '${timeZone}')::date::text AS day`, [receivedAt])).day;
    const fee = await estimateFee(c, method, channel, amountMinor, day);
    let id = null;
    const insert = async (kind, cents, requestId) => (await first(c,
      `INSERT INTO payments (sale_id, kind, method, amount, reference, client_request_id, received_at, note, created_by, fee_estimated, change_given, chase_channel)
       VALUES ($1, $2, $3, $4, $5, $6, CASE WHEN $7::date < (now() AT TIME ZONE '${timeZone}')::date
                 THEN ($7::date + time '12:00') AT TIME ZONE '${timeZone}' ELSE coalesce($10::timestamptz, now()) END, $8, $9, $11, $12, $13) RETURNING id`,
      [s.id, kind, method, fromMinor(cents), reference, requestId, received_date, note, createdBy, receivedAt,
        id ? null : fee, id || !changeMinor ? null : fromMinor(changeMinor), channel])).id;
    if (amountMinor > excess) id = await insert('PAYMENT', amountMinor - excess, input.client_request_id);
    if (excess) {
      const extra = await insert('OVERPAYMENT', excess, id ? input.client_request_id + OVER : input.client_request_id);
      id = id || extra;
    }
    await audit(c, 'PAYMENT_RECORDED', s.id, id, actor, {
      request_hash: hash, method, ...(channel ? { chase_channel: channel } : {}), amount: fromMinor(amountMinor), overpayment: fromMinor(excess),
      change_given: fromMinor(changeMinor), fee_estimated: fee, reference, sale_status: s.status, ...details,
    });
    return id;
  }

  const requestAudit = (c, action, saleId, id, actor, details) => c.query(
    "INSERT INTO sales_audit (action, sale_id, entity, entity_id, details, created_by) VALUES ($1, $2, 'payment_approval', $3, $4, $5)",
    [action, saleId, String(id), JSON.stringify(details), actor.username]);
  const ask = async (c, saleId, input, hash, matches, actor) => (await first(c,
    `INSERT INTO payment_approvals (sale_id, client_request_id, request_hash, method, amount, request, matches, evidence, requested_by)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) RETURNING id`,
    [saleId, input.client_request_id, hash, input.method, fromMinor(input.amountMinor), JSON.stringify(input), JSON.stringify(matches), input.evidence, actor.username])).id;
  const decide = (c, id, status, actor, note, paymentId) => c.query(
    'UPDATE payment_approvals SET status = $2, decided_by = $3, decided_at = now(), decision_note = $4, payment_id = $5 WHERE id = $1',
    [id, status, actor.username, note, paymentId]);

  async function record(saleId, input, actor) {
    const { method, amountMinor, reference, received_date, note, changeMinor } = input;
    const hash = fingerprint({ saleId, method, amountMinor, reference, received_date, note, changeMinor, chase_channel: input.chase_channel });
    return transaction(async (c) => {
      const s = await lockSale(c, saleId);
      if (await repeated(c, input.client_request_id, saleId, hash)) return { created: false, sale: await view(c, saleId) };
      const waiting = await first(c, 'SELECT sale_id, request_hash, status FROM payment_approvals WHERE client_request_id = $1', [input.client_request_id]);
      if (waiting) {
        if (waiting.sale_id !== saleId || waiting.request_hash !== hash) refuse(409, 'IDEMPOTENCY_CONFLICT', 'That request id was already used for a different payment.', { sale_id: waiting.sale_id });
        if (waiting.status === 'REJECTED') refuse(409, 'DUPLICATE_REJECTED', 'The owner decided this was not a separate payment.');
        return { pending: true, sale: await view(c, saleId) };
      }
      // A delayed request, or one typed on a screen that has not seen the latest entry, must not add to what it never saw.
      // Checked after the request id, so the same request sent again still finds what it did.
      if (input.entries_seen !== null && input.entries_seen !== (await view(c, saleId)).entry_count) {
        refuse(409, 'PAYMENTS_CHANGED', 'The payments on this sale changed while this was being entered, so nothing was recorded. Check the list before entering anything, and do not charge the customer again without checking.');
      }
      if (s.status === 'DRAFT') refuse(409, 'NOT_OPEN', 'Hold the sale before taking money, so its pieces are set aside.');
      if (received_date && received_date > await businessDate(c)) refuse(400, 'FUTURE_DATE', 'A payment cannot be dated in the future.');
      if (reference && await referenceUsed(c, method, reference)) refuse(409, 'REFERENCE_USED', usedMessage);

      const matches = await lookAlikes(c, saleId, input);
      if (matches.length && !input.evidence) {
        refuse(409, 'POSSIBLE_DUPLICATE', 'The same amount by the same method is already on this sale. If it is a second payment, say what shows it (duplicate_evidence); the owner approves it.', { matches });
      }
      if (matches.length && !isOwner(actor)) {
        const id = await ask(c, saleId, input, hash, matches, actor);
        await requestAudit(c, 'DUPLICATE_APPROVAL_REQUESTED', saleId, id, actor, { method, amount: fromMinor(amountMinor), reference, evidence: input.evidence, matches });
        return { pending: true, sale: await view(c, saleId) };
      }
      const paymentId = await enter(c, s, input, { hash, createdBy: actor.username, actor });
      if (matches.length) { // the owner's own entry: asked and approved in one step, kept in the same list
        const id = await ask(c, saleId, input, hash, matches, actor);
        await decide(c, id, 'APPROVED', actor, null, paymentId);
        await requestAudit(c, 'DUPLICATE_APPROVED', saleId, id, actor, { payment_id: paymentId, evidence: input.evidence, matches });
      }
      return { created: true, sale: await view(c, saleId) };
    });
  }

  // What became of a request whose answer never arrived. The sale is locked, so a request still being written finishes
  // first. Nothing is changed.
  async function outcome(saleId, requestId) {
    return transaction(async (c) => {
      await lockSale(c, saleId);
      const made = await first(c, 'SELECT 1 FROM payments WHERE sale_id = $1 AND client_request_id IN ($2, $3) LIMIT 1', [saleId, requestId, requestId + OVER]);
      const asked = made ? null : await first(c, 'SELECT status FROM payment_approvals WHERE sale_id = $1 AND client_request_id = $2', [saleId, requestId]);
      const found = made ? 'RECORDED' : !asked ? 'NOT_RECORDED' : asked.status === 'PENDING' ? 'WAITING_FOR_OWNER' : 'REJECTED';
      return { outcome: found, sale: await view(c, saleId) };
    });
  }

  // ─── possible duplicates (owner) ───────────────────────────────────────
  const withRequest = (id, work) => transaction(async (c) => {
    const found = await first(c, 'SELECT sale_id FROM payment_approvals WHERE id = $1', [id]);
    if (!found) refuse(404, 'APPROVAL_NOT_FOUND', 'Approval request not found.');
    const sale = await lockSale(c, found.sale_id);
    return work(c, sale, await first(c, 'SELECT * FROM payment_approvals WHERE id = $1', [id]));
  });
  const decided = (a) => refuse(409, 'NOT_PENDING', `This request was already ${a.status.toLowerCase()}.`);

  async function approve(id, { note, recordExcess }, actor) {
    return withRequest(id, async (c, s, a) => {
      if (a.status === 'APPROVED') return { created: false, sale: await view(c, s.id) };
      if (a.status !== 'PENDING') decided(a);
      const input = { ...a.request, recordExcess: recordExcess || a.request.recordExcess };
      if (input.reference && await referenceUsed(c, input.method, input.reference)) refuse(409, 'REFERENCE_USED', usedMessage);
      // Recorded as the seller's entry, dated when the money was taken.
      const paymentId = await enter(c, s, input, { hash: a.request_hash, createdBy: a.requested_by, receivedAt: a.requested_at, actor, details: { requested_by: a.requested_by } });
      await decide(c, a.id, 'APPROVED', actor, note, paymentId);
      await requestAudit(c, 'DUPLICATE_APPROVED', s.id, a.id, actor, { payment_id: paymentId, note });
      return { created: true, sale: await view(c, s.id) };
    });
  }

  async function reject(id, { note }, actor) {
    return withRequest(id, async (c, s, a) => {
      if (a.status === 'REJECTED') return view(c, s.id);
      if (a.status !== 'PENDING') decided(a);
      await decide(c, a.id, 'REJECTED', actor, note, null);
      await requestAudit(c, 'DUPLICATE_REJECTED', s.id, a.id, actor, { note });
      return view(c, s.id);
    });
  }

  // With each request, the sale and the entries it looked like, so the owner can compare.
  async function approvals() {
    const requests = await rows(pool,
      `SELECT a.id, a.sale_id, a.method, a.amount, a.request->>'reference' AS reference, a.evidence, a.matches, a.status, a.requested_by,
              a.requested_at, a.decided_by, a.decided_at, a.decision_note, a.payment_id,
              s.total AS sale_total, s.status AS sale_status, s.customer_name
         FROM payment_approvals a JOIN sales s ON s.id = a.sale_id
        ORDER BY (a.status = 'PENDING') DESC, a.id DESC LIMIT 200`);
    const ids = requests.flatMap((r) => r.matches.filter((m) => m.source === 'payment').map((m) => m.id));
    const entries = ids.length
      ? await rows(pool, 'SELECT id, method, amount, reference, status, received_at, created_by FROM payments WHERE id = ANY($1)', [ids])
      : [];
    return {
      requests: requests.map((r) => ({
        ...r, matched: entries.filter((e) => r.matches.some((m) => m.source === 'payment' && m.id === e.id)),
      })),
    };
  }

  // RECORDED -> VERIFIED: someone has seen the money (cash in hand, or the reference in the Zelle or Chase account).
  async function verify(paymentId, given, actor) {
    return withPayment(paymentId, async (c, s, p) => {
      if (p.status === 'VOID') refuse(409, 'PAYMENT_VOID', 'This payment was voided.');
      const all = await transfer(c, p);
      const cash = p.method === 'CASH';
      if (!cash && given && p.reference && normal(given) !== normal(p.reference)) {
        refuse(409, 'REFERENCE_MISMATCH', `This payment was recorded with reference ${p.reference}. Void it and record it again if that is wrong.`);
      }
      const waiting = all.filter((x) => x.status === 'RECORDED');
      if (!waiting.length) return view(c, s.id);
      const reference = cash ? null : p.reference || given;
      if (!cash && !reference) refuse(400, 'REFERENCE_REQUIRED', 'Enter the Zelle or Chase reference to verify this payment.');
      if (reference && !p.reference && await referenceUsed(c, p.method, reference, { except: all.map((x) => x.id) })) refuse(409, 'REFERENCE_USED', usedMessage);
      for (const x of waiting) {
        await c.query("UPDATE payments SET status = 'VERIFIED', reference = coalesce(reference, $2), verified_by = $3, verified_at = now() WHERE id = $1",
          [x.id, reference, actor.username]);
      }
      await audit(c, 'PAYMENT_VERIFIED', s.id, p.id, actor,
        { payment_ids: waiting.map((x) => x.id), reference, self_verified: waiting.some((x) => x.created_by === actor.username) });
      return view(c, s.id);
    });
  }

  // The entry was wrong, or the money never arrived. It stays in the history; nothing is released.
  async function voidPayment(paymentId, reason, actor) {
    return withPayment(paymentId, async (c, s, p) => {
      const live = (await transfer(c, p)).filter((x) => x.status !== 'VOID');
      if (!live.length) return view(c, s.id);
      if (!isOwner(actor) && live.some((x) => x.kind === 'REFUND' || x.status !== 'RECORDED' || x.created_by !== actor.username)) {
        refuse(403, 'OWNER_ONLY', 'Staff can void only a payment they recorded that is not yet verified.');
      }
      const payment = live.some((x) => x.kind === 'PAYMENT');
      if (payment && (s.status === 'COMPLETED' || s.status === 'REFUNDED')) refuse(409, 'SALE_COMPLETED', 'A payment on a completed sale is corrected with a refund, not voided.');
      const ids = live.map((x) => x.id);
      if (await first(c, "SELECT 1 FROM payments WHERE refunds_payment_id = ANY($1) AND status <> 'VOID' LIMIT 1", [ids])) {
        refuse(409, 'HAS_REFUND', 'Money from this payment was returned. Void that entry first.');
      }
      if (payment && s.status === 'OPEN') {
        const own = live.filter((x) => x.kind === 'OVERPAYMENT').reduce((a, x) => a + toMinor(x.amount), 0);
        if ((await money(c, s.id)).extra > own) refuse(409, 'OVERPAYMENT_HELD', 'Money beyond the total is held on this sale. Deal with that entry first.');
      }
      for (const id of [...ids].reverse()) {
        await c.query("UPDATE payments SET status = 'VOID', voided_by = $2, voided_at = now(), void_reason = $3 WHERE id = $1", [id, actor.username, reason]);
      }
      await audit(c, 'PAYMENT_VOIDED', s.id, p.id, actor, { payment_ids: ids, reason });
      return view(c, s.id);
    });
  }

  // ─── returning (owner) ─────────────────────────────────────────────────
  // Money sent back from an unfinished sale or from money held beyond a total. It carries no tax; a completed sale is
  // reversed with refunds and returns (a later ticket). The application records the money; it does not send it.
  async function refund(paymentId, input, actor) {
    const { method, amountMinor, reference, note } = input;
    const hash = fingerprint({ paymentId, method, amountMinor, reference, note });
    return withPayment(paymentId, async (c, s, p) => {
      if (await repeated(c, input.client_request_id, s.id, hash)) return { created: false, sale: await view(c, s.id) };
      if (p.kind === 'REFUND') refuse(409, 'NOT_REFUNDABLE', 'That entry is itself money returned.');
      if (p.status !== 'VERIFIED') refuse(409, 'NOT_VERIFIED', 'Verify the payment first, or void it if the money never arrived.');
      if (p.kind === 'PAYMENT') {
        if (s.status !== 'OPEN' && s.status !== 'CANCELLED') refuse(409, 'REFUND_NOT_AVAILABLE', 'Refunds of completed sales are not available yet.');
        if ((await money(c, s.id)).extra > 0) refuse(409, 'OVERPAYMENT_HELD', 'Return the money held beyond the total first.');
      }
      const { sum } = await first(c, "SELECT coalesce(sum(amount), 0) AS sum FROM payments WHERE refunds_payment_id = $1 AND status <> 'VOID'", [p.id]);
      const left = toMinor(p.amount) - toMinor(sum);
      if (amountMinor > left) refuse(409, 'REFUND_TOO_LARGE', `Only ${fromMinor(left)} of this payment is left to return.`);
      if (method !== 'CASH' && !reference) refuse(400, 'REFERENCE_REQUIRED', 'Enter the reference of the money sent.');
      if (reference && await referenceUsed(c, method, reference, { returned: true })) refuse(409, 'REFERENCE_USED', usedMessage);
      const { id } = await first(c,
        `INSERT INTO payments (sale_id, kind, method, amount, status, reference, client_request_id, received_at, verified_by, verified_at,
                               refunds_payment_id, refund_tax_amount, note, created_by)
         VALUES ($1, 'REFUND', $2, $3, 'VERIFIED', $4, $5, now(), $6, now(), $7, 0, $8, $6) RETURNING id`,
        [s.id, method, fromMinor(amountMinor), reference, input.client_request_id, actor.username, p.id, note]);
      await audit(c, 'MONEY_RETURNED', s.id, id, actor, { request_hash: hash, refunds_payment_id: p.id, method, amount: fromMinor(amountMinor), reference });
      return { created: true, sale: await view(c, s.id) };
    });
  }

  // Fees are only what the owner types: an expectation, and later the figure on the statement.
  async function setFees(paymentId, { estimated, actual }, actor) {
    return withPayment(paymentId, async (c, s, p) => {
      const after = await first(c,
        'UPDATE payments SET fee_estimated = coalesce($2, fee_estimated), fee_amount = coalesce($3, fee_amount) WHERE id = $1 RETURNING fee_estimated, fee_amount',
        [p.id, estimated, actual]);
      await audit(c, 'PAYMENT_FEES_SET', s.id, p.id, actor,
        { before: { estimated: p.fee_estimated, actual: p.fee_amount }, after: { estimated: after.fee_estimated, actual: after.fee_amount } });
      return view(c, s.id);
    });
  }

  // ─── looking ───────────────────────────────────────────────────────────
  // What still needs someone: unfinished sales, money waiting to be verified and money owed back.
  async function unfinished(limit = 200) {
    const found = await rows(pool,
      `SELECT s.id, s.channel, s.customer_name, s.created_by, s.created_at,
              coalesce(s.sale_date, (s.created_at AT TIME ZONE '${timeZone}')::date)::text AS sale_date,
              (SELECT string_agg(l.title, ', ' ORDER BY l.line_no) FROM sale_lines l WHERE l.sale_id = s.id AND ${shownLines}) AS items,
              (SELECT count(*)::int FROM sale_lines l WHERE l.sale_id = s.id AND l.active AND l.physical_inventory_id IS NOT NULL) AS pieces
         FROM sales s
        WHERE s.status IN ('DRAFT', 'OPEN')
           OR EXISTS (SELECT 1 FROM payments p WHERE p.sale_id = s.id AND p.status = 'RECORDED')
           OR EXISTS (SELECT 1 FROM payment_approvals a WHERE a.sale_id = s.id AND a.status = 'PENDING')
           OR (s.status = 'CANCELLED' AND
               (SELECT coalesce(sum(p.amount) FILTER (WHERE p.kind = 'PAYMENT' AND p.status <> 'VOID'), 0)
                       - coalesce(sum(p.amount) FILTER (WHERE p.kind = 'REFUND' AND p.status = 'VERIFIED' AND o.kind = 'PAYMENT'), 0)
                  FROM payments p LEFT JOIN payments o ON o.id = p.refunds_payment_id WHERE p.sale_id = s.id) > 0)
           OR (SELECT coalesce(sum(p.amount) FILTER (WHERE p.kind = 'OVERPAYMENT' AND p.status <> 'VOID'), 0)
                      - coalesce(sum(p.amount) FILTER (WHERE p.kind = 'REFUND' AND p.status = 'VERIFIED' AND o.kind = 'OVERPAYMENT'), 0)
                 FROM payments p LEFT JOIN payments o ON o.id = p.refunds_payment_id WHERE p.sale_id = s.id) > 0
        ORDER BY s.id DESC LIMIT $1`, [limit + 1]);
    const sales = [];
    for (const row of found.slice(0, limit)) {
      const s = await view(pool, row.id);
      sales.push({
        ...row, status: s.status, total: s.total, payment_state: s.payment_state, money: s.money,
        tax_rate_changed: s.tax_rate_changed, next_step: nextStep(s),
      });
    }
    return { sales, more: found.length > limit };
  }
  function nextStep(s) {
    if (s.pending_approvals.length) return 'OWNER_DUPLICATE_APPROVAL';
    if (s.status === 'DRAFT') return 'HOLD_OR_CANCEL';
    if (s.status === 'OPEN') {
      if (s.tax_rate_changed) return 'OWNER_TAX_DECISION';
      if (toMinor(s.money.to_collect) > 0) return 'COLLECT_PAYMENT';
      return toMinor(s.money.unverified) > 0 ? 'VERIFY_PAYMENT' : 'COMPLETE';
    }
    return s.payments.some((p) => p.status === 'RECORDED') ? 'VERIFY_PAYMENT' : 'RETURN_MONEY';
  }

  async function history(saleId) {
    await view(pool, saleId); // 404 for an unknown sale
    const found = await rows(pool,
      `SELECT action, entity, entity_id, details - 'request_hash' AS details, created_by AS by, created_at AS at
         FROM sales_audit WHERE sale_id = $1 ORDER BY id`, [saleId]);
    return { history: found };
  }

  // Payments verified by the person who recorded them, for the owner to look over.
  async function review() {
    return {
      self_verified: await rows(pool,
        `SELECT p.id, p.sale_id, p.method, p.amount, p.reference, p.verified_by, p.verified_at
           FROM payments p JOIN sales s ON s.id = p.sale_id
          WHERE p.status = 'VERIFIED' AND p.kind <> 'REFUND' AND p.verified_by = p.created_by AND s.channel <> 'HISTORICAL'
          ORDER BY p.id DESC LIMIT 200`),
    };
  }

  return { record, outcome, verify, voidPayment, refund, setFees, unfinished, history, review, approve, reject, approvals };
}

module.exports = { createPaymentRepository };
