'use strict';
// ARCH-POS-01 (POS-11): matching statement lines to what is recorded, and unmatching. A match moves no money and creates no
// sale, payment, refund, expense or cost. The one figure it changes is the actual processing fee of a card payment, and
// that change is kept with what it replaced so that unmatching puts it back.
const V = require('../invoicing/validate');
const { fromMinor } = require('../invoicing/money');
const { clientRequestId } = require('../sales/input');
const { BUSINESS_TIME_ZONE } = require('../sales/repository');
const { signed } = require('./amounts');
const { sha } = require('./bankStatement');
const { lockReconciliation } = require('./bankImports');
const { explains, says, disputeText } = require('./lineRules');
const { maskNote } = require('./redact');
const { dayText } = require('./amounts');

const { InvError, invalid } = V;
const refuse = (status, code, message, extra) => { throw new InvError(status, code, message, extra); };
const rowsOf = async (q, sql, params) => (await q.query(sql, params)).rows;
const first = async (q, sql, params) => (await rowsOf(q, sql, params))[0];
const add = (list, pick) => list.reduce((a, x) => a + pick(x), 0);
const money = (minor) => `${minor < 0 ? '-' : ''}$${fromMinor(Math.abs(minor))}`;
const KINDS = ['RECORDS', 'SETTLEMENT', 'OFFSET', 'NO_RECORD'];
const CLASSES = ['INTERNAL_TRANSFER', 'OWNER_FUNDING', 'OWNER_WITHDRAWAL', 'CASH_NOT_FROM_SALES', 'NOT_BUSINESS', 'TAX_PAYMENT', 'OTHER'];
const LOCAL = (column) => `(${column} AT TIME ZONE '${BUSINESS_TIME_ZONE}')::date::text`;

const amountOf = (value, label) => {
  if (value === undefined || value === null || value === '') return null;
  const minor = signed(value);
  if (minor === null) throw invalid(`${label} must be an amount with at most two decimals.`, label);
  return minor;
};

function matchInput(body, { forPreview = false } = {}) {
  const list = (value, label, withFee) => {
    if (value === undefined || value === null) return [];
    if (!Array.isArray(value) || value.length > 1000) throw invalid(`Too many, or unreadable: ${label}.`, label);
    const seen = new Set();
    return value.map((item) => {
      const id = V.whole(item && item.id, label, 1, 999999999, { required: true });
      if (seen.has(id)) throw invalid(`The same ${label} is chosen twice.`, label);
      seen.add(id);
      return { id, amount: amountOf(item.amount, `Amount of ${label}`), ...(withFee ? { fee: amountOf(item.fee, 'Fee') } : {}) };
    }).sort((a, b) => a.id - b.id);
  };
  const kind = V.oneOf(body.kind, 'Kind of match', KINDS);
  const out = {
    kind,
    lines: list(body.lines, 'statement line'),
    payments: list(body.payments, 'payment', true),
    expenses: list(body.expenses, 'expense'),
    classification: kind === 'NO_RECORD' ? V.oneOf(body.classification, 'What the money is', CLASSES) : null,
    note: maskNote(V.text(body.note, 'Note', 500)),
  };
  if (!out.lines.length) throw invalid('Choose at least one statement line.', 'lines');
  if (kind !== 'RECORDS' && (out.payments.length || out.expenses.length)) throw invalid('Only a match to records takes payments or expenses.', 'kind');
  if (kind === 'RECORDS' && !out.payments.length && !out.expenses.length) throw invalid('Choose what the statement line pays or is paid by.', 'records');
  if (kind === 'NO_RECORD' && (!out.note || out.note.length < 5)) throw invalid('Enter what this money is (at least 5 characters).', 'note');
  if (!forPreview) {
    out.client_request_id = clientRequestId(body.client_request_id);
    out.expected_hash = V.text(body.expected_hash, 'Preview', 64, { required: true });
  }
  return out;
}

