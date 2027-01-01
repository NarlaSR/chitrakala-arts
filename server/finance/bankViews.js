'use strict';
// ARCH-POS-01 (POS-11): what the owner sees of reconciliation. Read only. Every state is worked out from the live matches,
// every suggestion says why, and nothing here matches anything.
const V = require('../invoicing/validate');
const { fromMinor } = require('../invoicing/money');
const { BUSINESS_TIME_ZONE } = require('../sales/repository');
const { signed } = require('./amounts');
const { normalReference, isFeeOn } = require('./bankStatement');
const { explains, disputeText } = require('./lineRules');
const { dayText } = require('./amounts');

const rowsOf = async (q, sql, params) => (await q.query(sql, params)).rows;
const LOCAL = (column) => `(${column} AT TIME ZONE '${BUSINESS_TIME_ZONE}')::date::text`;
const add = (list, pick) => list.reduce((a, x) => a + pick(x), 0);
const money = (minor) => `$${fromMinor(Math.abs(minor))}`;
const days = (from, to) => Math.round((Date.parse(to) - Date.parse(from)) / 86400000);
const apart = (n) => (n === 0 ? 'on the same day' : `${Math.abs(n)} day(s) ${n > 0 ? 'later' : 'earlier'}`);
const out = fromMinor;

function period(query) {
  const from = V.date(query.from, 'From', { required: true });
  const to = V.date(query.to, 'To', { required: true });
  if (from > to) throw V.invalid('The period ends before it starts.', 'to');
  return { from, to };
}

// Every statement line with what live matches use of it.
async function allLines(q, { from, to } = {}) {
  const rows = await rowsOf(q,
    `SELECT t.id, t.source, t.account_ref, t.txn_date::text AS date, t.description, t.external_reference AS reference, t.batch_ref, t.amount, t.fee_amount, t.line_type,
            t.status AS stored, t.exclude_reason, t.note, t.import_id, t.created_at AS made,
            coalesce(sum(i.amount) FILTER (WHERE i.face = 'GROSS' AND m.id IS NOT NULL), 0) AS used_gross,
            coalesce(sum(i.amount) FILTER (WHERE i.face = 'NET' AND m.id IS NOT NULL), 0) AS used_net,
            coalesce(sum(i.amount) FILTER (WHERE i.face = 'GROSS' AND m.kind IN ('NO_RECORD', 'OFFSET')), 0) AS used_aside,
            coalesce(array_agg(DISTINCT m.id) FILTER (WHERE m.id IS NOT NULL), '{}') AS matches,
            max(m.classification) AS classification,
            max(m.note) FILTER (WHERE m.kind IN ('NO_RECORD', 'OFFSET')) AS aside_note
       FROM bank_transactions t
       LEFT JOIN bank_match_items i ON i.bank_transaction_id = t.id
       LEFT JOIN bank_matches m ON m.id = i.match_id AND m.reversed_at IS NULL
      WHERE ($1::date IS NULL OR t.txn_date >= $1) AND ($2::date IS NULL OR t.txn_date <= $2)
      GROUP BY t.id ORDER BY t.txn_date DESC, t.id DESC`, [from || null, to || null]);
  return rows.map((r) => {
    const gross = signed(r.amount);
    const fee = signed(r.fee_amount);
    const net = gross - (fee || 0);
    const used = signed(r.used_gross);
    const aside = signed(r.used_aside);
    const settled = signed(r.used_net);
    const excluded = r.stored === 'EXCLUDED';
    const left = excluded ? 0 : gross - used;
    const state = excluded ? 'EXCLUDED' : left === 0 ? (aside === used && aside !== 0 ? 'SET_ASIDE' : 'MATCHED') : used === 0 ? 'UNMATCHED' : 'PARTIAL';
    const review = left === 0 || r.source !== 'CHASE' ? null
      : r.line_type === 'CHARGEBACK' ? 'CHARGEBACK' : r.line_type === 'FEE' || (isFeeOn(r.description) && gross < 0) ? 'FEE_NOT_RECORDED'
        : r.line_type === 'ADJUSTMENT' && gross < 0 ? 'UNEXPLAINED_DEDUCTION' : null;
    return {
      id: r.id, source: r.source, account: r.account_ref, date: r.date, description: r.description, reference: r.reference, batch: r.batch_ref, type: r.line_type,
      note: r.note, made: r.made, import_id: r.import_id, matches: r.matches, classification: r.classification, exclude_reason: r.exclude_reason, aside_note: r.aside_note,
      minor: { gross, fee, net, used, left, aside, settled, net_left: excluded || r.source !== 'CHASE' ? 0 : net - settled },
      state, review,
    };
  });
}

