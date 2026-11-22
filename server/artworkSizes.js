'use strict';
// INV-SIZE-01 — pure parsing/normalisation of artwork size definitions (no database access).
//
// Why this exists: artwork_sizes rows are referenced by physical_inventory, shipment_items and
// order_request_items (ON DELETE SET NULL). Size rows must therefore keep their ids when an artwork
// is saved. These helpers turn an admin "sizes" payload into a validated, unambiguous list that the
// database layer can reconcile against the existing rows (see dbQueries.reconcileArtworkSizes).
//
// Payload rules:
//   - omitted (undefined / null / blank string)  => NOT PROVIDED: existing sizes must be left alone
//   - malformed JSON / not an array              => rejected (never silently treated as [])
//   - an explicit empty array                    => provided, empty: "remove all sizes" (the database
//                                                   layer still refuses to remove referenced sizes)
//   - fully blank rows ({size:'', price:''})     => ignored (the Dashboard form starts with one)
//   - half-filled rows, bad prices, duplicate labels (case-insensitive) or duplicate ids => rejected

const MAX_LABEL_LENGTH = 100;     // artwork_sizes.size_label is VARCHAR(100)
const MAX_PRICE = 99999999.99;    // artwork_sizes.price is NUMERIC(10,2)

// Comparison key for labels: trimmed, inner whitespace collapsed, case-insensitive.
const labelKey = (label) => String(label ?? '').trim().replace(/\s+/g, ' ').toLowerCase();

const isBlank = (v) => v === undefined || v === null || (typeof v === 'string' && v.trim() === '');

function invalid(error, code = 'INVALID_SIZES') {
  return { ok: false, error, code };
}

// Normalises an array of raw size rows into [{ id|null, size_label, price }].
// Accepts both { size_label, price } and the Dashboard form's { size, price }; an optional `id`
// identifies an existing size row. Idempotent: its own output is valid input.
function normalizeSizesArray(rows) {
  if (!Array.isArray(rows)) return invalid('sizes must be an array');

  const out = [];
  const seenLabels = new Set();
  const seenIds = new Set();

  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    const n = i + 1;
    if (row === null || typeof row !== 'object' || Array.isArray(row)) {
      return invalid(`Size ${n}: each size must be an object with a size label and a price`);
    }

    const label = String(row.size_label ?? row.size ?? '').trim();
    const priceRaw = row.price;

    if (label === '' && isBlank(priceRaw) && isBlank(row.id)) continue; // empty form row

    if (label === '') return invalid(`Size ${n}: a size label is required`);
    if (label.length > MAX_LABEL_LENGTH) {
      return invalid(`Size ${n}: size label must be ${MAX_LABEL_LENGTH} characters or fewer`);
    }
    if (isBlank(priceRaw)) return invalid(`Size ${n} ("${label}"): a price is required`);
    const price = Number(priceRaw);
    if (!Number.isFinite(price) || price < 0 || price > MAX_PRICE) {
      return invalid(`Size ${n} ("${label}"): price must be a number between 0 and ${MAX_PRICE}`);
    }

    let id = null;
    if (!isBlank(row.id)) {
      id = Number(row.id);
      if (!Number.isInteger(id) || id < 1) {
        return invalid(`Size ${n} ("${label}"): id must be a positive integer`, 'INVALID_SIZE_ID');
      }
      if (seenIds.has(id)) {
        return invalid(`Size id ${id} appears more than once`, 'DUPLICATE_SIZE_ID');
      }
      seenIds.add(id);
    }

    const key = labelKey(label);
    if (seenLabels.has(key)) {
      return invalid(`Duplicate size label "${label}" — each size of an artwork must be unique`, 'DUPLICATE_SIZE_LABEL');
    }
    seenLabels.add(key);

    out.push({ id, size_label: label, price });
  }

  return { ok: true, sizes: out };
}

// Parses the raw `sizes` request field (JSON string from multipart/form-data, or an already-parsed
// array from a JSON body).
//   -> { ok: true, provided: false }                       field omitted: leave existing sizes alone
//   -> { ok: true, provided: true, sizes: [...] }          validated, normalised sizes
//   -> { ok: false, error, code }                          reject the request (HTTP 400)
function parseSizesPayload(raw) {
  if (raw === undefined || raw === null) return { ok: true, provided: false };

  let value = raw;
  if (typeof raw === 'string') {
    if (raw.trim() === '') return { ok: true, provided: false };
    try {
      value = JSON.parse(raw);
    } catch {
      return invalid('sizes is not valid JSON', 'INVALID_SIZES_JSON');
    }
  }
  if (!Array.isArray(value)) return invalid('sizes must be an array');

  const normalized = normalizeSizesArray(value);
  if (!normalized.ok) return normalized;
  return { ok: true, provided: true, sizes: normalized.sizes };
}

module.exports = { parseSizesPayload, normalizeSizesArray, labelKey, MAX_LABEL_LENGTH, MAX_PRICE };