// ─── what is chosen, and how much of each is still open ────────────────────
async function loadLines(q, input) {
  const found = await rowsOf(q,
    `SELECT t.id, t.source, t.account_ref, t.txn_date::text AS date, t.description, t.amount, t.fee_amount, t.line_type, t.status,
            coalesce(sum(i.amount) FILTER (WHERE i.face = 'GROSS' AND m.id IS NOT NULL), 0) AS used_gross,
            coalesce(sum(i.amount) FILTER (WHERE i.face = 'NET' AND m.id IS NOT NULL), 0) AS used_net,
            coalesce(sum(i.fee) FILTER (WHERE i.face = 'GROSS' AND m.id IS NOT NULL), 0) AS fee_used
       FROM bank_transactions t
       LEFT JOIN bank_match_items i ON i.bank_transaction_id = t.id
       LEFT JOIN bank_matches m ON m.id = i.match_id AND m.reversed_at IS NULL
      WHERE t.id = ANY($1) GROUP BY t.id ORDER BY t.id`, [input.lines.map((l) => l.id)]);
  return input.lines.map((asked) => {
    const t = found.find((x) => x.id === asked.id);
    if (!t) refuse(404, 'LINE_NOT_FOUND', 'No such statement line.');
    if (t.status === 'EXCLUDED') refuse(409, 'LINE_EXCLUDED', 'That line is excluded. Restore it first.');
    const net = input.kind === 'SETTLEMENT' && t.source === 'CHASE';
    const gross = signed(t.amount);
    const total = net ? gross - (signed(t.fee_amount) || 0) : gross;
    const used = signed(net ? t.used_net : t.used_gross);
    return {
      id: t.id, source: t.source, account: t.account_ref, date: t.date, description: t.description, type: t.line_type, face: net ? 'NET' : 'GROSS',
      total, used, remaining: total - used, fee: signed(t.fee_amount), fee_used: signed(t.fee_used), asked: asked.amount, label: `line of ${dayText(t.date)} (${money(gross)})`,
    };
  });
}

async function loadRecords(q, input) {
  const payments = input.payments.length ? await rowsOf(q,
    `SELECT p.id, p.sale_id, p.kind, p.method, p.amount, p.status, p.reference, p.client_request_id, ${LOCAL('p.received_at')} AS date,
            coalesce((SELECT sum(i.amount) FROM bank_match_items i JOIN bank_matches m ON m.id = i.match_id AND m.reversed_at IS NULL WHERE i.payment_id = p.id), 0) AS used
       FROM payments p WHERE p.id = ANY($1)`, [input.payments.map((p) => p.id)]) : [];
  const entries = input.expenses.length ? await rowsOf(q,
    `SELECT e.id, e.kind, e.nature, e.category, e.amount, e.description, e.entry_date::text AS date, e.reverses_id,
            EXISTS (SELECT 1 FROM finance_entries r WHERE r.reverses_id = e.id) AS reversed,
            coalesce((SELECT sum(i.amount) FROM bank_match_items i JOIN bank_matches m ON m.id = i.match_id AND m.reversed_at IS NULL WHERE i.finance_entry_id = e.id), 0) AS used
       FROM finance_entries e WHERE e.id = ANY($1)`, [input.expenses.map((e) => e.id)]) : [];
  const records = input.payments.map((asked) => {
    const p = payments.find((x) => x.id === asked.id);
    if (!p) refuse(404, 'PAYMENT_NOT_FOUND', 'No such payment.');
    if (p.status === 'VOID') refuse(409, 'PAYMENT_VOID', 'That entry was voided, so no money stands behind it.');
    const refund = p.kind === 'REFUND';
    const total = refund ? -signed(p.amount) : signed(p.amount);
    return {
      what: 'payment', id: p.id, sale_id: p.sale_id, kind: p.kind, method: p.method, reference: p.reference, request: p.client_request_id, date: p.date,
      total, used: signed(p.used), remaining: total - signed(p.used), asked: asked.amount, stated_fee: asked.fee,
      label: `${refund ? 'refund' : 'payment'} of sale #${p.sale_id} (${money(Math.abs(total))})`,
    };
  });
  return records.concat(input.expenses.map((asked) => {
    const e = entries.find((x) => x.id === asked.id);
    if (!e || e.kind !== 'EXPENSE') refuse(404, 'EXPENSE_NOT_FOUND', 'No such expense.');
    if (e.reverses_id || e.reversed) refuse(409, 'EXPENSE_REVERSED', 'That entry was reversed, so there is nothing to match.');
    if (e.amount === null) refuse(409, 'NO_DOLLAR_AMOUNT', 'That expense has no exchange rate yet, so its dollar amount is unknown. Record the rate first.');
    const total = e.nature === 'OWNER_FUNDING' ? signed(e.amount) : -signed(e.amount);
    return {
      what: 'expense', id: e.id, nature: e.nature, category: e.category, description: e.description, date: e.date,
      total, used: signed(e.used), remaining: total - signed(e.used), asked: asked.amount, label: `entry "${e.description}" (${money(Math.abs(total))})`,
    };
  }));
}

