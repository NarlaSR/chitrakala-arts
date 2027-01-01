'use strict';
// ARCH-POS-01 (POS-10): made-to-order or custom work that came back keeps its cost on the sale it was made for. If it is
// sold again, that cost is not counted a second time: the resale (a new line, or a piece taken into stock) is recorded as
// carrying no further cost and names the line that does.
const { InvError } = require('../invoicing/validate');
const { ON_THE_SALE, SOLD_SALE } = require('./capture');
const { signed } = require('./amounts');
const { dayText } = require('./amounts');

const rowsOf = async (q, sql, params) => (await q.query(sql, params)).rows;
const refuse = (status, code, message, extra) => { throw new InvError(status, code, message, extra); };

// Lines whose goods physically came back (not a sale reversed as entered wrongly).
// A sale reversed as entered wrongly gave nothing back, whatever was returned from it before.
const RETURNED = `
  SELECT l.id AS line_id, l.sale_id, l.title, l.artwork_id, sum(x.quantity)::int AS returned, max(r.returned_on)::text AS returned_on
    FROM sale_lines l JOIN sale_return_lines_live x ON x.sale_line_id = l.id JOIN sale_returns_live r ON r.id = x.return_id
   WHERE l.line_type NOT IN ('UNIT', 'DELIVERY') AND x.quantity > 0 AND r.kind <> 'CORRECTION'
     AND NOT EXISTS (SELECT 1 FROM sale_return_lines_live cx JOIN sale_returns_live cr ON cr.id = cx.return_id
                      WHERE cx.sale_line_id = l.id AND cr.kind = 'CORRECTION')
   GROUP BY l.id`;

// What names a returned line today: the latest cost record of a sold line, or of a piece.
const CLAIMS = `
  SELECT (b.declaration->>'resale_of_line_id')::int AS source_id, l.id AS line_id, NULL::int AS unit_id, l.quantity
    FROM sale_lines l JOIN sales s ON s.id = l.sale_id
    JOIN LATERAL (SELECT batch_id FROM finance_entries WHERE sale_line_id = l.id AND kind = 'COST_ADJUSTMENT' ORDER BY id DESC LIMIT 1) a ON true
    JOIN cost_batches b ON b.id = a.batch_id
   WHERE l.line_type <> 'UNIT' AND b.declaration->>'resale_of_line_id' IS NOT NULL
     AND ${ON_THE_SALE} AND s.status <> 'CANCELLED'
     AND NOT EXISTS (SELECT 1 FROM sale_return_lines_live x JOIN sale_returns_live r ON r.id = x.return_id
                      WHERE x.sale_line_id = l.id AND r.kind = 'CORRECTION')
  UNION ALL
  SELECT (u.basis->>'resale_of_line_id')::int, NULL, u.physical_inventory_id, 1
    FROM (SELECT DISTINCT ON (physical_inventory_id) physical_inventory_id, basis FROM unit_costs ORDER BY physical_inventory_id, version DESC) u
   WHERE u.basis->>'resale_of_line_id' IS NOT NULL`;

// Returned works with something not yet sold again. The target's own claim is left out, so it can be recorded again.
async function open(q, { lineId = null, unitId = null } = {}) {
  return rowsOf(q,
    `WITH back AS (${RETURNED}), claims AS (${CLAIMS})
     SELECT b.line_id, b.sale_id, b.title, b.artwork_id, b.returned_on,
            b.returned - coalesce((SELECT sum(c.quantity) FROM claims c WHERE c.source_id = b.line_id
                                     AND ($1::int IS NULL OR c.line_id IS DISTINCT FROM $1::int)
                                     AND ($2::int IS NULL OR c.unit_id IS DISTINCT FROM $2::int)), 0)::int AS free
       FROM back b ORDER BY b.returned_on DESC, b.line_id DESC`, [lineId, unitId]).then((found) => found.filter((r) => r.free > 0));
}

const words = (text) => String(text || '').trim().toLowerCase().replace(/\s+/g, ' ');
const looksLike = (target, source) => (target.artwork_id && source.artwork_id
  ? target.artwork_id === source.artwork_id : words(target.title) === words(source.title));

const hold = (q, lineId) => q.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`pos10-returned:${lineId}`]);

// target: { lineId | unitId, artwork_id, title, quantity, sale_date (null for a piece), answered }
async function check(q, target, { resaleOf, notResaleReason }) {
  if (resaleOf) {
    await hold(q, resaleOf);
    const source = (await open(q, target)).find((r) => r.line_id === resaleOf && r.line_id !== target.lineId);
    if (!source || source.free < target.quantity) {
      refuse(409, 'RETURNED_WORK_NOT_AVAILABLE', 'That returned work is not available: it was not returned, or it is already recorded as sold again.');
    }
    if (target.sale_date && target.sale_date < source.returned_on) {
      refuse(409, 'RETURNED_WORK_NOT_AVAILABLE', `This sale is dated before that work came back on ${dayText(source.returned_on)}, so it is not the same work sold again.`);
    }
    return { sale_id: source.sale_id, title: source.title };
  }
  if (notResaleReason || target.answered) return null;
  const candidates = (await open(q, target)).filter((r) => r.line_id !== target.lineId && r.sale_id !== target.sale_id
    && looksLike(target, r) && (!target.sale_date || target.sale_date >= r.returned_on));
  if (candidates.length) {
    refuse(409, 'POSSIBLE_RETURNED_WORK', `Work like this came back on sale #${candidates[0].sale_id} and its cost stays there. If this is that work sold again, say so; if it is different work, say why.`,
      { candidates: candidates.map((r) => ({ line_id: r.line_id, sale_id: r.sale_id, title: r.title, returned_on: r.returned_on })) });
  }
  return null;
}

