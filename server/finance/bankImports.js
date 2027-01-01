'use strict';
// ARCH-POS-01 (POS-11): approving a statement file. Preview writes nothing. Approval reads the file again and records only
// what that preview showed. A line once recorded is never changed or deleted; it can only be set aside (excluded).
const V = require('../invoicing/validate');
const { fromMinor } = require('../invoicing/money');
const { clientRequestId } = require('../sales/input');
const { signed } = require('./amounts');
const S = require('./bankStatement');
const R = require('./redact');
const { dayText } = require('./amounts');

const { InvError, invalid } = V;
const refuse = (status, code, message, extra) => { throw new InvError(status, code, message, extra); };
const rowsOf = async (q, sql, params) => (await q.query(sql, params)).rows;
const first = async (q, sql, params) => (await rowsOf(q, sql, params))[0];
// Every change of reconciliation data takes this lock, so imports, matches and unmatches happen one after another.
const lockReconciliation = (c) => c.query("SELECT pg_advisory_xact_lock(hashtext('pos01-reconcile'))");
// Held rows are not recorded unless the owner says each is a separate transaction, with why.
const WITHDRAWN = "EXISTS (SELECT 1 FROM sales_audit a WHERE a.action = 'STATEMENT_FILE_WITHDRAWN' AND a.entity = 'bank_import' AND a.entity_id = i.id::text)";
const HELD = ['ALREADY', 'REPEATED', 'POSSIBLE_DUPLICATE', 'CONFLICT', 'OTHER_ACCOUNT'];