const shownLine = (l) => ({
  id: l.id, source: l.source, account: l.account, date: l.date, description: l.description, reference: l.reference, batch: l.batch, type: l.type, note: l.note,
  import_id: l.import_id, matches: l.matches, classification: l.classification, exclude_reason: l.exclude_reason, state: l.state, review: l.review,
  amount: out(l.minor.gross), fee: out(l.minor.fee), net: l.source === 'CHASE' ? out(l.minor.net) : null, matched: out(l.minor.used), unmatched: out(l.minor.left),
  settlement: l.source !== 'CHASE' || l.state === 'EXCLUDED' || l.minor.net === 0 ? null : l.minor.net_left === 0 ? 'SETTLED' : l.minor.settled === 0 ? 'AWAITING_DEPOSIT' : 'PARTLY_SETTLED',
  net_unsettled: l.source === 'CHASE' ? out(l.minor.net_left) : null,
});

// Recorded money that no statement line accounts for in full.
async function openRecords(q) {
  const payments = await rowsOf(q,
    `SELECT p.id, p.sale_id, p.kind, p.method, p.amount, p.status, p.reference, p.fee_amount, p.fee_estimated, p.client_request_id,
            ${LOCAL('p.received_at')} AS date, s.customer_name,
            coalesce((SELECT sum(i.amount) FROM bank_match_items i JOIN bank_matches m ON m.id = i.match_id AND m.reversed_at IS NULL WHERE i.payment_id = p.id), 0) AS used
       FROM payments p JOIN sales s ON s.id = p.sale_id WHERE p.status <> 'VOID' ORDER BY p.received_at DESC, p.id DESC`, []);
  const entries = await rowsOf(q,
    `SELECT e.id, e.nature, e.category, e.description, e.vendor, e.reference, e.paid_from, e.amount, e.entry_date::text AS date,
            coalesce((SELECT sum(i.amount) FROM bank_match_items i JOIN bank_matches m ON m.id = i.match_id AND m.reversed_at IS NULL WHERE i.finance_entry_id = e.id), 0) AS used
       FROM finance_entries e
      WHERE e.kind = 'EXPENSE' AND e.reverses_id IS NULL AND NOT EXISTS (SELECT 1 FROM finance_entries r WHERE r.reverses_id = e.id)
      ORDER BY e.entry_date DESC, e.id DESC`, []);
  return {
    payments: payments.map((p) => {
      const total = p.kind === 'REFUND' ? -signed(p.amount) : signed(p.amount);
      return { ...p, total, used: signed(p.used), left: total - signed(p.used) };
    }).filter((p) => p.left !== 0),
    // An entry without a dollar amount cannot be matched yet; it is listed so that it is not forgotten.
    expenses: entries.map((e) => {
      const total = e.amount === null ? null : (e.nature === 'OWNER_FUNDING' ? signed(e.amount) : -signed(e.amount));
      return { ...e, total, used: signed(e.used), left: total === null ? null : total - signed(e.used) };
    }).filter((e) => e.left !== 0),
  };
}

const shownPayment = (p) => ({
  id: p.id, sale_id: p.sale_id, kind: p.kind, method: p.method, date: p.date, reference: p.reference, customer: p.customer_name, verified: p.status === 'VERIFIED',
  amount: out(p.total), unmatched: out(p.left), partly: p.used !== 0, fee_estimated: p.fee_estimated, fee_actual: p.fee_amount,
});
const shownExpense = (e) => ({
  id: e.id, date: e.date, description: e.description, vendor: e.vendor, reference: e.reference, nature: e.nature, category: e.category, paid_from: e.paid_from,
  amount: out(e.total), unmatched: out(e.left), partly: e.used !== 0,
});

// ─── suggestions ──────────────────────────────────────────────────────────
const inText = (line, reference) => {
  const wanted = normalReference(reference);
  return wanted.length >= 4 && (normalReference(line.reference) === wanted || normalReference(line.description).includes(wanted));
};

