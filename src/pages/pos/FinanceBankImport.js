// ARCH-POS-01 (POS-11): bringing in a statement file. The owner names the columns, looks at what each row would become,
// and approves. Nothing is recorded before that. No bank is connected and no file is sent anywhere but this server.
import React, { useCallback, useEffect, useRef, useState } from 'react';
import { financeAPI } from '../../services/api';
import { Notice, failure, useAction, requestIdFor, Outcome, reveal, dayText } from './posShared';
import { signedMoney, Field, counted } from './financeShared';
import { sourceName } from './bankShared';

const dateFormats = { MDY: 'Month/day/year', YMD: 'Year-month-day', DMY: 'Day/month/year' };
const kinds = { SALE: 'Card sale', REFUND: 'Card refund', CHARGEBACK: 'Chargeback', FEE: 'A fee', ADJUSTMENT: 'Adjustment', IGNORE: 'Not a transaction (exclude)' };
const rowState = {
  NEW: 'New', ALREADY: 'Already recorded', REPEATED: 'Repeated in the file', POSSIBLE_DUPLICATE: 'Possible duplicate', CONFLICT: 'Conflicts',
  OTHER_ACCOUNT: 'On another account', ERROR: 'Cannot be read', IGNORED: 'Excluded',
};
const HELD = ['ALREADY', 'REPEATED', 'POSSIBLE_DUPLICATE', 'CONFLICT', 'OTHER_ACCOUNT'];
const blank = { source: 'BANK', account: '', account_last4: '', picked: '', content: '', file_name: '' };
const accountName = (a) => `${a.name} (ending ${a.last4})`;

function Column({ name, label, header, value, onChange, optional }) {
  return (
    <Field label={label}>
      <select aria-label={name} required={!optional} value={value || ''} onChange={(e) => onChange(e.target.value)}>
        <option value="">{optional ? 'None' : 'Choose…'}</option>
        {header.map((h) => <option key={h} value={h}>{h}</option>)}
      </select>
    </Field>
  );
}

// A row, or the fee split off a row.
const keyOf = (row) => `${row.row}${row.fee_part ? 'f' : ''}`;

function Row({ row, chosen, choose }) {
  return (
    <li data-testid="import-row">
      <div className="pos-line-head">
        <span>
          <span className={`pos-badge row-${row.state}`}>{rowState[row.state]}</span> Row {row.row}{row.fee_part ? ' (its fee)' : ''}
          <small>{row.date ? `${dayText(row.date)} · ${row.description}${row.reference ? ` · ref ${row.reference}` : ''}${row.fee ? ` · fee ${signedMoney(row.fee)}` : ''}` : row.text}</small>
          {row.why && <small>{row.why}</small>}
          {row.existing && <small>Recorded line: {dayText(row.existing.date)} · {signedMoney(row.existing.amount)} · {row.existing.description}</small>}
        </span>
        {row.amount !== undefined && <strong>{signedMoney(row.amount)}</strong>}
      </div>
      {HELD.includes(row.state) && !row.follows && (
        <>
          <label className="pos-check">
            <input type="checkbox" checked={chosen !== undefined} onChange={(e) => choose(keyOf(row), e.target.checked ? '' : undefined)} /> {row.existing?.excluded ? 'The excluded line was wrong: record this row' : 'It is a separate transaction: record it'}
          </label>
          {chosen !== undefined && <Field label={`Why row ${row.row} is recorded`}><input maxLength={500} value={chosen} onChange={(e) => choose(keyOf(row), e.target.value)} /></Field>}
        </>
      )}
    </li>
  );
}

