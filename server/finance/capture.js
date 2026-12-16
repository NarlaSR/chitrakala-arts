'use strict';
// ARCH-POS-01 (POS-10): how a sold line gets its cost. Every function runs inside the caller's transaction.
//
//  * At its first completion a piece line copies the piece's current cost (sale_lines, then never changed).
//  * A later or corrected cost is a dated COST_ADJUSTMENT entry holding the difference and the new status.
//  * What a line costs now = the captured amount plus its adjustments; its status is that of the latest of them.
//
// Locks: a completion has locked its pieces before this runs, and a cost confirmation locks the pieces before it looks for
// the sales that hold them, so a sale is either captured with the new cost or adjusted to it, never neither.
const { InvError } = require('../invoicing/validate');
const { signed, out } = require('./amounts');

const rows = async (q, sql, params) => (await q.query(sql, params)).rows;
const first = async (q, sql, params) => (await rows(q, sql, params))[0];

// A sale whose lines are history: completed, refunded, or completed once and held again after a mistaken payment.
const SOLD_SALE = "(s.status IN ('COMPLETED', 'REFUNDED') OR (s.status = 'OPEN' AND s.reopened_at IS NOT NULL))";
const ON_THE_SALE = '(l.active OR l.returned_at IS NOT NULL)';

const latestCost = (q, unitId) => first(q,
  'SELECT * FROM unit_costs WHERE physical_inventory_id = $1 ORDER BY version DESC LIMIT 1', [unitId]);

async function refuseWrittenOff(q, unitIds) {
  if (!unitIds.length) return;
  const found = await first(q, 'SELECT physical_inventory_id AS id FROM inventory_write_offs WHERE physical_inventory_id = ANY($1) AND reversed_at IS NULL LIMIT 1', [unitIds]);
  if (found) throw new InvError(409, 'UNIT_WRITTEN_OFF', `Piece #${found.id} is written off. The owner reverses the write-off before it is sold.`, { physical_inventory_id: found.id });
}

// Called while the sale is still OPEN, on its first completion only.
async function captureCosts(q, saleId) {
  const lines = await rows(q,
    "SELECT id, physical_inventory_id FROM sale_lines WHERE sale_id = $1 AND active AND line_type = 'UNIT' AND cost_status = 'INCOMPLETE' ORDER BY id", [saleId]);
  await refuseWrittenOff(q, lines.map((l) => l.physical_inventory_id));
  for (const line of lines) {
    const cost = await latestCost(q, line.physical_inventory_id);
    if (!cost) continue; // unknown, never zero
    await q.query('UPDATE sale_lines SET cost_status = $2, cost_amount = $3, cost_basis = $4 WHERE id = $1',
      [line.id, cost.cost_status, cost.amount, JSON.stringify({
        unit_cost_id: cost.id, version: cost.version, source: cost.source, batch_id: cost.batch_id,
        known_amount: cost.known_amount, ...cost.basis,
      })]);
  }
}

async function effectiveCost(q, lineId) {
  const line = await first(q, 'SELECT cost_status, cost_amount FROM sale_lines WHERE id = $1', [lineId]);
  const changes = await first(q,
    `SELECT coalesce(sum(amount), 0) AS total, count(*)::int AS entries, (array_agg(cost_status ORDER BY id DESC))[1] AS status
       FROM finance_entries WHERE sale_line_id = $1 AND kind = 'COST_ADJUSTMENT'`, [lineId]);
  return {
    minor: (signed(line.cost_amount) || 0) + signed(changes.total),
    status: changes.entries ? changes.status : line.cost_status,
    entries: changes.entries,
  };
}

// Brings one sold line to `minor` cents with `status` (INCOMPLETE: nothing known, so the line carries nothing).
async function adjustLine(q, { lineId, status, minor, batchId, description, actor, today, answered = false }) {
  const now = await effectiveCost(q, lineId);
  const target = status === 'INCOMPLETE' ? 0 : minor;
  if (target === now.minor && status === now.status && !answered) return null;
  const { id } = await first(q,
    `INSERT INTO finance_entries (kind, entry_date, amount, description, sale_line_id, batch_id, cost_status, created_by)
     VALUES ('COST_ADJUSTMENT', $1, $2, $3, $4, $5, $6, $7) RETURNING id`,
    [today, out(target - now.minor), description.slice(0, 500), lineId, batchId, status, actor.username]);
  return { id, line_id: lineId, before: out(now.minor), after: out(target), status_before: now.status, status };
}

// The sold lines that ever held a piece.
const soldLinesOf = (q, unitId) => rows(q,
  `SELECT l.id, l.sale_id, l.title, s.sale_date::text AS sale_date FROM sale_lines l JOIN sales s ON s.id = l.sale_id
    WHERE l.physical_inventory_id = $1 AND ${ON_THE_SALE} AND ${SOLD_SALE} ORDER BY l.id`, [unitId]);

// Writes a new version of a piece's cost and brings the sales that held it up to date. The piece is already locked.
// Returns null when nothing about the cost would change.
async function setPieceCost(q, { unitId, batchId, status, amount, known, source, basis, actor, today }) {
  const before = await latestCost(q, unitId);
  const same = before && before.cost_status === status && signed(before.amount) === signed(amount)
    && signed(before.known_amount) === signed(known) && stable(before.basis) === stable(basis);
  if (same) return null;
  const made = await first(q,
    `INSERT INTO unit_costs (batch_id, physical_inventory_id, version, cost_status, amount, known_amount, source, basis, created_by)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) RETURNING id, version`,
    [batchId, unitId, before ? before.version + 1 : 1, status, amount, known, source, JSON.stringify(basis), actor.username]);
  const adjustments = [];
  for (const line of await soldLinesOf(q, unitId)) {
    const change = await adjustLine(q, { lineId: line.id, status, minor: signed(amount), batchId, actor, today,
      description: `Cost of piece #${unitId} on sale #${line.sale_id} set by cost confirmation #${batchId}` });
    if (change) adjustments.push({ ...change, sale_id: line.sale_id, sale_date: line.sale_date });
  }
  return { unit_id: unitId, unit_cost_id: made.id, version: made.version, adjustments };
}

// Key order in stored JSON is not significant.
function stable(value) {
  if (Array.isArray(value)) return `[${value.map(stable).join(',')}]`;
  if (value && typeof value === 'object') return `{${Object.keys(value).sort().map((k) => `${JSON.stringify(k)}:${stable(value[k])}`).join(',')}}`;
  return JSON.stringify(value === undefined ? null : value);
}

module.exports = { captureCosts, effectiveCost, adjustLine, setPieceCost, latestCost, refuseWrittenOff, soldLinesOf, stable, SOLD_SALE, ON_THE_SALE };
