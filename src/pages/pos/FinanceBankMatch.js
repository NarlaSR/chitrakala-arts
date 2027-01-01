// ARCH-POS-01 (POS-11): matching statement lines to what is recorded. A suggestion only fills in the choice; the owner
// looks at what it would do and confirms. Nothing is matched without that.
import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { financeAPI } from '../../services/api';
import { POS, Notice, Outcome, failure, useAction, requestIdFor, methodName, dayText } from './posShared';
import { signedMoney, natureName, Field } from './financeShared';
import { LineHead, StateBadge, paymentName, classificationName, settlementName, reviewName } from './bankShared';

const isOut = (value) => String(value).startsWith('-');
const signLike = (typed, value) => (typed.trim() === '' ? undefined : `${isOut(value) ? '-' : ''}${typed.trim().replace(/^-/, '')}`);
const gap = (a, b) => Math.abs(Date.parse(a) - Date.parse(b));
const nearest = (line) => (a, b) => (Number(b.unmatched === line.unmatched) - Number(a.unmatched === line.unmatched)) || (gap(a.date, line.date) - gap(b.date, line.date)) || a.id - b.id;

const waysFor = (line) => (line.source === 'CHASE'
  ? { RECORDS: 'Match a payment or expense', ...(['CHARGEBACK', 'ADJUSTMENT'].includes(line.type) ? { OFFSET: 'Match a reversal' } : {}), NO_RECORD: 'Classify other transaction' }
  : { RECORDS: 'Match a payment or expense', SETTLEMENT: 'Match a card settlement', OFFSET: 'Match a reversal', NO_RECORD: 'Classify other transaction' });

function fromSuggestion(line, s) {
  const picked = (list) => Object.fromEntries(list.map((id) => [id, { amount: null, fee: '' }]));
  return { kind: s.kind, lines: s.lines.filter((id) => id !== line.id), payments: picked(s.payments), expenses: picked(s.expenses), classification: '', note: '', search: '' };
}
const emptyChoice = () => ({ kind: 'RECORDS', lines: [], payments: {}, expenses: {}, classification: '', note: '', search: '' });

// How much of a record is matched. Untouched (null), it is all that is left of it, and the field shows that figure.
const whole = (x) => String(x.unmatched).replace(/^-/, '');
// Commas are accepted only as thousands separators: "12,50" is not read as 1250.
const GROUPED = /^\d{1,3}(,\d{3})+(\.\d{1,2})?$/;
const typedAmount = (value) => {
  const text = value.trim().replace(/^-/, '');
  return GROUPED.test(text) ? text.replace(/,/g, '') : text;
};
const amountProblem = (typed, x) => {
  if (typed === null || typed === undefined) return null;
  const value = typedAmount(typed);
  if (!value) return 'Enter the amount to match, or untick this record.';
  if (!/^\d+(\.\d{1,2})?$/.test(value)) return 'Enter the amount in numbers, for example 25.00.';
  if (Number(value) === 0) return 'The amount must be more than 0.';
  if (Number(value) > Number(whole(x))) return `No more than ${signedMoney(whole(x))} of this record is left to match.`;
  return null;
};

