'use strict';
// ARCH-POS-01 (POS-10): costs, expenses and profitability. Every route is the owner's alone; staff and the public never see
// a cost. Every route answers 503 until migrate_arch_pos01_sales.sql has been applied.
const V = require('../invoicing/validate');
const { createSalesProbe } = require('../sales/schema');
const { createRepository: createSales } = require('../sales/repository');
const input = require('./input');
const { createCostRepository } = require('./costs');
const { createExpenseRepository } = require('./expenses');
const { createReportRepository } = require('./report');
const { createImportRepository } = require('./bankImports');
const { createMatchRepository } = require('./bankMatches');
const { createBankViews } = require('./bankViews');
const taxModule = require('./taxRecords');
const { createExports, NAMES: EXPORTS } = require('./exports');
const booksModule = require('./books');

const { maskEvery } = require('./redact');

const { InvError } = V;

function registerFinanceRoutes(app, { authenticateToken, pool, db }) {
  const sales = createSales(pool, db);
  const costs = createCostRepository(sales.core, pool);
  const expenses = createExpenseRepository(sales.core, pool);
  const reports = createReportRepository(pool);
  const statements = createImportRepository(sales.core);
  const matches = createMatchRepository(sales.core);
  const bank = createBankViews(pool);
  const taxes = taxModule.createTaxRecords(sales.core, pool);
  const books = booksModule.createBooks(taxes);
  const exporter = createExports(taxes, (q, x) => booksModule.build(q, taxes, x));
  const taxInput = taxModule.input;
  const available = createSalesProbe(pool);

  const handle = (work) => async (req, res) => {
    try {
      if (!(await available())) return res.status(503).json({ error: 'Sales are not set up on this database yet.', code: 'SALES_NOT_AVAILABLE' });
      const actor = { username: String(req.user.username).slice(0, 100), role: req.user.role };
      res.set('Cache-Control', 'no-store');
      return await work(req, res, { actor, body: req.body && typeof req.body === 'object' ? req.body : {} });
    } catch (error) {
      if (error instanceof InvError) return res.status(error.status).json({ error: error.message, code: error.code, ...error.extra });
      if (String(error.message).startsWith('POS01:')) return res.status(409).json({ error: error.message.replace(/^POS01:\s*/, ''), code: 'RULE' });
      if (error.code === '23505' && /_request$/.test(String(error.constraint))) {
        return res.status(409).json({ error: 'That request was already received. Reload to see what it recorded.', code: 'IDEMPOTENCY_CONFLICT' });
      }
      if (error.code === '40001' || error.code === '40P01') return res.status(409).json({ error: 'Another change happened at the same moment. Try again.', code: 'RETRY' });
      if (error.code === '22003') return res.status(400).json({ error: 'A number is too large.', code: 'INVALID_INPUT' });
      if (error.code === '23505' && /^uq_bank_transactions_row$/.test(String(error.constraint))) {
        return res.status(409).json({ error: 'A line of this file was recorded at the same moment. Preview the file again.', code: 'PREVIEW_CHANGED' });
      }
      if (error.outcomeUnknown) {
        console.error(`Finance outcome unknown on ${req.method} ${req.path}:`, error.code || 'no code');
        return res.status(503).json({ error: 'The connection to the database was lost while saving, so this may or may not have been saved. Check what is recorded before trying again.', code: 'NO_ANSWER' });
      }
      // A database message can quote the value it refused; no long number reaches the log.
      console.error(`Finance error on ${req.method} ${req.path}:`, maskEvery(error.message));
      return res.status(500).json({ error: req.method === 'GET' ? 'The request failed. Nothing was changed.'
        : 'The request failed, so this may or may not have been saved. Check what is recorded before trying again.', code: 'SERVER_ERROR' });
    }
  };
  const today = () => sales.businessDate(pool);
  const at = '/api/admin/finance';
  const get = (path, work) => app.get(`${at}${path}`, authenticateToken, handle(work));
  const post = (path, work) => app.post(`${at}${path}`, authenticateToken, handle(work));
  const made = (res, result) => res.status(result.created ? 201 : 200).json(result);

  get('/report', async (req, res) => res.json(await reports.report(req.query)));
  get('/report/choices', async (req, res) => res.json(await reports.choices()));

  // POS-12: sales and use tax, filings the owner made, the books of a period and the accountant's files.
  get('/tax/periods', async (req, res) => res.json(await taxes.periods(req.query.basis ? V.oneOf(req.query.basis, 'Reporting basis', taxModule.BASES) : 'ACCRUAL')));
  get('/tax/report', async (req, res) => res.json(await taxes.report(taxInput.report(req.query))));
  get('/tax/filings/:id', async (req, res) => res.json(await taxes.filing(V.id(req.params.id, 'filing id'))));
  post('/tax/filings', async (req, res, { actor, body }) => made(res, await taxes.file(taxInput.filing(body, await today()), actor)));
  post('/tax/filings/:id/withdraw', async (req, res, { actor, body }) =>
    made(res, await taxes.withdraw(V.id(req.params.id, 'filing id'), taxInput.withdrawal(body), actor)));
  post('/tax/payments', async (req, res, { actor, body }) => made(res, await taxes.pay(taxInput.payment(body, await today()), actor)));
  post('/tax/payments/:id/reverse', async (req, res, { actor, body }) =>
    made(res, await taxes.reversePayment(V.id(req.params.id, 'payment id'), taxInput.reversal(body), actor)));
  post('/tax/bank-confirmations', async (req, res, { actor, body }) => made(res, await taxes.confirmBank(taxInput.bankConfirmation(body), actor)));
  post('/tax/bank-confirmations/:id/remove', async (req, res, { actor, body }) =>
    made(res, await taxes.removeConfirmation(V.id(req.params.id, 'confirmation id'), taxInput.reversal(body), actor)));
  get('/tax/use', async (req, res) => {
    const x = taxInput.period(req.query);
    res.json({ items: await taxes.useTaxList(x), ...(await taxes.useTaxChoices()) });
  });
  post('/tax/use', async (req, res, { actor, body }) => made(res, await taxes.addUseTax(taxInput.useTax(body, await today()), actor)));
  post('/tax/use/:id/reverse', async (req, res, { actor, body }) =>
    made(res, await taxes.reverseUseTax(V.id(req.params.id, 'use tax id'), taxInput.reversal(body), actor)));
  get('/tax/adjustments', async (req, res) => res.json({ adjustments: await taxes.adjustments(taxInput.period(req.query)) }));
  post('/tax/adjustments', async (req, res, { actor, body }) => made(res, await taxes.adjust(taxInput.adjustment(body, await today()), actor)));
  post('/tax/adjustments/:id/reverse', async (req, res, { actor, body }) =>
    made(res, await taxes.reverseAdjustment(V.id(req.params.id, 'adjustment id'), taxInput.reversal(body), actor)));
  get('/books', async (req, res) => res.json(await books.books(taxInput.report(req.query))));
  const send = (res, file) => {
    res.set('Content-Type', 'text/csv; charset=utf-8');
    res.set('Content-Disposition', `attachment; filename="${file.filename}"`);
    res.set('X-Content-Type-Options', 'nosniff');
    res.set('Access-Control-Expose-Headers', 'Content-Disposition'); // the screen saves the file under the server's name
    res.send(file.body);
  };
  get('/export/:name', async (req, res) => {
    const name = V.oneOf(req.params.name, 'Export', EXPORTS);
    send(res, await exporter.live(name, taxInput.report(req.query)));
  });
  get('/tax/filings/:id/export', async (req, res) =>
    send(res, await exporter.filed(V.id(req.params.id, 'filing id'), V.oneOf(req.query.sheet || 'liabilities', 'Sheet', ['liabilities', 'sales']))));

  get('/expenses', async (req, res) => {
    const from = V.date(req.query.from, 'From', { required: true });
    const to = V.date(req.query.to, 'To', { required: true });
    res.json({ expenses: await expenses.list({ from, to }) });
  });
  post('/expenses', async (req, res, { actor, body }) => made(res, await expenses.add(input.expense(body, await today()), actor)));
  post('/expenses/:id/reverse', async (req, res, { actor, body }) =>
    made(res, await expenses.reverse(V.id(req.params.id, 'expense id'), input.reversal(body), actor)));
  post('/expenses/:id/correct', async (req, res, { actor, body }) =>
    made(res, await expenses.correct(V.id(req.params.id, 'expense id'), input.expense(body, await today()), input.reasonOf(body, 'What was wrong'), actor)));

  get('/costs/shipments', async (req, res) => res.json({ shipments: await costs.shipments() }));
  get('/costs/shipments/:id', async (req, res) => res.json(await costs.screen(V.id(req.params.id, 'shipment id'))));
  post('/costs/shipments/:id/preview', async (req, res, { body }) =>
    res.json(await costs.preview(V.id(req.params.id, 'shipment id'), input.declaration(body, await today()))));
  post('/costs/shipments/:id/confirm', async (req, res, { actor, body }) =>
    made(res, await costs.confirm(V.id(req.params.id, 'shipment id'), input.confirmation(body, await today()), actor)));
  get('/costs/missing', async (req, res) => res.json({ lines: await costs.missing() }));
  get('/costs/lines', async (req, res) => res.json({ lines: await costs.recordedLines() }));
  get('/costs/returned-work', async (req, res) => res.json({ works: await costs.returned() }));
  get('/costs/units/:id', async (req, res) => res.json(await costs.piece(V.id(req.params.id, 'piece id'))));
  post('/costs/units/:id', async (req, res, { actor, body }) =>
    made(res, await costs.setPiece(V.id(req.params.id, 'piece id'), input.costEntry(body, await today()), actor)));
  post('/costs/lines/:id', async (req, res, { actor, body }) =>
    made(res, await costs.setLine(V.id(req.params.id, 'line id'), input.costEntry(body, await today(), { allowWithdraw: true }), actor)));

  get('/stock', async (req, res) => res.json({ pieces: await costs.stock() }));
  post('/write-offs', async (req, res, { actor, body }) => made(res, await costs.writeOff(input.writeOff(body, await today()), actor)));
  post('/write-offs/:id/reverse', async (req, res, { actor, body }) =>
    made(res, await costs.reverseWriteOff(V.id(req.params.id, 'write-off id'), input.writeOffReversal(body), actor)));

  // POS-11: bank and card statements, and matching them. Owner only, like every route here.
  const reasonText = (body) => input.reasonOf(body);
  const lineId = (req) => V.id(req.params.id, 'statement line');
  get('/bank/imports', async (req, res) => res.json(await statements.list()));
  post('/bank/imports/columns', async (req, res, { body }) => res.json(await statements.columns(body)));
  post('/bank/imports/preview', async (req, res, { body }) => res.json(await statements.preview(body)));
  post('/bank/imports', async (req, res, { actor, body }) => made(res, await statements.apply(body, actor)));
  post('/bank/imports/:id/exclude', async (req, res, { actor, body }) =>
    res.json(await statements.excludeImport(V.id(req.params.id, 'import'), reasonText(body), actor, body.confirm_deduction === true)));
  post('/bank/lines/:id/exclude', async (req, res, { actor, body }) => res.json(await statements.exclude(lineId(req), reasonText(body), actor, body.confirm_deduction === true)));
  post('/bank/lines/:id/restore', async (req, res, { actor }) => res.json(await statements.restore(lineId(req), req.body, actor)));
  get('/bank/workspace', async (req, res) => res.json(await bank.workspace(req.query)));
  get('/bank/lines', async (req, res) => res.json(await bank.lines(req.query)));
  get('/bank/summary', async (req, res) => res.json(await bank.summary(req.query)));
  get('/bank/matches', async (req, res) => res.json(await matches.list(req.query)));
  post('/bank/matches/preview', async (req, res, { body }) => res.json(await matches.preview(body)));
  post('/bank/matches', async (req, res, { actor, body }) => made(res, await matches.create(body, actor)));
  post('/bank/matches/:id/reverse', async (req, res, { actor, body }) => res.json(await matches.reverse(V.id(req.params.id, 'match'), body, actor)));
}

module.exports = { registerFinanceRoutes };
