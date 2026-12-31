// ARCH-POS-01 (POS-6): unfinished sales and the sales history.
import React, { useEffect, useRef, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { salesAPI } from '../../services/api';
import { POS, PosShell, Notice, money, toCents, failure, useRequireSeller, statusName, nextStepName, dayText } from './posShared';

const VIEWS = [['unfinished', 'Unfinished'], ['all', 'All sales'], ['COMPLETED', 'Completed'], ['CANCELLED', 'Cancelled']];

export default function PosSalesPage() {
  const { ready } = useRequireSeller();
  const [params, setParams] = useSearchParams();
  const view = params.get('view') || 'unfinished';
  const query = params.get('q') || '';
  const [text, setText] = useState(query);
  const [result, setResult] = useState(null);
  const [error, setError] = useState(null);
  const latest = useRef(0);
  const [tries, setTries] = useState(0);

  // A search looks through every sale, whichever list is chosen.
  const searching = query.trim() !== '';
  const shown = searching && view === 'unfinished' ? 'all' : view;

  useEffect(() => {
    const t = setTimeout(() => {
      if (text !== query) setParams((p) => { const n = new URLSearchParams(p); if (text) n.set('q', text); else n.delete('q'); return n; }, { replace: true });
    }, 300);
    return () => clearTimeout(t);
  }, [text, query, setParams]);

  useEffect(() => {
    if (!ready) return;
    const turn = ++latest.current;
    setResult(null); setError(null);
    const request = shown === 'unfinished'
      ? salesAPI.unfinished()
      : salesAPI.list({ limit: 100, ...(shown !== 'all' ? { status: shown } : {}), ...(searching ? { q: query.trim() } : {}) });
    request.then((data) => { if (turn === latest.current) setResult(data); })
      .catch((e) => { if (turn === latest.current) setError(failure(e).message); });
  }, [ready, shown, query, searching, tries]);

  const choose = (key) => {
    if (key === 'unfinished') setText('');
    setParams(key === 'unfinished' ? {} : { view: key, ...(text ? { q: text } : {}) }, { replace: true });
  };

  if (!ready) return null;
  return (
    <PosShell title="Sales">
      <label className="pos-field">Search
        <input type="search" value={text} onChange={(e) => setText(e.target.value)} placeholder="Number, customer, artwork or reference" />
      </label>
      <div className="pos-methods pos-views" role="group" aria-label="Which sales">
        {VIEWS.map(([key, label]) => (
          <button type="button" key={key} className={`pos-button${shown === key ? ' selected' : ''}`} aria-pressed={shown === key} onClick={() => choose(key)}>{label}</button>
        ))}
      </div>
      <Notice>{error}</Notice>
      {error && <button type="button" className="pos-button" onClick={() => setTries(tries + 1)}>Try again</button>}
      {!result && !error && <p className="pos-muted">Loading…</p>}
      {result && !result.sales.length && <p className="pos-muted">{shown === 'unfinished' ? 'Nothing is waiting.' : 'No sales found.'}</p>}
      <ul className="pos-sales">
        {result && result.sales.map((s) => (
          <li key={s.id}>
            <Link to={`${POS}/sales/${s.id}`} className="pos-card">
              <div className="pos-line-head">
                <span>
                  #{s.id} · {s.customer_name || 'No customer name'}
                  {s.items && <small>{s.items}</small>}
                  <small>{[dayText(s.sale_date), `by ${s.created_by}`].filter(Boolean).join(' · ')}</small>
                </span>
                <strong>{money(s.total)}</strong>
              </div>
              <span className={`pos-badge ${s.status}`}>{statusName[s.status]}</span>
              {s.next_step && <span className="pos-next">{s.next_step === 'COLLECT_PAYMENT' ? `${toCents(s.money.to_collect) < toCents(s.total) ? nextStepName.COLLECT_PAYMENT : 'Collect payment'}: ${money(s.money.to_collect)}` : nextStepName[s.next_step]}</span>}
              {s.money && toCents(s.money.owed_back) > 0 && <span className="pos-next">{money(s.money.owed_back)} owed to the customer</span>}
            </Link>
          </li>
        ))}
      </ul>
      {result && result.more && <p className="pos-muted">Only the newest are shown.</p>}
    </PosShell>
  );
}