function Picks({ title, items, chosen, onToggle, onField, label, detail, search, fee, used }) {
  // After a check: the amount that would really be matched, when it is less than the amount on the screen.
  const lessThanShown = (x) => {
    const row = used?.find((r) => r.id === x.id);
    if (!row) return null;
    const would = String(row.used_now).replace(/^-/, '');
    return Math.round(Number(would) * 100) < Math.round(Number(typedAmount(chosen[x.id].amount ?? whole(x))) * 100) ? would : null;
  };
  const wanted = search.trim().toLowerCase();
  // A sale number typed by itself (12, #12, sale 12) puts that sale first, ahead of amounts and references containing it.
  const number = /^(?:sale\s*)?#?\s*(\d+)$/.exec(wanted);
  const exact = (x) => Boolean(number) && x.sale_id === Number(number[1]);
  const shown = items.filter((x) => chosen[x.id] || !wanted || exact(x) || `${label(x)} ${detail(x)} ${x.unmatched}`.toLowerCase().includes(wanted));
  const ticked = shown.filter((x) => chosen[x.id]);
  const open = shown.filter((x) => !chosen[x.id]);
  const first = ticked.concat(open.filter(exact), open.filter((x) => !exact(x))).slice(0, ticked.length + 8);
  return (
    <>
      <h3>{title}</h3>
      {!shown.length && <p className="pos-muted">No matching records.</p>}
      <ul className="pos-lines">
        {first.map((x) => (
          <li key={x.id}>
            <label className="pos-check">
              <input type="checkbox" checked={!!chosen[x.id]} onChange={(e) => onToggle(x.id, e.target.checked)} />
              <span className="pos-line-head bank-pick"><span>{label(x)}<small>{detail(x)}</small></span><strong>{signedMoney(x.unmatched)}</strong></span>
            </label>
            {chosen[x.id] && (
              <div className="pos-row">
                <Field label="Amount to match" small>
                  <input inputMode="decimal" aria-invalid={!!amountProblem(chosen[x.id].amount, x)} value={chosen[x.id].amount ?? whole(x)} onChange={(e) => onField(x.id, 'amount', e.target.value)} />
                </Field>
                {fee && fee(x) && <Field label="Card fee taken" small><input inputMode="decimal" value={chosen[x.id].fee} onChange={(e) => onField(x.id, 'fee', e.target.value)} /></Field>}
              </div>
            )}
            {chosen[x.id] && (amountProblem(chosen[x.id].amount, x)
              ? <small className="pos-field-error" role="alert">{amountProblem(chosen[x.id].amount, x)}</small>
              : <small className="pos-muted">To match only part of it, enter a smaller amount.</small>)}
            {chosen[x.id] && lessThanShown(x) && <small className="pos-field-error" role="alert">Only {signedMoney(lessThanShown(x))} of this record would be matched.</small>}
          </li>
        ))}
      </ul>
      {shown.length > first.length && <p className="pos-muted">{shown.length - first.length} more: type in “Find” to narrow.</p>}
    </>
  );
}

function Preview({ seen }) {
  return (
    <div className="pos-notice info" role="status" data-testid="match-preview">
      <strong>This is what will be matched:</strong>
      <ul>
        {seen.lines.map((l) => <li key={`l${l.id}`}>{dayText(l.date)} · {l.description}: {signedMoney(l.used_now)}{l.face === 'NET' ? ' (net of fee)' : ''}{l.fee ? ` · fee ${signedMoney(l.fee)}` : ''}</li>)}
        {seen.payments.map((p) => <li key={`p${p.id}`}>{paymentName(p)} of {dayText(p.date)}: {signedMoney(p.used_now)}{p.fee !== null ? ` · actual fee ${signedMoney(p.fee)}` : ''}</li>)}
        {seen.expenses.map((e) => <li key={`e${e.id}`}>{e.description} of {dayText(e.date)}: {signedMoney(e.used_now)}</li>)}
        {seen.classification && <li>{classificationName[seen.classification]}</li>}
      </ul>
      {seen.left_over.length > 0 && <><strong>Still unresolved afterwards:</strong><ul>{seen.left_over.map((t) => <li key={t}>{t}</li>)}</ul></>}
      <small>No sale, payment or expense is created, and no money moves.</small>
    </div>
  );
}