// Column names whose values are about a person or an account: never offered back as kinds of row.
const PERSONAL = /holder|name|customer|payer|payee|e-?mail|phone|address|account|routing|ssn|tax ?id|card ?(number|no\b|#)/i;

// A row, or the fee split off a row.
const rowKey = (row, feePart) => `${row}${feePart ? 'f' : ''}`;

function fileInput(body) {
  const source = V.oneOf(body.source, 'Kind of statement', ['BANK', 'CHASE']);
  const content = body.content;
  if (typeof content !== 'string') throw invalid('Choose a CSV file.', 'content');
  return { source, content };
}

function previewInput(body) {
  const file = fileInput(body);
  const account = S.plain(V.text(body.account, 'Account name', 60, { required: true }));
  if (R.holdsFullNumber(account)) refuse(400, 'FULL_NUMBER', 'Give the account a name without its number. The last 4 digits go in their own box.');
  const last4 = String(body.account_last4 === undefined || body.account_last4 === null ? '' : body.account_last4).trim();
  if (!/^\d{4}$/.test(last4)) throw invalid('Give the last 4 digits of the account or merchant number.', 'account_last4');
  const parsed = S.parseCsv(file.content);
  const mapping = S.mappingInput(body.mapping, parsed.header, file.source);
  // The file's own account numbers: held in memory only, to check the account and to cut them out of other columns.
  const own = mapping.account ? [...new Set(parsed.rows.map((r) => r.values[mapping.account]).filter(Boolean))] : [];
  if (new Set(own.map((v) => S.plain(v).toUpperCase())).size > 1) refuse(400, 'SEVERAL_ACCOUNTS', 'This file holds more than one account. Export each account separately.');
  const inFile = own.length ? own[0].replace(/\D/g, '').slice(-4) : '';
  if (inFile.length === 4 && inFile !== last4) refuse(400, 'OTHER_ACCOUNT_IN_FILE', `This file is of the account ending ${inFile}, not ${last4}.`);
  const name = V.text(body.file_name, 'File name', 255);
  return { ...file, account, last4, own, parsed, mapping, file_name: name === null || name === undefined ? name : R.maskFileName(name, own) };
}

// One account is one source and one last four digits. The name is a label: the first one given is kept, so that typing
// another name cannot open a second set of books for the same account.
async function accountFor(q, input) {
  const known = await rowsOf(q,
    'SELECT DISTINCT ON (account_last4) account_last4 AS last4, account_ref AS name FROM bank_imports WHERE source = $1 ORDER BY account_last4, id', [input.source]);
  const mine = known.find((a) => a.last4 === input.last4);
  // Another name on the same digits may be a second account, whose rows would be taken for this one's. It is refused.
  if (mine && mine.name.toUpperCase() !== input.account.toUpperCase()) {
    refuse(409, 'ACCOUNT_AMBIGUOUS', `The account ending ${mine.last4} is recorded as "${mine.name}". If this file is of that account, choose it from the list. Two accounts with the same last 4 digits are not supported, so a second one cannot be imported.`);
  }
  if (mine) return { name: mine.name, last4: input.last4, is_new: false, others: [] };
  const taken = known.find((a) => a.name.toUpperCase() === input.account.toUpperCase());
  if (taken) refuse(409, 'ACCOUNT_NAME_TAKEN', `The account ending ${taken.last4} is already called "${taken.name}". Check the last 4 digits, or give this account another name.`);
  return { name: input.account, last4: input.last4, is_new: true, others: known };
}

// Nothing that may be an account number is shown, stored or logged from a description, reference or other kept column.
// In a row that is no transaction the date and money columns are only words too, and are kept with the file.
const WORD_COLUMNS = ['description', 'reference', 'batch', 'posted', 'currency', 'type'];
const FIGURE_COLUMNS = ['date', 'amount', 'debit', 'credit', 'fee', 'net'];
async function refuseUnverifiedNumbers(q, input, rows) {
  const verified = (await rowsOf(q, "SELECT reference FROM payments WHERE status <> 'VOID' AND reference IS NOT NULL AND length(reference) >= 7", [])).map((x) => x.reference);
  const bad = new Map(); // column -> rows
  for (const key of [...WORD_COLUMNS, ...FIGURE_COLUMNS]) {
    const words = WORD_COLUMNS.includes(key);
    const name = input.mapping[key];
    if (!name) continue;
    const column = R.maskEvery(name);
    if (R.holdsUnverified(R.maskText(name), verified)) bad.set(column, []);
    for (const r of rows.filter((x) => words || !x.transaction)) {
      if (R.holdsUnverified(r.raw[R.maskText(name)] || '', verified)) bad.set(column, [...(bad.get(column) || []), r.row]);
    }
  }
  if (!bad.size) return;
  const where = [...bad].map(([column, at]) => `column "${column}"${at.length ? `, row(s) ${[...new Set(at)].slice(0, 10).join(', ')}` : ' heading'}`).join('; ');
  refuse(400, 'UNVERIFIED_NUMBERS', `Long numbers that cannot be told from account numbers are in ${where}. In the CSV file, replace each with its last 4 digits or remove it, then import again. A payment reference already recorded here is accepted.`);
}

function applyInput(body) {
  const include = body.include === undefined || body.include === null ? [] : body.include;
  if (!Array.isArray(include) || include.length > S.MAX_ROWS) throw invalid('Unreadable choice of rows.', 'include');
  const chosen = new Map();
  for (const item of include) {
    const row = V.whole(item && item.row, 'Row', 2, S.MAX_ROWS + 1, { required: true });
    const reason = V.text(item.reason, `Why row ${row} is a separate transaction`, 500, { required: true });
    if (reason.length < 5) throw invalid(`Enter the reason row ${row} is a separate transaction (at least 5 characters).`, 'include');
    chosen.set(rowKey(row, item.fee_part === true), R.maskNote(reason));
  }
  return {
    ...previewInput(body), include: chosen,
    leave_out_errors: body.leave_out_errors === true,
    leave_out_reason: R.maskNote(V.text(body.leave_out_reason, 'Why the unreadable rows are left out', 500)),
    new_account: body.new_account === true,
    expected_hash: V.text(body.expected_hash, 'Preview', 64, { required: true }),
    client_request_id: clientRequestId(body.client_request_id),
  };
}

// The rows of the file, each with what would happen to it and why.
async function assess(q, input, today) {
  const account = await accountFor(q, input);
  const rows = input.parsed.rows.flatMap((r) => {
    const { feeTransaction, ...read_ } = S.readRow(r, input.mapping, input.source, today, input.own);
    return feeTransaction ? [read_, { row: read_.row, raw: read_.raw, transaction: feeTransaction, feePart: true }] : [read_];
  });
  await refuseUnverifiedNumbers(q, input, rows);
  const read = rows.filter((r) => r.transaction);
  const dates = read.map((r) => r.transaction.date).sort();
  const references = [...new Set(read.map((r) => S.normalReference(r.transaction.reference)).filter(Boolean))];
  const existing = read.length ? (await rowsOf(q,
    `SELECT t.id, t.account_ref, t.account_last4, t.txn_date::text AS date, t.amount, t.fee_amount, t.line_type, t.description, t.external_reference, t.status, t.raw, i.mapping
       FROM bank_transactions t LEFT JOIN bank_imports i ON i.id = t.import_id
      WHERE t.source = $1 AND (t.txn_date BETWEEN $2 AND $3 OR upper(regexp_replace(coalesce(t.external_reference, ''), '\\s', '', 'g')) = ANY($4))
      ORDER BY t.id`, [input.source, dates[0], dates[dates.length - 1], references])).map((x) => ({
    ...x, amount: signed(x.amount), fee: signed(x.fee_amount), type: x.line_type, reference: x.external_reference, excluded: x.status === 'EXCLUDED',
    // Read with other columns, the same money can carry another reference or other words.
    reread: !!x.mapping && columnsRead(x.mapping) !== columnsRead(maskMapping(input.mapping)),
    resigned: !!x.mapping && signsRead(x.mapping) !== signsRead(maskMapping(input.mapping)),
  })) : [];

  // Lines this very file made before, read with other columns: the row number says which money it is, whatever the columns say.
  const sameFile = (await rowsOf(q,
    `SELECT t.id, t.account_ref, t.account_last4, t.txn_date::text AS date, t.amount, t.description, t.status, t.source_row, i.mapping
       FROM bank_transactions t JOIN bank_imports i ON i.id = t.import_id WHERE i.source = $1 AND i.file_sha256 = $2 AND t.status <> 'EXCLUDED' ORDER BY t.id`,
    [input.source, S.sha(input.content)])).filter((x) => readAs(x.mapping) !== readAs(maskMapping(input.mapping)))
    .map((x) => ({ ...x, amount: signed(x.amount), excluded: false }));

  const mine = existing.filter((x) => x.account_last4 === account.last4);
  const others = existing.filter((x) => x.account_last4 !== account.last4 && !x.excluded);
  const byKey = new Map();
  for (const x of mine) {
    const key = S.identity(input.source, account.last4, x);
    if (!byKey.has(key)) byKey.set(key, []);
    byKey.get(key).push(x);
  }
  // Lines in force stand for rows before lines that were set aside, so a replacement is found again as itself.
  for (const list of byKey.values()) list.sort((a, b) => Number(a.excluded) - Number(b.excluded) || a.id - b.id);

  // First the rows that are plainly recorded already, so that what they stand for is not offered twice as "similar".
  const seen = new Map();
  const claimed = new Set();
  const out = rows.map((r) => {
    if (r.error) return { row: r.row, state: 'ERROR', why: r.error, raw: r.raw };
    if (r.ignored) return { row: r.row, state: 'IGNORED', why: r.ignored, raw: r.raw, kind: r.kind, explain: !S.payoutKind(r.kind) };
    const t = r.transaction;
    const key = S.identity(input.source, account.last4, t);
    const nth = seen.get(key) || 0;
    seen.set(key, nth + 1);
    const base = { row: r.row, feePart: !!r.feePart, raw: r.raw, transaction: t, key, nth };
    const match = (byKey.get(key) || [])[nth];
    if (!match) return { ...base, state: 'NEW' };
    claimed.add(match.id);
    if (match.excluded) {
      return { ...base, state: 'ALREADY', existing: match, why: 'Recorded before, and excluded. Restore that line, or, if it was recorded wrongly, record this row in its place.' };
    }
    if (t.fee !== null && match.fee !== t.fee && !(match.fee === null && t.fee === 0)) {
      const was = match.fee === null ? 'without a fee' : `with a fee of $${fromMinor(match.fee)}`;
      return { ...base, state: 'CONFLICT', existing: match, why: `This transaction is recorded ${was}; this file says $${fromMinor(t.fee)}. To take this figure, set the recorded line aside, then record this row.` };
    }
    return { ...base, state: 'ALREADY', existing: match, why: 'Recorded before.' };
  });

  const inFile = new Map(); // reference -> first row that used it
  for (const r of out) {
    if (!r.transaction) continue;
    const t = r.transaction;
    const reference = S.normalReference(t.reference);
    const earlier = reference ? inFile.get(reference) : undefined;
    if (reference && earlier === undefined) inFile.set(reference, r);
    if (r.state !== 'NEW') continue;
    const held = (state, why, found = null) => Object.assign(r, { state, why, existing: found });
    if (reference && r.nth > 0) { held('REPEATED', 'This file has the same row, with the same reference, more than once.'); continue; }
    // Looked for among all recorded lines, also those another row of this file stands for.
    const reused = reference && mine.find((x) => S.normalReference(x.reference) === reference && (x.type || '') === (t.type || '')
      && S.isFeeOn(x.description) === S.isFeeOn(t.description) && (x.date !== t.date || x.amount !== t.amount));
    if (reused) { held('CONFLICT', `The reference is already recorded for $${fromMinor(reused.amount)} on ${dayText(reused.date)}.`, reused); continue; }
    const before = sameFile.find((x) => !claimed.has(x.id) && x.source_row === r.row && S.isFeeOn(x.description) === S.isFeeOn(t.description));
    if (before) {
      claimed.add(before.id);
      held('POSSIBLE_DUPLICATE', 'This row of this file is already recorded, read with other columns.', before);
      continue;
    }
    // The kind of row is not compared: the same money read with another column or meaning is still the same money.
    const similar = mine.find((x) => !claimed.has(x.id) && (x.amount === t.amount || (x.resigned && x.amount === -t.amount && x.date === t.date
      && S.plain(x.description).toUpperCase() === S.plain(t.description).toUpperCase())) && ((x.date === t.date
      && (x.reread || !reference || !x.reference || S.normalReference(x.reference) === reference))
      // Another export read by another date column: the posting date and the transaction date are days apart.
      || (x.reread && Math.abs(Date.parse(x.date) - Date.parse(t.date)) <= 7 * 86400000 && S.plain(x.description).toUpperCase() === S.plain(t.description).toUpperCase())));
    if (similar) {
      claimed.add(similar.id);
      held('POSSIBLE_DUPLICATE', 'A line with this date and amount is recorded with a different description or reference. It may be the same transaction.', similar);
      continue;
    }
    // The same money under another account: the same date and amount with the same reference or words, and for an account
    // not seen before the date and amount alone, in case its digits were mistyped.
    const elsewhere = others.find((x) => x.date === t.date && x.amount === t.amount && (account.is_new
      || (reference && S.normalReference(x.reference) === reference) || S.plain(x.description).toUpperCase() === S.plain(t.description).toUpperCase()));
    if (elsewhere) held('OTHER_ACCOUNT', `A line like this is recorded under the account "${elsewhere.account_ref}" (ending ${elsewhere.account_last4}).`, elsewhere);
  }

  // The fee split off a row goes where its row goes: never on its own while the row is held, and never beside the
  // recorded line of that same row when it already carries the fee.
  for (let i = 1; i < out.length; i += 1) {
    const r = out[i];
    if (!r.feePart || (r.state === 'ALREADY' && !r.existing.excluded)) continue;
    const parent = out[i - 1];
    if (parent.state === 'NEW') continue;
    const e = parent.existing || null;
    const recorded = parent.state === 'ALREADY' && !e.excluded;
    const carried = recorded && e.fee ? e : null;
    if (carried) {
      Object.assign(r, {
        state: carried.fee === -r.transaction.amount ? 'ALREADY' : 'CONFLICT', existing: carried, follows: true,
        why: carried.fee === -r.transaction.amount ? 'The recorded line already carries this fee.'
          : `The recorded line carries a fee of $${fromMinor(carried.fee)}; this file says $${fromMinor(-r.transaction.amount)}. Set that line aside first.`,
      });
    } else if (!recorded) {
      Object.assign(r, { state: parent.state, existing: r.existing || e, follows: true, why: `It is the fee of row ${r.row} above and is recorded with it.` });
    }
  }

  // Different rows that share a reference are recorded, and the owner is told to look.
  const shared = new Map();
  for (const r of out) {
    const reference = r.state === 'NEW' ? S.normalReference(r.transaction.reference) : '';
    if (reference) shared.set(reference, [...(shared.get(reference) || []), r]);
  }
  for (const list of shared.values()) if (list.length > 1) for (const r of list) r.why = 'Another new row of this file has the same reference.';

  // Identical rows that will both be recorded are real transactions, but the owner is told.
  const identical = new Map();
  for (const r of out) if (r.state === 'NEW') identical.set(r.key, (identical.get(r.key) || 0) + 1);
  for (const r of out) if (r.state === 'NEW' && identical.get(r.key) > 1) r.why = `${identical.get(r.key)} identical rows: each is recorded as its own transaction.`;

  const count = (state) => out.filter((r) => r.state === state).length;
  // Rows nobody can read that no file of this account lists yet: they are recorded even when nothing else is new.
  const listed = new Set((await rowsOf(q,
    `SELECT x->>'text' AS text FROM bank_imports i, jsonb_array_elements(coalesce(i.summary->'left_out', '[]'::jsonb)) x
      WHERE i.source = $1 AND i.account_last4 = $2 AND NOT (${WITHDRAWN} AND NOT EXISTS (SELECT 1 FROM bank_transactions t WHERE t.import_id = i.id AND t.status <> 'EXCLUDED'))`,
    [input.source, account.last4])).map((x) => x.text));
  const unreadNew = out.filter((r) => r.state === 'ERROR' && !listed.has(leftText(r))).length;
  const summary = {
    rows: out.length, new: count('NEW'), already: count('ALREADY'), held: out.filter((r) => HELD.includes(r.state) && r.state !== 'ALREADY').length,
    errors: count('ERROR'), unread_new: unreadNew, ignored: count('IGNORED'), to_explain: out.filter((r) => r.explain).length, from: dates[0] || null, to: dates[dates.length - 1] || null,
    money_in: fromMinor(out.filter((r) => r.state === 'NEW' && r.transaction.amount > 0).reduce((a, r) => a + r.transaction.amount, 0)),
    money_out: fromMinor(-out.filter((r) => r.state === 'NEW' && r.transaction.amount < 0).reduce((a, r) => a + r.transaction.amount, 0)),
    fees: fromMinor(out.filter((r) => r.state === 'NEW').reduce((a, r) => a + (r.transaction.fee || 0), 0)),
  };
  const content_hash = S.sha(input.content);
  const hash = S.sha([content_hash, input.mapping, input.source, account.name, account.last4, account.is_new, out.map((r) => [r.row, r.state, r.existing ? r.existing.id : null])]);
  const before = await first(q, 'SELECT id, created_at, account_ref, account_last4 FROM bank_imports WHERE source = $1 AND file_sha256 = $2 ORDER BY id LIMIT 1', [input.source, content_hash]);
  return { rows: out, summary, hash, content_hash, account, same_file_imported: before || null };
}

// The columns a file was read with, to tell whether a later reading used others.
const READ_WITH = ['date', 'date_format', 'description', 'amount', 'debit', 'credit', 'reference', 'account'];
const columnsRead = (mapping) => JSON.stringify(READ_WITH.map((k) => mapping[k] || ''));
// And how signs were read. For the very same file the kinds of row count as well.
const SIGNS = ['debit_sign', 'fee_sign', 'refund_sign', 'fee_row_sign'];
const signsRead = (mapping) => JSON.stringify(SIGNS.map((k) => mapping[k] || ''));
const readAs = (mapping) => columnsRead(mapping) + signsRead(mapping) + JSON.stringify(Object.entries(mapping.types || {}).sort());
// The mapping as it is kept: column names and kinds of row come from the file, so numbers in them are cut too.
const maskMapping = (m) => Object.fromEntries(Object.entries(m).map(([k, v]) => [k, k === 'types'
  ? Object.fromEntries(Object.entries(v).map(([name, kind]) => [R.maskText(name), kind])) : typeof v === 'string' ? R.maskText(v) : v]));

// A row that is left out, as it is kept with the file and listed in the reports of its period.
const leftText = (r) => Object.values(r.raw).filter(Boolean).join(' · ').slice(0, 200);
const leftOut = (r, mapping, today) => {
  const date = S.readDate(r.raw[R.maskText(mapping.date)] || '', mapping.date_format);
  return {
  unread: r.state === 'ERROR',
  // A date that cannot be read, or cannot be right, is none: the row is then listed in every period up to the import.
  date: date && date >= '2000-01-01' && date <= today ? date : null,
  row: r.row, kind: r.kind ? R.maskEvery(r.kind) : null, why: r.why,
  amount: String(r.raw[R.maskText(mapping.amount || mapping.debit || '')] || r.raw[R.maskText(mapping.credit || '')] || '').slice(0, 30),
  text: leftText(r),
  };
};

const shown = (r) => ({
  row: r.row, fee_part: !!r.feePart, follows: !!r.follows, state: r.state, why: r.why || null,
  ...(r.transaction ? {
    date: r.transaction.date, amount: fromMinor(r.transaction.amount), fee: fromMinor(r.transaction.fee), type: r.transaction.type,
    description: r.transaction.description, reference: r.transaction.reference, batch: r.transaction.batch,
  } : { text: Object.values(r.raw).filter(Boolean).join(' · ').slice(0, 200) }),
  ...(r.existing ? { existing: { id: r.existing.id, date: r.existing.date, amount: fromMinor(r.existing.amount), description: r.existing.description, excluded: r.existing.excluded } } : {}),
});

function createImportRepository(core) {
  const { pool, transaction, businessDate } = core;
  const audit = (q, action, entity, id, actor, details) => q.query(
    'INSERT INTO sales_audit (action, sale_id, entity, entity_id, details, created_by) VALUES ($1, NULL, $2, $3, $4, $5)',
    [action, entity, String(id), JSON.stringify(details), actor.username]);

  // The column names and what they probably mean, for the owner to confirm.
  async function columns(body) {
    const file = fileInput(body);
    const parsed = S.parseCsv(file.content);
    const mapping = S.suggestMapping(parsed.header, file.source);
    const typeValues = mapping.type ? [...new Set(parsed.rows.map((r) => r.values[mapping.type]).filter(Boolean))].slice(0, 100) : [];
    // No row of the file is sent back. Values are offered for naming kinds of row, never from a column about a person or an
    // account, and none that holds a long number.
    return {
      header: parsed.header, rows: parsed.rows.length, suggested: mapping,
      suggested_types: Object.fromEntries(typeValues.filter((v) => !R.holdsFullNumber(v)).map((v) => [v, S.guessType(v)])),
      // The distinct values of every short column, so the kinds can be named whichever column the owner picks.
      values: Object.fromEntries(parsed.header.map((h) => [h, [...new Set(parsed.rows.map((r) => r.values[h]).filter(Boolean))]])
        .filter(([h, v]) => !PERSONAL.test(h) && v.length <= 25 && !v.some((x) => R.holdsFullNumber(x)))),
    };
  }

  async function preview(body) {
    const input = previewInput(body);
    const found = await assess(pool, input, await businessDate(pool));
    return {
      hash: found.hash, summary: found.summary, same_file_imported: found.same_file_imported, account: found.account,
      rows: found.rows.map(shown),
    };
  }

  const importView = (q, id) => first(q,
    `SELECT i.id, i.source, i.account_ref, i.account_last4, i.file_name, i.summary, i.created_at, i.created_by,
            count(t.id)::int AS lines, count(t.id) FILTER (WHERE t.status = 'EXCLUDED')::int AS excluded
       FROM bank_imports i LEFT JOIN bank_transactions t ON t.import_id = i.id WHERE i.id = $1 GROUP BY i.id`, [id]);

  async function apply(body, actor) {
    const input = applyInput(body);
    const requestHash = S.sha([input.source, input.account, input.last4, S.sha(input.content), input.mapping, [...input.include], input.leave_out_errors,
      input.leave_out_reason, input.new_account, input.expected_hash]);
    return transaction(async (c) => {
      await lockReconciliation(c);
      const made = await first(c, 'SELECT id, request_hash FROM bank_imports WHERE client_request_id = $1', [input.client_request_id]);
      if (made) {
        if (made.request_hash !== requestHash) refuse(409, 'IDEMPOTENCY_CONFLICT', 'That request id was already used for a different import.');
        return { created: false, import: await importView(c, made.id) };
      }
      const found = await assess(c, input, await businessDate(c));
      if (found.hash !== input.expected_hash) refuse(409, 'PREVIEW_CHANGED', 'The recorded lines changed since this preview. Look at the preview again before approving it.');
      if (found.summary.errors && !input.leave_out_errors) refuse(409, 'ROWS_UNREADABLE', `${found.summary.errors} row(s) cannot be read. Correct the file or the columns, or confirm that they are left out.`);
      // A row that is left out may be real money, so leaving it out is explained, audited and listed in the reports. Only a
      // payout or total row, which repeats money already on its own rows, needs no explanation.
      const { account } = found;
      if (account.is_new && account.others.length && !input.new_account) {
        refuse(409, 'NEW_ACCOUNT_UNCONFIRMED', `This would be a new account. You already have ${account.others.map((a) => `"${a.name}" (ending ${a.last4})`).join(', ')}. Confirm that this is a different one.`);
      }
      const keyOf = (r) => rowKey(r.row, r.feePart);
      for (const [key] of input.include) {
        const r = found.rows.find((x) => keyOf(x) === key);
        const row = parseInt(key, 10);
        if (!r || !HELD.includes(r.state) || r.follows) refuse(400, 'ROW_NOT_HELD', `Row ${row} is not one that was held back.`);
        if (r.state === 'CONFLICT' && r.existing && !r.existing.excluded && r.existing.amount === r.transaction.amount && r.existing.date === r.transaction.date
          && r.existing.fee !== r.transaction.fee) {
          refuse(409, 'SET_ASIDE_FIRST', `Row ${row} is the same transaction as a recorded line with a different fee. Set that line aside first, or the money would be counted twice.`);
        }
      }
      // A row held back and not chosen is left out too: it may be money that no record holds.
      const chosenRow = (r) => input.include.has(rowKey(r.row, r.feePart));
      const omitted = found.rows.filter((r) => r.state === 'ERROR' || r.explain
        || (HELD.includes(r.state) && r.state !== 'ALREADY' && !r.follows && !chosenRow(r)));
      // With nothing new to record there is nothing to leave a row out of: that is said below.
      const anyNew = found.rows.some((r) => r.state === 'NEW' || chosenRow(r)) || found.summary.unread_new > 0;
      if (anyNew && omitted.length && (!input.leave_out_reason || input.leave_out_reason.length < 20)) {
        refuse(409, 'LEAVE_OUT_REASON', `${omitted.length} row(s) that may be money are left out. Say why in at least 20 characters.`);
      }
      const today = await businessDate(c);
      const left = omitted.map((r) => leftOut(r, input.mapping, today));
      const accepted = found.rows.filter((r) => r.state === 'NEW' || input.include.has(keyOf(r)) || (r.follows && input.include.has(rowKey(r.row, false))));
      if (!accepted.length && !found.summary.unread_new) refuse(409, 'NOTHING_NEW', 'There is nothing new in this file to record.');

      const { id } = await first(c,
        `INSERT INTO bank_imports (source, account_ref, account_last4, file_name, file_sha256, mapping, summary, client_request_id, request_hash, created_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) RETURNING id`,
        [input.source, account.name, account.last4, input.file_name, found.content_hash, JSON.stringify(maskMapping(input.mapping)),
          JSON.stringify({ ...found.summary, recorded: accepted.length, added_as_separate: input.include.size, left_out: left, left_out_reason: left.length ? input.leave_out_reason : null }),
          input.client_request_id, requestHash, actor.username]);

      // The n-th identical transaction of an account gets the n-th identity, so a later overlapping file finds it again.
      const next = new Map();
      for (const r of accepted) {
        let n = next.get(r.key);
        if (n === undefined) {
          const t = r.transaction;
          const held = await rowsOf(c,
            `SELECT txn_date::text AS date, amount, line_type, description, external_reference FROM bank_transactions
              WHERE source = $1 AND account_last4 = $2 AND txn_date = $3 AND amount = $4`, [input.source, account.last4, t.date, fromMinor(t.amount)]);
          n = held.filter((x) => S.identity(input.source, account.last4, { date: x.date, amount: signed(x.amount), type: x.line_type, reference: x.external_reference, description: x.description }) === r.key).length;
        }
        next.set(r.key, n + 1);
        const t = r.transaction;
        await c.query(
          `INSERT INTO bank_transactions (source, import_batch, row_hash, txn_date, description, amount, fee_amount, external_reference, difference_amount,
                                          import_id, account_ref, line_type, batch_ref, source_row, raw, note, created_by, account_last4)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $6, $9, $10, $11, $12, $13, $14, $15, $16, $17)`,
          [input.source, String(id), S.sha([r.key, n]), t.date, t.description, fromMinor(t.amount), fromMinor(t.fee), t.reference, id, account.name,
            t.type, t.batch, r.row, JSON.stringify(r.raw), input.include.get(keyOf(r)) || null, actor.username, account.last4]);
      }
      await audit(c, 'STATEMENT_IMPORTED', 'bank_import', id, actor, {
        source: input.source, account: account.name, account_last4: account.last4, new_account: account.is_new, recorded: accepted.length,
        added_as_separate: [...input.include].map(([row, reason]) => ({ row, reason })), rows_left_out: found.summary.errors + found.summary.ignored,
        left_out: left, left_out_reason: left.length ? input.leave_out_reason : null,
      });
      return { created: true, import: await importView(c, id) };
    });
  }

  const list = async () => ({
    imports: await rowsOf(pool,
      `SELECT i.id, i.source, i.account_ref, i.account_last4, i.file_name, i.summary, i.created_at, i.created_by,
              ${WITHDRAWN} AS withdrawn,
              count(t.id)::int AS lines, count(t.id) FILTER (WHERE t.status = 'EXCLUDED')::int AS excluded
         FROM bank_imports i LEFT JOIN bank_transactions t ON t.import_id = i.id GROUP BY i.id ORDER BY i.id DESC LIMIT 200`, []),
    accounts: await rowsOf(pool,
      'SELECT DISTINCT ON (source, account_last4) source, account_last4 AS last4, account_ref AS name FROM bank_imports ORDER BY source, account_last4, id', []),
  });

  // A line recorded by mistake is set aside, never deleted: it stays known, so importing it again does not bring it back.
  // Money that left an account does not drop out of the books quietly: it takes a fuller reason and a confirmation, and the
  // amounts are written to the audit with it.
  async function setExcluded(where, params, reason, actor, { entity, id, separate = null, confirmed = false }) {
    return transaction(async (c) => {
      await lockReconciliation(c);
      const lines = await rowsOf(c, `SELECT id, status, amount, txn_date::text AS date, line_type, description FROM bank_transactions WHERE ${where} ORDER BY id FOR NO KEY UPDATE`, params);
      // A file that only listed rows nobody could read has no line, and can still be withdrawn.
      const rowsOnly = !lines.length && reason && entity === 'bank_import'
        && !!(await first(c, "SELECT 1 AS found FROM bank_imports WHERE id = $1 AND jsonb_array_length(coalesce(summary->'left_out', '[]'::jsonb)) > 0", [id]));
      if (!lines.length && !rowsOnly) refuse(404, 'NOT_FOUND', 'No such statement line.');
      const matched = await rowsOf(c,
        `SELECT DISTINCT i.bank_transaction_id AS id FROM bank_match_items i JOIN bank_matches m ON m.id = i.match_id
          WHERE m.reversed_at IS NULL AND i.bank_transaction_id = ANY($1)`, [lines.map((l) => l.id)]);
      const busy = new Set(matched.map((x) => x.id));
      if (entity === 'bank_line' && busy.size) refuse(409, 'LINE_MATCHED', 'This line is matched. Undo the match before excluding it.');
      const changed = lines.filter((l) => !busy.has(l.id) && (reason ? l.status !== 'EXCLUDED' : l.status === 'EXCLUDED')).map((l) => l.id);
      const deductions = reason ? lines.filter((l) => changed.includes(l.id) && signed(l.amount) < 0) : [];
      // Setting a whole file aside also withdraws the rows it left out, so it takes the same care.
      const leftRows = reason && entity === 'bank_import' && !busy.size
        ? (await first(c, "SELECT jsonb_array_length(coalesce(summary->'left_out', '[]'::jsonb)) AS n FROM bank_imports WHERE id = $1", [id])).n : 0;
      if ((deductions.length || leftRows) && (!confirmed || reason.length < 20)) {
        const total = fromMinor(-deductions.reduce((a, l) => a + signed(l.amount), 0));
        refuse(409, 'JUSTIFY_DEDUCTION', `${deductions.length} of these line(s) took $${total} out of the account${leftRows ? `, and ${leftRows} row(s) left out of the file would no longer be listed` : ''}. Confirm it, and say in at least 20 characters why none of that is to be counted.`,
          { deductions: deductions.length, total, left_out: leftRows });
      }
      // Restoring must not quietly put a second copy beside a line that stands for the same money.
      if (!reason && !separate && changed.length) {
        const twin = await first(c,
          `SELECT n.txn_date::text AS date, n.amount FROM bank_transactions o
             JOIN bank_transactions n ON n.source = o.source AND n.account_last4 = o.account_last4 AND n.status <> 'EXCLUDED' AND n.id <> o.id AND (
                  (n.txn_date = o.txn_date AND (n.amount = o.amount OR upper(n.description) = upper(o.description)))
               OR (n.amount = o.amount AND n.raw = o.raw)
               OR (n.amount = o.amount AND coalesce(o.external_reference, '') <> '' AND upper(n.external_reference) = upper(o.external_reference)))
            WHERE o.id = ANY($1) LIMIT 1`, [changed]);
        if (twin) refuse(409, 'REPLACED_SINCE', `A line in force looks like the same transaction (${dayText(twin.date)}, $${twin.amount}). Exclude that one first, or say why both are real.`);
      }
      if (leftRows) await audit(c, 'STATEMENT_FILE_WITHDRAWN', entity, id, actor, { reason, left_out: leftRows, confirmed: true });
      if (changed.length) {
        if (reason) {
          await c.query("UPDATE bank_transactions SET status = 'EXCLUDED', exclude_reason = $2, difference_amount = NULL WHERE id = ANY($1)", [changed, reason]);
        } else {
          await c.query("UPDATE bank_transactions SET status = 'UNMATCHED', exclude_reason = NULL, difference_amount = amount WHERE id = ANY($1)", [changed]);
        }
        await audit(c, reason ? 'STATEMENT_LINES_EXCLUDED' : 'STATEMENT_LINES_RESTORED', entity, id, actor, {
          lines: changed, reason: reason || separate,
          ...(deductions.length ? { deductions: deductions.map((l) => ({ line_id: l.id, date: l.date, amount: l.amount, type: l.line_type, description: l.description })), confirmed: true } : {}),
        });
      }
      return { changed: changed.length, left_matched: busy.size };
    });
  }
  const exclude = (id, reason, actor, confirmed) => setExcluded('id = $1', [id], R.maskNote(reason), actor, { entity: 'bank_line', id, confirmed });
  const restore = (id, body, actor) => {
    const separate = R.maskNote(V.text(body && body.reason, 'Why both are real', 500));
    if (separate && separate.length < 5) throw invalid('Enter the reason both are real (at least 5 characters).', 'reason');
    return setExcluded('id = $1', [id], null, actor, { entity: 'bank_line', id, separate });
  };
  const excludeImport = (id, reason, actor, confirmed) => setExcluded('import_id = $1', [id], R.maskNote(reason), actor, { entity: 'bank_import', id, confirmed });

  return { columns, preview, apply, list, exclude, restore, excludeImport };
}

module.exports = { createImportRepository, lockReconciliation };
