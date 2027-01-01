'use strict';
// ARCH-INV-11: persistence for shipment costing, expenses, allocations and supplier invoices.
//
// This module only READS shipments, shipment_items, artworks and physical_inventory. It writes exclusively to the tables
// created by migrate_arch_inv11_invoicing.sql: no shipment status, inventory unit, movement, order or price can change.
const crypto = require('crypto');
const V = require('./validate');
const M = require('./invoiceModel');
const { InvError } = V;
const { toMinor, fromMinor, toRate, toUsdMinor } = require('./money');
const { allocate, perSetSplit, METHODS } = require('./allocation');
const { computeLandedCost, engineLines, componentsBasis, ALLOCATABLE } = require('./landedCost');
const { renderInvoicePdf, UnprintableTextError } = require('./pdf');
const { COUNTRY_NAMES } = require('./countries');
const { lockShipment, issuedCustomsInvoice, lockedMessage } = require('./manifestLock');
const { businessDay, cancellationOf, liveRecoveries, lateCosts } = require('./cancellation');
const { requireRecording } = require('../recordingSwitch');
const { commit } = require('../dbCommit');
const { dayText } = require('../finance/amounts');

const CATEGORIES = ['SUPPLIER_PURCHASE', 'FREIGHT', 'PACKAGING', 'INSURANCE', 'CUSTOMS_DUTY', 'BROKERAGE', 'OTHER'];
const TREATMENTS = ['SEPARATE', 'INCLUDED_IN_SUPPLIER_PRICE', 'UNCONFIRMED'];
const DOCUMENT_COLUMNS = 'id, shipment_id, invoice_id, expense_id, kind, filename, mime_type, byte_size, sha256, uploaded_by, created_at';
const SET_WARNINGS = ['SETS_NOT_VERIFIED', 'SETS_INCOMPLETE', 'SET_RECORD_INCONSISTENT', 'INVOICE_PIECES_DIFFER', 'PIECES_NOT_STATED'];
const DRAFT_VOID_WORKAROUND = {
  ck_si_customs_needs_supplier: 'set "Intended use" to Internal record',
  ck_si_supplier_authorization: "enter the supplier's authorization reference",
};