// Sold work that looks like returned work but was costed without saying whether it is: the return was entered afterwards.
async function suspects(q, from, to) {
  const works = await open(q);
  if (!works.length) return [];
  const lines = await rowsOf(q,
    `SELECT l.id AS line_id, l.sale_id, l.title, l.artwork_id, s.sale_date::text AS sale_date,
            CASE WHEN l.line_type = 'UNIT' THEN l.physical_inventory_id END AS unit_id,
            CASE WHEN l.line_type = 'UNIT' THEN p.basis ELSE a.declaration END AS answer,
            coalesce(l.cost_amount, 0) + coalesce((SELECT sum(amount) FROM finance_entries WHERE sale_line_id = l.id AND kind = 'COST_ADJUSTMENT'), 0) AS cost
       FROM sale_lines l JOIN sales s ON s.id = l.sale_id
       LEFT JOIN LATERAL (SELECT b.declaration FROM finance_entries e JOIN cost_batches b ON b.id = e.batch_id
                           WHERE e.sale_line_id = l.id AND e.kind = 'COST_ADJUSTMENT' ORDER BY e.id DESC LIMIT 1) a ON true
       LEFT JOIN LATERAL (SELECT source, basis FROM unit_costs WHERE physical_inventory_id = l.physical_inventory_id
                           ORDER BY version DESC LIMIT 1) p ON true
      WHERE ${SOLD_SALE} AND ${ON_THE_SALE} AND l.line_type <> 'DELIVERY' AND s.sale_date BETWEEN $1 AND $2
        AND (l.line_type <> 'UNIT' OR p.source = 'MANUAL')
        AND NOT EXISTS (SELECT 1 FROM sale_return_lines_live x JOIN sale_returns_live r ON r.id = x.return_id
                         WHERE x.sale_line_id = l.id AND (r.kind = 'CORRECTION' OR (l.line_type = 'UNIT' AND x.quantity > 0)))
      ORDER BY l.id`, [from, to]);
  const found = [];
  for (const line of lines) {
    const said = line.answer || {};
    if (signed(line.cost) <= 0 || said.resale_of_line_id || said.not_resale_reason) continue;
    const source = works.find((w) => w.sale_id !== line.sale_id && line.sale_date >= w.returned_on && looksLike(line, w));
    if (source) found.push({ line_id: line.line_id, sale_id: line.sale_id, title: line.title, unit_id: line.unit_id, source_sale_id: source.sale_id });
  }
  return found;
}

// Reversing a whole sale takes its costs out. Not while a resale relies on one of them.
async function guardCorrection(q, saleId) {
  const lines = await rowsOf(q, "SELECT id FROM sale_lines WHERE sale_id = $1 AND line_type NOT IN ('UNIT', 'DELIVERY') ORDER BY id", [saleId]);
  for (const line of lines) {
    await hold(q, line.id);
    const [{ claimed }] = await rowsOf(q, `WITH claims AS (${CLAIMS}) SELECT coalesce(sum(quantity), 0)::int AS claimed FROM claims WHERE source_id = $1`, [line.id]);
    if (claimed) {
      refuse(409, 'RETURN_RESOLD', 'Work returned from this sale is recorded as sold again. Record that sale’s own cost first, then reverse this sale.');
    }
  }
}

// A return that a resale relies on is not reversed: the work would be both with the customer and sold again.
async function guardReversal(q, returnId) {
  const lines = await rowsOf(q,
    `SELECT x.sale_line_id AS line_id, x.quantity FROM sale_return_lines x JOIN sale_lines l ON l.id = x.sale_line_id
       JOIN sale_returns r ON r.id = x.return_id
      WHERE x.return_id = $1 AND x.quantity > 0 AND r.kind <> 'CORRECTION' AND l.line_type NOT IN ('UNIT', 'DELIVERY')
      ORDER BY x.sale_line_id`, [returnId]);
  for (const line of lines) {
    await hold(q, line.line_id);
    const [left] = await rowsOf(q,
      `WITH back AS (${RETURNED}), claims AS (${CLAIMS})
       SELECT coalesce((SELECT returned FROM back WHERE line_id = $1), 0) AS returned,
              coalesce((SELECT sum(quantity) FROM claims WHERE source_id = $1), 0)::int AS claimed`, [line.line_id]);
    if (left.claimed > 0 && left.claimed > left.returned - line.quantity) {
      refuse(409, 'RETURN_RESOLD', 'Work from this return is recorded as sold again. Record that sale’s own cost first, then reverse the return.');
    }
  }
}

module.exports = { open, check, suspects, guardCorrection, guardReversal };
