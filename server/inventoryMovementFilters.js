'use strict';
// ARCH-INV-10 CP2 — query-string parsing for GET /api/admin/inventory-movements.
//
// Pure format validation (no database access) so it can be unit-tested without a server.
// All parameters are optional; with none supplied the endpoint behaves exactly as it did
// before CP2 (newest 500 movements).

const MOVEMENT_TYPES = new Set([
  'CREATED', 'SHIPPED', 'RECEIVED', 'INSPECTED', 'PUBLISHED', 'REQUEST_CREATED',
  'RESERVED', 'RESERVATION_RELEASED', 'SOLD', 'RETURNED', 'ADJUSTED', 'DAMAGED', 'ARCHIVED',
]);

const MAX_MOVEMENT_LIMIT = 500; // unchanged historical cap
const DEFAULT_MOVEMENT_LIMIT = 500;

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function isRealDate(str) {
  if (!DATE_RE.test(str)) return false;
  const d = new Date(`${str}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === str;
}

const first = (v) => (Array.isArray(v) ? v[0] : v);
const blank = (v) => v === undefined || v === null || String(v).trim() === '';

// Returns { ok: true, filters } or { ok: false, error }.
// filters: { physicalInventoryId, artworkId, movementType, dateFrom, dateTo, limit, offset }
function parseMovementFilters(query = {}) {
  const filters = {
    physicalInventoryId: null,
    artworkId: null,
    movementType: null,
    dateFrom: null,
    dateTo: null,
    limit: DEFAULT_MOVEMENT_LIMIT,
    offset: 0,
  };

  const pi = first(query.physical_inventory_id);
  if (!blank(pi)) {
    const n = Number(pi);
    if (!Number.isInteger(n) || n < 1) return { ok: false, error: 'Invalid physical_inventory_id' };
    filters.physicalInventoryId = n;
  }

  const artworkId = first(query.artwork_id);
  if (!blank(artworkId)) filters.artworkId = String(artworkId).trim();

  const type = first(query.movement_type);
  if (!blank(type)) {
    const t = String(type).trim().toUpperCase();
    if (!MOVEMENT_TYPES.has(t)) {
      return { ok: false, error: `Invalid movement_type. Allowed: ${[...MOVEMENT_TYPES].join(', ')}` };
    }
    filters.movementType = t;
  }

  for (const [param, key] of [['date_from', 'dateFrom'], ['date_to', 'dateTo']]) {
    const v = first(query[param]);
    if (!blank(v)) {
      const s = String(v).trim();
      if (!isRealDate(s)) return { ok: false, error: `Invalid ${param}. Use YYYY-MM-DD.` };
      filters[key] = s;
    }
  }
  if (filters.dateFrom && filters.dateTo && filters.dateFrom > filters.dateTo) {
    return { ok: false, error: 'date_from must not be after date_to' };
  }

  const limit = first(query.limit);
  if (!blank(limit)) {
    const n = Number(limit);
    if (!Number.isInteger(n) || n < 1 || n > MAX_MOVEMENT_LIMIT) {
      return { ok: false, error: `limit must be an integer between 1 and ${MAX_MOVEMENT_LIMIT}` };
    }
    filters.limit = n;
  }

  const offset = first(query.offset);
  if (!blank(offset)) {
    const n = Number(offset);
    if (!Number.isInteger(n) || n < 0) return { ok: false, error: 'offset must be a non-negative integer' };
    filters.offset = n;
  }

  return { ok: true, filters };
}

module.exports = { parseMovementFilters, MOVEMENT_TYPES, MAX_MOVEMENT_LIMIT, DEFAULT_MOVEMENT_LIMIT };
