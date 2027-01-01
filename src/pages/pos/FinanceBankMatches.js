// ARCH-POS-01 (POS-11): what has been matched, and unmatching. A match that is undone stays in the list with its reason.
import React, { useCallback, useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { financeAPI } from '../../services/api';
import { POS, Notice, failure, useAction, dayText } from './posShared';
import { signedMoney, Field } from './financeShared';
import { paymentName, classificationName } from './bankShared';

const kindName = { RECORDS: 'Matched to records', SETTLEMENT: 'Card deposit', OFFSET: 'Lines that cancel', NO_RECORD: 'No record needed' };

export default function FinanceBankMatches() {
  const [matches, setMatches] = useState(null);
  const [more, setMore] = useState(false);
  const [undo, setUndo] = useState({ id: null, reason: '' });
  const [notice, setNotice] = useState(null);
  const [busy, run] = useAction();

  const load = useCallback(async () => {
    try {
      const found = await financeAPI.bankMatches();
      setMatches(found.matches);
      setMore(found.more);
    } catch (e) { setNotice({ kind: 'error', text: failure(e).message }); }
  }, []);
  const older = () => run(async () => {
    try {
      const found = await financeAPI.bankMatches({ before: matches[matches.length - 1].id });
      setMatches((all) => [...all, ...found.matches]);
      setMore(found.more);
    } catch (e) { setNotice({ kind: 'error', text: failure(e).message }); }
  });
  useEffect(() => { load(); }, [load]);

  const unmatch = (m) => run(async () => {
    setNotice(null);
    try {
      await financeAPI.reverseMatch(m.id, { reason: undo.reason });
      setNotice({ kind: 'success', text: 'Match undone. The money records are unchanged; any fee taken from the statement went back to what it was.' });
      setUndo({ id: null, reason: '' });
      await load();
    } catch (e) {
      const f = failure(e);
      setNotice({ kind: f.code === 'NO_ANSWER' ? 'warning' : 'error', text: f.message });
      if (f.code === 'NO_ANSWER') await load();
    }
  });

  return (
    <div className="pos-card">
      <h2>Matched</h2>
      {notice && <Notice kind={notice.kind}>{notice.text}</Notice>}
      {matches && !matches.length && <p className="pos-muted">Nothing has been matched yet.</p>}
      <ul className="pos-lines">
        {(matches || []).map((m) => (
          <li key={m.id} data-testid="match-row" className={m.reversed_at ? 'pos-void' : ''}>
            <strong>{kindName[m.kind]}{m.classification ? `: ${classificationName[m.classification]}` : ''}</strong>
            <small>{dayText(m.created_at)} by {m.created_by}{m.note ? ` · ${m.note}` : ''}</small>
            {m.lines.map((l) => <small key={`l${l.id}${l.face}`}>Statement {dayText(l.date)} · {l.description} · {signedMoney(l.amount)}{l.face === 'NET' ? ' (net of fee)' : ''}</small>)}
            {m.payments.map((p) => (
              <small key={`p${p.id}`}><Link to={`${POS}/sales/${p.sale_id}`}>{paymentName(p)}</Link> of {dayText(p.date)} · {signedMoney(p.amount)}{p.fee !== null ? ` · fee ${signedMoney(p.fee)}` : ''}</small>
            ))}
            {m.expenses.map((e) => <small key={`e${e.id}`}>{e.description} of {dayText(e.date)} · {signedMoney(e.amount)}</small>)}
            {m.reversed_at && <small>Match undone {dayText(m.reversed_at)} by {m.reversed_by}: {m.reversal_reason}</small>}
            {!m.reversed_at && (undo.id === m.id ? (
              <div className="pos-row">
                <Field label="Reason for undoing the match"><input maxLength={1000} value={undo.reason} onChange={(e) => setUndo({ id: m.id, reason: e.target.value })} /></Field>
                <button type="button" className="pos-button primary" disabled={busy || undo.reason.trim().length < 5} onClick={() => unmatch(m)}>Undo match</button>
                <button type="button" className="pos-link" onClick={() => setUndo({ id: null, reason: '' })}>Cancel</button>
              </div>
            ) : <button type="button" className="pos-link danger" onClick={() => setUndo({ id: m.id, reason: '' })}>Undo match</button>)}
          </li>
        ))}
      </ul>
      {more && <button type="button" className="pos-button" disabled={busy} onClick={older}>Show older matches</button>}
    </div>
  );
}