function suggestFor(line, lines, records) {
  const found = [];
  const offer = (strength, why, pick) => found.push({ strength, why, kind: 'RECORDS', lines: [line.id], payments: [], expenses: [], ...pick });
  const left = line.minor.left;
  const open = records.payments.filter((p) => Math.sign(p.left) === Math.sign(left));
  const spent = records.expenses.filter((e) => e.left !== null && Math.sign(e.left) === Math.sign(left) && e.paid_from !== 'OWNER_PERSONAL');

  if (line.source === 'CHASE') {
    const card = open.filter((p) => p.method === 'CHASE' && (line.type === 'SALE' ? p.kind !== 'REFUND' : p.kind === 'REFUND'));
    if (['SALE', 'REFUND', 'CHARGEBACK', 'ADJUSTMENT'].includes(line.type)) {
      for (const p of card) {
        const d = days(p.date, line.date);
        if (p.reference && inText(line, p.reference)) offer('STRONG', `The reference ${p.reference} is on both. ${p.left === left ? 'Same amount.' : `The record holds ${money(p.left)}.`}`, { payments: [p.id] });
        else if (p.left === left && d >= -1 && d <= 3) offer('LIKELY', `Same amount, taken ${apart(d)} by card.`, { payments: [p.id] });
        else if (p.left === left && d >= -3 && d <= 14) offer('POSSIBLE', `Same amount, but ${apart(d)}.`, { payments: [p.id] });
      }
      // One card transaction that paid several entries of the same sale.
      const bySale = new Map();
      for (const p of card.filter((x) => Math.abs(days(x.date, line.date)) <= 3)) bySale.set(p.sale_id, [...(bySale.get(p.sale_id) || []), p]);
      for (const [sale, list] of bySale) {
        if (list.length > 1 && add(list, (p) => p.left) === left) offer('LIKELY', `${list.length} entries of sale #${sale} add up to it.`, { payments: list.map((p) => p.id) });
      }
    }
    if (['FEE', 'ADJUSTMENT', 'CHARGEBACK'].includes(line.type)) {
      for (const e of spent.filter((x) => explains({ source: line.source, type: line.type, description: line.description, minor: line.minor.gross }, { ...x, what: 'expense' }))) {
        const d = days(e.date, line.date);
        // A fee row is normally recorded as an expense. A chargeback or deduction of the same amount may well be chance.
        if (e.left === left && Math.abs(d) <= 10) offer(line.type === 'FEE' ? 'LIKELY' : 'POSSIBLE', `Same amount as the expense recorded ${apart(-d)}.`, { expenses: [e.id] });
      }
    }
    return found;
  }

  // A bank line.
  for (const p of open) {
    const d = days(p.date, line.date);
    if (p.method === 'ZELLE' && p.reference && inText(line, p.reference)) offer('STRONG', `The Zelle reference ${p.reference} appears on the bank line.${p.left === left ? '' : ` The record holds ${money(p.left)}.`}`, { payments: [p.id] });
    else if (p.method === 'ZELLE' && p.left === left && Math.abs(d) <= 3) offer('LIKELY', `Same amount by Zelle, ${apart(d)}.`, { payments: [p.id] });
    else if (p.method === 'CASH' && p.left === left && d >= 0 && d <= 14) offer('POSSIBLE', `Cash of the same amount, taken ${apart(-d)}.`, { payments: [p.id] });
    else if (p.method === 'CHASE' && d >= 0 && d <= 5) {
      const fee = signed(p.fee_amount !== null ? p.fee_amount : p.fee_estimated);
      if (p.left === left) offer('POSSIBLE', `Same amount as a card ${p.kind === 'REFUND' ? 'refund' : 'payment'}, ${apart(d)}.`, { payments: [p.id] });
      else if (fee && p.left - fee === left && p.used === 0) offer('POSSIBLE', `The card payment less its ${p.fee_amount !== null ? 'recorded' : 'estimated'} fee of ${money(fee)}. If you will bring in the card report, match this deposit to its card transactions instead.`, { payments: [p.id] });
    }
  }
  // Cash from a run of days put in the bank together.
  if (left > 0) {
    const cash = records.payments.filter((p) => p.method === 'CASH' && days(p.date, line.date) >= 0 && days(p.date, line.date) <= 14).sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : 0));
    let total = 0;
    for (let i = 0; i < cash.length; i += 1) {
      total += cash[i].left;
      const whole = i === cash.length - 1 || cash[i + 1].date !== cash[i].date;
      if (whole && i > 0 && total === left) offer('LIKELY', `Cash taken from ${dayText(cash[i].date)} to ${dayText(cash[0].date)} adds up to it (${i + 1} entries).`, { payments: cash.slice(0, i + 1).map((p) => p.id) });
    }
  }
  const bankLine = { source: 'BANK', description: line.description, minor: line.minor.gross };
  for (const e of spent.filter((x) => explains(bankLine, { ...x, what: 'expense' }))) {
    const d = days(e.date, line.date);
    if (e.reference && inText(line, e.reference)) offer('STRONG', `The reference ${e.reference} is on both.${e.left === left ? '' : ` The entry holds ${money(e.left)}.`}`, { expenses: [e.id] });
    else if (e.left === left && Math.abs(d) <= 5) offer('LIKELY', `Same amount as "${e.description}", ${apart(d)}.`, { expenses: [e.id] });
    else if (e.left === left && Math.abs(d) <= 30) offer('POSSIBLE', `Same amount as "${e.description}", but ${apart(d)}.`, { expenses: [e.id] });
  }
  // A deposit that pays out card transactions: by the processor's batch, which names them however late the deposit is, or
  // by their day, within a week.
  const card = lines.filter((l) => l.source === 'CHASE' && l.state !== 'EXCLUDED' && l.minor.net_left !== 0 && days(l.date, line.date) >= 0 && days(l.date, line.date) <= 60);
  const groups = new Map();
  for (const l of card) {
    for (const [key, label] of [[l.batch ? `b:${l.batch}` : null, `batch ${l.batch}`], [days(l.date, line.date) <= 7 ? `d:${dayText(l.date)}` : null, `transactions of ${dayText(l.date)}`]]) {
      if (!key) continue;
      if (!groups.has(key)) groups.set(key, { label, batch: key[0] === 'b', list: [] });
      groups.get(key).list.push(l);
    }
  }
  const already = new Set();
  for (const g of [...groups.values()].sort((a, b) => b.batch - a.batch)) {
    const ids = g.list.map((l) => l.id).sort((a, b) => a - b);
    if (add(g.list, (l) => l.minor.net_left) !== left || already.has(ids.join())) continue;
    already.add(ids.join());
    const gross = add(g.list, (l) => l.minor.gross);
    const fees = add(g.list, (l) => l.minor.fee || 0);
    found.push({
      strength: g.batch ? 'STRONG' : 'LIKELY', kind: 'SETTLEMENT', lines: [line.id, ...ids], payments: [], expenses: [],
      why: `Equals the net of ${ids.length} card transaction(s) of ${g.label}: ${gross < 0 ? '−' : ''}${money(gross)} less fees of ${money(fees)}.`,
    });
  }
  // The other side of a transfer between two accounts.
  for (const other of lines) {
    if (other.source === 'BANK' && other.account !== line.account && other.state === 'UNMATCHED' && other.minor.left === -left && Math.abs(days(line.date, other.date)) <= 3
      && disputeText(line.description) === disputeText(other.description)) {
      found.push({ strength: 'POSSIBLE', kind: 'OFFSET', lines: [line.id, other.id], payments: [], expenses: [], why: `The opposite amount on the account "${other.account}", ${apart(days(line.date, other.date))}.` });
    }
  }
  return found;
}