function createRepository(pool) {
  async function tx(work) {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const out = await work(client);
      await commit(client);
      return out;
    } catch (error) {
      await client.query('ROLLBACK').catch(() => {});
      throw error;
    } finally {
      client.release();
    }
  }
  const one = async (q, sql, params) => (await q.query(sql, params)).rows[0] || null;
  const many = async (q, sql, params) => (await q.query(sql, params)).rows;
  const audit = (q, { shipmentId, invoiceId = null, expenseId = null, action, actor, details = null }) =>
    q.query('INSERT INTO shipment_invoicing_audit (shipment_id, invoice_id, expense_id, action, actor, details) VALUES ($1,$2,$3,$4,$5,$6)',
      [shipmentId, invoiceId, expenseId, action, actor, details === null ? null : JSON.stringify(details)]);

  // ---- reads shared by everything ------------------------------------------------------------------------------
  async function shipmentOf(q, shipmentId) {
    const s = await one(q, `SELECT id, reference_number, status, carrier, tracking_number, expected_ship_date, shipped_date,
                                   delivered_date, source_location, destination_location FROM shipments WHERE id = $1`, [shipmentId]);
    if (!s) throw new InvError(404, 'SHIPMENT_NOT_FOUND', 'Shipment not found.');
    return s;
  }

  const manifestOf = (q, shipmentId) => many(q, `
    SELECT si.id AS shipment_item_id, si.artwork_id, si.artwork_size_id, si.quantity,
           si.created_at::timestamptz AS item_created_at, a.title, a.sku, z.size_label,
           d.components_per_set, d.packed_weight, d.weight_unit, d.purchase_unit_cost,
           COALESCE(d.incomplete_sets, 0) AS incomplete_sets, COALESCE(d.missing_components, 0) AS missing_components,
           d.condition_note, d.component_notes, d.version,
           -- B5: units damaged AFTER ARRIVAL BUT BEFORE THEY WERE FIRST MADE AVAILABLE: inventory cannot show whether they were
           -- damaged in transit or earlier or later, so the condition when shipped must be verified explicitly. Damage recorded after
           -- a unit became available (storage) says nothing about the shipment and is ignored. The marker changes with new damage.
           COALESCE(r.units, 0) AS receipt_damage_units, COALESCE(r.marker, 0) AS receipt_damage_marker,
           -- units of this artwork and size from this shipment that are damaged now, or whose latest damage has had no new inspection (information only)
           (SELECT COUNT(*)::int FROM physical_inventory p
             WHERE p.shipment_id = si.shipment_id AND p.artwork_id = si.artwork_id
               AND p.artwork_size_id IS NOT DISTINCT FROM si.artwork_size_id
               AND (p.status = 'DAMAGED' OR EXISTS (
                     SELECT 1 FROM inventory_movements m WHERE m.physical_inventory_id = p.id AND m.movement_type = 'DAMAGED'
                        AND NOT EXISTS (SELECT 1 FROM inventory_movements n
                                         WHERE n.physical_inventory_id = p.id AND n.movement_type = 'INSPECTED' AND n.id > m.id)))) AS damaged_units
      FROM shipment_items si
      JOIN artworks a ON a.id = si.artwork_id
      LEFT JOIN artwork_sizes z ON z.id = si.artwork_size_id
      LEFT JOIN shipment_line_details d ON d.shipment_item_id = si.id
      LEFT JOIN LATERAL (
        SELECT COUNT(*)::int AS units, COALESCE(MAX(x.last_damage), 0)::int AS marker
          FROM (SELECT p.id, p.status,
                       (SELECT MAX(m.id) FROM inventory_movements m
                         WHERE m.physical_inventory_id = p.id AND m.movement_type = 'DAMAGED'
                           AND NOT EXISTS (SELECT 1 FROM inventory_movements a
                                            WHERE a.physical_inventory_id = p.id AND a.id < m.id AND a.movement_type = 'ADJUSTED'
                                              AND a.notes LIKE 'Status changed from % to AVAILABLE%')) AS last_damage
                  FROM physical_inventory p
                 WHERE p.shipment_id = si.shipment_id AND p.artwork_id = si.artwork_id
                   AND p.artwork_size_id IS NOT DISTINCT FROM si.artwork_size_id) x
         WHERE x.last_damage IS NOT NULL
            OR (x.status = 'DAMAGED' AND NOT EXISTS (SELECT 1 FROM inventory_movements m2 WHERE m2.physical_inventory_id = x.id AND m2.movement_type = 'DAMAGED'))
      ) r ON true
     WHERE si.shipment_id = $1
     ORDER BY si.id`, [shipmentId]);

  const COSTING_FIELDS = ['purchase_currency', 'purchase_inr_per_usd', 'package_count', 'gross_weight', 'gross_weight_unit',
    'declared_merchandise_quantity', 'declared_quantity_source', 'quantity_exception_note',
    'components_verified_basis', 'components_verified_by', 'components_verified_at', 'version'];
  const costingOf = async (q, shipmentId) => (await one(q,
    `SELECT ${COSTING_FIELDS.join(', ')} FROM shipment_costing WHERE shipment_id = $1`, [shipmentId]))
    || { ...Object.fromEntries(COSTING_FIELDS.map((f) => [f, null])), purchase_currency: 'INR' };

  async function expensesOf(q, shipmentId) {
    const expenses = await many(q, 'SELECT * FROM shipment_expenses WHERE shipment_id = $1 ORDER BY id', [shipmentId]);
    const all = await many(q, `SELECT r.* FROM expense_allocation_runs r JOIN shipment_expenses e ON e.id = r.expense_id
                                 WHERE e.shipment_id = $1 ORDER BY r.expense_id, r.run_no`, [shipmentId]);
    const runs = all.filter((r) => r.is_current);
    const lines = runs.length
      ? await many(q, 'SELECT * FROM expense_allocation_lines WHERE run_id = ANY($1::int[]) ORDER BY shipment_item_id', [runs.map((r) => r.id)])
      : [];
    return expenses.map((e) => {
      const run = runs.find((r) => r.expense_id === e.id);
      // Withdrawals are reported exactly as recorded, so they stay visible when no current allocation remains.
      const mine = all.filter((r) => r.expense_id === e.id);
      const withdrawn = mine.filter((r) => r.withdrawn_at).pop();
      return {
        ...e,
        allocation: run ? { ...run, lines: lines.filter((l) => l.run_id === run.id) } : null,
        allocation_versions: mine.length,
        last_withdrawal: withdrawn ? {
          run_no: withdrawn.run_no, method: withdrawn.method, allocated_amount: withdrawn.allocated_amount, currency: withdrawn.currency,
          reason: withdrawn.withdrawn_reason, by: withdrawn.withdrawn_by, at: withdrawn.withdrawn_at,
        } : null,
      };
    });
  }

  const context = async (q, shipmentId) => ({
    shipment: await shipmentOf(q, shipmentId),
    manifest: await manifestOf(q, shipmentId),
    costing: await costingOf(q, shipmentId),
    expenses: await expensesOf(q, shipmentId),
  });

  // ---- costing screen ------------------------------------------------------------------------------------------
  async function getCosting(shipmentId) {
    const c = await context(pool, shipmentId);
    const summary = computeLandedCost({ lines: c.manifest, costing: c.costing, expenses: c.expenses });
    // Physical inventory is shown for information (damage, receipt). It is never changed from here.
    const units = await many(pool, `SELECT artwork_id, artwork_size_id, status, COUNT(*)::int AS n FROM physical_inventory
                                     WHERE shipment_id = $1 GROUP BY artwork_id, artwork_size_id, status`, [shipmentId]);
    const documents = await many(pool, `SELECT ${DOCUMENT_COLUMNS} FROM shipment_documents WHERE shipment_id = $1 AND expense_id IS NOT NULL ORDER BY id`, [shipmentId]);
    const cancellation = await cancellationOf(pool, shipmentId);
    const ids = c.expenses.map((e) => e.id);
    const back = cancellation ? await liveRecoveries(pool, ids) : [];
    const late = cancellation ? await lateCosts(pool, shipmentId) : new Map();
    return {
      shipment: c.shipment,
      cancellation,
      // `components_basis` is what a verification would cover now; saving it back proves the admin saw these records.
      costing: { ...c.costing, components_verified: summary.quantities.components_verified, components_basis: componentsBasis(c.manifest) },
      lines: c.manifest.map((m) => ({
        ...m,
        total_components: m.components_per_set ? m.components_per_set * m.quantity : null,
        purchase_total: m.purchase_unit_cost === null ? null : fromMinor(toMinor(m.purchase_unit_cost) * m.quantity),
        inventory_units: Object.fromEntries(units
          .filter((u) => u.artwork_id === m.artwork_id && u.artwork_size_id === m.artwork_size_id)
          .map((u) => [u.status, u.n])),
      })),
      expenses: c.expenses.map((e) => {
        const view = summary.expenses.find((x) => x.id === e.id);
        return { ...e, state: view.state, state_reasons: view.reasons, allocated: view.allocated, unallocated: view.unallocated, documents: documents.filter((d) => d.expense_id === e.id),
          recoveries: back.filter((r) => r.expense_id === e.id), recorded_late: late.get(e.id) || null };
      }),
      summary: { lines: summary.lines, totals: summary.totals, status: summary.status, statuses: summary.statuses, quantities: summary.quantities, set_condition: summary.set_condition, warnings: summary.warnings },
    };
  }

  async function saveLineDetails(shipmentId, itemId, body, actor) {
    return tx(async (q) => {
      await shipmentOf(q, shipmentId);
      await lockShipment(q, shipmentId);
      const item = await one(q, 'SELECT id, quantity FROM shipment_items WHERE id = $1 AND shipment_id = $2', [itemId, shipmentId]);
      if (!item) throw new InvError(404, 'LINE_NOT_FOUND', 'That line is not on this shipment.');
      const next = {
        components_per_set: V.whole(body.components_per_set, 'Pieces per artwork/set', 1, 1000),
        packed_weight: V.weight(body.packed_weight),
        weight_unit: V.oneOf(body.weight_unit, 'Weight unit', ['kg', 'g', 'lb'], { required: false }),
        purchase_unit_cost: V.amount(body.purchase_unit_cost, 'Purchase cost per artwork/set'),
        incomplete_sets: V.whole(body.incomplete_sets, 'Incomplete sets', 0, 100000) || 0,
        missing_components: V.whole(body.missing_components, 'Missing or damaged pieces', 0, 10000000) || 0,
        condition_note: V.text(body.condition_note, 'Condition note', 1000),
        component_notes: V.text(body.component_notes, 'Piece / packing notes', 1000),
      };
      if (!next.packed_weight) next.weight_unit = null;
      else if (!next.weight_unit) throw V.invalid('Choose the unit of the packed weight.', 'weight_unit');
      if (next.incomplete_sets > item.quantity) throw V.invalid(`This line has ${item.quantity} artwork(s)/set(s); incomplete sets cannot be more.`, 'incomplete_sets');
      if (next.missing_components > 0 && next.incomplete_sets === 0) throw V.invalid('Missing or damaged pieces make a set incomplete: record how many sets are affected.', 'incomplete_sets');
      if (next.components_per_set && next.missing_components > next.components_per_set * item.quantity) throw V.invalid('There cannot be more missing pieces than pieces on the line.', 'missing_components');
      if (next.incomplete_sets > 0 && !next.condition_note) throw V.invalid('Describe what is incomplete or damaged.', 'condition_note');

      const before = await one(q, 'SELECT * FROM shipment_line_details WHERE shipment_item_id = $1 FOR UPDATE', [itemId]);
      V.assertVersion(body.version, before ? before.version : null);
      // B6: the pieces and the condition are what an issued customs invoice states. Cost, weight and notes stay editable.
      const guarded = ['components_per_set', 'incomplete_sets', 'missing_components', 'condition_note'];
      const blank = (k) => (k === 'incomplete_sets' || k === 'missing_components' ? 0 : null);
      const unchanged = (k) => ((before ? before[k] : null) ?? blank(k)) === next[k];
      if (guarded.some((k) => !unchanged(k))) {
        const customs = await issuedCustomsInvoice(q, shipmentId);
        if (customs) throw new InvError(409, 'MANIFEST_LOCKED_BY_CUSTOMS_INVOICE', lockedMessage(customs, 'changing the pieces or the condition of a line'), { invoice_number: customs.invoice_number });
      }
      const values = [next.components_per_set, next.packed_weight, next.weight_unit, next.purchase_unit_cost, next.incomplete_sets, next.missing_components, next.condition_note, next.component_notes, actor, itemId];
      if (before) {
        await q.query(`UPDATE shipment_line_details SET components_per_set=$1, packed_weight=$2, weight_unit=$3, purchase_unit_cost=$4,
                         incomplete_sets=$5, missing_components=$6, condition_note=$7, component_notes=$8, updated_by=$9,
                         updated_at=now(), version=version+1 WHERE shipment_item_id=$10`, values);
      } else {
        await q.query(`INSERT INTO shipment_line_details (components_per_set, packed_weight, weight_unit, purchase_unit_cost,
                         incomplete_sets, missing_components, condition_note, component_notes, updated_by, shipment_item_id, shipment_id)
                       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`, [...values, shipmentId]);
      }
      const after = await one(q, 'SELECT * FROM shipment_line_details WHERE shipment_item_id = $1', [itemId]);
      await audit(q, { shipmentId, action: 'LINE_DETAILS_SAVED', actor, details: { shipment_item_id: itemId, before, after } });
      return after;
    });
  }

  async function saveCostingSettings(shipmentId, body, actor) {
    return tx(async (q) => {
      await shipmentOf(q, shipmentId);
      await lockShipment(q, shipmentId);
      const next = {
        purchase_currency: V.currency(body.purchase_currency || 'INR', 'Purchase currency'),
        purchase_inr_per_usd: V.rate(body.purchase_inr_per_usd),
        package_count: V.whole(body.package_count, 'Number of shipping packages', 1, 100000),
        gross_weight: V.weight(body.gross_weight, 'Gross shipment weight'),
        gross_weight_unit: V.oneOf(body.gross_weight_unit, 'Gross weight unit', ['kg', 'lb'], { required: false }),
        declared_merchandise_quantity: V.whole(body.declared_merchandise_quantity, 'Merchandise quantity declared in the shipment documents', 1, 10000000),
        declared_quantity_source: V.text(body.declared_quantity_source, 'Which document declares it', 255),
        quantity_exception_note: V.text(body.quantity_exception_note, 'Explanation of a quantity difference', 1000),
      };
      if (!next.gross_weight) next.gross_weight_unit = null;
      else if (!next.gross_weight_unit) throw V.invalid('Choose the unit of the gross weight.', 'gross_weight_unit');
      const before = await one(q, 'SELECT * FROM shipment_costing WHERE shipment_id = $1 FOR UPDATE', [shipmentId]);
      V.assertVersion(body.version, before ? before.version : null);
      // "Verified" records that an admin checked the piece count of every line against the packing list. It is tied to
      // exactly what was checked, so any later change to the lines makes it lapse.
      let verified = { basis: null, by: null, at: null };
      if (body.components_verified === true) {
        const manifest = await manifestOf(q, shipmentId);
        if (!manifest.length || manifest.some((m) => !m.components_per_set)) {
          throw V.invalid('Record the physical pieces of every line before confirming that they are verified.', 'components_verified');
        }
        const basis = componentsBasis(manifest);
        if (body.components_basis !== undefined && body.components_basis !== basis) {
          throw new InvError(409, 'PREVIEW_OUT_OF_DATE', 'The lines changed since you opened them. Check the piece counts and damage records again, then confirm.');
        }
        verified = before && before.components_verified_basis === basis
          ? { basis, by: before.components_verified_by, at: before.components_verified_at }
          : { basis, by: actor, at: new Date() };
      } else if (body.components_verified !== false && before) {
        verified = { basis: before.components_verified_basis, by: before.components_verified_by, at: before.components_verified_at };
      }
      const currentCurrency = before ? before.purchase_currency : 'INR';
      if (next.purchase_currency !== currentCurrency) {
        const priced = await one(q, 'SELECT COUNT(*)::int AS n FROM shipment_line_details WHERE shipment_id = $1 AND purchase_unit_cost IS NOT NULL', [shipmentId]);
        if (priced.n > 0) {
          throw new InvError(409, 'PURCHASE_CURRENCY_LOCKED', `Line purchase costs are already recorded in ${currentCurrency}. Clear them first: an amount is never re-read as another currency.`);
        }
      }
      const values = [next.purchase_currency, next.purchase_inr_per_usd, next.package_count, next.gross_weight, next.gross_weight_unit,
        next.declared_merchandise_quantity, next.declared_quantity_source, next.quantity_exception_note, verified.basis, verified.by, verified.at, actor, shipmentId];
      if (before) {
        await q.query(`UPDATE shipment_costing SET purchase_currency=$1, purchase_inr_per_usd=$2, package_count=$3, gross_weight=$4,
                         gross_weight_unit=$5, declared_merchandise_quantity=$6, declared_quantity_source=$7, quantity_exception_note=$8,
                         components_verified_basis=$9, components_verified_by=$10, components_verified_at=$11, updated_by=$12,
                         updated_at=now(), version=version+1 WHERE shipment_id=$13`, values);
      } else {
        await q.query(`INSERT INTO shipment_costing (purchase_currency, purchase_inr_per_usd, package_count, gross_weight, gross_weight_unit,
                         declared_merchandise_quantity, declared_quantity_source, quantity_exception_note, components_verified_basis,
                         components_verified_by, components_verified_at, updated_by, shipment_id)
                       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)`, values);
      }
      const after = await one(q, 'SELECT * FROM shipment_costing WHERE shipment_id = $1', [shipmentId]);
      await audit(q, { shipmentId, action: 'COSTING_SETTINGS_SAVED', actor, details: { before, after } });
      return after;
    });
  }

  // ---- expenses ------------------------------------------------------------------------------------------------
  function readExpense(body) {
    const category = V.oneOf(body.category, 'Category', CATEGORIES);
    const next = {
      category,
      description: V.text(body.description, 'Description', 500),
      amount: V.amount(body.amount, 'Amount', { required: true, positive: true }),
      currency: V.currency(body.currency),
      // A supplier payment is the control total for the line purchase costs; "included or separate" does not apply to it.
      treatment: category === 'SUPPLIER_PURCHASE' ? 'SEPARATE' : V.oneOf(body.treatment, 'Included in the supplier price or paid separately', TREATMENTS),
      inr_per_usd: V.rate(body.inr_per_usd),
      payment_date: V.date(body.payment_date, 'Payment date'),
      paid_by: V.text(body.paid_by, 'Paid by', 255),
      reference: V.text(body.reference, 'Expense invoice or payment reference', 255),
    };
    if (category === 'OTHER' && !next.description) throw V.invalid('Describe what this other expense is.', 'description');
    return next;
  }
  const expenseValues = (e) => [e.category, e.description, e.amount, e.currency, e.treatment, e.inr_per_usd, e.payment_date, e.paid_by, e.reference];

  async function assertNotDuplicate(q, shipmentId, e, exceptId, confirmed) {
    if (confirmed === true) return;
    const same = await one(q, `SELECT id FROM shipment_expenses WHERE shipment_id=$1 AND status='ACTIVE' AND category=$2 AND amount=$3
                                  AND currency=$4 AND reference IS NOT DISTINCT FROM $5 AND id <> $6 LIMIT 1`,
      [shipmentId, e.category, e.amount, e.currency, e.reference, exceptId || 0]);
    if (same) throw new InvError(409, 'DUPLICATE_EXPENSE', 'An expense with the same category, amount, currency and reference is already recorded. Confirm only if it was really paid twice.', { existing_id: same.id });
  }

  const shipmentLock = (q, shipmentId) => lockShipment(q, shipmentId);
  // Held to the end of the change, so that the shipment cannot be cancelled between the check and the entry.
  const isCancelled = async (q, shipmentId) => (await one(q, 'SELECT status FROM shipments WHERE id = $1 FOR SHARE', [shipmentId])).status === 'CANCELLED';

  // POS-9: the owner's exception for money already owed when the shipment was cancelled.
  async function lateCost(q, shipmentId, input, expense) {
    requireRecording(); // a cost added after the cancellation is an accounts record (ARCH-POS-14)
    if (!input || typeof input !== 'object') {
      throw new InvError(409, 'SHIPMENT_CANCELLED', 'This shipment is cancelled, so no new cost can be added to it. If the money was already owed when it was cancelled, record it as a late expense, with the date it was incurred, the reason and the reference.');
    }
    const { on } = await cancellationOf(q, shipmentId);
    const incurred_on = V.date(input.incurred_on, 'Date the cost was incurred', { required: true });
    if (incurred_on > on) {
      throw new InvError(409, 'INCURRED_AFTER_CANCELLATION', `This shipment was cancelled on ${dayText(on)}. Only a cost incurred on or before that day can be added.`, { cancelled_on: on });
    }
    const reason = V.text(input.reason, 'Why it is recorded after the cancellation', 1000, { required: true });
    if (!expense.reference) throw V.invalid('A receipt or reference number is required for a cost recorded after the cancellation.', 'reference');
    return { incurred_on, reason, reference: expense.reference, cancelled_on: on };
  }

  const hasSupplierPayment = async (q, shipmentId) => Boolean(await one(q,
    "SELECT 1 FROM shipment_expenses WHERE shipment_id = $1 AND status = 'ACTIVE' AND category = 'SUPPLIER_PURCHASE' LIMIT 1", [shipmentId]));

  // Which costs the cancelled-shipment loss counts: one inside the supplier's price is not counted while the payment to the
  // supplier is recorded.
  async function countedCosts(q, shipmentId) {
    const paid = await hasSupplierPayment(q, shipmentId);
    const found = await many(q, "SELECT id, amount, currency, treatment FROM shipment_expenses WHERE shipment_id = $1 AND status = 'ACTIVE'", [shipmentId]);
    return found.filter((e) => !(paid && e.treatment === 'INCLUDED_IN_SUPPLIER_PRICE'));
  }
  // A recovery stays against a cost that is counted, or more could be taken off than was lost.
  async function assertRecoveriesCounted(q, shipmentId) {
    const counted = new Set((await countedCosts(q, shipmentId)).map((e) => e.id));
    const inside = (await many(q, "SELECT id FROM shipment_expenses WHERE shipment_id = $1 AND status = 'ACTIVE'", [shipmentId]))
      .map((e) => e.id).filter((id) => !counted.has(id));
    if ((await liveRecoveries(q, inside)).length) {
      throw new InvError(409, 'RECOVERY_INSIDE_SUPPLIER', 'A recovery is recorded against a cost that would now be inside the payment to the supplier. Use “Reverse recovery” first, then record it against the payment to the supplier.');
    }
  }

  async function addExpense(shipmentId, body, actor) {
    return tx(async (q) => {
      await shipmentOf(q, shipmentId);
      await shipmentLock(q, shipmentId);
      const cancelled = await isCancelled(q, shipmentId);
      const next = readExpense(body);
      const late = cancelled ? await lateCost(q, shipmentId, body.after_cancellation, next) : null;
      await assertNotDuplicate(q, shipmentId, next, null, body.confirm_duplicate);
      const row = await one(q, `INSERT INTO shipment_expenses (category, description, amount, currency, treatment, inr_per_usd, payment_date,
                                  paid_by, reference, shipment_id, created_by, updated_by)
                                VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$11) RETURNING *`, [...expenseValues(next), shipmentId, actor]);
      if (cancelled) await assertRecoveriesCounted(q, shipmentId);
      await audit(q, late
        ? { shipmentId, expenseId: row.id, action: 'EXPENSE_ADDED_AFTER_CANCELLATION', actor, details: { ...late, after: row } }
        : { shipmentId, expenseId: row.id, action: 'EXPENSE_ADDED', actor, details: { after: row } });
      return row;
    });
  }

  async function lockExpense(q, expenseId) {
    const e = await one(q, 'SELECT * FROM shipment_expenses WHERE id = $1 FOR UPDATE', [expenseId]);
    if (!e) throw new InvError(404, 'EXPENSE_NOT_FOUND', 'Expense not found.');
    return e;
  }
  const assertActive = (e) => { if (e.status !== 'ACTIVE') throw new InvError(409, 'EXPENSE_VOID', 'This expense was voided and cannot be changed.'); };

  async function updateExpense(expenseId, body, actor) {
    return tx(async (q) => {
      const before = await lockExpense(q, expenseId);
      assertActive(before);
      V.assertVersion(body.version, before.version);
      await shipmentLock(q, before.shipment_id);
      const cancelled = await isCancelled(q, before.shipment_id);
      const next = readExpense(body);
      const countedBefore = cancelled ? await countedCosts(q, before.shipment_id) : [];
      // A cost recorded late keeps the receipt it was let in with.
      if (cancelled && !next.reference && (await lateCosts(q, before.shipment_id)).has(expenseId)) {
        throw V.invalid('A receipt or reference number is required for a cost recorded after the cancellation.', 'reference');
      }
      const back = await liveRecoveries(q, [expenseId]);
      if (back.length && (next.currency !== before.currency || back.reduce((a, r) => a + toMinor(r.in_expense_currency), 0) > toMinor(next.amount))) {
        throw new InvError(409, 'RECOVERY_EXCEEDS_COST', 'A recovery is recorded against this cost, and it would be more than the corrected amount, or in another currency. Use “Reverse recovery” first.');
      }
      await assertNotDuplicate(q, before.shipment_id, next, expenseId, body.confirm_duplicate);
      // What the allocation was calculated from. Changing it silently would leave artworks carrying amounts in the wrong
      // currency or of the wrong size, so the current allocation is withdrawn, with a reason, and must be made again.
      const material = [
        toMinor(before.amount) !== toMinor(next.amount) && 'amount',
        before.currency !== next.currency && 'currency',
        before.category !== next.category && 'type',
        before.treatment !== next.treatment && 'included or separate',
      ].filter(Boolean);
      const run = await one(q, 'SELECT id, run_no FROM expense_allocation_runs WHERE expense_id = $1 AND is_current FOR UPDATE', [expenseId]);
      let withdrawn = null;
      if (run && material.length) {
        const reason = V.text(body.allocation_correction_reason, 'Reason for correcting an allocated expense', 1000);
        if (!reason) {
          throw new InvError(409, 'ALLOCATED_EXPENSE', `This expense is allocated to the artworks. Changing its ${material.join(', ')} withdraws that allocation: give a reason, then allocate the corrected expense again.`, { changed: material, run_no: run.run_no });
        }
        await q.query('UPDATE expense_allocation_runs SET is_current = false, withdrawn_reason = $1, withdrawn_by = $2, withdrawn_at = now() WHERE id = $3', [reason, actor, run.id]);
        withdrawn = { run_no: run.run_no, reason, changed: material };
      }
      const after = await one(q, `UPDATE shipment_expenses SET category=$1, description=$2, amount=$3, currency=$4, treatment=$5, inr_per_usd=$6,
                                    payment_date=$7, paid_by=$8, reference=$9, updated_by=$10, updated_at=now(), version=version+1
                                  WHERE id=$11 RETURNING *`, [...expenseValues(next), actor, expenseId]);
      // On a cancelled shipment a mistake is still put right, but a change that puts more money into the loss (a higher
      // amount, another currency, or a cost that starts to be counted) is a late cost like any other.
      let late = null;
      if (cancelled) {
        const counted = new Map(countedBefore.map((e) => [e.id, e]));
        const more = toMinor(next.amount) > toMinor(before.amount) || next.currency !== before.currency
          || (await countedCosts(q, before.shipment_id)).some((e) => !counted.has(e.id));
        if (more) late = await lateCost(q, before.shipment_id, body.after_cancellation, next);
        await assertRecoveriesCounted(q, before.shipment_id);
      }
      await audit(q, { shipmentId: before.shipment_id, expenseId, action: 'EXPENSE_CHANGED', actor,
        details: { before, after, allocation_withdrawn: withdrawn, after_cancellation: late } });
      return after;
    });
  }

  async function voidExpense(expenseId, body, actor) {
    return tx(async (q) => {
      const before = await lockExpense(q, expenseId);
      assertActive(before);
      V.assertVersion(body.version, before.version);
      const reason = V.text(body.reason, 'Reason', 1000, { required: true });
      if ((await liveRecoveries(q, [expenseId])).length) {
        throw new InvError(409, 'RECOVERY_RECORDED', 'A recovery is recorded against this cost. Use “Reverse recovery” first.');
      }
      const after = await one(q, `UPDATE shipment_expenses SET status='VOID', void_reason=$1, voided_by=$2, voided_at=now(),
                                    updated_by=$2, updated_at=now(), version=version+1 WHERE id=$3 RETURNING *`, [reason, actor, expenseId]);
      await audit(q, { shipmentId: before.shipment_id, expenseId, action: 'EXPENSE_VOIDED', actor, details: { reason, before } });
      return after;
    });
  }

  // ---- recoveries on a cancelled shipment -----------------------------------------------------------------------
  // POS-9: a refund or a claim paid. The cost stays as it was paid; a recovery is its own entry.
  async function recordRecovery(expenseId, body, actor) {
    return tx(async (q) => {
      const expense = await lockExpense(q, expenseId);
      const request_id = V.text(body.client_request_id, 'Request id', 64, { required: true });
      const sent = {
        amount: V.amount(body.amount, 'Amount recovered', { required: true, positive: true }),
        currency: V.currency(body.currency),
        inr_per_usd: V.rate(body.inr_per_usd),
        received_on: V.date(body.received_on, 'Date received', { required: true }),
        reference: V.text(body.reference, 'Recovery reference', 255, { required: true }),
        note: V.text(body.note, 'Note', 500),
      };
      const hash = crypto.createHash('sha256').update(JSON.stringify(sent)).digest('hex');
      const made = await one(q, "SELECT id, details FROM shipment_invoicing_audit WHERE expense_id = $1 AND action = 'RECOVERY_RECORDED' AND details->>'request_id' = $2",
        [expenseId, request_id]);
      if (made) {
        if (made.details.hash !== hash) throw new InvError(409, 'IDEMPOTENCY_CONFLICT', 'That request id was already used for something different.');
        return { created: false, id: made.id };
      }
      assertActive(expense);
      await shipmentLock(q, expense.shipment_id);
      if (!(await isCancelled(q, expense.shipment_id))) {
        throw new InvError(409, 'SHIPMENT_NOT_CANCELLED', 'A recovery is recorded here only for a cancelled shipment.');
      }
      if (expense.treatment === 'INCLUDED_IN_SUPPLIER_PRICE' && await hasSupplierPayment(q, expense.shipment_id)) {
        throw new InvError(409, 'INSIDE_SUPPLIER_PAYMENT', 'This amount is inside the payment to the supplier. Record the recovery against that payment.');
      }
      if (sent.received_on > businessDay()) throw V.invalid('The date received cannot be in the future.', 'received_on');
      // The amount in the currency of the cost, so that no more comes back than was paid.
      let equivalent = toMinor(sent.amount);
      if (sent.currency !== expense.currency) {
        if (!sent.inr_per_usd) throw V.invalid('The recovery is in another currency than the cost was paid in: give the exchange rate.', 'inr_per_usd');
        equivalent = sent.currency === 'INR' ? toUsdMinor(equivalent, 'INR', sent.inr_per_usd)
          : Number((BigInt(equivalent) * toRate(sent.inr_per_usd) + 500000n) / 1000000n);
      }
      const entered = await liveRecoveries(q, [expenseId]);
      // One refund or claim is recorded once, as one refund reference is on a sale.
      const plain = (text) => String(text).trim().replace(/\s+/g, ' ').toLowerCase();
      if (entered.some((r) => plain(r.reference) === plain(sent.reference) && r.currency === sent.currency && toMinor(r.amount) === toMinor(sent.amount))) {
        throw new InvError(409, 'RECOVERY_ALREADY_RECORDED', 'A recovery of this amount with that reference is already recorded. If a second payment of the same amount really came in, give it its own reference.');
      }
      const already = entered.reduce((a, r) => a + toMinor(r.in_expense_currency), 0);
      if (already + equivalent > toMinor(expense.amount)) {
        throw new InvError(409, 'RECOVERY_EXCEEDS_COST', `That is more than was paid: the unrecovered amount of this cost is ${expense.currency} ${fromMinor(toMinor(expense.amount) - already)}. Record only up to that, and ask your accountant about anything more.`);
      }
      const { id } = await one(q, `INSERT INTO shipment_invoicing_audit (shipment_id, expense_id, action, actor, details)
                                     VALUES ($1, $2, 'RECOVERY_RECORDED', $3, $4) RETURNING id`,
        [expense.shipment_id, expenseId, actor, JSON.stringify({ ...sent, in_expense_currency: fromMinor(equivalent), request_id, hash })]);
      return { created: true, id };
    });
  }

  async function reverseRecovery(recoveryId, body, actor) {
    return tx(async (q) => {
      const found = await one(q, "SELECT expense_id, shipment_id FROM shipment_invoicing_audit WHERE id = $1 AND action = 'RECOVERY_RECORDED'", [recoveryId]);
      if (!found) throw new InvError(404, 'RECOVERY_NOT_FOUND', 'That recovery was not found.');
      await lockExpense(q, found.expense_id);
      const reason = V.text(body.reason, 'Reason', 1000, { required: true });
      if (await one(q, "SELECT 1 FROM shipment_invoicing_audit WHERE action = 'RECOVERY_REVERSED' AND (details->>'recovery_id')::int = $1", [recoveryId])) {
        return { created: false, id: recoveryId };
      }
      await audit(q, { shipmentId: found.shipment_id, expenseId: found.expense_id, action: 'RECOVERY_REVERSED', actor, details: { recovery_id: recoveryId, reason } });
      return { created: true, id: recoveryId };
    });
  }

  // ---- allocation ----------------------------------------------------------------------------------------------
  function readAmounts(input, label) {
    if (input === undefined || input === null) return {};
    if (typeof input !== 'object' || Array.isArray(input)) throw V.invalid(`${label} must list an amount per line.`, label);
    const out = {};
    for (const [k, v] of Object.entries(input)) {
      if (V.blank(v)) continue;
      out[String(V.id(k, 'shipment line'))] = toMinor(V.amount(v, label, { required: true }));
    }
    return out;
  }

  async function computeAllocation(q, expense, body) {
    if (!ALLOCATABLE(expense)) {
      throw new InvError(409, 'NOT_ALLOCATABLE', 'Only an active expense that was paid separately from the supplier price is allocated to artworks.');
    }
    const method = V.oneOf(body.method, 'Allocation method', METHODS);
    const manifest = await manifestOf(q, expense.shipment_id);
    const itemIds = Array.isArray(body.item_ids) ? body.item_ids.map((x) => V.id(x, 'shipment line')) : null;
    const result = allocate({
      amountMinor: toMinor(expense.amount), method, lines: engineLines(manifest), itemIds,
      overrides: readAmounts(body.overrides, 'Fixed amount'), manual: readAmounts(body.manual, 'Allocated amount'),
    });
    const byId = new Map(manifest.map((m) => [m.shipment_item_id, m]));
    return {
      method,
      ok: result.ok,
      errors: result.errors,
      currency: expense.currency,
      expense_amount: expense.amount,
      allocated_amount: fromMinor(result.allocatedMinor),
      unallocated_amount: fromMinor(result.unallocatedMinor),
      lines: result.lines.map((r) => {
        const m = byId.get(r.itemId);
        return {
          shipment_item_id: r.itemId, artwork_id: m.artwork_id, sku: m.sku, title: m.title, size_label: m.size_label,
          quantity: m.quantity, components_per_set: m.components_per_set, basis: r.basis, amount: fromMinor(r.amountMinor),
          is_override: r.isOverride,
          per_set: perSetSplit(r.amountMinor, m.quantity).map((p) => ({ amount: fromMinor(p.amountMinor), sets: p.sets })),
        };
      }),
    };
  }

  async function previewAllocation(expenseId, body) {
    const expense = await one(pool, 'SELECT * FROM shipment_expenses WHERE id = $1', [expenseId]);
    if (!expense) throw new InvError(404, 'EXPENSE_NOT_FOUND', 'Expense not found.');
    return computeAllocation(pool, expense, body);
  }

  // Saving is explicit: it records exactly what was previewed and keeps the earlier run as history.
  async function saveAllocation(expenseId, body, actor) {
    return tx(async (q) => {
      const expense = await lockExpense(q, expenseId);
      V.assertVersion(body.expense_version, expense.version);
      const current = await one(q, 'SELECT id, run_no FROM expense_allocation_runs WHERE expense_id = $1 AND is_current', [expenseId]);
      V.assertVersion(body.expected_run_no, current ? current.run_no : null);
      const result = await computeAllocation(q, expense, body);
      if (!result.ok) throw new InvError(400, result.errors[0].code, result.errors[0].message, { item_ids: result.errors[0].itemIds });
      if (!body.expected || typeof body.expected !== 'object' || Array.isArray(body.expected)) {
        throw V.invalid('Preview the allocation first: the previewed amounts are required to save it.', 'expected');
      }
      {
        const differs = result.lines.some((l) => toMinor(body.expected[String(l.shipment_item_id)]) !== toMinor(l.amount))
          || Object.keys(body.expected).length !== result.lines.length;
        if (differs) throw new InvError(409, 'PREVIEW_OUT_OF_DATE', 'The shipment details changed since the preview. Preview the allocation again.');
      }
      const reason = V.text(body.reason, 'Reason for changing the allocation', 1000, { required: !!current });
      const last = await one(q, 'SELECT COALESCE(MAX(run_no), 0) AS n FROM expense_allocation_runs WHERE expense_id = $1', [expenseId]);
      await q.query('UPDATE expense_allocation_runs SET is_current = false WHERE expense_id = $1 AND is_current', [expenseId]);
      const run = await one(q, `INSERT INTO expense_allocation_runs (expense_id, run_no, method, expense_amount, currency, allocated_amount, reason, created_by)
                                VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING *`,
        [expenseId, last.n + 1, result.method, expense.amount, expense.currency, result.allocated_amount, reason, actor]);
      for (const l of result.lines) {
        await q.query(`INSERT INTO expense_allocation_lines (run_id, shipment_item_id, artwork_id, sku, title, size_label, quantity,
                         components_per_set, basis, amount, is_override) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
          [run.id, l.shipment_item_id, l.artwork_id, l.sku, l.title, l.size_label, l.quantity, l.components_per_set, l.basis, l.amount, l.is_override]);
      }
      await audit(q, {
        shipmentId: expense.shipment_id, expenseId, action: 'ALLOCATION_SAVED', actor,
        details: { run_no: run.run_no, method: run.method, reason, allocated: result.allocated_amount, lines: result.lines.map((l) => ({ shipment_item_id: l.shipment_item_id, basis: l.basis, amount: l.amount, is_override: l.is_override })) },
      });
      return { ...result, run_no: run.run_no };
    });
  }

  async function allocationHistory(expenseId) {
    const runs = await many(pool, 'SELECT * FROM expense_allocation_runs WHERE expense_id = $1 ORDER BY run_no DESC', [expenseId]);
    const lines = runs.length ? await many(pool, 'SELECT * FROM expense_allocation_lines WHERE run_id = ANY($1::int[]) ORDER BY shipment_item_id', [runs.map((r) => r.id)]) : [];
    return runs.map((r) => ({ ...r, lines: lines.filter((l) => l.run_id === r.id) }));
  }

  // ---- documents -----------------------------------------------------------------------------------------------
  const insertDocument = (q, d) => one(q, `INSERT INTO shipment_documents (shipment_id, invoice_id, expense_id, kind, filename, mime_type, byte_size, sha256, data, uploaded_by)
                                          VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING ${DOCUMENT_COLUMNS}`,
    [d.shipmentId, d.invoiceId || null, d.expenseId || null, d.kind, d.filename, d.mimeType, d.data.length, crypto.createHash('sha256').update(d.data).digest('hex'), d.data, d.actor]);

  async function addExpenseDocument(expenseId, file, actor) {
    return tx(async (q) => {
      const expense = await lockExpense(q, expenseId);
      assertActive(expense);
      const doc = await insertDocument(q, { shipmentId: expense.shipment_id, expenseId, kind: 'EXPENSE_RECEIPT', ...file, actor });
      await audit(q, { shipmentId: expense.shipment_id, expenseId, action: 'RECEIPT_ATTACHED', actor, details: { document_id: doc.id, filename: doc.filename, sha256: doc.sha256 } });
      return doc;
    });
  }

  async function getDocument(documentId) {
    const d = await one(pool, 'SELECT * FROM shipment_documents WHERE id = $1', [documentId]);
    if (!d) throw new InvError(404, 'DOCUMENT_NOT_FOUND', 'Document not found.');
    return d;
  }

  // ---- settings ------------------------------------------------------------------------------------------------
  const getSettings = async (q = pool) => (await one(q, 'SELECT data, version, updated_by, updated_at FROM invoicing_settings WHERE id = 1', []))
    || { data: {}, version: null, updated_by: null, updated_at: null };

  async function saveSettings(body, actor) {
    const input = body.data || {};
    const data = {
      seller: M.cleanParty(input.seller, 'Supplier'),
      buyer: M.cleanParty(input.buyer, 'Buyer'),
      ship_to: M.cleanParty(input.ship_to, 'Ship to'),
      signatory: M.cleanSignatory(input.signatory),
      payment_terms: V.text(input.payment_terms, 'Payment terms', 500),
    };
    return tx(async (q) => {
      await q.query('SELECT pg_advisory_xact_lock(1110, 0)');
      const before = await one(q, 'SELECT * FROM invoicing_settings WHERE id = 1 FOR UPDATE', []);
      V.assertVersion(body.version, before ? before.version : null);
      if (before) await q.query('UPDATE invoicing_settings SET data=$1, version=version+1, updated_by=$2, updated_at=now() WHERE id=1', [JSON.stringify(data), actor]);
      else await q.query('INSERT INTO invoicing_settings (id, data, updated_by) VALUES (1, $1, $2)', [JSON.stringify(data), actor]);
      await audit(q, { shipmentId: 0, action: 'INVOICE_SETTINGS_SAVED', actor, details: { changed: Object.keys(data).filter((k) => JSON.stringify(data[k]) !== JSON.stringify(before?.data?.[k] ?? null)) } });
      return getSettings(q);
    });
  }

  // ---- invoices ------------------------------------------------------------------------------------------------
  const linesOf = (q, invoiceId) => many(q, `SELECT line_no, shipment_item_id, artwork_id, sku, description, size_label, hs_code, country_of_origin, quantity,
                                              components_per_set, total_components, unit_value, line_total, unresolved, unresolved_note
                                         FROM shipment_invoice_lines WHERE invoice_id = $1 ORDER BY line_no`, [invoiceId]);

  async function insertLines(q, invoiceId, lines) {
    for (const l of lines) {
      await q.query(`INSERT INTO shipment_invoice_lines (invoice_id, line_no, shipment_item_id, artwork_id, sku, description, size_label,
                       hs_code, country_of_origin, quantity, components_per_set, total_components, unit_value, line_total, unresolved, unresolved_note)
                     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16)`,
        [invoiceId, l.line_no, l.shipment_item_id, l.artwork_id, l.sku, l.description, l.size_label, l.hs_code || null, l.country_of_origin || null,
          l.quantity, l.components_per_set, l.total_components, l.unit_value, l.line_total, l.unresolved, l.unresolved_note]);
    }
  }

  async function insertInvoice(q, row) {
    const { id } = await one(q, "SELECT nextval(pg_get_serial_sequence('shipment_invoices', 'id'))::int AS id", []);
    const cols = { id, series_id: id, ...row };
    const keys = Object.keys(cols);
    return one(q, `INSERT INTO shipment_invoices (${keys.join(', ')}) VALUES (${keys.map((_, i) => `$${i + 1}`).join(', ')}) RETURNING *`, keys.map((k) => cols[k]));
  }

  async function loadInvoice(q, invoiceId, { lock = false } = {}) {
    const invoice = await one(q, `SELECT * FROM shipment_invoices WHERE id = $1${lock ? ' FOR UPDATE' : ''}`, [invoiceId]);
    if (!invoice) throw new InvError(404, 'INVOICE_NOT_FOUND', 'Invoice not found.');
    return invoice;
  }

  const today = () => new Date().toISOString().slice(0, 10);

  // B2: the customs invoice lifecycle of a shipment belongs to the first series that issued a customs version, even after
  // that version was replaced or voided (a voided one is corrected by revising it). Another series cannot issue one.
  const customsElsewhereOf = (q, invoice) => (invoice.intended_use === 'CUSTOMS'
    ? one(q, `SELECT invoice_number, status FROM shipment_invoices
               WHERE shipment_id = $1 AND series_id <> $2 AND intended_use = 'CUSTOMS' AND issued_at IS NOT NULL
               ORDER BY (status = 'ISSUED') DESC, id LIMIT 1`, [invoice.shipment_id, invoice.series_id])
    : null);

  async function checksFor(q, invoice, lines, c) {
    const customsElsewhere = await customsElsewhereOf(q, invoice);
    const checks = M.checkInvoice({ invoice, lines, shipment: c.shipment, manifest: c.manifest, costing: c.costing, expenses: c.expenses, today: today(), customsElsewhere });
    if (invoice.invoice_number) {
      const owner = await one(q, 'SELECT series_id FROM shipment_invoice_numbers WHERE number_key = $1', [M.numberKey(invoice.invoice_number)]);
      if (owner && owner.series_id !== invoice.series_id) checks.blockers.push({ code: 'NUMBER_IN_USE', message: 'This invoice number already belongs to another invoice. Numbers are never reused.' });
    }
    return checks;
  }

  // `condition` is what the PDF may say about the goods; it is stored with the issued version like everything else.
  // `coverage` (B3) is how much of the shipment the lines cover; an internal record prints it, with its covered and total quantities.
  const pdfModel = (invoice, lines, totals, shipment, condition, manifest) => ({
    invoice_number: invoice.invoice_number, issue_date: invoice.issue_date, currency: invoice.currency, revision: invoice.revision,
    revision_type: invoice.revision_type, supplier_approval_reference: invoice.supplier_approval_reference, header: invoice.header,
    issuer_type: invoice.issuer_type, intended_use: invoice.intended_use,
    coverage: M.coverageOf(lines, manifest),
    lines, totals, shipment_departed: M.DEPARTED.includes(shipment.status),
    condition: { completeness: condition.completeness, verified: condition.verified, counts: condition.counts, notes: condition.notes },
  });

  async function invoiceView(q, invoiceId) {
    const invoice = await loadInvoice(q, invoiceId);
    const lines = await linesOf(q, invoiceId);
    const documents = await many(q, `SELECT ${DOCUMENT_COLUMNS} FROM shipment_documents WHERE invoice_id = $1 ORDER BY id`, [invoiceId]);
    const versions = await many(q, `SELECT id, revision, status, revision_type, revision_reason, created_at, issued_at, voided_at
                                      FROM shipment_invoices WHERE series_id = $1 ORDER BY revision`, [invoice.series_id]);
    const { issued_snapshot: snapshot, ...record } = invoice;
    if (invoice.status === 'DRAFT') {
      const c = await context(q, invoice.shipment_id);
      const checks = await checksFor(q, invoice, lines, c);
      return { invoice: record, lines, totals: checks.totals, blockers: checks.blockers, warnings: checks.warnings, notices: checks.notices, set_condition: checks.set_condition, country_names: COUNTRY_NAMES, documents, versions };
    }
    // An issued version is shown exactly as it was issued, whatever has changed since.
    return { invoice: record, lines, totals: snapshot?.totals || null, blockers: [], warnings: [], notices: [], documents, versions };
  }
  const getInvoice = (invoiceId) => invoiceView(pool, invoiceId);

  async function listInvoices(shipmentId) {
    await shipmentOf(pool, shipmentId);
    const rows = await many(pool, `SELECT id, shipment_id, series_id, revision, source, status, issuer_type, intended_use, invoice_number, issue_date, currency, total_amount,
                                          revision_type, revision_reason, additional_reason, void_reason, lock_version, created_by, created_at,
                                          issued_by, issued_at, voided_by, voided_at
                                     FROM shipment_invoices WHERE shipment_id = $1 ORDER BY series_id, revision`, [shipmentId]);
    const documents = await many(pool, `SELECT ${DOCUMENT_COLUMNS} FROM shipment_documents WHERE shipment_id = $1 AND invoice_id IS NOT NULL ORDER BY id`, [shipmentId]);
    return rows.map((r) => ({ ...r, documents: documents.filter((d) => d.invoice_id === r.id) }));
  }

  // One shipment normally has one live invoice. A second one needs a stated reason, so a double click or a second tab
  // cannot silently create a duplicate.
  async function assertNoUnexplainedDuplicate(q, shipmentId, reason) {
    const active = await many(q, "SELECT id, status, invoice_number FROM shipment_invoices WHERE shipment_id = $1 AND status IN ('DRAFT', 'ISSUED') ORDER BY id", [shipmentId]);
    if (active.length && !reason) {
      throw new InvError(409, 'ACTIVE_INVOICE_EXISTS', 'This shipment already has a draft or issued invoice. Open or revise it, or state why a separate additional invoice is needed.', { active });
    }
    return active.length ? reason : null;
  }

  async function assertInvoiceable(q, shipmentId) {
    const shipment = await shipmentOf(q, shipmentId);
    if (shipment.status === 'CANCELLED') throw new InvError(409, 'SHIPMENT_CANCELLED', 'No new invoice can be created for a cancelled shipment.');
    return shipment;
  }

  async function createDraft(shipmentId, body, actor) {
    return tx(async (q) => {
      await shipmentLock(q, shipmentId);
      const shipment = await assertInvoiceable(q, shipmentId);
      const reason = await assertNoUnexplainedDuplicate(q, shipmentId, V.text(body.additional_reason, 'Reason for an additional invoice', 1000));
      const currency = V.currency(body.currency || 'INR');
      const settings = (await getSettings(q)).data;
      const manifest = await manifestOf(q, shipmentId);
      const costing = await costingOf(q, shipmentId);
      const { header, lines } = M.prefill({ settings, shipment, manifest, costing, currency });
      const totals = M.totalsOf(header, lines);
      const invoice = await insertInvoice(q, {
        shipment_id: shipmentId, currency, header: JSON.stringify(header), total_amount: totals.total,
        additional_reason: reason, created_by: actor, updated_by: actor,
      });
      await insertLines(q, invoice.id, lines);
      await audit(q, { shipmentId, invoiceId: invoice.id, action: 'DRAFT_CREATED', actor, details: { currency, additional_reason: reason } });
      return invoiceView(q, invoice.id);
    });
  }

  const assertDraft = (invoice) => {
    if (invoice.status !== 'DRAFT') throw new InvError(409, 'NOT_DRAFT', 'Only a draft can be edited. To correct an issued invoice, create a revised invoice.');
  };

  function readRevisionFields(body, invoice) {
    if (invoice.revision === 0) return { revision_type: null, revision_reason: null, supplier_approval_reference: null };
    return {
      revision_type: V.oneOf(body.revision_type ?? invoice.revision_type, 'Type of correction', ['INTERNAL_CORRECTION', 'SUPPLIER_AMENDMENT']),
      revision_reason: V.text(body.revision_reason ?? invoice.revision_reason, 'Reason for the revision', 1000, { required: true }),
      supplier_approval_reference: V.text(body.supplier_approval_reference === undefined ? invoice.supplier_approval_reference : body.supplier_approval_reference, 'Supplier approval reference', 255),
    };
  }

  async function updateDraft(invoiceId, body, actor) {
    return tx(async (q) => {
      const invoice = await loadInvoice(q, invoiceId, { lock: true });
      assertDraft(invoice);
      V.assertVersion(body.lock_version, invoice.lock_version);
      const manifest = await manifestOf(q, invoice.shipment_id);
      const header = M.cleanHeader(body.header);
      const lines = M.cleanLines(body.lines, manifest);
      const totals = M.totalsOf(header, lines);
      const revision = readRevisionFields(body, invoice);
      const issuer = M.readIssuer({ ...body, revision_type: revision.revision_type }, invoice);
      const next = {
        invoice_number: V.text(body.invoice_number, 'Invoice number', 100),
        issue_date: V.date(body.issue_date, 'Issue date'),
        currency: V.currency(body.currency || invoice.currency),
      };
      // A revision keeps the number of the invoice it revises: the revision number is what tells them apart.
      if (invoice.revision > 0 && M.numberKey(next.invoice_number || '') !== M.numberKey(invoice.invoice_number || '')) {
        throw new InvError(409, 'REVISION_NUMBER_FIXED', `A revision keeps the invoice number ${invoice.invoice_number}. ${invoice.intended_use === 'CUSTOMS' ? 'A shipment has one customs invoice, so its number is kept for good: correct this one rather than start another.' : 'To use another number, void this invoice and create a new one.'}`);
      }
      // Amounts are never relabelled: the currency changes only while the draft holds no amount at all.
      if (next.currency !== invoice.currency) {
        const amounts = lines.some((l) => l.unit_value !== null) || M.CHARGES.some((c) => header.charges[c] !== null);
        if (amounts) {
          throw new InvError(409, 'CURRENCY_CHANGE_WITH_AMOUNTS', `The amounts on this draft are in ${invoice.currency}. They are never relabelled or converted automatically: clear every unit value and charge before changing the currency, or create the invoice in ${next.currency} from the start.`);
        }
      }
      const before = { header: invoice.header, lines: await linesOf(q, invoiceId), invoice_number: invoice.invoice_number, issue_date: invoice.issue_date, currency: invoice.currency, total_amount: invoice.total_amount, issuer_type: invoice.issuer_type, intended_use: invoice.intended_use };
      const reference = invoice.revision > 0 ? revision.supplier_approval_reference
        : V.text(body.supplier_approval_reference === undefined ? invoice.supplier_approval_reference : body.supplier_approval_reference, "Supplier's authorization reference", 255);
      await q.query(`UPDATE shipment_invoices SET invoice_number=$1, issue_date=$2, currency=$3, header=$4, total_amount=$5, revision_type=$6,
                       revision_reason=$7, supplier_approval_reference=$8, issuer_type=$9, intended_use=$10, updated_by=$11, updated_at=now(),
                       lock_version=lock_version+1 WHERE id=$12`,
        [next.invoice_number, next.issue_date, next.currency, JSON.stringify(header), totals.total, revision.revision_type, revision.revision_reason,
          reference, issuer.issuer_type, issuer.intended_use, actor, invoiceId]);
      await q.query('DELETE FROM shipment_invoice_lines WHERE invoice_id = $1', [invoiceId]);
      await insertLines(q, invoiceId, lines);
      await audit(q, { shipmentId: invoice.shipment_id, invoiceId, action: 'DRAFT_SAVED', actor, details: { before, after: { header, lines, ...next, ...issuer, total_amount: totals.total } } });
      return invoiceView(q, invoiceId);
    });
  }

  async function registerNumber(q, number, seriesId) {
    const key = M.numberKey(number);
    await q.query('INSERT INTO shipment_invoice_numbers (number_key, series_id) VALUES ($1, $2) ON CONFLICT (number_key) DO NOTHING', [key, seriesId]);
    const owner = await one(q, 'SELECT series_id FROM shipment_invoice_numbers WHERE number_key = $1', [key]);
    if (owner.series_id !== seriesId) throw new InvError(409, 'NUMBER_IN_USE', 'This invoice number already belongs to another invoice. Numbers are never reused.');
  }

  const safeName = (s) => String(s).replace(/[^A-Za-z0-9._-]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 80) || 'invoice';

  async function issueInvoice(invoiceId, body, actor) {
    return tx(async (q) => {
      const found = await loadInvoice(q, invoiceId);
      await shipmentLock(q, found.shipment_id);
      const invoice = await loadInvoice(q, invoiceId, { lock: true });
      assertDraft(invoice);
      V.assertVersion(body.lock_version, invoice.lock_version);
      const lines = await linesOf(q, invoiceId);
      const c = await context(q, invoice.shipment_id);
      const checks = await checksFor(q, invoice, lines, c);
      if (checks.blockers.length) throw new InvError(409, 'NOT_READY_TO_ISSUE', 'The draft is not ready to be issued.', { blockers: checks.blockers });
      // The admin confirms the total and currency they reviewed (and previewed); the server recomputes both and refuses if
      // anything changed since.
      if (!Object.prototype.hasOwnProperty.call(body, 'expected_total') || !body.expected_currency) {
        throw V.invalid('Confirm the total and currency you reviewed before issuing.', 'expected_total');
      }
      const expected = body.expected_total === null || body.expected_total === '' ? null : toMinor(body.expected_total);
      const actual = checks.totals.total === null ? null : toMinor(checks.totals.total);
      if (expected !== actual || body.expected_currency !== invoice.currency) {
        throw new InvError(409, 'PREVIEW_OUT_OF_DATE', 'The invoice total or currency differs from what you reviewed. Reload, check the draft and preview again before issuing.', { total: checks.totals.total, currency: invoice.currency });
      }
      const acknowledged = new Set(Array.isArray(body.acknowledge_warnings) ? body.acknowledge_warnings : []);
      const open = checks.warnings.filter((w) => !acknowledged.has(w.code));
      if (open.length) throw new InvError(409, 'WARNINGS_NOT_ACKNOWLEDGED', 'Review and confirm each warning before issuing.', { warnings: checks.warnings });
      // An acknowledgement of unverified, incomplete or damaged sets applies only to the records the admin was shown.
      if (checks.warnings.some((w) => SET_WARNINGS.includes(w.code)) && body.expected_condition !== checks.set_condition.key) {
        throw new InvError(409, 'PREVIEW_OUT_OF_DATE', 'The piece, damage or set records differ from what you reviewed. Reload, check the warnings and preview again before issuing.', { warnings: checks.warnings });
      }
      await registerNumber(q, invoice.invoice_number, invoice.series_id);

      const model = pdfModel(invoice, lines, checks.totals, c.shipment, checks.condition, c.manifest);
      let pdf;
      try {
        pdf = renderInvoicePdf(model);
      } catch (error) {
        // The last safeguard behind the field-by-field check: no final document ever has lost characters.
        if (!(error instanceof UnprintableTextError)) throw error;
        throw new InvError(409, 'NOT_READY_TO_ISSUE', 'The draft is not ready to be issued.', { blockers: [{ code: 'UNPRINTABLE_CHARACTERS', message: error.message }] });
      }
      // The earlier version steps down first: a series never has two issued versions.
      const previous = await many(q, `UPDATE shipment_invoices SET status='SUPERSEDED', updated_by=$1, updated_at=now(), lock_version=lock_version+1
                                        WHERE series_id=$2 AND status='ISSUED' RETURNING id, revision`, [actor, invoice.series_id]);
      const snapshot = { ...model, shipment_id: invoice.shipment_id, acknowledged_warnings: checks.warnings };
      await q.query(`UPDATE shipment_invoices SET status='ISSUED', issued_snapshot=$1, total_amount=$2, issued_by=$3, issued_at=now(),
                       updated_by=$3, updated_at=now(), lock_version=lock_version+1 WHERE id=$4`,
        [JSON.stringify(snapshot), checks.totals.total, actor, invoiceId]);
      const doc = await insertDocument(q, {
        shipmentId: invoice.shipment_id, invoiceId, kind: 'ISSUED_PDF', mimeType: 'application/pdf', data: pdf, actor,
        filename: `invoice_${safeName(invoice.invoice_number)}_rev${invoice.revision}.pdf`,
      });
      await audit(q, {
        shipmentId: invoice.shipment_id, invoiceId, action: 'ISSUED', actor,
        details: {
          invoice_number: invoice.invoice_number, revision: invoice.revision, intended_use: invoice.intended_use, total: checks.totals.total, pdf_sha256: doc.sha256, superseded: previous,
          acknowledged_warnings: checks.warnings.map((w) => w.code),
          // what the administrator confirmed, in the words they were shown, and the set quantities at that moment
          acknowledged: checks.warnings.map((w) => ({ code: w.code, message: w.message })),
          set_condition: checks.set_condition,
        },
      });
      return invoiceView(q, invoiceId);
    });
  }

  async function reviseInvoice(invoiceId, body, actor) {
    return tx(async (q) => {
      const found = await loadInvoice(q, invoiceId);
      await shipmentLock(q, found.shipment_id);
      const invoice = await loadInvoice(q, invoiceId, { lock: true });
      if (invoice.source === 'EXTERNAL') throw new InvError(409, 'EXTERNAL_INVOICE', 'An attached external invoice cannot be edited. Void it and attach the corrected file.');
      // The current issued version is revised. When a series has no valid version left (its latest issued version was
      // voided), that latest version may be revised, so the correction keeps the invoice's own number. Nothing else in
      // the series changes: a voided or replaced version is never reactivated.
      const series = await many(q, 'SELECT id, revision, status, issued_at FROM shipment_invoices WHERE series_id = $1 ORDER BY revision DESC', [invoice.series_id]);
      const live = series.some((s) => s.status === 'ISSUED');
      // "Latest" means the latest ISSUED version: a draft revision that was voided before it was issued does not count, or a
      // customs invoice could never be corrected again after one abandoned revision (and its number is never reused).
      const latestIssued = series.find((s) => s.issued_at);
      const restart = !live && !!latestIssued && latestIssued.id === invoice.id && ['VOID', 'SUPERSEDED'].includes(invoice.status);
      if (invoice.status !== 'ISSUED' && !restart) {
        throw new InvError(409, 'NOT_ISSUED', 'Only the current issued version, or the latest issued version of an invoice that has no valid version, can be revised.');
      }
      V.assertVersion(body.lock_version, invoice.lock_version);
      await assertInvoiceable(q, invoice.shipment_id);
      const type = V.oneOf(body.revision_type, 'Type of correction', ['INTERNAL_CORRECTION', 'SUPPLIER_AMENDMENT']);
      const reason = V.text(body.reason, 'Reason for the revision', 1000, { required: true });
      const approval = V.text(body.supplier_approval_reference, 'Supplier approval reference', 255);
      const draft = await one(q, "SELECT id FROM shipment_invoices WHERE series_id = $1 AND status = 'DRAFT'", [invoice.series_id]);
      if (draft) throw new InvError(409, 'DRAFT_EXISTS', 'A revision of this invoice is already being prepared.', { invoice_id: draft.id });
      const last = await one(q, 'SELECT MAX(revision) AS n FROM shipment_invoices WHERE series_id = $1', [invoice.series_id]);
      const issuer = M.readIssuer({ revision_type: type }, { revision: last.n + 1, intended_use: invoice.intended_use });
      const next = await one(q, `INSERT INTO shipment_invoices (shipment_id, series_id, revision, currency, header, total_amount, invoice_number,
                                   issue_date, revision_type, revision_reason, supplier_approval_reference, issuer_type, intended_use, created_by, updated_by)
                                 VALUES ($1,$2,$3,$4,$5,$6,$7,NULL,$8,$9,$10,$11,$12,$13,$13) RETURNING id`,
        [invoice.shipment_id, invoice.series_id, last.n + 1, invoice.currency, JSON.stringify(invoice.header), invoice.total_amount, invoice.invoice_number,
          type, reason, approval, issuer.issuer_type, issuer.intended_use, actor]);
      await insertLines(q, next.id, await linesOf(q, invoiceId));
      await audit(q, { shipmentId: invoice.shipment_id, invoiceId: next.id, action: 'REVISION_STARTED', actor, details: { from_invoice_id: invoiceId, from_status: invoice.status, revision: last.n + 1, revision_type: type, reason } });
      return invoiceView(q, next.id);
    });
  }

  async function voidInvoice(invoiceId, body, actor) {
    return tx(async (q) => {
      const found = await loadInvoice(q, invoiceId);
      await shipmentLock(q, found.shipment_id);
      const invoice = await loadInvoice(q, invoiceId, { lock: true });
      if (!['DRAFT', 'ISSUED'].includes(invoice.status)) throw new InvError(409, 'CANNOT_VOID', 'Only a draft or the current issued version can be voided.');
      V.assertVersion(body.lock_version, invoice.lock_version);
      const reason = V.text(body.reason, 'Reason', 1000, { required: true });
      if (invoice.status === 'ISSUED') {
        const draft = await one(q, "SELECT id FROM shipment_invoices WHERE series_id = $1 AND status = 'DRAFT'", [invoice.series_id]);
        if (draft) throw new InvError(409, 'DRAFT_EXISTS', 'Void the unfinished revision first.', { invoice_id: draft.id });
      }
      try {
        await q.query(`UPDATE shipment_invoices SET status='VOID', void_reason=$1, voided_by=$2, voided_at=now(), updated_by=$2,
                         updated_at=now(), lock_version=lock_version+1 WHERE id=$3`, [reason, actor, invoiceId]);
      } catch (error) {
        // Without migrate_arch_inv11_draft_void.sql the original checks refuse to void some unfinished drafts. Say why and
        // what to do instead of reporting a conflict.
        const workaround = invoice.status === 'DRAFT' && error.code === '23514' ? DRAFT_VOID_WORKAROUND[error.constraint] : null;
        if (!workaround) throw error;
        throw new InvError(409, 'DRAFT_VOID_NEEDS_DATABASE_UPDATE', `This draft cannot be voided yet: a database update for this correction has not been applied. To void it now, ${workaround}, save the draft, then void it. Nothing was changed.`);
      }
      const remaining = await one(q, "SELECT COUNT(*)::int AS n FROM shipment_invoices WHERE series_id = $1 AND status = 'ISSUED'", [invoice.series_id]);
      await audit(q, { shipmentId: invoice.shipment_id, invoiceId, action: 'VOIDED', actor, details: { reason, previous_status: invoice.status, revision: invoice.revision, series_has_valid_version: remaining.n > 0 } });
      return invoiceView(q, invoiceId);
    });
  }

  // An invoice that already exists on paper (for example the supplier's own). Recorded as it is: nothing is generated.
  async function attachExternal(shipmentId, body, file, actor) {
    const number = V.text(body.invoice_number, 'Invoice number', 100, { required: true });
    const issueDate = V.date(body.issue_date, 'Invoice date', { required: true });
    const currency = V.currency(body.currency || 'INR');
    const total = V.amount(body.total_amount, 'Invoice total');
    const notes = V.text(body.notes, 'Notes', 2000);
    const issuerType = V.oneOf(body.issuer_type, 'Who issued this document', M.ISSUER_TYPES);
    const reference = V.text(body.supplier_approval_reference, "Supplier's authorization reference", 255);
    return tx(async (q) => {
      await shipmentLock(q, shipmentId);
      await assertInvoiceable(q, shipmentId);
      const reason = await assertNoUnexplainedDuplicate(q, shipmentId, V.text(body.additional_reason, 'Reason for an additional invoice', 1000));
      const header = { external: true, notes };
      const invoice = await insertInvoice(q, {
        shipment_id: shipmentId, source: 'EXTERNAL', status: 'ISSUED', issuer_type: issuerType, supplier_approval_reference: reference, invoice_number: number, issue_date: issueDate, currency,
        header: JSON.stringify(header), total_amount: total, additional_reason: reason, issued_by: actor, issued_at: new Date(),
        issued_snapshot: JSON.stringify({ external: true, filename: file.filename, totals: null }), created_by: actor, updated_by: actor,
      });
      await registerNumber(q, number, invoice.series_id);
      const doc = await insertDocument(q, { shipmentId, invoiceId: invoice.id, kind: 'EXTERNAL_INVOICE', ...file, actor });
      await audit(q, { shipmentId, invoiceId: invoice.id, action: 'EXTERNAL_INVOICE_ATTACHED', actor, details: { invoice_number: number, filename: doc.filename, sha256: doc.sha256 } });
      return invoiceView(q, invoice.id);
    });
  }

  // The PDF to look at: a draft is rendered (watermarked) from its current content; anything issued is the stored file.
  async function previewPdf(invoiceId) {
    const invoice = await loadInvoice(pool, invoiceId);
    if (invoice.status === 'DRAFT') {
      const lines = await linesOf(pool, invoiceId);
      const c = await context(pool, invoice.shipment_id);
      const model = pdfModel(invoice, lines, M.totalsOf(invoice.header, lines), c.shipment, M.conditionOf(lines, c.manifest, c.costing), c.manifest);
      return { filename: `DRAFT_invoice_${invoice.id}.pdf`, mime_type: 'application/pdf', data: renderInvoicePdf(model, { draft: true }) };
    }
    const doc = await one(pool, "SELECT * FROM shipment_documents WHERE invoice_id = $1 AND kind IN ('ISSUED_PDF', 'EXTERNAL_INVOICE') ORDER BY id LIMIT 1", [invoiceId]);
    if (!doc) throw new InvError(409, 'NO_DOCUMENT', 'This invoice was voided while still a draft, so it has no document.');
    return doc;
  }

  async function auditTrail(shipmentId) {
    await shipmentOf(pool, shipmentId);
    return many(pool, 'SELECT id, invoice_id, expense_id, action, actor, details, created_at FROM shipment_invoicing_audit WHERE shipment_id = $1 ORDER BY id DESC LIMIT 500', [shipmentId]);
  }

  return {
    getCosting, saveLineDetails, saveCostingSettings, addExpense, updateExpense, voidExpense, recordRecovery, reverseRecovery, previewAllocation, saveAllocation,
    allocationHistory, addExpenseDocument, getDocument, getSettings, saveSettings, listInvoices, createDraft, getInvoice,
    updateDraft, issueInvoice, reviseInvoice, voidInvoice, attachExternal, previewPdf, auditTrail,
  };
}

module.exports = { createRepository, CATEGORIES, TREATMENTS };
