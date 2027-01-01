'use strict';
// ARCH-POS-01 (POS-5): sales tax locations and effective-dated rates. Only the owner sets them; staff are told where
// they can sell and today's rate. No rate or tax rule is built in: each rate is entered with where it came from.
const V = require('../invoicing/validate');
const { usState } = require('./usStates');
const { dayText } = require('../finance/amounts');

const { InvError, invalid, blank } = V;
const KINDS = ['VENUE', 'STORE', 'DELIVERY'];
const MAX_PERCENT = 20; // the database limit on each part (state, local)

// Percent as typed <-> the stored fraction, in whole ten-thousandths of a percent: "5.125" <-> "0.051250".
function toFraction(value, label) {
  if (blank(value)) throw invalid(`${label} is required (enter 0 if there is none).`, label);
  const m = /^(\d{1,2})(?:\.(\d{1,4}))?$/.exec(String(value).trim());
  const parts = m ? Number(m[1]) * 10000 + Number((m[2] || '').padEnd(4, '0')) : NaN;
  if (!(parts <= MAX_PERCENT * 10000)) throw invalid(`${label} must be a percentage from 0 to ${MAX_PERCENT}, with at most four decimals and no % sign.`, label);
  return `0.${String(parts).padStart(6, '0')}`;
}
const toPercent = (fraction) => String(Math.round(Number(fraction) * 1000000) / 10000);

function locationInput(body) {
  const state = V.text(body.state, 'State', 2, { required: true }).toUpperCase();
  if (!/^[A-Z]{2}$/.test(state)) throw invalid('State must be a two-letter code.', 'state');
  // Approved policy: delivery is taxed with taxable artwork, so a location that says nothing is taxed. Not taxing it is an
  // exception the owner has verified for that jurisdiction, and says so.
  if (body.delivery_taxable !== undefined && typeof body.delivery_taxable !== 'boolean') throw invalid('delivery_taxable must be true or false.', 'delivery_taxable');
  const taxable = body.delivery_taxable === undefined ? true : body.delivery_taxable;
  const exception = taxable ? null : V.text(body.delivery_exception_note, 'What you verified about delivery tax here', 500, { required: true });
  if (exception && exception.length < 10) throw invalid('Enter what you verified about delivery tax here (at least 10 characters).', 'delivery_exception_note');
  if (body.active !== undefined && typeof body.active !== 'boolean') throw invalid('active must be true or false.', 'active');
  return {
    name: V.text(body.name, 'Name', 200, { required: true }),
    kind: V.oneOf(body.kind, 'Kind', KINDS),
    state,
    county_code: V.text(body.county_code, 'County code', 10),
    delivery_taxable: taxable,
    delivery_exception_note: exception,
    active: body.active,
  };
}

function rateInput(body) {
  const out = {
    state_rate: toFraction(body.state_rate_percent, 'State rate'),
    local_rate: toFraction(body.local_rate_percent, 'Local rate'),
    effective_from: V.date(body.effective_from, 'Start date', { required: true }),
    effective_to: V.date(body.effective_to, 'End date'),
    source_note: V.text(body.source_note, 'Where the rate comes from', 500, { required: true }),
  };
  if (out.effective_to && out.effective_to < out.effective_from) throw invalid('The end date is before the start date.', 'effective_to');
  return out;
}

const refuse = (status, code, message) => { throw new InvError(status, code, message); };

