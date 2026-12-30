'use strict';
// ARCH-POS-01 (POS-3, POS-4, POS-5): HTTP routes of the sales core. Owner or staff may sell, record and verify payments.
// Approving a possible duplicate, returning money, fees and fee rates, applying a new tax rate, entering a past sale and setting up tax are owner only.
// Every route answers 503 until migrate_arch_pos01_sales.sql has been applied.
const V = require('../invoicing/validate');
const input = require('./input');
const { createRepository } = require('./repository');
const { createSalesProbe } = require('./schema');
const { createTaxRepository, locationInput, rateInput } = require('./tax');
const { createPaymentRepository } = require('./payments');
const { createReturnRepository } = require('./returns');
const { createFeeRates, feeRateInput } = require('./fees');
const { createReceiptRepository, emailAddress } = require('./receipts');
const { createRequestRepository } = require('./requests');
const { createActivation } = require('./activation');
const { recordingOn } = require('../recordingSwitch');

const { InvError } = V;
const STATUSES = ['DRAFT', 'OPEN', 'COMPLETED', 'CANCELLED', 'REFUNDED'];

function registerSalesRoutes(app, { authenticateToken, authenticateAccount, pool, db, sendEmail }) {
  const repo = createRepository(pool, db);
  const tax = createTaxRepository(pool, repo);
  const returns = createReturnRepository(repo.core, repo.cart);
  const pay = createPaymentRepository(repo.core, returns, repo.cart);
  const feeRates = createFeeRates(repo.core);
  const receipts = createReceiptRepository(repo.core, { sendEmail, contact: () => db.getContact() });
  const requests = createRequestRepository(repo, db);
  const activation = createActivation(repo);
  const available = createSalesProbe(pool);

  const handle = (work) => async (req, res) => {
    try {
      if (!(await available())) return res.status(503).json({ error: 'Sales are not set up on this database yet.', code: 'SALES_NOT_AVAILABLE' });
      const actor = { username: String(req.user.username).slice(0, 100), role: req.user.role };
      return await work(req, res, { actor, body: req.body && typeof req.body === 'object' ? req.body : {} });
    } catch (error) {
      if (error instanceof InvError) return res.status(error.status).json({ error: error.message, code: error.code, ...error.extra });
      if (error.code === '23505' && error.constraint === 'uq_sale_lines_active_unit') {
        return res.status(409).json({ error: 'A piece on this sale has just been added to another sale.', code: 'UNIT_IN_ANOTHER_SALE' });
      }
      if (error.code === '23505' && error.constraint === 'uq_payments_client_request') {
        return res.status(409).json({ error: 'That request id was already used for a different payment.', code: 'IDEMPOTENCY_CONFLICT' });
      }
      if (error.code === '23505' && error.constraint === 'uq_payments_refund_reference') {
        return res.status(409).json({ error: 'That reference of money sent back is already recorded.', code: 'REFERENCE_USED' });
      }
      if (error.code === '23505' && error.constraint === 'uq_payments_reference') {
        return res.status(409).json({ error: 'That payment reference is already recorded.', code: 'REFERENCE_USED' });
      }
      if (String(error.message).startsWith('POS01:')) return res.status(409).json({ error: error.message.replace(/^POS01:\s*/, ''), code: 'RULE' });
      if (error.code === '40001' || error.code === '40P01') return res.status(409).json({ error: 'Another change happened at the same moment. Try again.', code: 'RETRY' });
      if (error.code === '22003') return res.status(400).json({ error: 'A number is too large.', code: 'INVALID_INPUT' });
      if (error.outcomeUnknown) {
        console.error(`Sales outcome unknown on ${req.method} ${req.path}:`, error.code || 'no code');
        return res.status(503).json({ error: 'The connection to the database was lost while saving, so this may or may not have been saved. Check what is recorded before trying again.', code: 'NO_ANSWER' });
      }
      console.error(`Sales error on ${req.method} ${req.path}:`, error.message);
      return res.status(500).json({ error: req.method === 'GET' ? 'The sales request failed. Nothing was changed.'
        : 'The sales request failed, so this may or may not have been saved. Check what is recorded before trying again.', code: 'SERVER_ERROR' });
    }
  };
  const saleId = (req) => V.id(req.params.id, 'sale id');
  const version = (body) => V.whole(body.version, 'version', 1, 999999999);
  // Processing fees, and where an exemption document is filed, are told to the owner only.
  const redact = (actor, sale) => {
    if (actor.role !== 'admin') {
      delete sale.exempt_document_ref;
      for (const p of sale.payments) { delete p.fee_estimated; delete p.fee_actual; }
    }
    return sale;
  };
  const send = (res, actor, sale, status = 200) => res.status(status).json(redact(actor, sale));
  const answer = (res, actor, result) => send(res, actor, result.sale, result.pending ? 202 : result.created ? 201 : 200);
  const completion = (body) => {
    const acceptHeldRate = body.accept_held_tax_rate === true;
    return { acceptHeldRate, reason: acceptHeldRate ? V.text(body.reason, 'Reason', 1000, { required: true }) : null, fulfilmentConfirmed: body.fulfilment_confirmed === true };
  };

  app.get('/api/sales', authenticateAccount, handle(async (req, res) => res.json({
    sales: await repo.list({
      status: V.oneOf(req.query.status, 'status', STATUSES, { required: false }), limit: V.whole(req.query.limit, 'limit', 1, 200) || 50,
      q: V.text(req.query.q, 'Search', 100),
    }),
  })));
  app.get('/api/sales/catalogue', authenticateAccount, handle(async (req, res) => res.json(await repo.offerings(V.text(req.query.q, 'Search', 100)))));
  app.get('/api/sales/unfinished', authenticateAccount, handle(async (req, res) => res.json(await pay.unfinished())));
  // Whether this system accepts records at all (recordingSwitch.js). It reads no table. Registered before /api/sales/:id.
  app.get('/api/sales/recording', authenticateAccount, (req, res) => res.json({ recording: recordingOn() ? 'on' : 'off' }));
  // POS-8: the owner's decision to record sales here. Registered before /api/sales/:id.
  app.get('/api/sales/activation', authenticateAccount, handle(async (req, res) => res.json(await activation.status())));
  app.post('/api/sales/activation', authenticateToken, handle(async (req, res, { actor, body }) => {
    if (body.confirm !== true) throw V.invalid('Confirm that you understand this cannot be switched off.', 'confirm');
    const note = V.text(body.note, 'Note', 1000, { required: true });
    if (note.length < 10) throw V.invalid('Enter what you checked before activating (at least 10 characters).', 'note');
    const { created, ...state } = await activation.activate({ note }, actor);
    return res.status(created ? 201 : 200).json(state);
  }));
  // Website requests (POS-8). Registered before /api/sales/:id.
  app.get('/api/sales/requests', authenticateAccount, handle(async (req, res) => res.json({ requests: await requests.list() })));
  app.get('/api/sales/requests/:id', authenticateAccount, handle(async (req, res) => res.json(await requests.preview(V.id(req.params.id, 'request id')))));
  app.post('/api/sales/requests/:id', authenticateAccount, handle(async (req, res, { actor, body }) => {
    const asked = input.requestSale(body);
    const id = V.id(req.params.id, 'request id');
    return answer(res, actor, asked.historical ? await requests.convertPast(id, asked, actor) : await requests.convert(id, asked, actor));
  }));
  app.post('/api/sales/requests/:id/close', authenticateToken, handle(async (req, res, { actor, body }) =>
    send(res, actor, await requests.closeRemainder(V.id(req.params.id, 'request id'), input.closeRequest(body), actor))));
  app.get('/api/sales/:id', authenticateAccount, handle(async (req, res, { actor }) => send(res, actor, await repo.get(saleId(req)))));
  app.post('/api/sales', authenticateAccount, handle(async (req, res, { actor, body }) => answer(res, actor, await repo.createDraft(input.newSale(body), actor))));
  app.put('/api/sales/:id', authenticateAccount, handle(async (req, res, { actor, body }) =>
    send(res, actor, await repo.updateDraft(saleId(req), V.whole(body.version, 'version', 1, 999999999, { required: true }), input.cart(body), actor))));
  app.post('/api/sales/:id/hold', authenticateAccount, handle(async (req, res, { actor, body }) =>
    send(res, actor, await repo.hold(saleId(req), { version: version(body), taxLocationId: input.locationId(body) }, actor))));
  app.post('/api/sales/:id/cancel', authenticateAccount, handle(async (req, res, { actor, body }) =>
    send(res, actor, await repo.cancel(saleId(req), V.text(body.reason, 'Reason', 1000, { required: true }), actor,
      { recoveryConfirmed: body.confirm_pieces_recovered === true, recoveryNote: V.text(body.recovery_note, 'How the pieces came back', 1000) }))));
  // The receipt is issued after the completion is saved, so it can never take the sale back. Asked twice, a completion
  // finds the sale completed and the receipt already there.
  app.post('/api/sales/:id/complete', authenticateAccount, handle(async (req, res, { actor, body }) => {
    const sale = await repo.complete(saleId(req), completion(body), actor);
    await receipts.issueOnCompletion(saleId(req), actor);
    return send(res, actor, sale);
  }));
  app.post('/api/sales/historical', authenticateToken, handle(async (req, res, { actor, body }) =>
    answer(res, actor, await repo.createHistorical(input.historicalSale(body), actor))));
  app.get('/api/admin/tax/reconciliation', authenticateToken, handle(async (req, res) => res.json({ sales: await repo.reconciliation() })));

  const paymentId = (req) => V.id(req.params.id, 'payment id');
  app.post('/api/sales/:id/payments', authenticateAccount, handle(async (req, res, { actor, body }) =>
    answer(res, actor, await pay.record(saleId(req), input.payment(body), actor))));
  app.get('/api/sales/:id/payments/outcome', authenticateAccount, handle(async (req, res, { actor }) => {
    const found = await pay.outcome(saleId(req), input.clientRequestId(req.query.client_request_id));
    return res.json({ outcome: found.outcome, recorded: found.recorded, sale: redact(actor, found.sale) });
  }));
  app.post('/api/payments/:id/verify', authenticateAccount, handle(async (req, res, { actor, body }) =>
    send(res, actor, await pay.verify(paymentId(req), V.text(body.reference, 'Reference', 100), actor))));
  app.post('/api/payments/:id/void', authenticateAccount, handle(async (req, res, { actor, body }) =>
    send(res, actor, await pay.voidPayment(paymentId(req), input.voidRequest(body), actor))));
  // Money sent back (owner). The refund receipt is made after the refund is saved, so it can never undo the refund.
  app.post('/api/payments/:id/refund', authenticateToken, handle(async (req, res, { actor, body }) => {
    const done = await pay.refund(paymentId(req), input.moneyReturned(body), actor);
    if (done.payment_id) await receipts.issueOnRefund(done.payment_id, actor);
    return answer(res, actor, done);
  }));
  app.post('/api/payments/:id/refund-receipt', authenticateToken, handle(async (req, res, { actor }) => {
    const made = await receipts.issueRefund(paymentId(req), actor);
    return res.status(made.created ? 201 : 200).json(made.receipt);
  }));

  // Returns, allowances and kept deposits (owner only). A return records what is owed; the refunds are entered one by one.
  const answered = (res, actor, result, extra = {}) => res.status(result.created ? 201 : 200).json({ ...redact(actor, result.sale), ...extra });
  app.post('/api/sales/:id/returns/preview', authenticateToken, handle(async (req, res, { body }) =>
    res.json(await returns.preview(saleId(req), input.returnRequest(body, { forPreview: true })))));
  app.post('/api/sales/:id/returns', authenticateToken, handle(async (req, res, { actor, body }) => {
    const asked = input.returnRequest(body);
    if (asked.kind === 'CORRECTION' && !asked.confirm) throw V.invalid('Confirm that this sale was entered wrongly and is being reversed as a whole.', 'confirm');
    const done = await returns.record(saleId(req), asked, actor);
    return answered(res, actor, done, { return_id: done.return_id });
  }));
  app.get('/api/sales/:id/returns/outcome', authenticateToken, handle(async (req, res, { actor }) => {
    const found = await returns.outcome(saleId(req), input.clientRequestId(req.query.client_request_id));
    return res.json({ outcome: found.outcome, what: found.what, recorded: found.recorded, sale: redact(actor, found.sale) });
  }));
  // A return or a kept deposit entered by mistake is reversed, never edited or deleted. Moves no money.
  app.post('/api/returns/:id/reverse', authenticateToken, handle(async (req, res, { actor, body }) =>
    answered(res, actor, await returns.reverseReturn(V.id(req.params.id, 'return'), input.reversal(body), actor))));
  app.post('/api/forfeitures/:id/reverse', authenticateToken, handle(async (req, res, { actor, body }) =>
    answered(res, actor, await returns.reverseForfeiture(V.id(req.params.id, 'retained deposit'), input.reversal(body), actor))));
  app.post('/api/sales/:id/forfeit', authenticateToken, handle(async (req, res, { actor, body }) =>
    answered(res, actor, await returns.forfeit(saleId(req), input.forfeiture(body), actor))));
  app.post('/api/sales/:id/deposit-terms', authenticateToken, handle(async (req, res, { actor, body }) =>
    send(res, actor, await returns.setTerms(saleId(req), input.depositTerms(body), actor))));
  app.post('/api/admin/forfeitures/:id/tax-review', authenticateToken, handle(async (req, res, { actor, body }) =>
    send(res, actor, await returns.reviewTax(V.id(req.params.id, 'retained deposit'), input.taxReview(body), actor))));
  // A reversed kept deposit whose tax had been reviewed needs the owner's review of that tax again.
  app.post('/api/admin/forfeiture-reversals/:id/tax-review', authenticateToken, handle(async (req, res, { actor, body }) =>
    send(res, actor, await returns.reviewReversalTax(V.id(req.params.id, 'reversal'), input.taxReview(body), actor))));
  app.get('/api/admin/refunds/report', authenticateToken, handle(async (req, res) => {
    const to = V.date(req.query.to, 'To', { required: true });
    const from = V.date(req.query.from, 'From', { required: true });
    if (from > to) throw V.invalid('The start of the period is after its end.', 'from');
    res.json(await returns.report({ from, to }));
  }));
  app.get('/api/admin/returns/pieces', authenticateToken, handle(async (req, res) => res.json({ pieces: await returns.pieces() })));
  app.put('/api/admin/payments/:id/fees', authenticateToken, handle(async (req, res, { actor, body }) =>
    send(res, actor, await pay.setFees(paymentId(req), input.fees(body), actor))));
  app.post('/api/sales/:id/reprice', authenticateToken, handle(async (req, res, { actor, body }) => {
    if (body.preview === true) return res.json(await repo.reprice(saleId(req), null, actor, { preview: true }));
    return send(res, actor, await repo.reprice(saleId(req), V.text(body.reason, 'Reason', 1000, { required: true }), actor));
  }));
  app.get('/api/admin/sales/:id/history', authenticateToken, handle(async (req, res) => res.json(await pay.history(saleId(req)))));
  app.get('/api/admin/payments/review', authenticateToken, handle(async (req, res) => res.json(await pay.review())));

  const approvalId = (req) => V.id(req.params.id, 'request id');
  app.get('/api/admin/payments/duplicates', authenticateToken, handle(async (req, res) => res.json(await pay.approvals())));
  app.post('/api/admin/payments/duplicates/:id/approve', authenticateToken, handle(async (req, res, { actor, body }) =>
    answer(res, actor, await pay.approve(approvalId(req), input.decision(body), actor))));
  app.post('/api/admin/payments/duplicates/:id/reject', authenticateToken, handle(async (req, res, { actor, body }) =>
    send(res, actor, await pay.reject(approvalId(req), input.decision(body), actor))));
  app.get('/api/admin/payments/fee-rates', authenticateToken, handle(async (req, res) => res.json({ rates: await feeRates.list() })));
  app.post('/api/admin/payments/fee-rates', authenticateToken, handle(async (req, res, { actor, body }) =>
    res.status(201).json(await feeRates.add(feeRateInput(body), actor))));

  // Receipts (owner or staff). Nothing in a receipt, or in these answers, carries a cost or a fee.
  const receiptId = (req) => V.id(req.params.id, 'receipt id');
  app.post('/api/sales/:id/receipts', authenticateAccount, handle(async (req, res, { actor }) => {
    const made = await receipts.issue(saleId(req), actor);
    return res.status(made.created ? 201 : 200).json(made.receipt);
  }));
  app.get('/api/sales/:id/receipts', authenticateAccount, handle(async (req, res) => res.json(await receipts.list(saleId(req)))));
  app.get('/api/receipts/:id', authenticateAccount, handle(async (req, res) => res.json(await receipts.get(receiptId(req)))));
  // A receipt that was replaced, or whose refund was voided, is not given to a customer. The owner can still open the original PDF
  // for the record (?audit=1): it is served under a file name that says so.
  app.get('/api/receipts/:id/pdf', authenticateAccount, handle(async (req, res, { actor }) => {
    const id = receiptId(req);
    const why = await receipts.notCurrent(id);
    const audit = req.query.audit === '1';
    if (why && !audit) return res.status(409).json({ error: why.message, code: 'NOT_CURRENT', ...(why.replaced_by ? { replaced_by: why.replaced_by } : {}) });
    if (why && actor.role !== 'admin') return res.status(403).json({ error: 'Only the owner opens the original of a receipt that is no longer current.', code: 'OWNER_ONLY' });
    const file = await receipts.pdf(id);
    res.set({ 'Content-Type': 'application/pdf', 'Content-Disposition': `attachment; filename="${why ? `AUDIT-COPY-NOT-FOR-CUSTOMER-${file.number}` : file.number}.pdf"`, 'Cache-Control': 'no-store' });
    return res.send(file.pdf);
  }));
  app.post('/api/receipts/:id/correct', authenticateToken, handle(async (req, res, { actor, body }) => {
    const made = await receipts.correct(receiptId(req), input.receiptCorrection(body), actor);
    return res.status(made.created ? 201 : 200).json(made.receipt);
  }));
  app.post('/api/receipts/:id/wording', authenticateAccount, handle(async (req, res, { actor, body }) =>
    res.json(await receipts.confirmWording(receiptId(req), body, actor))));
  app.post('/api/receipts/:id/email', authenticateAccount, handle(async (req, res, { actor, body }) => {
    const overrideReason = V.text(body.override_reason, 'Reason', 500) || null;
    if (overrideReason && overrideReason.length < 5) throw V.invalid('Enter the reason for sending it again.', 'override_reason');
    res.json(await receipts.email(receiptId(req),
      { requestId: input.clientRequestId(body.client_request_id), to: emailAddress(body.to), overrideReason }, actor));
  }));

  app.get('/api/tax-locations', authenticateAccount, handle(async (req, res) => res.json({ locations: await tax.offered() })));
  app.get('/api/admin/tax/locations', authenticateToken, handle(async (req, res) => res.json({ locations: await tax.list() })));
  app.post('/api/admin/tax/locations', authenticateToken, handle(async (req, res, { actor, body }) =>
    res.status(201).json(await tax.createLocation(locationInput(body), actor))));
  app.put('/api/admin/tax/locations/:id', authenticateToken, handle(async (req, res, { actor, body }) =>
    res.json(await tax.updateLocation(V.id(req.params.id, 'tax location'), locationInput(body), actor))));
  app.post('/api/admin/tax/locations/:id/rates', authenticateToken, handle(async (req, res, { actor, body }) =>
    res.status(201).json(await tax.addRate(V.id(req.params.id, 'tax location'), rateInput(body), actor))));
  app.put('/api/admin/tax/rates/:id', authenticateToken, handle(async (req, res, { actor, body }) =>
    res.json(await tax.updateRate(V.id(req.params.id, 'tax rate'), rateInput(body), actor))));
}

module.exports = { registerSalesRoutes };