const RANK = { STRONG: 0, LIKELY: 1, POSSIBLE: 2 };

function createBankViews(pool) {
  // Lines that still need the owner, each with what it might be.
  async function workspace(query = {}) {
    const lines = await allLines(pool);
    const records = await openRecords(pool);
    const open = lines.filter((l) => l.state !== 'EXCLUDED' && l.minor.left !== 0);
    const find = V.text(query.find, 'Find', 100);
    const wanted = find ? find.toLowerCase() : '';
    const found = wanted ? open.filter((l) => `${l.date} ${dayText(l.date)} ${l.description} ${l.reference || ''} ${l.account} ${l.batch || ''} ${out(l.minor.gross)}`.toLowerCase().includes(wanted)) : open;
    // Card payments already matched straight to a bank deposit, which would leave their card line with nothing to pay.
    const straight = await rowsOf(pool,
      `SELECT DISTINCT p.sale_id, p.kind, p.amount, ${LOCAL('p.received_at')} AS date
         FROM payments p JOIN bank_match_items i ON i.payment_id = p.id JOIN bank_matches m ON m.id = i.match_id AND m.reversed_at IS NULL
         JOIN bank_match_items j ON j.match_id = m.id AND j.bank_transaction_id IS NOT NULL
         JOIN bank_transactions t ON t.id = j.bank_transaction_id AND t.source = 'BANK'
        WHERE p.method = 'CHASE'`, []);
    const hintFor = (l) => {
      if (l.source !== 'CHASE' || !['SALE', 'REFUND'].includes(l.type)) return null;
      const p = straight.find((x) => (x.kind === 'REFUND' ? -signed(x.amount) : signed(x.amount)) === l.minor.left && Math.abs(days(x.date, l.date)) <= 3);
      return p ? `Sale #${p.sale_id} has ${money(l.minor.left)} matched straight to a bank deposit. If this is it, unmatch that on the Matched tab, match this line to the sale, then match the deposit to this line.` : null;
    };
    // A deposit is open on its own figure; a card line also while its net is not yet settled.
    const shown = found.slice(0, 100).map((l) => {
      const suggestions = suggestFor(l, lines, records).sort((a, b) => RANK[a.strength] - RANK[b.strength]).slice(0, 5);
      const best = suggestions.filter((s) => suggestions[0] && s.strength === suggestions[0].strength);
      return { ...shownLine(l), suggestions, ambiguous: best.length > 1, hint: hintFor(l) };
    });
    return {
      lines: shown, open_lines: open.length, found_lines: found.length,
      // So that an empty list is not taken to mean the books agree with the bank.
      // "Set aside" on the screens is the EXCLUDED state; such a line was still imported.
      statement_lines: lines.length, set_aside_lines: lines.filter((l) => l.state === 'EXCLUDED').length,
      // Every open line can be chosen by hand, not only those listed above.
      choices: open.slice(0, 2000).map(shownLine),
      awaiting_deposit: lines.filter((l) => l.source === 'CHASE' && l.state !== 'EXCLUDED' && l.minor.net_left !== 0).slice(0, 2000).map(shownLine),
      payments: records.payments.slice(0, 2000).map(shownPayment),
      expenses: records.expenses.slice(0, 2000).map(shownExpense),
    };
  }

  async function lines(query) {
    const { from, to } = period(query);
    return { lines: (await allLines(pool, { from, to })).slice(0, 2000).map(shownLine) };
  }

  // The statements against the records, for lines dated in the period. All from one snapshot.
  async function summary(query) {
    const { from, to } = period(query);
    const client = await pool.connect();
    try {
      await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
      const found = await build(client, from, to);
      await client.query('COMMIT');
      return found;
    } catch (error) {
      await client.query('ROLLBACK').catch(() => {});
      throw error;
    } finally {
      client.release();
    }
  }

  async function build(q, from, to) {
    const lines = await allLines(q, { from, to });
    const accounts = new Map();
    for (const l of lines) {
      const key = `${l.source}|${l.account.toUpperCase()}`;
      if (!accounts.has(key)) accounts.set(key, { source: l.source, account: l.account, list: [] });
      accounts.get(key).list.push(l);
    }
    // Each line is in exactly one of matched, set aside, unresolved and excluded, to the cent; a part-matched line is split.
    const side = (list, sign) => {
      const mine = list.filter((l) => Math.sign(l.minor.gross) === sign);
      const total = add(mine, (l) => l.minor.gross);
      const excluded = add(mine.filter((l) => l.state === 'EXCLUDED'), (l) => l.minor.gross);
      const aside = add(mine, (l) => l.minor.aside);
      const matched = add(mine, (l) => l.minor.used) - aside;
      const unresolved = add(mine, (l) => l.minor.left);
      return { total: out(total), matched: out(matched), set_aside: out(aside), unresolved: out(unresolved), excluded: out(excluded), balances: total === matched + aside + unresolved + excluded };
    };
    const count = (list, state) => list.filter((l) => l.state === state).length;
    const perAccount = [...accounts.values()].map((a) => ({
      source: a.source, account: a.account, lines: a.list.length,
      counts: { unmatched: count(a.list, 'UNMATCHED'), partial: count(a.list, 'PARTIAL'), matched: count(a.list, 'MATCHED'), set_aside: count(a.list, 'SET_ASIDE'), excluded: count(a.list, 'EXCLUDED') },
      money_in: side(a.list, 1), money_out: side(a.list, -1),
    })).sort((a, b) => a.source.localeCompare(b.source) || a.account.localeCompare(b.account));

    const card = lines.filter((l) => l.source === 'CHASE' && l.state !== 'EXCLUDED');
    // A fee split off a chargeback or adjustment is counted with the fee rows, whatever kind it is stored as.
  const kindOf = (l) => (isFeeOn(l.description) ? 'FEE' : l.type);
  const ofType = (type) => add(card.filter((l) => kindOf(l) === type), (l) => l.minor.gross);
    const gross = add(card, (l) => l.minor.gross);
    const fees = add(card, (l) => l.minor.fee || 0);
    const net = add(card, (l) => l.minor.net);
    const settled = add(card, (l) => l.minor.settled);
    const unsettled = add(card, (l) => l.minor.net_left);
    const settlement = {
      transactions: card.length, sales: out(ofType('SALE')), refunds: out(ofType('REFUND')), chargebacks: out(ofType('CHARGEBACK')), fee_rows: out(ofType('FEE')),
      adjustments: out(ofType('ADJUSTMENT')), gross: out(gross), fees: out(fees), net: out(net), settled_by_deposits: out(settled), awaiting_deposit: out(unsettled),
      without_fee_figure: card.filter((l) => ['SALE', 'REFUND'].includes(l.type) && l.minor.fee === null).length,
      balances: gross - fees === net && net === settled + unsettled,
    };

    const records = await openRecords(q);
    const inPeriod = (x) => x.date >= from && x.date <= to;
    const group = (list) => ({ count: list.length, amount: out(add(list, (p) => p.left)) });
    const open = records.payments.filter(inPeriod);
    const outstanding = {
      card_payments: group(open.filter((p) => p.method === 'CHASE' && p.kind !== 'REFUND')),
      card_refunds: group(open.filter((p) => p.method === 'CHASE' && p.kind === 'REFUND')),
      zelle_received: group(open.filter((p) => p.method === 'ZELLE' && p.kind !== 'REFUND')),
      zelle_returned: group(open.filter((p) => p.method === 'ZELLE' && p.kind === 'REFUND')),
      cash_not_banked: group(open.filter((p) => p.method === 'CASH')),
      expenses: group(records.expenses.filter((e) => inPeriod(e) && e.left !== null && e.paid_from !== 'OWNER_PERSONAL' && e.nature !== 'OWNER_FUNDING')),
      // Money coming in, so it is never netted against spending.
      owner_money: group(records.expenses.filter((e) => inPeriod(e) && e.left !== null && e.nature === 'OWNER_FUNDING')),
      expenses_without_dollars: records.expenses.filter((e) => inPeriod(e) && e.left === null).length,
    };

    // Fees replaced by statement figures, dated by the payment they belong to.
    const [changes] = await rowsOf(q,
      `SELECT count(*)::int AS n, coalesce(sum(a.fee_after), 0) AS after, coalesce(sum(coalesce(a.fee_before, a.estimate)), 0) AS before,
              count(*) FILTER (WHERE coalesce(a.fee_before, a.estimate) IS NULL)::int AS without_before
         FROM bank_fee_adjustments a WHERE a.reversed_at IS NULL AND a.payment_date BETWEEN $1 AND $2`, [from, to]);
    return {
      from, to, accounts: perAccount, card: settlement, outstanding,
      fee_changes: { payments: changes.n, counted_before: changes.before, from_statements: changes.after, had_no_figure: changes.without_before },
      review: lines.filter((l) => l.review).map(shownLine),
    };
  }

  return { workspace, lines, summary };
}

