'use strict';
// ARCH-POS-01 (POS-3): HTTP routes of the sales core. Owner or staff may sell; entering a past sale is owner only.
// Every route answers 503 until migrate_arch_pos01_sales.sql has been applied.
const V = require('../invoicing/validate');
const input = require('./input');
const { createRepository } = require('./repository');
const { createSalesProbe } = require('./schema');

const { InvError } = V;
const STATUSES = ['DRAFT', 'OPEN', 'COMPLETED', 'CANCELLED', 'REFUNDED'];

function registerSalesRoutes(app, { authenticateToken, authenticateAccount, pool, db }) {
  const repo = createRepository(pool, db);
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
      if (error.code === '23505' && error.constraint === 'uq_payments_reference') {
        return res.status(409).json({ error: 'That payment reference is already recorded.', code: 'REFERENCE_USED' });
      }
      if (String(error.message).startsWith('POS01:')) return res.status(409).json({ error: error.message.replace(/^POS01:\s*/, ''), code: 'RULE' });
      if (error.code === '40001' || error.code === '40P01') return res.status(409).json({ error: 'Another change happened at the same moment. Try again.', code: 'RETRY' });
      if (error.code === '22003') return res.status(400).json({ error: 'A number is too large.', code: 'INVALID_INPUT' });
      console.error(`Sales error on ${req.method} ${req.path}:`, error.message);
      return res.status(500).json({ error: 'The sales request failed. Nothing was changed.', code: 'SERVER_ERROR' });
    }
  };
  const saleId = (req) => V.id(req.params.id, 'sale id');
  const version = (body) => V.whole(body.version, 'version', 1, 999999999);
  const answer = (res, result) => res.status(result.created ? 201 : 200).json(result.sale);

  app.get('/api/sales', authenticateAccount, handle(async (req, res) => res.json({
    sales: await repo.list({ status: V.oneOf(req.query.status, 'status', STATUSES, { required: false }), limit: V.whole(req.query.limit, 'limit', 1, 200) || 50 }),
  })));
  app.get('/api/sales/:id', authenticateAccount, handle(async (req, res) => res.json(await repo.get(saleId(req)))));
  app.post('/api/sales', authenticateAccount, handle(async (req, res, { actor, body }) => answer(res, await repo.createDraft(input.newSale(body), actor))));
  app.put('/api/sales/:id', authenticateAccount, handle(async (req, res, { actor, body }) =>
    res.json(await repo.updateDraft(saleId(req), V.whole(body.version, 'version', 1, 999999999, { required: true }), input.cart(body), actor))));
  app.post('/api/sales/:id/hold', authenticateAccount, handle(async (req, res, { actor, body }) =>
    res.json(await repo.hold(saleId(req), { version: version(body), taxLocationId: input.locationId(body) }, actor))));
  app.post('/api/sales/:id/cancel', authenticateAccount, handle(async (req, res, { actor, body }) =>
    res.json(await repo.cancel(saleId(req), V.text(body.reason, 'Reason', 1000, { required: true }), actor))));
  app.post('/api/sales/:id/complete', authenticateAccount, handle(async (req, res, { actor }) => res.json(await repo.complete(saleId(req), actor))));
  app.post('/api/sales/historical', authenticateToken, handle(async (req, res, { actor, body }) =>
    answer(res, await repo.createHistorical(input.historicalSale(body), actor))));
}

module.exports = { registerSalesRoutes };