function Builder({ line, space, start, onDone, onClose }) {
  const [choice, setChoice] = useState(start);
  const [seen, setSeen] = useState(null);
  const [notice, setNotice] = useState(null);
  const [busy, run] = useAction();
  const ids = useRef(null);
  const change = (next) => { setChoice((c) => ({ ...c, ...next })); setSeen(null); setNotice(null); };
  const toggle = (key) => (id, on) => {
    const all = { ...choice[key] };
    if (on) all[id] = { amount: null, fee: '' }; else delete all[id];
    change({ [key]: all });
  };
  const field = (key) => (id, name, value) => change({ [key]: { ...choice[key], [id]: { ...choice[key][id], [name]: value } } });
  const toggleLine = (id, on) => change({ lines: on ? [...choice.lines, id] : choice.lines.filter((x) => x !== id) });

  const out = isOut(line.unmatched);
  const card = line.source === 'CHASE';
  const payments = space.payments.filter((p) => isOut(p.unmatched) === out && (!card || (p.method === 'CHASE' && (line.type === 'SALE' ? p.kind !== 'REFUND' : p.kind === 'REFUND'))))
    .sort(nearest(line));
  const expenses = space.expenses.filter((e) => e.unmatched !== null && isOut(e.unmatched) === out && !(card && ['SALE', 'REFUND'].includes(line.type))).sort(nearest(line));
  const sameKind = space.choices.filter((l) => l.id !== line.id && l.source === line.source && isOut(l.unmatched) === out);
  const cardLines = space.awaiting_deposit;
  const opposite = space.choices.filter((l) => l.id !== line.id && l.source === line.source && isOut(l.unmatched) !== out && (!card || ['CHARGEBACK', 'ADJUSTMENT'].includes(l.type)));
  const otherLines = choice.kind === 'SETTLEMENT' ? cardLines : choice.kind === 'OFFSET' ? opposite : sameKind;
  const lineText = (l) => `${l.date} ${dayText(l.date)} ${l.description} ${l.account} ${l.batch || ''} ${l.reference || ''} ${l.amount} ${l.net_unsettled || ''}`.toLowerCase();
  const wantedLine = (choice.findLine || '').trim().toLowerCase();
  const matching = otherLines.filter((l) => !wantedLine || lineText(l).includes(wantedLine));
  const listed = otherLines.filter((l) => choice.lines.includes(l.id)).concat(matching.filter((l) => !choice.lines.includes(l.id)).slice(0, 40));
  const chooseShown = () => change({ lines: [...new Set([...choice.lines, ...matching.map((l) => l.id)])] });

  const body = () => {
    const records = choice.kind === 'RECORDS';
    const source = (list, id) => list.find((x) => x.id === Number(id));
    // All of a record is asked for by sending no amount, so a figure equal to what is left is the same as not typing one.
    const partOf = (v, x) => v.amount !== null && !(x && Number(typedAmount(v.amount)) === Number(whole(x)));
    const pickedRecords = (key, list) => Object.entries(choice[key]).map(([id, v]) => ({
      id: Number(id),
      ...(partOf(v, source(list, id)) ? { amount: signLike(typedAmount(v.amount), source(list, id)?.unmatched ?? line.unmatched) } : {}),
      ...(key === 'payments' && v.fee.trim() ? { fee: signLike(v.fee, source(list, id)?.unmatched ?? line.unmatched) } : {}),
    }));
    return {
      kind: choice.kind,
      lines: [line.id, ...choice.lines].map((id) => ({ id })),
      payments: records ? pickedRecords('payments', space.payments) : [],
      expenses: records ? pickedRecords('expenses', space.expenses) : [],
      ...(choice.kind === 'NO_RECORD' ? { classification: choice.classification } : {}),
      note: choice.note,
    };
  };

  const amountsWrong = choice.kind === 'RECORDS' && [['payments', space.payments], ['expenses', space.expenses]]
    .some(([key, list]) => Object.entries(choice[key]).some(([id, v]) => { const x = list.find((r) => r.id === Number(id)); return x && amountProblem(v.amount, x); }));

  const check = () => run(async () => {
    setNotice(null);
    try { setSeen(await financeAPI.previewMatch(body())); } catch (e) { setSeen(null); setNotice({ kind: 'error', text: failure(e).message }); }
  });
  const confirm = () => run(async () => {
    setNotice(null);
    const sent = { ...body(), expected_hash: seen.hash };
    try {
      const done = await financeAPI.createMatch({ ...sent, client_request_id: requestIdFor(ids, sent) });
      await onDone(done.created === false ? 'This was already matched; nothing was added twice.' : `Matched. It can be undone on the Matched tab: ${dayText(line.date)} · ${line.description} (${signedMoney(line.unmatched)}).`);
    } catch (e) {
      const f = failure(e);
      if (f.code !== 'NO_ANSWER') setSeen(null);
      setNotice({ kind: f.code === 'NO_ANSWER' ? 'warning' : 'error', text: f.message });
    }
  });

  return (
    <div className="bank-builder" data-testid="match-builder">
      <div className="pos-methods" role="group" aria-label="Transaction type">
        {Object.entries(waysFor(line)).map(([key, label]) => (
          <button key={key} type="button" aria-pressed={choice.kind === key} className={`pos-button${choice.kind === key ? ' selected' : ''}`}
            onClick={() => change({ kind: key, lines: [], payments: {}, expenses: {} })}>{label}</button>
        ))}
      </div>

      {choice.kind === 'RECORDS' && (
        <>
          <Field label="Find (sale number, name, reference, amount)"><input value={choice.search} onChange={(e) => setChoice({ ...choice, search: e.target.value })} /></Field>
          <Picks title="Payments and refunds" items={payments} chosen={choice.payments} search={choice.search} onToggle={toggle('payments')} onField={field('payments')}
            used={seen?.payments} label={paymentName} detail={(p) => `${dayText(p.date)}${p.customer ? ` · ${p.customer}` : ''}${p.reference ? ` · ref ${p.reference}` : ''}${p.partly ? ' · partly matched' : ''}`}
            fee={(p) => !card && p.method === 'CHASE'} />
          <Picks title="Expenses and other records" items={expenses} chosen={choice.expenses} search={choice.search} onToggle={toggle('expenses')} onField={field('expenses')}
            used={seen?.expenses} label={(e) => e.description} detail={(e) => `${dayText(e.date)} · ${natureName[e.nature]}${e.reference ? ` · ref ${e.reference}` : ''}${e.partly ? ' · partly matched' : ''}`} />
        </>
      )}
      {choice.kind === 'SETTLEMENT' && <p className="pos-muted">Choose the card transactions this deposit paid out. Their net (amount less fee) is matched to it.</p>}
      {choice.kind === 'OFFSET' && <p className="pos-muted">Choose the lines that cancel this one, such as the other side of a transfer. It is not income or spending.</p>}
      {choice.kind === 'NO_RECORD' && (
        <>
          <Field label="Classification">
            <select value={choice.classification} onChange={(e) => change({ classification: e.target.value })}>
              <option value="">Choose…</option>
              {Object.entries(classificationName).filter(([k]) => !card || k === 'OTHER').map(([k, l]) => <option key={k} value={k}>{l}</option>)}
            </select>
          </Field>
          <p className="pos-muted">It is not counted as a sale or an expense. A bank charge is an expense: record it on the Expenses tab and match it instead.</p>
        </>
      )}

      {(choice.kind === 'SETTLEMENT' || choice.kind === 'OFFSET' || (choice.kind === 'RECORDS' && otherLines.length > 0)) && (
        <details open={choice.kind !== 'RECORDS'}>
          <summary>{choice.kind === 'SETTLEMENT' ? 'Card transactions' : choice.kind === 'OFFSET' ? 'Other lines' : 'More statement lines for the same record'}{choice.lines.length ? ` (${choice.lines.length} chosen)` : ''}</summary>
          {!otherLines.length && <p className="pos-muted">None that fit.</p>}
          {otherLines.length > 8 && (
            <div className="pos-row">
              <Field label="Find among these (date, batch, text, amount)"><input value={choice.findLine || ''} onChange={(e) => setChoice({ ...choice, findLine: e.target.value })} /></Field>
              {wantedLine && matching.length > 0 && <button type="button" className="pos-link" onClick={chooseShown}>Choose all {matching.length} found</button>}
            </div>
          )}
          <ul className="pos-lines">
            {listed.map((l) => (
              <li key={l.id}>
                <label className="pos-check">
                  <input type="checkbox" checked={choice.lines.includes(l.id)} onChange={(e) => toggleLine(l.id, e.target.checked)} />
                  <span className="pos-line-head bank-pick">
                    <span>{l.description}<small>{dayText(l.date)} · {l.account}{l.batch ? ` · batch ${l.batch}` : ''}</small></span>
                    <strong>{signedMoney(choice.kind === 'SETTLEMENT' ? l.net_unsettled : l.unmatched)}</strong>
                  </span>
                </label>
              </li>
            ))}
          </ul>
          {otherLines.length > listed.length && <p className="pos-muted">{otherLines.length - listed.length} more: type in “Find among these” to narrow.</p>}
        </details>
      )}

      <Field label={choice.kind === 'NO_RECORD' ? 'Reason for classification (at least 20 characters for money out)' : choice.kind === 'OFFSET' ? 'Reason these lines cancel each other (at least 20 characters)' : 'Note (optional)'}><input maxLength={500} value={choice.note} onChange={(e) => change({ note: e.target.value })} /></Field>
      {notice && <Notice kind={notice.kind}>{notice.text}</Notice>}
      {seen && <Preview seen={seen} />}
      <div className="pos-row">
        {seen
          ? <button type="button" className="pos-button primary" disabled={busy || amountsWrong} onClick={confirm}>{choice.kind === 'NO_RECORD' ? 'Confirm classification' : 'Confirm match'}</button>
          : <button type="button" className="pos-button" disabled={busy || amountsWrong} onClick={check}>Check this match</button>}
        <button type="button" className="pos-link" onClick={onClose}>Close</button>
      </div>
    </div>
  );
}