// Takes `target` out of the items: whatever runs the other way in full, then the rest in the order chosen.
function fit(items, target) {
  const sign = Math.sign(target);
  const against = items.filter((x) => Math.sign(x.remaining) !== sign);
  for (const x of against) x.alloc = x.remaining;
  let need = target - add(against, (x) => x.alloc);
  for (const x of items.filter((y) => Math.sign(y.remaining) === sign)) {
    x.alloc = sign * Math.min(Math.abs(x.remaining), Math.abs(need));
    need -= x.alloc;
  }
  return need === 0;
}

// Sets `alloc` on every item so that the two sides tie exactly; what is not used stays open on the line or record.
function allocate(lines, records, fees) {
  const all = [...lines, ...records];
  for (const x of all) {
    if (x.remaining === 0) refuse(409, 'NOTHING_LEFT', `Nothing is left to match on the ${x.label}.`);
    if (x.asked !== null && (x.asked === 0 || Math.sign(x.asked) !== Math.sign(x.remaining) || Math.abs(x.asked) > Math.abs(x.remaining))) {
      refuse(409, 'MORE_THAN_OPEN', `Only ${money(x.remaining)} is left on the ${x.label}.`, { left: fromMinor(x.remaining) });
    }
    x.alloc = x.asked === null ? x.remaining : x.asked;
  }
  const difference = () => add(lines, (x) => x.alloc) - (add(records, (x) => x.alloc) - fees);
  if (difference() === 0) return;
  const figures = `Statement ${money(add(lines, (x) => x.alloc))}, records ${money(add(records, (x) => x.alloc))}${fees ? `, fees ${money(fees)}` : ''}: ${money(Math.abs(difference()))} apart.`;
  const chosen = all.some((x) => x.asked !== null);
  if (chosen || fees) refuse(409, 'DOES_NOT_BALANCE', `The two sides do not tie. ${figures}${fees ? ' With fees stated, the amounts must tie exactly.' : ''}`, { difference: fromMinor(difference()) });
  const have = add(lines, (x) => x.remaining);
  const want = add(records, (x) => x.remaining);
  if (!have || !want || Math.sign(have) !== Math.sign(want)) refuse(409, 'DOES_NOT_BALANCE', `These do not go together: money in on one side and out on the other. ${figures}`);
  const smallerIsStatement = Math.abs(have) < Math.abs(want);
  if (!fit(smallerIsStatement ? records : lines, smallerIsStatement ? have : want)) refuse(409, 'DOES_NOT_BALANCE', `The two sides cannot be made to tie. ${figures}`);
  const unused = all.find((x) => x.alloc === 0);
  if (unused) refuse(409, 'NOT_USED', `The ${unused.label} would not be used at all. Leave it out.`);
}

