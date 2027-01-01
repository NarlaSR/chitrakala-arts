'use strict';
// ARCH-POS-01 (POS-10): the owner records what inventory and sold lines cost. Nothing here changes a shipment, a piece, a
// price or a sale: it adds cost versions, cost adjustments and write-offs, all permanent.
const crypto = require('node:crypto');
const { InvError } = require('../invoicing/validate');
const { fromMinor } = require('../invoicing/money');
const { createSchemaProbe } = require('../invoicing/schema');
const { lockShipment } = require('../invoicing/manifestLock');
const { computeShipment, sizeKey } = require('./costing');
const capture = require('./capture');
const returnedWork = require('./returnedWork');
const { BUSINESS_TIME_ZONE } = require('../sales/repository');
const { readShipment, figuresDiffer, staleCosts } = require('./stale');
const { signed, out } = require('./amounts');
const { countedShipment, hasShipmentMoney } = require('./cancelled');
const { dayText } = require('./amounts');

const rowsOf = async (q, sql, params) => (await q.query(sql, params)).rows;
const first = async (q, sql, params) => (await rowsOf(q, sql, params))[0];
const refuse = (status, code, message, extra) => { throw new InvError(status, code, message, extra); };
const fingerprint = (value) => crypto.createHash('sha256').update(capture.stable(value)).digest('hex');

// Line l: its piece came back, or its sale was reversed as entered wrongly.
const TAKEN_BACK = `EXISTS (SELECT 1 FROM sale_return_lines_live x JOIN sale_returns_live r ON r.id = x.return_id
  WHERE x.sale_line_id = l.id AND ((l.line_type = 'UNIT' AND x.quantity > 0) OR r.kind = 'CORRECTION'))`;