// For the profit report: what the statements show that the figures may be missing.
async function statementOpenItems(q, from, to) {
  const all = await allLines(q, { from, to });
  const lines = all.filter((l) => l.state !== 'EXCLUDED' && l.minor.left !== 0);
  // Money out that is counted as no cost is listed with the reason given: set aside, classed without a record, or cancelled
  // out. A line the owner brought in again in its place, after setting it aside, stands for one such line, never for more.
  const asideAt = new Map((await rowsOf(q,
    `SELECT line::int AS id, max(a.created_at) AS at FROM sales_audit a, jsonb_array_elements_text(a.details->'lines') AS line
      WHERE a.action = 'STATEMENT_LINES_EXCLUDED' GROUP BY line`, [])).map((x) => [x.id, x.at]));
  const stoodFor = new Set();
  const replaced = (l) => {
    const twin = all.find((x) => !stoodFor.has(x.id) && x.state !== 'EXCLUDED' && x.id > l.id && x.import_id !== l.import_id && x.source === l.source
      && x.account === l.account && x.note && asideAt.has(l.id) && x.made >= asideAt.get(l.id)
      && x.date === l.date && x.minor.gross === l.minor.gross && x.description.toUpperCase() === l.description.toUpperCase() && (x.reference || '') === (l.reference || ''));
    if (twin) stoodFor.add(twin.id);
    return !!twin;
  };
  const excluded = all.filter((l) => l.state === 'EXCLUDED' && l.minor.gross < 0).filter((l) => !replaced(l))
    .map((l) => ({ line_id: l.id, date: l.date, description: l.description, amount: out(l.minor.gross), how: 'set aside', reason: l.exclude_reason }));
  const explained = all.filter((l) => l.state !== 'EXCLUDED' && l.minor.aside < 0)
    .map((l) => ({ line_id: l.id, date: l.date, description: l.description, amount: out(l.minor.aside), how: l.classification || 'CANCELLED_OUT', reason: l.aside_note }));
  const setAside = [...excluded, ...explained];
  // Rows that were never recorded at all, in the period of their own date; one without a date in every period up to the
  // import. They go only when the whole file is withdrawn and none of its lines is back in force.
  const files = await rowsOf(q,
    `SELECT i.id, i.file_name, i.summary, (i.created_at AT TIME ZONE '${BUSINESS_TIME_ZONE}')::date::text AS imported FROM bank_imports i
      WHERE jsonb_array_length(coalesce(i.summary->'left_out', '[]'::jsonb)) > 0
        AND NOT (EXISTS (SELECT 1 FROM sales_audit a WHERE a.action = 'STATEMENT_FILE_WITHDRAWN' AND a.entity = 'bank_import' AND a.entity_id = i.id::text)
             AND NOT EXISTS (SELECT 1 FROM bank_transactions t WHERE t.import_id = i.id AND t.status <> 'EXCLUDED'))
      ORDER BY i.id DESC`, []);
  const inPeriod = (date, imported) => (date ? (!from || date >= from) && (!to || date <= to) : !from || from <= imported);
  const leftOut = files.flatMap((f) => f.summary.left_out.filter((r) => inPeriod(r.date, f.imported))
    .map((r) => ({ import_id: f.id, file_name: f.file_name, row: r.row, unread: !!r.unread, kind: r.kind, amount: r.amount, text: r.text, reason: f.summary.left_out_reason })));
  const review = lines.filter((l) => l.review);
  const rest = lines.filter((l) => !l.review);
  return {
    review: review.map((l) => ({ line_id: l.id, date: l.date, description: l.description, review: l.review, amount: out(l.minor.left) })),
    set_aside_deductions: setAside.length,
    set_aside: setAside.slice(0, 50),
    left_out_rows: leftOut.length,
    // A row nobody could read is not explained by saying why it was left out: what it holds is not known.
    left_out_unexplained: leftOut.filter((r) => r.unread || !r.reason).length,
    left_out: leftOut.slice(0, 50),
    unexplained: {
      lines: rest.length, money_in: out(add(rest.filter((l) => l.minor.left > 0), (l) => l.minor.left)),
      money_out: out(-add(rest.filter((l) => l.minor.left < 0), (l) => l.minor.left)),
    },
  };
}

module.exports = { createBankViews, statementOpenItems, allLines, openRecords, suggestFor };
