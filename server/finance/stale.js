'use strict';
// ARCH-POS-01 (POS-10): a confirmed cost is only as good as the shipment figures it was worked out from. Those figures
// (supplier cost, expenses, allocations, lines) can change afterwards, so every place that relies on a confirmed cost asks
// here whether working it out again, with the same declared rates, would still give the same figure.
const { createRepository: createInvoicing } = require('../invoicing/repository');
const { computeShipment } = require('./costing');
const { signed } = require('./amounts');

const rowsOf = async (q, sql, params) => (await q.query(sql, params)).rows;

async function readShipment(q, shipmentId) {
  const view = await createInvoicing(q).getCosting(shipmentId);
  const units = await rowsOf(q, 'SELECT id, artwork_id, artwork_size_id, status FROM physical_inventory WHERE shipment_id = $1 ORDER BY id', [shipmentId]);
  return { view, units };
}

const figuresDiffer = (now, status, amount, known) => now.cost_status !== status
  || signed(now.amount) !== signed(amount) || signed(now.known_amount) !== signed(known);

// Map of piece id to the shipment whose figures no longer give the recorded cost.
async function staleCosts(q) {
  const stale = new Map();
  const confirmed = await rowsOf(q,
    `SELECT DISTINCT ON (b.shipment_id) b.shipment_id, b.declaration, s.reference_number FROM cost_batches b
       JOIN shipments s ON s.id = b.shipment_id WHERE b.kind = 'SHIPMENT' ORDER BY b.shipment_id, b.id DESC`, []);
  for (const batch of confirmed) {
    const { view, units } = await readShipment(q, batch.shipment_id);
    const planned = new Map(computeShipment({ view, units, declaration: batch.declaration }).pieces.map((p) => [p.unit_id, p]));
    const recorded = await rowsOf(q,
      `SELECT DISTINCT ON (physical_inventory_id) physical_inventory_id AS unit_id, cost_status, amount, known_amount, source,
              basis->>'shipment_id' AS shipment_id
         FROM unit_costs
        WHERE physical_inventory_id = ANY($1)
           OR physical_inventory_id IN (SELECT physical_inventory_id FROM unit_costs WHERE basis->>'shipment_id' = $2)
        ORDER BY physical_inventory_id, version DESC`, [units.map((u) => u.id), String(batch.shipment_id)]);
    for (const now of recorded) {
      const then = planned.get(now.unit_id);
      const changed = then ? figuresDiffer(now, then.cost_status, then.amount, then.known_amount)
        : now.source === 'SHIPMENT' && now.shipment_id === String(batch.shipment_id); // no longer on a line
      if (changed) stale.set(now.unit_id, { shipment_id: batch.shipment_id, reference: batch.reference_number });
    }
  }
  return stale;
}

module.exports = { readShipment, figuresDiffer, staleCosts };