// The fee each payment item stands for. A card line's own fee is shared by the parts of it that are matched; a deposit
// carries no fee of its own, so there the owner states it (and the deposit ties only if it is right).
function shareFees(source, lines, records) {
  const payments = records.filter((r) => r.what === 'payment');
  if (source === 'BANK') {
    for (const p of payments) p.fee = p.stated_fee === undefined ? null : p.stated_fee;
    return;
  }
  for (const l of lines) {
    if (l.fee === null) { l.share = null; continue; }
    // Worked out on the running total, so that the parts add to the fee and no part takes more than is left of it.
    const room = l.fee - l.fee_used;
    const due = l.used + l.alloc === l.total ? l.fee : Math.round((l.fee * Math.abs(l.used + l.alloc)) / Math.abs(l.total));
    const part = due - l.fee_used;
    l.share = room >= 0 ? Math.min(Math.max(part, 0), room) : Math.max(Math.min(part, 0), room);
  }
  const known = lines.every((l) => l.share !== null);
  const total = known ? add(lines, (l) => l.share) : null;
  const along = payments.filter((p) => Math.sign(p.alloc) === Math.sign(add(lines, (l) => l.alloc)));
  for (const p of payments) p.fee = null;
  if (!known || !along.length) return;
  const whole = add(along, (p) => Math.abs(p.alloc));
  let given = 0;
  let reached = 0;
  along.forEach((p, i) => {
    reached += Math.abs(p.alloc);
    p.fee = (i === along.length - 1 ? total : Math.round((total * reached) / whole)) - given;
    given += p.fee;
  });
  // Money above a balance is a second row of one transfer; the fee of the transfer is kept on its first row.
  for (const over of along.filter((p) => p.kind === 'OVERPAYMENT' && p.request.endsWith('.over'))) {
    const main = along.find((p) => p.request === over.request.slice(0, -5));
    if (main) { main.fee += over.fee; over.fee = null; }
  }
}

