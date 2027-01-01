// ARCH-POS-01 (POS-11): the statements against the records for a period, and every statement line with its state.
import React, { useCallback, useEffect, useState } from 'react';
import { financeAPI } from '../../services/api';
import { businessToday } from '../AdminSalesTaxPage';
import { Notice, failure, useAction, dayText } from './posShared';
import { signedMoney, Field, counted } from './financeShared';
import { LineHead, StateBadge, sourceName, settlementName, reviewName, classificationName } from './bankShared';

// Money that left the account takes a fuller reason before it is set aside.
const takes = (line) => String(line.amount).startsWith('-');
const Pair = ({ label, value }) => <><dt>{label}</dt><dd>{value}</dd></>;

function Side({ title, side }) {
  return (
    <>
      <h3>{title}</h3>
      <dl className="pos-totals">
        <Pair label="Matched to records" value={signedMoney(side.matched)} />
        <Pair label="Explained, no record" value={signedMoney(side.set_aside)} />
        <Pair label="Unresolved" value={signedMoney(side.unresolved)} />
        <Pair label="Excluded as recorded by mistake" value={signedMoney(side.excluded)} />
        <dt className="due">On the statement</dt><dd className="due">{signedMoney(side.total)}</dd>
      </dl>
    </>
  );
}

const outstandingName = {
  card_payments: 'Card payments', card_refunds: 'Card refunds', zelle_received: 'Zelle received', zelle_returned: 'Zelle returned', cash_not_banked: 'Cash taken or returned', expenses: 'Expenses and other records', owner_money: 'Owner money put in, coming in',
};
const filters = { open: 'Unresolved', all: 'All', MATCHED: 'Matched', SET_ASIDE: 'Explained, no record', EXCLUDED: 'Excluded' };