export default function FinanceBankMatch({ onImport }) {
  const [space, setSpace] = useState(null);
  const [find, setFind] = useState('');
  const sought = useRef('');
  const [open, setOpen] = useState(null); // { id, start, key }
  const [notice, setNotice] = useState(null);
  const counter = useRef(0);

  const load = useCallback(async () => {
    try { setSpace(await financeAPI.bankWorkspace(sought.current ? { find: sought.current } : {})); } catch (e) { setNotice({ kind: 'error', text: failure(e).message }); }
  }, []);
  useEffect(() => { load(); }, [load]);

  const start = (line, choice) => { counter.current += 1; setOpen({ id: line.id, start: choice, key: counter.current }); setNotice(null); setMatched(null); };
  const [matched, setMatched] = useState(null); // shown where the list was being worked on
  const done = async (text) => { setOpen(null); setMatched(null); await load(); setMatched({ text }); };

  if (!space) return notice ? <Notice kind={notice.kind}>{notice.text}</Notice> : <p className="pos-muted">Loading…</p>;
  return (
    <>
      {notice && <Notice kind={notice.kind}>{notice.text}</Notice>}
      <div className="pos-card">
        <h2>Statement lines to match ({space.open_lines})</h2>
        {matched && <Outcome kind="success" label="Matching result" watch={matched}><p>{matched.text}</p></Outcome>}
        {!space.open_lines && space.statement_lines === 0 && (
          <>
            <p><strong>No statement has been imported.</strong> Nothing has been checked against the bank yet.</p>
            {onImport && <button type="button" className="pos-button primary" onClick={onImport}>Import bank statement</button>}
          </>
        )}
        {!space.open_lines && space.statement_lines !== 0 && (
          <p className="pos-muted">No imported line is waiting to be matched.
            {space.set_aside_lines > 0 ? ` ${space.set_aside_lines} ${space.set_aside_lines === 1 ? 'line was' : 'lines were'} classified without a record, not matched: see Summary.` : ''}
            {space.payments.length || space.expenses.length ? ' Money recorded below is still not on a statement.' : ''}
          </p>
        )}
        {(space.open_lines > space.lines.length || sought.current) && (
          <>
            <form className="pos-row" onSubmit={(e) => { e.preventDefault(); sought.current = find.trim(); setOpen(null); load(); }}>
              <Field label="Find a line (date, text, amount, batch)"><input value={find} onChange={(e) => setFind(e.target.value)} /></Field>
              <button type="submit" className="pos-button">Find</button>
            </form>
            <p className="pos-muted">{sought.current ? `${space.found_lines} found for “${sought.current}”.` : ''} The newest {space.lines.length} are shown.</p>
          </>
        )}
        <ul className="pos-lines">
          {space.lines.map((line) => (
            <li key={line.id} data-testid="open-line">
              <LineHead line={line} />
              <div className="pos-badges">
                <StateBadge state={line.state} />
                {line.state === 'PARTIAL' && <strong>Unresolved: {signedMoney(line.unmatched)}</strong>}
                {line.settlement && <span className="pos-badge">{settlementName[line.settlement]}</span>}
              </div>
              {line.review && <Notice kind="warning">{reviewName[line.review]}</Notice>}
              {line.hint && <Notice kind="info">{line.hint}</Notice>}
              {open?.id === line.id ? <Builder key={open.key} line={line} space={space} start={open.start} onDone={done} onClose={() => setOpen(null)} /> : (
                <>
                  {line.suggestions.length > 0 && (
                    <div className="bank-suggestions">
                      {line.ambiguous && <small>More than one record fits equally well. Check which one it is.</small>}
                      {line.suggestions.map((s) => (
                        <button key={`${s.kind}:${s.lines.join()}:${s.payments.join()}:${s.expenses.join()}`} type="button" className="pos-button bank-suggestion" onClick={() => start(line, fromSuggestion(line, s))}>
                          <strong>{s.strength === 'STRONG' ? 'Strong' : s.strength === 'LIKELY' ? 'Likely' : 'Possible'} match suggested:</strong>
                          <span>{s.why}</span>
                          <small>{[...s.payments.map((id) => space.payments.find((p) => p.id === id)).filter(Boolean).map((p) => `sale #${p.sale_id} ${methodName[p.method]} ${dayText(p.date)}`),
                            ...s.expenses.map((id) => space.expenses.find((e) => e.id === id)).filter(Boolean).map((e) => e.description)].slice(0, 6).join(' · ')}</small>
                          <span className="pos-link">Review suggested match</span>
                        </button>
                      ))}
                    </div>
                  )}
                  <button type="button" className="pos-link" onClick={() => start(line, emptyChoice())}>Match manually</button>
                </>
              )}
            </li>
          ))}
        </ul>
      </div>

      <div className="pos-card">
        <h2>Recorded money not yet on a statement</h2>
        {!space.payments.length && !space.expenses.length && <p className="pos-muted">Nothing is outstanding.</p>}
        {space.payments.length > 0 && (
          <details open={!space.open_lines}>
            <summary>Payments and refunds ({space.payments.length})</summary>
            <ul className="pos-lines">
              {space.payments.map((p) => (
                <li key={p.id}><div className="pos-line-head">
                  <span><Link to={`${POS}/sales/${p.sale_id}`}>{paymentName(p)}</Link><small>{dayText(p.date)}{p.reference ? ` · ref ${p.reference}` : ''}{p.verified ? '' : ' · not verified'}{p.partly ? ' · partly matched' : ''}</small></span>
                  <strong>{signedMoney(p.unmatched)}</strong>
                </div></li>
              ))}
            </ul>
          </details>
        )}
        {space.expenses.length > 0 && (
          <details open={!space.open_lines}>
            <summary>Expenses and other records ({space.expenses.length})</summary>
            <ul className="pos-lines">
              {space.expenses.map((e) => (
                <li key={e.id}><div className="pos-line-head">
                  <span>{e.description}<small>{dayText(e.date)} · {natureName[e.nature]}{e.paid_from === 'OWNER_PERSONAL' ? ' · from my own money' : ''}{e.unmatched === null ? ' · no exchange rate yet' : ''}{e.partly ? ' · partly matched' : ''}</small></span>
                  <strong>{signedMoney(e.unmatched)}</strong>
                </div></li>
              ))}
            </ul>
          </details>
        )}
        {space.awaiting_deposit.length > 0 && (
          <details>
            <summary>Card transactions waiting for their deposit ({space.awaiting_deposit.length})</summary>
            <ul className="pos-lines">
              {space.awaiting_deposit.map((l) => (
                <li key={l.id}><div className="pos-line-head">
                  <span>{l.description}<small>{dayText(l.date)} · {l.account}{l.batch ? ` · batch ${l.batch}` : ''} · {settlementName[l.settlement]}</small></span>
                  <strong>{signedMoney(l.net_unsettled)}</strong>
                </div></li>
              ))}
            </ul>
          </details>
        )}
      </div>
    </>
  );
}