async function plan(q, input) {
  const lines = await loadLines(q, input);
  const records = await loadRecords(q, input);
  const sources = [...new Set(lines.map((l) => l.source))];

  if (input.kind === 'RECORDS') {
    if (sources.length > 1) refuse(409, 'MIXED_STATEMENTS', 'Match bank lines and card lines separately.');
    const [source] = sources;
    if (source === 'CHASE') {
      if (records.some((r) => r.what === 'payment' && r.method !== 'CHASE')) refuse(409, 'WRONG_METHOD', 'A card processing line pays for card (Chase) payments only.');
      if (records.some((r) => r.stated_fee !== null && r.stated_fee !== undefined)) refuse(409, 'FEE_FROM_REPORT', 'The card report gives the fee, so none is typed here.');
      if (lines.length > 1 && records.length > 1) refuse(409, 'ONE_AT_A_TIME', 'Match one card line to several records, or several card lines to one record, at a time.');
    } else {
      for (const r of records) {
        if (r.what !== 'payment' || r.stated_fee === null) continue;
        if (r.method !== 'CHASE') refuse(409, 'FEE_NOT_CARD', 'Only a card (Chase) payment has a processing fee.');
        if (Math.abs(r.stated_fee) > Math.abs(r.total) || (r.kind !== 'REFUND' && r.stated_fee < 0)) refuse(409, 'FEE_NOT_POSSIBLE', `That fee is not possible for the ${r.label}.`);
      }
    }
    if (records.some((r) => r.what === 'expense' && r.category === 'PAYMENT_PROCESSING') && records.some((r) => r.what === 'payment' && r.method === 'CHASE')) {
      refuse(409, 'FEE_TWICE', 'The fee of a card payment is entered on the payment, not as an expense as well: it would be counted twice.');
    }
    for (const l of lines) {
      if (records.some((r) => !explains({ ...l, minor: l.total }, r))) refuse(409, 'WRONG_KIND', says(l));
    }
    const fees = source === 'BANK' ? add(records, (r) => r.stated_fee || 0) : 0;
    allocate(lines, records, fees);
    if (fees && records.some((r) => r.stated_fee !== null && r.stated_fee !== undefined && r.alloc !== r.total)) {
      refuse(409, 'FEE_NEEDS_WHOLE', 'A fee is stated only when the whole payment is in this deposit.');
    }
    shareFees(source, lines, records);
  } else if (input.kind === 'SETTLEMENT') {
    const bank = lines.filter((l) => l.source === 'BANK');
    const card = lines.filter((l) => l.source === 'CHASE');
    if (!bank.length || !card.length) refuse(409, 'SETTLEMENT_NEEDS_BOTH', 'A settlement is a bank deposit and the card transactions it pays out.');
    allocate(bank, card, 0);
  } else if (input.kind === 'OFFSET') {
    if (lines.length < 2) refuse(409, 'OFFSET_NEEDS_TWO', 'Choose the lines that cancel each other.');
    if (sources.length > 1) refuse(409, 'MIXED_STATEMENTS', 'Lines that cancel each other are from the same kind of statement.');
    // Card sales, refunds and fees are never cancelled against each other. A deduction and what undoes it may be.
    if (sources[0] === 'CHASE' && lines.some((l) => !['CHARGEBACK', 'ADJUSTMENT'].includes(l.type) || (l.total > 0 && l.type !== 'ADJUSTMENT'))) {
      refuse(409, 'NOT_SET_ASIDE', 'Card transactions are matched to what they are. Only a chargeback or deduction and the adjustment that undoes it cancel each other.');
    }
    for (const l of lines) {
      if (l.remaining === 0) refuse(409, 'NOTHING_LEFT', `Nothing is left to match on the ${l.label}.`);
      if (l.asked !== null && l.asked !== l.remaining) refuse(409, 'OFFSET_WHOLE', 'Lines that cancel each other are used in full.');
      l.alloc = l.remaining;
    }
    if (sources[0] === 'BANK' && lines.some((l) => l.total < 0 && disputeText(l.description)) && !lines.every((l) => disputeText(l.description))) {
      refuse(409, 'NOT_SET_ASIDE', 'Money taken back in a dispute is cancelled only by the line that gives it back.');
    }
    const left = add(lines, (l) => l.alloc);
    if (left !== 0) refuse(409, 'DOES_NOT_BALANCE', `These lines do not cancel: ${money(Math.abs(left))} remains.`, { difference: fromMinor(left) });
    if ((input.note || '').length < 20) refuse(409, 'JUSTIFY_DEDUCTION', 'The money out among these will not be counted as a cost. Say in at least 20 characters why they cancel.');
  } else {
    for (const l of lines) {
      if (l.remaining === 0) refuse(409, 'NOTHING_LEFT', `Nothing is left to match on the ${l.label}.`);
      if (l.asked !== null && (Math.sign(l.asked) !== Math.sign(l.remaining) || Math.abs(l.asked) > Math.abs(l.remaining))) {
        refuse(409, 'MORE_THAN_OPEN', `Only ${money(l.remaining)} is left on the ${l.label}.`);
      }
      l.alloc = l.asked === null ? l.remaining : l.asked;
      // Card sales, refunds, chargebacks and deductions are money of the business: they are explained, never set aside.
      if (l.source === 'CHASE' && !(l.type === 'ADJUSTMENT' && l.alloc > 0 && input.classification === 'OTHER')) {
        refuse(409, 'NOT_SET_ASIDE', 'A card transaction is matched to what it is. Only a credit adjustment can be classified as “Other”.');
      }
      if (['OWNER_FUNDING', 'CASH_NOT_FROM_SALES'].includes(input.classification) && l.alloc < 0) refuse(409, 'WRONG_DIRECTION', 'That is for money coming in; this line is money going out.');
      // POS-12: paying the state the tax it is owed is no expense; the payment itself is recorded with its tax filing.
      if (['OWNER_WITHDRAWAL', 'TAX_PAYMENT'].includes(input.classification) && l.alloc > 0) refuse(409, 'WRONG_DIRECTION', 'That is for money going out; this line is money coming in.');
      if (l.alloc < 0 && disputeText(l.description)) {
        refuse(409, 'NOT_SET_ASIDE', 'Money taken back in a dispute is not a transfer. Record the refund or the loss, then match it.');
      }
      // Money out that no record explains is not counted as a cost, so it is explained properly.
      if (l.alloc < 0 && (input.note || '').length < 20) {
        refuse(409, 'JUSTIFY_DEDUCTION', 'This is money out that will not be counted as a cost. Say in at least 20 characters why.');
      }
    }
  }

  const shown = {
    kind: input.kind, classification: input.classification,
    lines: lines.map((l) => ({
      id: l.id, source: l.source, account: l.account, date: l.date, description: l.description, face: l.face,
      used_now: fromMinor(l.alloc), left_after: fromMinor(l.remaining - l.alloc), fee: l.share === undefined ? null : fromMinor(l.share),
    })),
    payments: records.filter((r) => r.what === 'payment').map((r) => ({
      id: r.id, sale_id: r.sale_id, kind: r.kind, method: r.method, date: r.date, used_now: fromMinor(r.alloc), left_after: fromMinor(r.remaining - r.alloc),
      fee: r.fee === null || r.fee === undefined ? null : fromMinor(r.fee),
    })),
    expenses: records.filter((r) => r.what === 'expense').map((r) => ({
      id: r.id, description: r.description, nature: r.nature, date: r.date, used_now: fromMinor(r.alloc), left_after: fromMinor(r.remaining - r.alloc),
    })),
    left_over: [...lines, ...records].filter((x) => x.remaining !== x.alloc).map((x) => `${money(x.remaining - x.alloc)} stays unmatched on the ${x.label}.`),
  };
  return { lines, records, shown, hash: sha([input.kind, input.classification, shown.lines.map((l) => [l.id, l.face, l.used_now, l.left_after, l.fee]),
    shown.payments.map((p) => [p.id, p.used_now, p.left_after, p.fee]), shown.expenses.map((e) => [e.id, e.used_now, e.left_after])]) };
}

