'use strict';
// ARCH-INV-11: admin-only HTTP routes. Every route requires the existing admin authentication; nothing here is public.
const V = require('./validate');
const { InvError } = V;
const { createRepository } = require('./repository');
const { createSchemaProbe } = require('./schema');
const { requireRecording } = require('../recordingSwitch');

const MAX_DOCUMENT_BYTES = 10 * 1024 * 1024;
const TYPES = [
  { mime: 'application/pdf', ext: 'pdf', magic: [0x25, 0x50, 0x44, 0x46, 0x2D] },
  { mime: 'image/png', ext: 'png', magic: [0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A] },
  { mime: 'image/jpeg', ext: 'jpg', magic: [0xFF, 0xD8, 0xFF] },
];

// The type comes from the file's first bytes, never from the name or the type the browser claims.
function readDocumentFile(file) {
  if (!file || !file.buffer || !file.buffer.length) throw V.invalid('Choose a file to attach.', 'file');
  const type = TYPES.find((t) => t.magic.every((b, i) => file.buffer[i] === b));
  if (!type) throw V.invalid('Only PDF, PNG or JPEG files can be attached.', 'file');
  const base = String(file.originalname || 'document').replace(/\\/g, '/').split('/').pop().replace(/\.[A-Za-z0-9]{1,5}$/, '');
  const safe = base.replace(/[^A-Za-z0-9._ -]+/g, '_').trim().slice(0, 120) || 'document';
  return { filename: `${safe}.${type.ext}`, mimeType: type.mime, data: file.buffer };
}

function sendFile(res, doc) {
  res.set({
    'Content-Type': doc.mime_type,
    'Content-Disposition': `attachment; filename="${doc.filename}"`,
    'X-Content-Type-Options': 'nosniff',
    'Cache-Control': 'private, no-store',
  });
  res.send(doc.data);
}