export default function FinanceBankSummary() {
  const today = businessToday();
  const [period, setPeriod] = useState({ from: `${today.slice(0, 4)}-01-01`, to: today });
  const [data, setData] = useState(null);
  const [lines, setLines] = useState([]);
  const [filter, setFilter] = useState('open');
  const [aside, setAside] = useState({ id: null, reason: '', confirm: false });
  const [both, setBoth] = useState({ id: null, reason: '' });
  const [notice, setNotice] = useState(null);
  const [busy, run] = useAction();

  const load = useCallback(async (p) => {
    try {
      const [summary, found] = await Promise.all([financeAPI.bankSummary(p), financeAPI.bankLines(p)]);
      setData(summary);
      setLines(found.lines);
    } catch (e) { setData(null); setNotice({ kind: 'error', text: failure(e).message }); }
  }, []);
  useEffect(() => { load({ from: `${today.slice(0, 4)}-01-01`, to: today }); }, [load, today]);

  const change = (work, text) => run(async () => {
    setNotice(null);
    try {
      await work();
      setNotice({ kind: 'success', text });
      setAside({ id: null, reason: '', confirm: false });
      await load(period);
    } catch (e) { setNotice({ kind: 'error', text: failure(e).message }); }
  });

  const restore = (id, body) => run(async () => {
    setNotice(null);
    try {
      await financeAPI.restoreLine(id, body);
      setNotice({ kind: 'success', text: 'Restored.' });
      setBoth({ id: null, reason: '' });
      await load(period);
    } catch (e) {
      setNotice({ kind: 'error', text: failure(e).message });
      if (failure(e).code === 'REPLACED_SINCE') setBoth({ id, reason: '' });
    }
  });

  const shown = lines.filter((l) => (filter === 'all' ? true : filter === 'open' ? ['UNMATCHED', 'PARTIAL'].includes(l.state) : l.state === filter));
  const card = data?.card;
  const outstanding = data ? Object.entries(outstandingName).filter(([k]) => data.outstanding[k].count) : [];

  return (
    <>
      <form data-filter className="pos-card" onSubmit={(e) => { e.preventDefault(); setNotice(null); load(period); }}>
        <div className="pos-row">
          <Field label="From" small><input type="date" required value={period.from} onChange={(e) => setPeriod({ ...period, from: e.target.value })} /></Field>
          <Field label="To" small><input type="date" required value={period.to} onChange={(e) => setPeriod({ ...period, to: e.target.value })} /></Field>
          <button type="submit" className="pos-button primary">Show</button>
        </div>
        <p className="pos-muted">Statement lines by their own date.</p>
      </form>
      {notice && <Notice kind={notice.kind}>{notice.text}</Notice>}

      {data && (
        <>
          {data.review.length > 0 && (
            <Notice kind="warning">
              <strong>For your review:</strong>
              <ul>{data.review.map((l) => <li key={l.id}>{dayText(l.date)} · {l.description} · {signedMoney(l.unmatched)}: {reviewName[l.review]}</li>)}</ul>
            </Notice>
          )}
          {!data.accounts.length && <p className="pos-muted">No statement lines in these dates.</p>}
          <div className="pos-columns">
            {data.accounts.map((a) => (
              <div className="pos-card" key={`${a.source}|${a.account}`} data-testid="account-summary">
                <h2>{sourceName[a.source]}: {a.account}</h2>
                <p className="pos-muted">{counted(a.lines, 'line')}: {a.counts.matched} matched, {a.counts.partial} part matched, {a.counts.unmatched} not matched{a.counts.set_aside ? `, ${a.counts.set_aside} explained` : ''}{a.counts.excluded ? `, ${a.counts.excluded} excluded` : ''}.</p>
                <Side title="Money in" side={a.money_in} />
                <Side title="Money out" side={a.money_out} />
                {!(a.money_in.balances && a.money_out.balances) && <Notice>These figures do not add up. Report this before relying on them.</Notice>}
              </div>
            ))}
            {card.transactions > 0 && (
              <div className="pos-card" data-testid="card-summary">
                <h2>Card settlement</h2>
                <dl className="pos-totals">
                  <Pair label="Sales" value={signedMoney(card.sales)} />
                  <Pair label="Refunds" value={signedMoney(card.refunds)} />
                  <Pair label="Chargebacks" value={signedMoney(card.chargebacks)} />
                  <Pair label="Fee rows" value={signedMoney(card.fee_rows)} />
                  <Pair label="Adjustments" value={signedMoney(card.adjustments)} />
                  <dt className="due">Gross</dt><dd className="due">{signedMoney(card.gross)}</dd>
                  <Pair label="Less fees on sales and refunds" value={signedMoney(card.fees)} />
                  <dt className="due">Net to be deposited</dt><dd className="due">{signedMoney(card.net)}</dd>
                  <Pair label="Matched to bank deposits" value={signedMoney(card.settled_by_deposits)} />
                  <Pair label="Waiting for a deposit" value={signedMoney(card.awaiting_deposit)} />
                </dl>
                {card.without_fee_figure > 0 && <p className="pos-muted">{card.without_fee_figure} transaction(s) have no fee in the report, so the estimate still stands for them.</p>}
                {!card.balances && <Notice>These figures do not add up. Report this before relying on them.</Notice>}
              </div>
            )}
            <div className="pos-card">
              <h2>Recorded, not on a statement</h2>
              {!outstanding.length && !data.outstanding.expenses_without_dollars && <p className="pos-muted">Nothing recorded in these dates is outstanding.</p>}
              <dl className="pos-totals">
                {outstanding.map(([k, label]) => <Pair key={k} label={`${label} (${data.outstanding[k].count})`} value={signedMoney(data.outstanding[k].amount)} />)}
              </dl>
              {data.outstanding.expenses_without_dollars > 0 && <p className="pos-muted">{data.outstanding.expenses_without_dollars} expense(s) have no exchange rate yet and cannot be matched.</p>}
              {data.fee_changes.payments > 0 && (
                <>
                  <h3>Card fees taken from statements</h3>
                  <dl className="pos-totals">
                    <Pair label={`Payments of these dates (${data.fee_changes.payments})`} value={signedMoney(data.fee_changes.from_statements)} />
                    <Pair label="Counted before (estimate or typed)" value={signedMoney(data.fee_changes.counted_before)} />
                  </dl>
                  {data.fee_changes.had_no_figure > 0 && <p className="pos-muted">{data.fee_changes.had_no_figure} had no fee figure before.</p>}
                </>
              )}
            </div>
          </div>

          <div className="pos-card">
            <h2>Statement lines</h2>
            <Field label="Show"><select value={filter} onChange={(e) => setFilter(e.target.value)}>{Object.entries(filters).map(([v, l]) => <option key={v} value={v}>{l}</option>)}</select></Field>
            {!shown.length && <p className="pos-muted">No lines.</p>}
            <ul className="pos-lines">
              {shown.slice(0, 300).map((l) => (
                <li key={l.id} data-testid="statement-line">
                  <LineHead line={l} />
                  <div className="pos-badges">
                    <StateBadge state={l.state} />
                    {l.state === 'PARTIAL' && <span>Unresolved: {signedMoney(l.unmatched)}</span>}
                    {l.settlement && <span className="pos-badge">{settlementName[l.settlement]}</span>}
                    {l.classification && <small>{classificationName[l.classification]}</small>}
                  </div>
                  {l.exclude_reason && <small>Excluded: {l.exclude_reason}</small>}
                  {l.state === 'EXCLUDED' && (both.id === l.id ? (
                    <div className="pos-row">
                      <Field label="A line in force looks the same. Why are both real?"><input maxLength={500} value={both.reason} onChange={(e) => setBoth({ id: l.id, reason: e.target.value })} /></Field>
                      <button type="button" className="pos-button primary" disabled={busy || both.reason.trim().length < 5} onClick={() => restore(l.id, { reason: both.reason })}>Restore anyway</button>
                      <button type="button" className="pos-link" onClick={() => setBoth({ id: null, reason: '' })}>Keep it excluded</button>
                    </div>
                  ) : <button type="button" className="pos-link" disabled={busy} onClick={() => restore(l.id)}>Restore</button>)}
                  {l.state === 'UNMATCHED' && !l.matches.length && (aside.id === l.id ? (
                    <div>
                      <div className="pos-row">
                        <Field label={takes(l) ? 'Why is this money not to be counted? (20 characters or more)' : 'Why is this line wrong?'}>
                          <input maxLength={500} value={aside.reason} onChange={(e) => setAside({ ...aside, reason: e.target.value })} />
                        </Field>
                        <button type="button" className="pos-button primary" disabled={busy || aside.reason.trim().length < (takes(l) ? 20 : 5) || (takes(l) && !aside.confirm)}
                          onClick={() => change(() => financeAPI.excludeLine(l.id, { reason: aside.reason, confirm_deduction: aside.confirm }), 'Excluded. It stays in the records.')}>Exclude line</button>
                        <button type="button" className="pos-link" onClick={() => setAside({ id: null, reason: '', confirm: false })}>Cancel</button>
                      </div>
                      {takes(l) && (
                        <label className="pos-check"><input type="checkbox" checked={aside.confirm} onChange={(e) => setAside({ ...aside, confirm: e.target.checked })} /> Do not count the {signedMoney(String(l.amount).slice(1))} that left the account</label>
                      )}
                    </div>
                  ) : <button type="button" className="pos-link danger" onClick={() => setAside({ id: l.id, reason: '', confirm: false })}>Recorded by mistake</button>)}
                </li>
              ))}
            </ul>
            {shown.length > 300 && <p className="pos-muted">The first 300 of {shown.length} are shown. Narrow the dates.</p>}
          </div>
        </>
      )}
    </>
  );
}