// ─── the actual fee of a card payment ─────────────────────────────────────
// It is the statement's figure only while live matches cover the whole payment and each says its fee. Otherwise what was
// recorded before comes back.
async function applyFees(c, paymentIds, matchId, actor) {
  for (const id of [...paymentIds].sort((a, b) => a - b)) {
    const p = await first(c, `SELECT id, sale_id, kind, method, amount, fee_amount, fee_estimated, ${LOCAL('received_at')} AS date FROM payments WHERE id = $1`, [id]);
    if (p.method !== 'CHASE') continue;
    const items = await rowsOf(c,
      'SELECT i.amount, i.fee FROM bank_match_items i JOIN bank_matches m ON m.id = i.match_id AND m.reversed_at IS NULL WHERE i.payment_id = $1', [id]);
    const live = await first(c, 'SELECT id, fee_before, fee_after FROM bank_fee_adjustments WHERE payment_id = $1 AND reversed_at IS NULL', [id]);
    const total = p.kind === 'REFUND' ? -signed(p.amount) : signed(p.amount);
    const covered = items.length > 0 && add(items, (i) => signed(i.amount)) === total && items.every((i) => i.fee !== null);
    const fee = covered ? add(items, (i) => signed(i.fee)) : null;
    if (covered && live && signed(live.fee_after) === fee) continue;
    if (!covered && !live) continue;
    const before = live ? live.fee_before : p.fee_amount;
    if (live) await c.query('UPDATE bank_fee_adjustments SET reversed_at = now(), reversed_by = $2 WHERE id = $1', [live.id, actor.username]);
    if (covered) {
      await c.query(
        `INSERT INTO bank_fee_adjustments (payment_id, match_id, fee_before, estimate, fee_after, payment_date, created_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7)`, [id, matchId, before, p.fee_estimated, fromMinor(fee), p.date, actor.username]);
    }
    const after = covered ? fromMinor(fee) : before;
    await c.query('UPDATE payments SET fee_amount = $2 WHERE id = $1', [id, after]);
    await c.query(
      "INSERT INTO sales_audit (action, sale_id, entity, entity_id, details, created_by) VALUES ($1, $2, 'payment', $3, $4, $5)",
      [covered ? 'FEE_FROM_STATEMENT' : 'FEE_STATEMENT_REMOVED', p.sale_id, String(id),
        JSON.stringify({ match_id: matchId, before: p.fee_amount, after, estimate: p.fee_estimated, payment_date: p.date }), actor.username]);
  }
}

