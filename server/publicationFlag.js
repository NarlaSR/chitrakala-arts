'use strict';
// CP2.6 — safe handling of the `show_on_website` (publication) flag on admin artwork saves. Pure.
//
// The flag may arrive as a multipart string ('true' / 'false') or a JSON boolean. Rules:
//   - omitted (undefined / null / blank)  => "not provided": the artwork's existing value is KEPT.
//     It must never be read as false — that would silently unpublish an artwork on a partial update.
//   - true / 'true' (any case)            => true
//   - false / 'false' (any case)          => false
//   - anything else                       => rejected (400), never guessed
// (The old code compared with === 'true', so a JSON `true` — or any unexpected string — became false.)

// -> { ok: true, provided: false } | { ok: true, provided: true, value } | { ok: false, error }
function parsePublicationFlag(raw) {
  if (raw === undefined || raw === null) return { ok: true, provided: false };
  if (typeof raw === 'boolean') return { ok: true, provided: true, value: raw };
  if (typeof raw === 'string') {
    const s = raw.trim().toLowerCase();
    if (s === '') return { ok: true, provided: false };
    if (s === 'true') return { ok: true, provided: true, value: true };
    if (s === 'false') return { ok: true, provided: true, value: false };
  }
  return { ok: false, error: 'show_on_website must be true or false' };
}

// The value to save: the explicit flag when provided, otherwise the artwork's existing value
// (false only if the artwork has none recorded yet).
function resolveShowOnWebsite(parsedFlag, existingValue) {
  return parsedFlag.provided ? parsedFlag.value : (existingValue ?? false);
}

module.exports = { parsePublicationFlag, resolveShowOnWebsite };