function createCostRepository(core, pool) {
  const { transaction, lockSale, businessDate } = core;
  const hasInvoicing = createSchemaProbe(pool);

  async function repeated(q, clientRequestId, hash) {
    const found = await first(q, 'SELECT id, request_hash, summary FROM cost_batches WHERE client_request_id = $1', [clientRequestId]);
    if (!found) return null;
    if (found.request_hash !== hash) refuse(409, 'IDEMPOTENCY_CONFLICT', 'That request id was already used for something different.');
    return { created: false, batch_id: found.id, ...found.summary };
  }
  // A batch row is permanent and is referred to by what follows it, so it is written complete, with its number taken first.
  const reserveBatchId = async (q) => (await first(q, "SELECT nextval(pg_get_serial_sequence('cost_batches', 'id'))::int AS id", [])).id;
  const saveBatch = (q, batch, { kind, requestId, hash, shipmentId = null, reason, declaration, summary, actor }) => q.query(
    `INSERT INTO cost_batches (id, kind, client_request_id, request_hash, shipment_id, reason, declaration, summary, created_by)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
    [batch, kind, requestId, hash, shipmentId, reason, JSON.stringify(declaration), JSON.stringify(summary), actor.username]);
  const audit = (q, action, entity, id, actor, details) => q.query(
    'INSERT INTO sales_audit (action, sale_id, entity, entity_id, details, created_by) VALUES ($1, NULL, $2, $3, $4, $5)',
    [action, entity, String(id), JSON.stringify(details), actor.username]);

  // ─── shipments ───────────────────────────────────────────────────────────
  const requireCosting = async () => {
    if (!(await hasInvoicing())) refuse(503, 'COSTING_NOT_AVAILABLE', 'Shipment costing is not set up on this database.');
  };
  async function read(q, shipmentId) {
    const data = await readShipment(q, shipmentId);
    const newest = await first(q, "SELECT id FROM cost_batches WHERE shipment_id = $1 AND kind = 'SHIPMENT' ORDER BY id DESC LIMIT 1", [shipmentId]);
    const current = await currentCosts(q, data.units.map((u) => u.id));
    return { ...data, newest: newest ? newest.id : null, current };
  }

  // What the preview was worked out from. A confirmation made on anything else is refused.
  const inputsOf = ({ view, units, newest, current }, declaration) => ({
    newest, recorded: units.map((u) => [u.id, current.has(u.id) ? current.get(u.id).version : 0]),
    currency: view.costing.purchase_currency, lines: view.lines.map((l) => [l.shipment_item_id, l.artwork_id, l.artwork_size_id, l.quantity, l.purchase_unit_cost, l.incomplete_sets, l.missing_components]),
    expenses: view.expenses.map((e) => [e.id, e.status, e.category, e.amount, e.currency, e.treatment, e.state, e.allocation ? e.allocation.lines.map((r) => [r.shipment_item_id, r.amount]) : null]),
    units: units.map((u) => [u.id, u.artwork_id, u.artwork_size_id]), declaration,
  });

  // The rates last declared for this shipment, or what ARCH-INV-11 holds (rate and payment date, but no source).
  async function lastDeclaration(shipmentId) {
    const found = await first(pool, "SELECT declaration, created_at, created_by FROM cost_batches WHERE shipment_id = $1 AND kind = 'SHIPMENT' ORDER BY id DESC LIMIT 1", [shipmentId]);
    return found || null;
  }

  async function currentCosts(q, unitIds) {
    if (!unitIds.length) return new Map();
    const found = await rowsOf(q,
      `SELECT DISTINCT ON (physical_inventory_id) physical_inventory_id, version, cost_status, amount, known_amount, source, basis
         FROM unit_costs WHERE physical_inventory_id = ANY($1) ORDER BY physical_inventory_id, version DESC`, [unitIds]);
    return new Map(found.map((c) => [c.physical_inventory_id, c]));
  }

  const pieceBasis = (shipment, piece) => ({
    shipment_id: shipment.id, shipment_reference: shipment.reference_number, shipment_item_id: piece.shipment_item_id,
    parts: piece.parts, reasons: piece.reasons,
  });

  // What confirming would record, and which sales it would adjust.
  async function preview(shipmentId, declaration) {
    await requireCosting();
    const data = await read(pool, shipmentId);
    const result = computeShipment({ view: data.view, units: data.units, declaration });
    const { current } = data;
    const affected = [];
    const pieces = [];
    for (const p of result.pieces) {
      const now = current.get(p.unit_id);
      const changes = !now || figuresDiffer(now, p.cost_status, p.amount, p.known_amount)
        || capture.stable(now.basis) !== capture.stable(pieceBasis(data.view.shipment, p)); // a corrected rate date or source
      pieces.push({ ...p, current: now ? { version: now.version, cost_status: now.cost_status, amount: now.amount, known_amount: now.known_amount, source: now.source } : null, changes });
      if (!changes) continue;
      for (const line of await capture.soldLinesOf(pool, p.unit_id)) {
        const cost = await capture.effectiveCost(pool, line.id);
        const target = p.cost_status === 'INCOMPLETE' ? 0 : signed(p.amount);
        if (target === cost.minor && p.cost_status === cost.status) continue;
        affected.push({ sale_id: line.sale_id, sale_date: line.sale_date, title: line.title, unit_id: p.unit_id,
          before: out(cost.minor), after: out(target), change: out(target - cost.minor), status_before: cost.status, status: p.cost_status });
      }
    }
    return {
      shipment: data.view.shipment, ...result, pieces, adjustments: affected,
      not_shipped: notShipped(data, result),
      hash: fingerprint(inputsOf(data, declaration)),
      warnings: data.view.summary.warnings, declaration,
    };
  }

  // A line can still be removed from a shipment that has not left, and its pieces with it, so they take no cost yet.
  const notShipped = (data, result) => {
    const waiting = new Set(data.units.filter((u) => u.status === 'PENDING_SHIPMENT').map((u) => u.id));
    return result.pieces.filter((p) => waiting.has(p.unit_id)).length;
  };

  async function screen(shipmentId) {
    const last = await lastDeclaration(shipmentId);
    const declaration = last ? last.declaration : { rates: {}, all_costs_recorded: false, estimated: false, estimate_note: null };
    return { ...(await preview(shipmentId, declaration)), confirmed: last ? { at: last.created_at, by: last.created_by } : null };
  }

  async function confirm(shipmentId, input, actor) {
    const hash = fingerprint({ shipmentId, declaration: input.declaration, reason: input.reason, expected: input.expected_hash, accept: input.accept_unknown });
    const earlier = await repeated(pool, input.client_request_id, hash);
    if (earlier) return earlier;
    await requireCosting();
    return transaction(async (c) => {
      // Same order as the shipment expense actions (the expense first, then the shipment), so the two cannot deadlock.
      await c.query('SELECT id FROM shipment_expenses WHERE shipment_id = $1 ORDER BY id FOR UPDATE', [shipmentId]);
      await lockShipment(c, shipmentId);
      const again = await repeated(c, input.client_request_id, hash);
      if (again) return again;
      // Everything the figures come from is held, then read, so nothing changes between the check and the record.
      await c.query('SELECT id FROM shipments WHERE id = $1 FOR NO KEY UPDATE', [shipmentId]); // a receipt can still be attached
      await c.query('SELECT id FROM shipment_items WHERE shipment_id = $1 ORDER BY id FOR UPDATE', [shipmentId]);
      await c.query('SELECT id FROM physical_inventory WHERE shipment_id = $1 ORDER BY id FOR UPDATE', [shipmentId]);
      const data = await read(c, shipmentId);
      if (data.view.shipment.status === 'CANCELLED') refuse(409, 'SHIPMENT_CANCELLED', 'A cancelled shipment has no inventory to cost.');
      if (fingerprint(inputsOf(data, input.declaration)) !== input.expected_hash) {
        refuse(409, 'STALE_COSTS', 'The shipment costs or pieces changed since the preview. Preview again, then confirm.');
      }
      const result = computeShipment({ view: data.view, units: data.units, declaration: input.declaration });
      if (!result.pieces.length) refuse(409, 'NO_PIECES', 'No inventory piece of this shipment matches a line, so there is nothing to record a cost on.');
      const waiting = notShipped(data, result);
      if (waiting) refuse(409, 'NOT_SHIPPED', 'Costs are recorded once the shipment is marked shipped. Until then its lines can still change.', { pieces: waiting });
      const batch = await reserveBatchId(c);
      const today = await businessDate(c);
      const changing = [];
      let lost = 0;
      for (const p of result.pieces) {
        const planned = { unitId: p.unit_id, status: p.cost_status, amount: p.amount, known: p.known_amount, basis: pieceBasis(data.view.shipment, p) };
        const now = await capture.latestCost(c, p.unit_id);
        const same = now && now.cost_status === planned.status && signed(now.amount) === signed(planned.amount)
          && signed(now.known_amount) === signed(planned.known) && capture.stable(now.basis) === capture.stable(planned.basis);
        if (same) continue;
        if (now && now.cost_status !== 'INCOMPLETE' && planned.status === 'INCOMPLETE') lost += 1;
        changing.push(planned);
      }
      if (!changing.length) refuse(409, 'NOTHING_CHANGED', 'These costs are already recorded exactly as shown.');
      // Replacing a known cost with "unknown" removes it from profit, so it is never done by accident.
      if (lost && !input.accept_unknown) {
        refuse(409, 'WOULD_LOSE_COST', `${lost} piece(s) have a cost now and would become unknown. Correct the shipment costs first, or confirm that they really are unknown.`, { pieces: lost });
      }
      const summary = {
        pieces_changed: changing.length,
        pieces_incomplete: result.pieces.filter((p) => p.cost_status === 'INCOMPLETE').length,
        known_total: result.known_total, previous_batch_id: data.newest,
      };
      await saveBatch(c, batch, { kind: 'SHIPMENT', requestId: input.client_request_id, hash, shipmentId, reason: input.reason,
        declaration: input.declaration, summary: { ...summary, components: result.components }, actor });
      let adjusted = 0;
      for (const p of changing) {
        const made = await capture.setPieceCost(c, { unitId: p.unitId, batchId: batch, status: p.status, amount: p.amount, known: p.known,
          source: 'SHIPMENT', basis: p.basis, actor, today });
        adjusted += made ? made.adjustments.length : 0;
      }
      await audit(c, 'COSTS_CONFIRMED', 'shipment', shipmentId, actor, { batch_id: batch, ...summary, adjustments: adjusted });
      return { created: true, batch_id: batch, ...summary, components: result.components };
    });
  }

  // Every shipment with pieces, and how far its costs are recorded.
  async function shipments() {
    const changed = [...(await staleCosts(pool)).values()];
    const found = await rowsOf(pool,
      `SELECT s.id, s.reference_number, s.status, count(u.id)::int AS pieces,
              count(c.physical_inventory_id) FILTER (WHERE c.cost_status = 'COMPLETE')::int AS actual,
              count(c.physical_inventory_id) FILTER (WHERE c.cost_status = 'ESTIMATED')::int AS estimated,
              count(c.physical_inventory_id) FILTER (WHERE c.cost_status = 'INCOMPLETE')::int AS incomplete,
              count(u.id) FILTER (WHERE c.physical_inventory_id IS NULL)::int AS not_recorded
         FROM shipments s
         JOIN physical_inventory u ON u.shipment_id = s.id
         LEFT JOIN LATERAL (SELECT physical_inventory_id, cost_status FROM unit_costs WHERE physical_inventory_id = u.id ORDER BY version DESC LIMIT 1) c ON true
        WHERE s.status <> 'CANCELLED'
        GROUP BY s.id ORDER BY s.id DESC`, []);
    return found.map((s) => ({ ...s, changed: changed.filter((x) => x.shipment_id === s.id).length }));
  }

  // ─── one piece ───────────────────────────────────────────────────────────
  const PIECE = `SELECT u.id, u.artwork_id, u.artwork_size_id, u.status, u.shipment_id, a.title, a.sku, z.size_label, sh.reference_number
      FROM physical_inventory u JOIN artworks a ON a.id = u.artwork_id
      LEFT JOIN artwork_sizes z ON z.id = u.artwork_size_id LEFT JOIN shipments sh ON sh.id = u.shipment_id`;

  // A piece that one shipment line clearly holds is costed with its shipment, so its cost is never entered twice.
  async function onShipmentLine(q, unit) {
    if (!unit.shipment_id || !(await hasInvoicing())) return false;
    const lines = await rowsOf(q, 'SELECT artwork_id, artwork_size_id, quantity FROM shipment_items WHERE shipment_id = $1', [unit.shipment_id]);
    const mine = lines.filter((l) => sizeKey(l.artwork_id, l.artwork_size_id) === sizeKey(unit.artwork_id, unit.artwork_size_id));
    if (mine.length !== 1) return false;
    const siblings = await rowsOf(q, 'SELECT id FROM physical_inventory WHERE shipment_id = $1 AND artwork_id = $2 AND artwork_size_id IS NOT DISTINCT FROM $3 ORDER BY id',
      [unit.shipment_id, unit.artwork_id, unit.artwork_size_id]);
    return siblings.findIndex((x) => x.id === unit.id) < mine[0].quantity;
  }

  async function piece(unitId) {
    const unit = await first(pool, `${PIECE} WHERE u.id = $1`, [unitId]);
    if (!unit) refuse(404, 'UNIT_NOT_FOUND', 'Piece not found.');
    const versions = await rowsOf(pool, 'SELECT id, version, cost_status, amount, known_amount, source, basis, created_at, created_by FROM unit_costs WHERE physical_inventory_id = $1 ORDER BY version DESC', [unitId]);
    return { ...unit, costed_with_shipment: await onShipmentLine(pool, unit), version: versions.length ? versions[0].version : 0, versions };
  }

  const typedBasis = (input) => ({ reason: input.reason, original_amount: input.original, currency: input.currency,
    ...(input.fx && input.fx.rate ? { rate: input.fx.rate, rate_date: input.fx.date, rate_source: input.fx.source } : {}),
    ...(input.resaleOf ? { resale_of_line_id: input.resaleOf } : {}),
    ...(input.notResaleReason ? { not_resale_reason: input.notResaleReason } : {}) });

  async function setPiece(unitId, input, actor) {
    const hash = fingerprint({ unitId, status: input.status, ...typedBasis(input), version: input.expected_version });
    const earlier = await repeated(pool, input.client_request_id, hash);
    if (earlier) return earlier;
    return transaction(async (c) => {
      const unit = await first(c, 'SELECT id, artwork_id, artwork_size_id, status, shipment_id FROM physical_inventory WHERE id = $1 FOR UPDATE', [unitId]);
      if (!unit) refuse(404, 'UNIT_NOT_FOUND', 'Piece not found.');
      const again = await repeated(c, input.client_request_id, hash);
      if (again) return again;
      if (unit.status === 'PENDING_SHIPMENT') refuse(409, 'NOT_SHIPPED', 'Costs are recorded once the shipment is marked shipped.');
      if (await onShipmentLine(c, unit)) refuse(409, 'USE_SHIPMENT_COSTS', 'This piece is on a shipment line. Record its cost with the shipment, so that it is not counted twice.', { shipment_id: unit.shipment_id });
      const before = await capture.latestCost(c, unitId);
      if ((before ? before.version : 0) !== input.expected_version) refuse(409, 'STALE_COSTS', 'The cost of this piece changed since you opened it. Nothing was recorded.');
      const { title } = await first(c, 'SELECT title FROM artworks WHERE id = $1', [unit.artwork_id]);
      const said = before && before.basis.not_resale_reason;
      const resale = await returnedWork.check(c, { unitId, artwork_id: unit.artwork_id, title, quantity: 1, sale_date: null, answered: Boolean(said) }, input);
      const basis = { ...(said && !input.resaleOf ? { not_resale_reason: said } : {}), ...typedBasis(input) };
      const batch = await reserveBatchId(c);
      const amount = fromMinor(input.minor);
      const summary = { unit_id: unitId, amount, cost_status: input.status, ...(resale ? { cost_counted_on_sale: resale.sale_id } : {}) };
      await saveBatch(c, batch, { kind: 'PIECE', requestId: input.client_request_id, hash, reason: input.reason, declaration: basis, summary, actor });
      const made = await capture.setPieceCost(c, { unitId, batchId: batch, status: input.status, amount, known: amount, source: 'MANUAL',
        basis, actor, today: await businessDate(c) });
      await audit(c, 'PIECE_COST_SET', 'unit', unitId, actor, { batch_id: batch, ...summary, adjustments: made ? made.adjustments.length : 0 });
      return { created: true, batch_id: batch, ...summary };
    });
  }

  // ─── a made-to-order or custom line ──────────────────────────────────────
  async function setLine(lineId, input, actor) {
    const hash = fingerprint({ lineId, status: input.status, ...typedBasis(input), version: input.expected_version });
    const earlier = await repeated(pool, input.client_request_id, hash);
    if (earlier) return earlier;
    const found = await first(pool, 'SELECT sale_id FROM sale_lines WHERE id = $1', [lineId]);
    if (!found) refuse(404, 'LINE_NOT_FOUND', 'Sale line not found.');
    return transaction(async (c) => {
      await lockSale(c, found.sale_id);
      const again = await repeated(c, input.client_request_id, hash);
      if (again) return again;
      const line = await first(c,
        `SELECT l.id, l.sale_id, l.line_type, l.title, l.artwork_id, l.quantity, s.sale_date::text AS sale_date, ${capture.SOLD_SALE} AS sold, ${capture.ON_THE_SALE} AS on_sale
           FROM sale_lines l JOIN sales s ON s.id = l.sale_id WHERE l.id = $1`, [lineId]);
      if (!line.sold || !line.on_sale) refuse(409, 'NOT_SOLD', 'A cost is recorded on a line of a completed sale.');
      if (line.line_type === 'UNIT') refuse(409, 'USE_PIECE_COSTS', 'This line is an inventory piece. Its cost is the cost of the piece.');
      if (await first(c, `SELECT 1 FROM sale_lines l WHERE l.id = $1 AND ${TAKEN_BACK}`, [lineId])) {
        refuse(409, 'NOT_SOLD', 'This line was taken back off the sale, so it carries no cost.');
      }
      if (line.line_type === 'DELIVERY') refuse(409, 'NO_COST_ON_DELIVERY', 'A delivery charge has no cost of goods. Record what the courier charged as an operating expense.');
      const now = await capture.effectiveCost(c, lineId);
      if (now.entries !== input.expected_version) refuse(409, 'STALE_COSTS', 'The cost of this line changed since you opened it. Nothing was recorded.');
      const last = await first(c, `SELECT b.declaration FROM finance_entries e JOIN cost_batches b ON b.id = e.batch_id
        WHERE e.sale_line_id = $1 AND e.kind = 'COST_ADJUSTMENT' ORDER BY e.id DESC LIMIT 1`, [lineId]);
      const said = last && last.declaration.not_resale_reason;
      let resale = null;
      let answered = false;
      if (input.status !== 'INCOMPLETE') {
        resale = await returnedWork.check(c, { lineId, sale_id: line.sale_id, artwork_id: line.artwork_id, title: line.title, quantity: line.quantity,
          sale_date: line.sale_date, answered: Boolean(said) }, input);
        answered = Boolean(input.notResaleReason && !said);
      }
      const declaration = { ...(said && !input.resaleOf ? { not_resale_reason: said } : {}), ...typedBasis(input) };
      const batch = await reserveBatchId(c);
      const summary = { line_id: lineId, sale_id: line.sale_id, cost_status: input.status, amount: input.status === 'INCOMPLETE' ? null : fromMinor(input.minor),
        ...(resale ? { cost_counted_on_sale: resale.sale_id } : {}) };
      await saveBatch(c, batch, { kind: 'LINE', requestId: input.client_request_id, hash, reason: input.reason, declaration, summary, actor });
      const change = await capture.adjustLine(c, { lineId, status: input.status, minor: input.minor, batchId: batch, actor, answered, today: await businessDate(c),
        description: `Cost of “${line.title}” on sale #${line.sale_id}: ${input.reason}` });
      if (!change) refuse(409, 'NOTHING_CHANGED', 'That is already the recorded cost of this line.');
      await audit(c, 'LINE_COST_SET', 'sale_line', lineId, actor, { batch_id: batch, ...summary, before: change.before });
      return { created: true, batch_id: batch, ...summary };
    });
  }

  // Sold lines that still carry a cost or should: a piece that came back, or a line of a sale reversed as entered wrongly,
  // does not (the same rule as the report).
  const soldLines = (which, order = 's.sale_date, l.sale_id, l.line_no') => rowsOf(pool,
      `SELECT l.id AS line_id, l.sale_id, l.line_type, l.title, l.size_label, l.quantity, l.physical_inventory_id AS unit_id, s.sale_date::text AS sale_date,
              u.shipment_id, sh.reference_number,
              coalesce(f.status, l.cost_status) AS cost_status, coalesce(f.entries, 0)::int AS version,
              coalesce(l.cost_amount, 0) + coalesce(f.total, 0) AS cost
         FROM sale_lines l JOIN sales s ON s.id = l.sale_id
         LEFT JOIN physical_inventory u ON u.id = l.physical_inventory_id LEFT JOIN shipments sh ON sh.id = u.shipment_id
         LEFT JOIN LATERAL (SELECT count(*) AS entries, sum(amount) AS total, (array_agg(cost_status ORDER BY id DESC))[1] AS status
                              FROM finance_entries WHERE sale_line_id = l.id AND kind = 'COST_ADJUSTMENT') f ON true
        WHERE ${capture.SOLD_SALE} AND ${capture.ON_THE_SALE} AND NOT ${TAKEN_BACK} AND ${which}
        ORDER BY ${order} LIMIT 500`, []);

  // Made-to-order and custom work already costed, so that an estimate or a wrong figure can be changed.
  const recordedLines = () => soldLines("l.line_type NOT IN ('UNIT', 'DELIVERY') AND coalesce(f.status, l.cost_status) <> 'INCOMPLETE'",
    "(coalesce(f.status, l.cost_status) = 'ESTIMATED') DESC, s.sale_date DESC, l.sale_id DESC, l.line_no");

  // Sold lines whose cost is not known, for the owner to complete.
  async function missing() {
    const found = await soldLines("l.line_type <> 'DELIVERY' AND coalesce(f.status, l.cost_status) = 'INCOMPLETE'");
    const out2 = [];
    for (const l of found) {
      out2.push({ ...l, costed_with_shipment: l.unit_id ? await onShipmentLine(pool, await first(pool, 'SELECT id, artwork_id, artwork_size_id, shipment_id FROM physical_inventory WHERE id = $1', [l.unit_id])) : false });
    }
    return out2;
  }

  // ─── damaged and retired stock ───────────────────────────────────────────
  async function stock() {
    const counted = (await hasShipmentMoney(pool)) ? countedShipment('u.shipment_id') : 'false';
    return rowsOf(pool,
      `SELECT u.id AS unit_id, u.status, a.title, a.sku, z.size_label, c.cost_status, c.amount, c.known_amount, coalesce(c.version, 0) AS version,
              w.id AS write_off_id, w.written_off_on::text AS written_off_on, w.reason, w.created_by, ${counted} AS counted_with_shipment
         FROM physical_inventory u JOIN artworks a ON a.id = u.artwork_id
         LEFT JOIN artwork_sizes z ON z.id = u.artwork_size_id
         LEFT JOIN LATERAL (SELECT cost_status, amount, known_amount, version FROM unit_costs WHERE physical_inventory_id = u.id ORDER BY version DESC LIMIT 1) c ON true
         LEFT JOIN inventory_write_offs w ON w.physical_inventory_id = u.id AND w.reversed_at IS NULL
        WHERE u.status IN ('DAMAGED', 'ARCHIVED') OR w.id IS NOT NULL ORDER BY u.id DESC LIMIT 500`, []);
  }

  async function writeOff(input, actor) {
    const hash = fingerprint({ unit: input.unit_id, on: input.written_off_on, reason: input.reason });
    return transaction(async (c) => {
      const unit = await first(c, 'SELECT id, status FROM physical_inventory WHERE id = $1 FOR UPDATE', [input.unit_id]);
      if (!unit) refuse(404, 'UNIT_NOT_FOUND', 'Piece not found.');
      const made = await first(c, 'SELECT id, request_hash, reversed_at FROM inventory_write_offs WHERE client_request_id = $1', [input.client_request_id]);
      if (made) {
        if (made.request_hash !== hash) refuse(409, 'IDEMPOTENCY_CONFLICT', 'That request id was already used for something different.');
        if (made.reversed_at) refuse(409, 'WRITE_OFF_REVERSED', 'That write-off has since been reversed. Write the piece off again if it is still a loss.');
        return { created: false, id: made.id };
      }
      if (await first(c, 'SELECT 1 FROM inventory_write_offs WHERE physical_inventory_id = $1 AND reversed_at IS NULL', [unit.id])) {
        refuse(409, 'ALREADY_WRITTEN_OFF', 'This piece is already written off.');
      }
      if (unit.status !== 'DAMAGED' && unit.status !== 'ARCHIVED') refuse(409, 'NOT_DAMAGED', 'Only a damaged or archived piece is written off. Mark it on the inventory screen first.');
      if (await first(c, 'SELECT 1 FROM sale_lines WHERE physical_inventory_id = $1 AND active', [unit.id])) refuse(409, 'UNIT_ON_SALE', 'This piece is on a sale.');
      if (await hasShipmentMoney(c) && await first(c, `SELECT 1 FROM physical_inventory u WHERE u.id = $1 AND ${countedShipment('u.shipment_id')}`, [unit.id])) {
        refuse(409, 'COUNTED_WITH_CANCELLED_SHIPMENT', 'This piece belongs to a cancelled shipment. What was paid for that shipment is already counted as a loss, so writing the piece off would count it twice. If a payment is missing, record it on the shipment.');
      }
      const counted = await first(c,
        `SELECT l.sale_id FROM sale_lines l JOIN sales s ON s.id = l.sale_id
          WHERE l.physical_inventory_id = $1 AND ${capture.SOLD_SALE} AND ${capture.ON_THE_SALE} AND NOT ${TAKEN_BACK} LIMIT 1`, [unit.id]);
      if (counted) {
        refuse(409, 'COST_STILL_IN_SALE', `The cost of this piece is still counted in sale #${counted.sale_id}. Writing it off as well would count it twice.`, { sale_id: counted.sale_id });
      }
      const back = await first(c,
        `SELECT max(r.returned_on)::text AS day FROM sale_return_lines_live x JOIN sale_returns_live r ON r.id = x.return_id
           JOIN sale_lines l ON l.id = x.sale_line_id WHERE l.physical_inventory_id = $1 AND x.quantity > 0 AND r.kind <> 'CORRECTION'`, [unit.id]);
      if (back.day && input.written_off_on < back.day) {
        refuse(400, 'DATE_BEFORE_RETURN', `This piece came back on ${dayText(back.day)}. It cannot be written off before that date.`, { returned_on: back.day });
      }
      const recovered = await first(c,
        `SELECT max((reversed_at AT TIME ZONE '${BUSINESS_TIME_ZONE}')::date)::text AS day FROM inventory_write_offs
          WHERE physical_inventory_id = $1 AND reversal_kind = 'RECOVERED'`, [unit.id]);
      if (recovered.day && input.written_off_on < recovered.day) {
        refuse(400, 'DATE_BEFORE_RECOVERY', `This piece was recovered on ${dayText(recovered.day)}. A new write-off cannot be dated before that.`, { recovered_on: recovered.day });
      }
      const { id } = await first(c,
        `INSERT INTO inventory_write_offs (physical_inventory_id, client_request_id, request_hash, written_off_on, reason, created_by)
         VALUES ($1, $2, $3, $4, $5, $6) RETURNING id`, [unit.id, input.client_request_id, hash, input.written_off_on, input.reason, actor.username]);
      await audit(c, 'PIECE_WRITTEN_OFF', 'unit', unit.id, actor, { write_off_id: id, reason: input.reason, written_off_on: input.written_off_on });
      return { created: true, id };
    });
  }

  async function reverseWriteOff(writeOffId, input, actor) {
    const found = await first(pool, 'SELECT physical_inventory_id AS unit_id FROM inventory_write_offs WHERE id = $1', [writeOffId]);
    if (!found) refuse(404, 'WRITE_OFF_NOT_FOUND', 'Write-off not found.');
    return transaction(async (c) => {
      await c.query('SELECT id FROM physical_inventory WHERE id = $1 FOR UPDATE', [found.unit_id]);
      const w = await first(c, 'SELECT reversed_at, reversal_kind FROM inventory_write_offs WHERE id = $1', [writeOffId]);
      if (w.reversed_at) {
        if (w.reversal_kind !== input.kind) refuse(409, 'ALREADY_REVERSED', 'This write-off was already reversed for a different reason.');
        return { created: false, id: writeOffId };
      }
      await c.query('UPDATE inventory_write_offs SET reversed_at = now(), reversed_by = $2, reversal_reason = $3, reversal_kind = $4 WHERE id = $1',
        [writeOffId, actor.username, input.reason, input.kind]);
      await audit(c, 'WRITE_OFF_REVERSED', 'unit', found.unit_id, actor, { write_off_id: writeOffId, kind: input.kind, reason: input.reason });
      return { created: true, id: writeOffId };
    });
  }

  const returned = () => returnedWork.open(pool);

  return { shipments, screen, preview, confirm, piece, setPiece, setLine, missing, recordedLines, returned, stock, writeOff, reverseWriteOff };
}

module.exports = { createCostRepository };