export default function FinanceBankImport() {
  const [busy, run] = useAction();
  const [file, setFile] = useState(blank);
  const [columns, setColumns] = useState(null);
  const [mapping, setMapping] = useState({});
  const [seen, setSeen] = useState(null);
  const [include, setInclude] = useState({});
  const [leaveOut, setLeaveOut] = useState(false);
  const [leftWhy, setLeftWhy] = useState('');
  const [newAccount, setNewAccount] = useState(false);
  const [accounts, setAccounts] = useState([]);
  const [confirmOut, setConfirmOut] = useState(false);
  const [limit, setLimit] = useState(300);
  const [allReason, setAllReason] = useState('');
  const [notice, setNotice] = useState(null);
  const [imports, setImports] = useState(null);
  const [setting, setSetting] = useState({ id: null, reason: '', money: false });
  const ids = useRef(null);
  const picker = useRef(null);

  const load = useCallback(async () => {
    try {
      const found = await financeAPI.bankImports();
      setImports(found.imports);
      setAccounts(found.accounts);
    } catch (e) { setNotice({ kind: 'error', text: failure(e).message }); }
  }, []);
  useEffect(() => { load(); }, [load]);

  const restart = (next) => { setFile(next); setColumns(null); setSeen(null); setInclude({}); setLeaveOut(false); setLeftWhy(''); setNewAccount(false); };
  const known = accounts.filter((a) => a.source === file.source);
  const another = !known.length || file.picked === 'new';
  const pickAccount = (value) => {
    const found = known.find((a) => a.last4 === value);
    setFile({ ...file, picked: value, account: found ? found.name : '', account_last4: found ? found.last4 : '' });
    setSeen(null);
  };
  const type = (change) => { setFile({ ...file, ...change }); setSeen(null); };
  const map = (key) => (value) => { setMapping((m) => ({ ...m, [key]: value })); setSeen(null); };
  const fail = (e) => setNotice({ kind: failure(e).code === 'NO_ANSWER' ? 'warning' : 'error', text: failure(e).message });

  const pick = async (event) => {
    const chosen = event.target.files[0];
    setNotice(null);
    if (!chosen) return restart({ ...file, content: '', file_name: '' });
    if (chosen.size > 2000000) { restart({ ...file, content: '', file_name: '' }); return setNotice({ kind: 'error', text: 'The file is too large. Export a shorter period.' }); }
    return restart({ ...file, content: await chosen.text(), file_name: chosen.name });
  };

  const read = (event) => {
    event.preventDefault();
    run(async () => {
      setNotice(null);
      try {
        const found = await financeAPI.bankColumns({ source: file.source, content: file.content });
        setColumns(found);
        setMapping({ ...found.suggested, date_format: 'MDY', fee_sign: 'POSITIVE', refund_sign: 'NEGATIVE', debit_sign: 'POSITIVE', types: found.suggested_types });
        setSeen(null);
      } catch (e) { fail(e); }
    });
  };

  const typeValues = columns && mapping.type ? columns.values[mapping.type] || [] : [];
  const request = () => {
    const chosen = Object.fromEntries(Object.entries(mapping).filter(([, v]) => v !== '' && v !== undefined));
    if (chosen.type) chosen.types = Object.fromEntries(typeValues.filter((v) => mapping.types?.[v]).map((v) => [v, mapping.types[v]])); else delete chosen.types;
    if (!chosen.fee) delete chosen.fee_sign;
    if (!chosen.type) { delete chosen.refund_sign; delete chosen.fee_row_sign; }
    if (!chosen.debit) delete chosen.debit_sign;
    return { source: file.source, account: file.account, account_last4: file.account_last4, content: file.content, file_name: file.file_name, mapping: chosen };
  };

  const shownPreview = useRef(null);
  useEffect(() => { if (seen) reveal(shownPreview.current); }, [seen]);

  const preview = (event) => {
    event.preventDefault();
    run(async () => {
      setNotice(null);
      try {
        setSeen(await financeAPI.bankPreview(request()));
        setInclude({});
        setLeaveOut(false);
        setLeftWhy('');
        setNewAccount(false);
        setLimit(300);
        setAllReason('');
      } catch (e) { setSeen(null); fail(e); }
    });
  };

  const choose = (row, reason) => setInclude((all) => {
    const next = { ...all };
    if (reason === undefined) delete next[row]; else next[row] = reason;
    return next;
  });
  const added = Object.entries(include).map(([key, reason]) => ({ row: parseInt(key, 10), fee_part: key.endsWith('f'), reason }));
  // A row's fee goes with it when the row is ticked.
  const count = seen ? seen.summary.new + added.length + seen.rows.filter((r) => r.follows && include[String(r.row)] !== undefined).length : 0;

  const approve = () => run(async () => {
    setNotice(null);
    const sent = { ...request(), expected_hash: seen.hash, include: added, leave_out_errors: leaveOut, leave_out_reason: toExplain ? leftWhy : '', new_account: newAccount };
    try {
      const done = await financeAPI.bankImport({ ...sent, client_request_id: requestIdFor(ids, sent) });
      ids.current = null;
      setNotice({ kind: 'success', text: done.created === false ? 'This file was already approved; nothing was added twice.' : done.import.lines ? `Recorded ${counted(done.import.lines, 'statement line')}. Match them on the To match tab.` : 'Recorded the rows that cannot be read. Profit for their period stays provisional.' });
      restart(blank);
      if (picker.current) picker.current.value = '';
      await load();
    } catch (e) {
      fail(e);
      if (failure(e).code === 'PREVIEW_CHANGED') setSeen(null);
      if (failure(e).code === 'NO_ANSWER') await load();
    }
  });

  const setAside = (entry) => run(async () => {
    setNotice(null);
    try {
      const done = await financeAPI.excludeImport(entry.id, { reason: setting.reason, confirm_deduction: confirmOut });
      setNotice({ kind: 'success', text: `Excluded ${counted(done.changed, 'line')}.${done.left_matched ? ` ${counted(done.left_matched, 'matched line was', 'matched lines were')} left: undo the match first.` : ''}` });
      setSetting({ id: null, reason: '', money: false });
      await load();
    } catch (e) {
      fail(e);
      if (failure(e).code === 'JUSTIFY_DEDUCTION') setSetting((s) => ({ ...s, money: true }));
    }
  });
  const startSetting = (i) => { setSetting({ id: i.id, reason: '', money: Number(i.summary.money_out) > 0 || (i.summary.left_out || []).length > 0 }); setConfirmOut(false); };
  const newUnconfirmed = seen && seen.account.is_new && seen.account.others.length > 0 && !newAccount;
  const passedOver = seen ? seen.rows.filter((r) => HELD.includes(r.state) && r.state !== 'ALREADY' && !r.follows
    && !added.some((a) => a.row === r.row && !!a.fee_part === !!r.fee_part)).length : 0;
  const toExplain = seen ? seen.summary.errors + seen.summary.to_explain + passedOver : 0;
  const leftUnexplained = seen && ((seen.summary.errors > 0 && !leaveOut) || (toExplain > 0 && leftWhy.trim().length < 20));

  const header = columns?.header || [];
  const column = (key, label, optional) => <Column name={label} label={label} header={header} value={mapping[key]} onChange={map(key)} optional={optional} />;
  const card = file.source === 'CHASE';
  // Rows that need a decision come before those that are simply recorded already.
  const rank = (r) => (r.state === 'ERROR' ? 0 : HELD.includes(r.state) && (r.state !== 'ALREADY' || r.existing?.excluded) ? 1 : 2);
  const attention = seen ? seen.rows.filter((r) => r.state !== 'NEW').sort((a, b) => rank(a) - rank(b)) : [];
  const replaceable = attention.filter((r) => r.existing?.excluded && !r.follows);
  const replaceAll = () => {
    if (allReason.trim().length < 5) return;
    setInclude((all) => ({ ...all, ...Object.fromEntries(replaceable.map((r) => [keyOf(r), allReason.trim()])) }));
  };
  const fresh = seen ? seen.rows.filter((r) => r.state === 'NEW') : [];

  return (
    <>
      <form className="pos-card" onSubmit={read} data-testid="import-file">
        <h2>Import bank statement</h2>
        <p className="pos-muted">Export a CSV file from your bank or from Chase and choose it here. Check the preview against the statement: the columns are not assumed.</p>
        <div className="pos-row">
          <Field label="Statement from" wide><select value={file.source} onChange={(e) => restart({ ...file, source: e.target.value })}><option value="BANK">A bank account</option><option value="CHASE">Chase card processing</option></select></Field>
          {known.length > 0 && (
            <Field label="Account" wide>
              <select required aria-label="Account" value={file.picked} onChange={(e) => pickAccount(e.target.value)}>
                <option value="">Choose…</option>
                {known.map((a) => <option key={a.last4} value={a.last4}>{accountName(a)}</option>)}
                <option value="new">Another account</option>
              </select>
            </Field>
          )}
          {another && (
            <>
              <Field label="Account name" wide><input required maxLength={60} value={file.account} onChange={(e) => type({ account: e.target.value })} placeholder="Business checking" /></Field>
              <Field label={file.source === 'CHASE' ? 'Last 4 digits of the merchant number' : 'Last 4 digits of the account'}>
                <input required inputMode="numeric" pattern="[0-9]{4}" maxLength={4} value={file.account_last4} onChange={(e) => type({ account_last4: e.target.value.replace(/\D/g, '') })} />
              </Field>
            </>
          )}
        </div>
        <p className="pos-muted">The last 4 digits tell accounts apart, so that overlapping statements are recognised whatever the name. Do not type a full account number.</p>
        <Field label="CSV file"><input ref={picker} type="file" accept=".csv,text/csv" onChange={pick} /></Field>
        <button type="submit" className="pos-button" disabled={busy || !file.content}>Load CSV file</button>
      </form>

      {columns && (
        <form className="pos-card" onSubmit={preview} data-testid="import-columns">
          <h2>Map CSV columns</h2>
          <p className="pos-muted">{counted(columns.rows, 'row')}. Check every choice; the suggestions come from the column names only.</p>
          <div className="pos-row">
            {column('date', 'Date')}
            <Field label="Date format"><select aria-label="Date format" value={mapping.date_format} onChange={(e) => map('date_format')(e.target.value)}>{Object.entries(dateFormats).map(([v, l]) => <option key={v} value={v}>{l}</option>)}</select></Field>
            {column('description', 'Description')}
          </div>
          <div className="pos-row">
            {column('amount', card ? 'Gross amount' : 'Amount', !card)}
            {!card && column('debit', 'Debit column (optional)', true)}
            {!card && column('credit', 'Credit column (optional)', true)}
            {column('reference', 'Reference or transaction id', true)}
          </div>
          {card && (
            <div className="pos-row">
              {column('fee', 'Fee', true)}
              {mapping.fee && <Field label="A fee you paid is written as"><select value={mapping.fee_sign} onChange={(e) => map('fee_sign')(e.target.value)}><option value="POSITIVE">A positive number</option><option value="NEGATIVE">A negative number</option></select></Field>}
              {column('net', 'Net', true)}
              {column('type', 'Kind of row', true)}
              {column('batch', 'Batch or payout id', true)}
            </div>
          )}
          {!card && mapping.debit && (
            <Field label="Money out is written as"><select value={mapping.debit_sign} onChange={(e) => map('debit_sign')(e.target.value)}><option value="POSITIVE">A positive number</option><option value="NEGATIVE">A negative number</option></select></Field>
          )}
          {card && mapping.type && typeValues.some((v) => ['REFUND', 'CHARGEBACK', 'ADJUSTMENT'].includes(mapping.types?.[v])) && (
            <Field label="Money taken back (refund, chargeback, adjustment) is written as"><select value={mapping.refund_sign} onChange={(e) => map('refund_sign')(e.target.value)}><option value="NEGATIVE">A negative number</option><option value="POSITIVE">A positive number</option></select></Field>
          )}
          {card && mapping.type && typeValues.some((v) => mapping.types?.[v] === 'FEE') && (
            <Field label="A fee row is written as">
              <select value={mapping.fee_row_sign || mapping.refund_sign} onChange={(e) => map('fee_row_sign')(e.target.value)}><option value="NEGATIVE">A negative number</option><option value="POSITIVE">A positive number</option></select>
            </Field>
          )}
          {card && mapping.type && (
            <fieldset className="pos-decision">
              <legend>What each kind of row is</legend>
              {typeValues.map((v) => (
                <Field key={v} label={`“${v}” is`}>
                  <select value={mapping.types?.[v] || ''} onChange={(e) => map('types')({ ...mapping.types, [v]: e.target.value })}>
                    <option value="">Choose…</option>
                    {Object.entries(kinds).map(([k, l]) => <option key={k} value={k}>{l}</option>)}
                  </select>
                </Field>
              ))}
              {!typeValues.length && <p className="pos-muted">This column has too many different values to be the kind of row.</p>}
            </fieldset>
          )}
          <details>
            <summary>Other columns</summary>
            <div className="pos-row">
              {column('account', 'Account number', true)}
              {column('posted', 'Posting date', true)}
              {column('currency', 'Currency', true)}
            </div>
          </details>
          <button type="submit" className="pos-button primary" disabled={busy}>Preview</button>
        </form>
      )}

      {notice && <Outcome kind={notice.kind} label="Statement result" watch={notice}><p>{notice.text}</p></Outcome>}

      {seen && (
        <div className="pos-card" data-testid="import-preview" ref={shownPreview} tabIndex={-1}>
          <h2>Preview: nothing is recorded yet</h2>
          {seen.same_file_imported && <Notice kind="warning">This exact file was already approved on {dayText(seen.same_file_imported.created_at)} under “{seen.same_file_imported.account_ref}”.</Notice>}
          <p>Account: <strong>{accountName(seen.account)}</strong>{seen.account.is_new ? ' · new' : ''}</p>
          {seen.account.is_new && seen.account.others.length > 0 && (
            <label className="pos-check"><input type="checkbox" checked={newAccount} onChange={(e) => setNewAccount(e.target.checked)} /> This is a different account from {seen.account.others.map(accountName).join(', ')}</label>
          )}
          <dl className="pos-totals">
            <dt>Rows in the file</dt><dd>{seen.summary.rows}</dd>
            <dt>Dates</dt><dd>{dayText(seen.summary.from) || '—'} to {dayText(seen.summary.to) || '—'}</dd>
            <dt>New lines</dt><dd>{seen.summary.new}</dd>
            <dt>Money in (new)</dt><dd>{signedMoney(seen.summary.money_in)}</dd>
            <dt>Money out (new)</dt><dd>{signedMoney(seen.summary.money_out)}</dd>
            {card && <><dt>Fees (new)</dt><dd>{signedMoney(seen.summary.fees)}</dd></>}
            <dt>Already recorded</dt><dd>{seen.summary.already}</dd>
            <dt>Needs review</dt><dd>{seen.summary.held}</dd>
            <dt>Cannot be read</dt><dd>{seen.summary.errors}</dd>
            {seen.summary.ignored > 0 && <><dt>Excluded (not transactions)</dt><dd>{seen.summary.ignored}</dd></>}
          </dl>
          {attention.length > 0 && (
            <>
              <h3>Rows to check</h3>
              {replaceable.length > 1 && (
                <div className="pos-row">
                  <Field label={`One reason for all ${replaceable.length} rows whose recorded line was excluded`}><input maxLength={500} value={allReason} onChange={(e) => setAllReason(e.target.value)} /></Field>
                  <button type="button" className="pos-button" disabled={allReason.trim().length < 5} onClick={replaceAll}>Record them all</button>
                </div>
              )}
              <ul className="pos-lines">{attention.slice(0, limit).map((r) => <Row key={keyOf(r)} row={r} chosen={include[keyOf(r)]} choose={choose} />)}</ul>
              {attention.length > limit && <button type="button" className="pos-link" onClick={() => setLimit(limit + 300)}>Show more ({attention.length - limit} not shown)</button>}
            </>
          )}
          {fresh.length > 0 && (
            <details open={fresh.length <= 20}>
              <summary>New lines ({fresh.length})</summary>
              <ul className="pos-lines">{fresh.slice(0, 300).map((r) => <Row key={keyOf(r)} row={r} choose={choose} />)}</ul>
              {fresh.length > 300 && <p className="pos-muted">The first 300 of {fresh.length} are shown.</p>}
            </details>
          )}
          {seen.summary.errors > 0 && (
            <label className="pos-check"><input type="checkbox" checked={leaveOut} onChange={(e) => setLeaveOut(e.target.checked)} /> Exclude the {counted(seen.summary.errors, 'row')} that cannot be read</label>
          )}
          {passedOver > 0 && <p className="pos-muted">{counted(passedOver, 'row that needs review and is not chosen is', 'rows that need review and are not chosen are')} not recorded.</p>}
          {seen.summary.errors > 0 && <p className="pos-muted">Rows that cannot be read keep their period’s profit provisional. Correct the file instead where you can.</p>}
          {seen.summary.to_explain > 0 && <p className="pos-muted">{counted(seen.summary.to_explain, 'row you chose to exclude is', 'rows you chose to exclude are')} not a payout or total. Any money in them is not recorded.</p>}
          {toExplain > 0 && (seen.summary.errors === 0 || leaveOut) && <Field label="Reason for excluding them (20 characters or more). Any money in them is not recorded."><input maxLength={500} value={leftWhy} onChange={(e) => setLeftWhy(e.target.value)} /></Field>}
          <button type="button" className="pos-button primary wide" disabled={busy || (!count && !seen.summary.unread_new) || leftUnexplained || newUnconfirmed || added.some((a) => a.reason.trim().length < 5)} onClick={approve}>
            Approve: record {count} line(s)
          </button>
        </div>
      )}

      <div className="pos-card">
        <h2>Import history</h2>
        {imports && !imports.length && <p className="pos-muted">None yet.</p>}
        <ul className="pos-lines">
          {(imports || []).map((i) => (
            <li key={i.id}>
              <strong>{i.file_name || 'Unnamed file'}</strong>
              <small>{sourceName[i.source]} · {i.account_ref} (ending {i.account_last4}) · {dayText(i.summary.from)} to {dayText(i.summary.to)} · {counted(i.lines, 'line')}{i.excluded ? `, ${i.excluded} excluded` : ''} · approved {dayText(i.created_at)} by {i.created_by}</small>
              {(i.excluded < i.lines || (!i.lines && !i.withdrawn && (i.summary.left_out || []).length > 0)) && (setting.id === i.id ? (
                <div>
                  <div className="pos-row">
                    <Field label={setting.money ? 'Why is this money not to be counted? (20 characters or more)' : 'Reason for reversing this import'}>
                      <input maxLength={500} value={setting.reason} onChange={(e) => setSetting({ ...setting, reason: e.target.value })} />
                    </Field>
                    <button type="button" className="pos-button primary" disabled={busy || setting.reason.trim().length < (setting.money ? 20 : 5) || (setting.money && !confirmOut)} onClick={() => setAside(i)}>Exclude unmatched lines</button>
                    <button type="button" className="pos-link" onClick={() => setSetting({ id: null, reason: '', money: false })}>Cancel</button>
                  </div>
                  <p className="pos-muted">Lines of this file that are not matched are excluded and stay in the records. Matched lines stay as they are: undo the match first to exclude one.</p>
                  {setting.money && <label className="pos-check"><input type="checkbox" checked={confirmOut} onChange={(e) => setConfirmOut(e.target.checked)} /> This file holds money out or excluded rows. Do not count or list them.</label>}
                </div>
              ) : <button type="button" className="pos-link danger" onClick={() => startSetting(i)}>Reverse import</button>)}
            </li>
          ))}
        </ul>
      </div>
    </>
  );
}