function registerInvoicingRoutes(app, { authenticateToken, pool, multer }) {
  const repo = createRepository(pool);
  const available = createSchemaProbe(pool);
  const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: MAX_DOCUMENT_BYTES, files: 1, fields: 20 } }).single('file');
  const receive = (req, res) => new Promise((resolve, reject) => {
    upload(req, res, (error) => {
      if (!error) return resolve();
      return reject(V.invalid(error.code === 'LIMIT_FILE_SIZE' ? 'The file is larger than 10 MB.' : 'The upload could not be read.', 'file'));
    });
  });

  const route = (method, url, handler) => app[method](`/api/admin${url}`, authenticateToken, async (req, res) => {
    try {
      if (!(await available())) {
        return res.status(503).json({ error: 'Invoicing is not set up on this database yet.', code: 'INVOICING_NOT_AVAILABLE' });
      }
      const actor = String(req.user?.username || 'admin').slice(0, 100);
      return await handler(req, res, { actor, body: req.body && typeof req.body === 'object' ? req.body : {} });
    } catch (error) {
      if (error instanceof InvError) return res.status(error.status).json({ error: error.message, code: error.code, ...error.extra });
      // Database safety nets (unique indexes, immutability triggers): a conflict, never a half-written record.
      if (['23505', '23514', '23503'].includes(error.code)) {
        console.error('Invoicing conflict:', error.message);
        return res.status(409).json({ error: 'The change conflicts with the saved records. Reload and try again.', code: 'CONFLICT' });
      }
      if (error.code === '22003') return res.status(400).json({ error: 'A number is too large.', code: 'INVALID_INPUT' });
      if (error.outcomeUnknown) {
        console.error(`Invoicing outcome unknown on ${method.toUpperCase()} ${url}:`, error.code || error.message);
        return res.status(503).json({ error: 'The connection to the database was lost while saving, so it is not known whether this was saved. Reload the page and check before trying again.', code: 'UNCONFIRMED' });
      }
      console.error(`Invoicing error on ${method.toUpperCase()} ${url}:`, error);
      return res.status(500).json({ error: 'The invoicing request failed.', code: 'SERVER_ERROR' });
    }
  });
  const shipmentId = (req) => V.id(req.params.id, 'shipment id');
  const expenseId = (req) => V.id(req.params.expenseId, 'expense id');
  const invoiceId = (req) => V.id(req.params.invoiceId, 'invoice id');

  route('get', '/shipments/:id/costing', async (req, res) => res.json(await repo.getCosting(shipmentId(req))));
  route('put', '/shipments/:id/costing/settings', async (req, res, { actor, body }) => res.json(await repo.saveCostingSettings(shipmentId(req), body, actor)));
  route('put', '/shipments/:id/costing/lines/:itemId', async (req, res, { actor, body }) =>
    res.json(await repo.saveLineDetails(shipmentId(req), V.id(req.params.itemId, 'shipment line'), body, actor)));

  route('post', '/shipments/:id/expenses', async (req, res, { actor, body }) => res.status(201).json(await repo.addExpense(shipmentId(req), body, actor)));
  route('put', '/expenses/:expenseId', async (req, res, { actor, body }) => res.json(await repo.updateExpense(expenseId(req), body, actor)));
  route('post', '/expenses/:expenseId/void', async (req, res, { actor, body }) => res.json(await repo.voidExpense(expenseId(req), body, actor)));
  route('post', '/expenses/:expenseId/recoveries', async (req, res, { actor, body }) => {
    requireRecording(); // money got back is an accounts record (ARCH-POS-14)
    const out = await repo.recordRecovery(expenseId(req), body, actor);
    res.status(out.created ? 201 : 200).json(out);
  });
  route('post', '/recoveries/:recoveryId/reverse', async (req, res, { actor, body }) => {
    requireRecording();
    res.json(await repo.reverseRecovery(V.id(req.params.recoveryId, 'entry id'), body, actor));
  });
  route('post', '/expenses/:expenseId/allocation/preview', async (req, res, { body }) => res.json(await repo.previewAllocation(expenseId(req), body)));
  route('post', '/expenses/:expenseId/allocation', async (req, res, { actor, body }) => res.status(201).json(await repo.saveAllocation(expenseId(req), body, actor)));
  route('get', '/expenses/:expenseId/allocation/history', async (req, res) => res.json(await repo.allocationHistory(expenseId(req))));
  route('post', '/expenses/:expenseId/documents', async (req, res, { actor }) => {
    await receive(req, res);
    res.status(201).json(await repo.addExpenseDocument(expenseId(req), readDocumentFile(req.file), actor));
  });

  route('get', '/shipments/:id/invoices', async (req, res) => res.json(await repo.listInvoices(shipmentId(req))));
  route('post', '/shipments/:id/invoices', async (req, res, { actor, body }) => res.status(201).json(await repo.createDraft(shipmentId(req), body, actor)));
  route('post', '/shipments/:id/invoices/external', async (req, res, { actor }) => {
    await receive(req, res);
    res.status(201).json(await repo.attachExternal(shipmentId(req), req.body || {}, readDocumentFile(req.file), actor));
  });
  route('get', '/shipments/:id/invoice-audit', async (req, res) => res.json(await repo.auditTrail(shipmentId(req))));
  route('get', '/invoices/:invoiceId', async (req, res) => res.json(await repo.getInvoice(invoiceId(req))));
  route('put', '/invoices/:invoiceId', async (req, res, { actor, body }) => res.json(await repo.updateDraft(invoiceId(req), body, actor)));
  route('get', '/invoices/:invoiceId/preview.pdf', async (req, res) => sendFile(res, await repo.previewPdf(invoiceId(req))));
  route('post', '/invoices/:invoiceId/issue', async (req, res, { actor, body }) => res.json(await repo.issueInvoice(invoiceId(req), body, actor)));
  route('post', '/invoices/:invoiceId/revise', async (req, res, { actor, body }) => res.status(201).json(await repo.reviseInvoice(invoiceId(req), body, actor)));
  route('post', '/invoices/:invoiceId/void', async (req, res, { actor, body }) => res.json(await repo.voidInvoice(invoiceId(req), body, actor)));

  route('get', '/documents/:documentId/download', async (req, res) => sendFile(res, await repo.getDocument(V.id(req.params.documentId, 'document id'))));

  route('get', '/invoice-settings', async (req, res) => res.json(await repo.getSettings()));
  route('put', '/invoice-settings', async (req, res, { actor, body }) => res.json(await repo.saveSettings(body, actor)));
}

module.exports = { registerInvoicingRoutes, readDocumentFile };