// Sales, then entries, then lines, each in id order: the order the other actions lock in.
async function lockRows(c, { payments, expenses, lines }) {
  if (payments.length) {
    await c.query('SELECT id FROM sales WHERE id IN (SELECT sale_id FROM payments WHERE id = ANY($1)) ORDER BY id FOR NO KEY UPDATE', [payments]);
  }
  if (expenses.length) await c.query('SELECT id FROM finance_entries WHERE id = ANY($1) ORDER BY id FOR UPDATE', [expenses]);
  if (lines.length) await c.query('SELECT id FROM bank_transactions WHERE id = ANY($1) ORDER BY id FOR NO KEY UPDATE', [lines]);
}

function createMatchRepository(core) {
  const { pool, transaction } = core;
  const audit = (q, action, id, actor, details) => q.query(
    "INSERT INTO sales_audit (action, sale_id, entity, entity_id, details, created_by) VALUES ($1, NULL, 'bank_match', $2, $3, $4)",
    [action, String(id), JSON.stringify(details), actor.username]);

  // Matches as the screens list them: what each one tied together.
  async function describe(q, where, params) {
    const matches = await rowsOf(q,
      `SELECT m.id, m.kind, m.classification, m.note, m.created_at, m.created_by, m.reversed_at, m.reversed_by, m.reversal_reason
         FROM bank_matches m ${where}`, params);
    if (!matches.length) return [];
    const ids = matches.map((m) => m.id);
    const items = await rowsOf(q,
      `SELECT i.match_id, i.face, i.amount, i.fee, i.bank_transaction_id AS line_id, t.source, t.account_ref, t.txn_date::text AS line_date, t.description AS line_text,
              i.payment_id, p.sale_id, p.kind AS payment_kind, p.method, p.reference, ${LOCAL('p.received_at')} AS paid_on,
              i.finance_entry_id AS entry_id, e.description AS entry_text, e.entry_date::text AS entry_date, e.nature
         FROM bank_match_items i
         LEFT JOIN bank_transactions t ON t.id = i.bank_transaction_id
         LEFT JOIN payments p ON p.id = i.payment_id
         LEFT JOIN finance_entries e ON e.id = i.finance_entry_id
        WHERE i.match_id = ANY($1) ORDER BY i.id`, [ids]);
    return matches.map((m) => {
      const own = items.filter((i) => i.match_id === m.id);
      return {
        ...m,
        lines: own.filter((i) => i.line_id).map((i) => ({ id: i.line_id, source: i.source, account: i.account_ref, date: i.line_date, description: i.line_text, face: i.face, amount: i.amount, fee: i.fee })),
        payments: own.filter((i) => i.payment_id).map((i) => ({ id: i.payment_id, sale_id: i.sale_id, kind: i.payment_kind, method: i.method, reference: i.reference, date: i.paid_on, amount: i.amount, fee: i.fee })),
        expenses: own.filter((i) => i.entry_id).map((i) => ({ id: i.entry_id, description: i.entry_text, date: i.entry_date, nature: i.nature, amount: i.amount })),
      };
    });
  }
  const one = async (q, id) => (await describe(q, 'WHERE m.id = $1', [id]))[0];

  async function preview(body) {
    const input = matchInput(body, { forPreview: true });
    const planned = await plan(pool, input);
    return { ...planned.shown, hash: planned.hash };
  }

  async function create(body, actor) {
    const input = matchInput(body);
    const requestHash = sha([input.kind, input.classification, input.note, input.lines, input.payments, input.expenses]);
    return transaction(async (c) => {
      await lockReconciliation(c);
      const made = await first(c, 'SELECT id, request_hash FROM bank_matches WHERE client_request_id = $1', [input.client_request_id]);
      if (made) {
        if (made.request_hash !== requestHash) refuse(409, 'IDEMPOTENCY_CONFLICT', 'That request id was already used for a different match.');
        return { created: false, match: await one(c, made.id) };
      }
      await lockRows(c, { payments: input.payments.map((p) => p.id), expenses: input.expenses.map((e) => e.id), lines: input.lines.map((l) => l.id) });
      const planned = await plan(c, input);
      if (planned.hash !== input.expected_hash) refuse(409, 'MATCH_CHANGED', 'What is left to match changed since this was looked at. Check it again before confirming.');
      const { id } = await first(c,
        `INSERT INTO bank_matches (kind, classification, note, client_request_id, request_hash, created_by) VALUES ($1, $2, $3, $4, $5, $6) RETURNING id`,
        [input.kind, input.classification, input.note, input.client_request_id, requestHash, actor.username]);
      for (const l of planned.lines) {
        await c.query('INSERT INTO bank_match_items (match_id, bank_transaction_id, face, amount, fee) VALUES ($1, $2, $3, $4, $5)',
          [id, l.id, l.face, fromMinor(l.alloc), l.share === undefined ? null : fromMinor(l.share)]);
      }
      for (const r of planned.records) {
        await c.query(`INSERT INTO bank_match_items (match_id, ${r.what === 'payment' ? 'payment_id' : 'finance_entry_id'}, amount, fee) VALUES ($1, $2, $3, $4)`,
          [id, r.id, fromMinor(r.alloc), r.fee === null || r.fee === undefined ? null : fromMinor(r.fee)]);
      }
      await applyFees(c, planned.records.filter((r) => r.what === 'payment').map((r) => r.id), id, actor);
      await audit(c, 'BANK_MATCHED', id, actor, {
        kind: input.kind, classification: input.classification, note: input.note,
        lines: planned.lines.map((l) => [l.id, fromMinor(l.alloc)]), records: planned.records.map((r) => [r.what, r.id, fromMinor(r.alloc)]),
      });
      // The balance rule of the database runs now, so that a refusal is answered to this request.
      await c.query('SET CONSTRAINTS ALL IMMEDIATE');
      return { created: true, match: await one(c, id) };
    });
  }

  async function reverse(id, body, actor) {
    const reason = maskNote(V.text(body.reason, 'Why it is unmatched', 1000, { required: true }));
    if (reason.length < 5) throw invalid('Enter the reason for undoing the match (at least 5 characters).', 'reason');
    return transaction(async (c) => {
      await lockReconciliation(c);
      const match = await first(c, 'SELECT id, reversed_at FROM bank_matches WHERE id = $1', [id]);
      if (!match) refuse(404, 'MATCH_NOT_FOUND', 'No such match.');
      if (match.reversed_at) return { created: false, match: await one(c, id) };
      const items = await rowsOf(c, 'SELECT payment_id, finance_entry_id, bank_transaction_id FROM bank_match_items WHERE match_id = $1', [id]);
      const ids = (key) => items.map((i) => i[key]).filter(Boolean);
      await lockRows(c, { payments: ids('payment_id'), expenses: ids('finance_entry_id'), lines: ids('bank_transaction_id') });
      await c.query('UPDATE bank_matches SET reversed_at = now(), reversed_by = $2, reversal_reason = $3 WHERE id = $1', [id, actor.username, reason]);
      await applyFees(c, ids('payment_id'), id, actor);
      await audit(c, 'BANK_UNMATCHED', id, actor, { reason });
      return { created: true, match: await one(c, id) };
    });
  }

  // Newest first, a page at a time, so that any match however old can be reached. Those unmatched are kept and shown with
  // their reason.
  async function list(query = {}) {
    const before = V.whole(query.before, 'before', 1, 999999999);
    const found = await describe(pool, 'WHERE ($1::int IS NULL OR m.id < $1) ORDER BY m.id DESC LIMIT 101', [before]);
    return { matches: found.slice(0, 100), more: found.length > 100 };
  }

  return { preview, create, reverse, list };
}

module.exports = { createMatchRepository, matchInput, allocate, shareFees };