function createTaxRepository(pool, { transaction, businessDate }) {
  const rows = async (executor, sql, params) => (await executor.query(sql, params)).rows;
  const first = async (executor, sql, params) => (await rows(executor, sql, params))[0];
  const audit = (executor, action, entity, id, actor, details) => executor.query(
    'INSERT INTO sales_audit (action, sale_id, entity, entity_id, details, created_by) VALUES ($1, NULL, $2, $3, $4, $5)',
    [action, entity, String(id), JSON.stringify(details), actor.username]);

  // ─── reading ───────────────────────────────────────────────────────────
  async function locations(executor, id = null) {
    const places = await rows(executor,
      `SELECT id, name, kind, state, county_code, delivery_taxable, delivery_exception_note, active FROM tax_locations
        WHERE $1::int IS NULL OR id = $1 ORDER BY active DESC, name, id`, [id]);
    const rates = await rows(executor,
      `SELECT r.id, r.tax_location_id, r.state_rate, r.local_rate, r.effective_from::text AS effective_from,
              r.effective_to::text AS effective_to, r.source_note,
              (SELECT count(*)::int FROM sales s WHERE s.tax_rate_id = r.id AND s.status <> 'CANCELLED') AS used_by_sales
         FROM tax_rates r WHERE $1::int IS NULL OR r.tax_location_id = $1 ORDER BY r.effective_from`, [id]);
    return places.map((p) => ({
      ...p,
      rates: rates.filter((r) => r.tax_location_id === p.id).map(({ tax_location_id, state_rate, local_rate, ...r }) => ({
        ...r, state_rate_percent: toPercent(state_rate), local_rate_percent: toPercent(local_rate),
      })),
    }));
  }
  const location = async (executor, id) => (await locations(executor, id))[0];

  // Where a sale can be taken today, for whoever is selling.
  async function offered() {
    const found = await rows(pool,
      `SELECT t.id, t.name, t.kind, t.state, t.county_code, t.delivery_taxable, t.delivery_exception_note, r.state_rate, r.local_rate
         FROM tax_locations t
         LEFT JOIN tax_rates r ON r.tax_location_id = t.id AND r.effective_from <= $1 AND (r.effective_to IS NULL OR r.effective_to >= $1)
        WHERE t.active ORDER BY t.name, t.id`, [await businessDate(pool)]);
    return found.map(({ state_rate, local_rate, ...p }) => ({
      ...p, rate_today: state_rate === null ? null : { state_rate_percent: toPercent(state_rate), local_rate_percent: toPercent(local_rate) },
    }));
  }

  // ─── locations ─────────────────────────────────────────────────────────
  // Every change to a location or its rates locks the location first; holding a sale takes the same row for reading,
  // so a sale is never fixed against figures that are being changed.
  async function lockLocation(executor, id) {
    const l = await first(executor, 'SELECT * FROM tax_locations WHERE id = $1 FOR NO KEY UPDATE', [id]);
    if (!l) refuse(404, 'UNKNOWN_TAX_LOCATION', 'That tax location does not exist.');
    return l;
  }

  async function createLocation(input, actor) {
    usState(input.state, 'State', 'state');
    return transaction(async (c) => {
      const made = { ...input, active: input.active !== false };
      const { id } = await first(c,
        'INSERT INTO tax_locations (name, kind, state, county_code, delivery_taxable, delivery_exception_note, active, created_by) VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id',
        [made.name, made.kind, made.state, made.county_code, made.delivery_taxable, made.delivery_exception_note, made.active, actor.username]);
      await audit(c, 'TAX_LOCATION_CREATED', 'tax_location', id, actor, made);
      return location(c, id);
    });
  }

  async function updateLocation(id, input, actor) {
    return transaction(async (c) => {
      const before = await lockLocation(c, id);
      const after = { ...input, active: input.active === undefined ? before.active : input.active };
      // A code saved before this rule stays, so that the location can still be renamed or retired.
      if (after.state !== before.state) usState(after.state, 'State', 'state');
      const used = await first(c, "SELECT 1 FROM sales WHERE tax_location_id = $1 AND status NOT IN ('DRAFT', 'CANCELLED') LIMIT 1", [id]);
      if (used && ['state', 'county_code', 'kind'].some((k) => before[k] !== after[k])) {
        refuse(409, 'LOCATION_IN_USE', 'Sales have taken place here, so its state, county and kind cannot change. Retire it and add a new location.');
      }
      await c.query('UPDATE tax_locations SET name=$2, kind=$3, state=$4, county_code=$5, delivery_taxable=$6, delivery_exception_note=$7, active=$8 WHERE id=$1',
        [id, after.name, after.kind, after.state, after.county_code, after.delivery_taxable, after.delivery_exception_note, after.active]);
      const { name, kind, state, county_code, delivery_taxable, delivery_exception_note, active } = before;
      await audit(c, 'TAX_LOCATION_UPDATED', 'tax_location', id, actor, { before: { name, kind, state, county_code, delivery_taxable, delivery_exception_note, active }, after });
      return location(c, id);
    });
  }

  // ─── rates ─────────────────────────────────────────────────────────────
  const lastUse = (executor, rateId) => first(executor,
    "SELECT count(*)::int AS n, max(tax_date)::text AS last FROM sales WHERE tax_rate_id = $1 AND status <> 'CANCELLED'", [rateId]);
  async function refuseOverlap(executor, locationId, input, exceptId) {
    const other = await first(executor,
      `SELECT effective_from::text AS f, effective_to::text AS t FROM tax_rates
        WHERE tax_location_id = $1 AND id <> $4 AND daterange(effective_from, effective_to, '[]') && daterange($2::date, $3::date, '[]')
        ORDER BY effective_from LIMIT 1`, [locationId, input.effective_from, input.effective_to, exceptId]);
    if (other) {
      refuse(409, 'RATE_OVERLAP', `This location already has a rate from ${dayText(other.f)}${other.t ? ` to ${dayText(other.t)}` : ' onwards'}. Two rates cannot cover the same day.`);
    }
  }

  async function addRate(locationId, input, actor) {
    return transaction(async (c) => {
      await lockLocation(c, locationId);
      // A new rate with no end date takes over from the current one, which ends the day before.
      const current = input.effective_to ? null : await first(c,
        'SELECT id FROM tax_rates WHERE tax_location_id = $1 AND effective_to IS NULL AND effective_from < $2 FOR UPDATE', [locationId, input.effective_from]);
      if (current) {
        const use = await lastUse(c, current.id);
        if (use.last && use.last >= input.effective_from) {
          refuse(409, 'RATE_IN_USE', `A sale on ${use.last} used the current rate, so the new rate has to start after that day.`);
        }
        await c.query('UPDATE tax_rates SET effective_to = $2::date - 1 WHERE id = $1', [current.id, input.effective_from]);
        await audit(c, 'TAX_RATE_ENDED', 'tax_rate', current.id, actor, { because_a_new_rate_starts: input.effective_from });
      }
      await refuseOverlap(c, locationId, input, 0);
      const { id } = await first(c,
        'INSERT INTO tax_rates (tax_location_id, state_rate, local_rate, effective_from, effective_to, source_note, created_by) VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id',
        [locationId, input.state_rate, input.local_rate, input.effective_from, input.effective_to, input.source_note, actor.username]);
      await audit(c, 'TAX_RATE_ADDED', 'tax_rate', id, actor, { tax_location_id: locationId, ...input });
      return location(c, locationId);
    });
  }

  // A rate no sale has used can be corrected. A used one keeps its figures and start date.
  async function updateRate(id, input, actor) {
    return transaction(async (c) => {
      const found = await first(c, 'SELECT tax_location_id FROM tax_rates WHERE id = $1', [id]);
      if (!found) refuse(404, 'UNKNOWN_TAX_RATE', 'That tax rate does not exist.');
      await lockLocation(c, found.tax_location_id);
      const before = await first(c,
        'SELECT state_rate, local_rate, effective_from::text AS effective_from, effective_to::text AS effective_to, source_note FROM tax_rates WHERE id = $1 FOR UPDATE', [id]);
      const use = await lastUse(c, id);
      if (use.n) {
        if (['state_rate', 'local_rate', 'effective_from'].some((k) => before[k] !== input[k])) {
          refuse(409, 'RATE_IN_USE', 'Sales have used this rate, so its percentages and start date cannot change. Add a new rate from a later date.');
        }
        if (input.effective_to && use.last && input.effective_to < use.last) {
          refuse(409, 'RATE_IN_USE', `A sale on ${use.last} used this rate, so it cannot end before that day.`);
        }
      }
      await refuseOverlap(c, found.tax_location_id, input, id);
      await c.query('UPDATE tax_rates SET state_rate=$2, local_rate=$3, effective_from=$4, effective_to=$5, source_note=$6 WHERE id=$1',
        [id, input.state_rate, input.local_rate, input.effective_from, input.effective_to, input.source_note]);
      await audit(c, 'TAX_RATE_CHANGED', 'tax_rate', id, actor, { before, after: input });
      return location(c, found.tax_location_id);
    });
  }

  return { offered, list: () => locations(pool), createLocation, updateLocation, addRate, updateRate };
}

module.exports = { createTaxRepository, locationInput, rateInput, toPercent, MAX_PERCENT };
