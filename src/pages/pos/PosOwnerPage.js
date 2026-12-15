// ARCH-POS-01 (POS-6): the owner's decisions: possible duplicate payments, held sales whose tax rate changed, and the
// processing-fee rates used for estimates.
import React, { useCallback, useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { salesAPI } from '../../services/api';
import { businessToday } from '../AdminSalesTaxPage';
import Comparison from './Comparison';
import { POS, PosShell, Notice, money, toCents, failure, useAction, useRequireSeller, methodName, methodLabel, chaseChannelName } from './posShared';

const when = (value) => new Date(value).toLocaleString('en-US', { dateStyle: 'medium', timeStyle: 'short' });
const noRate = { method: 'CHASE', chase_channel: '', percent: '', fixed_amount: '', effective_from: '', source_note: '' };

function Duplicate({ r, busy, act }) {
  const [note, setNote] = useState('');
  const [excess, setExcess] = useState(false);
  return (
    <li className="pos-card">
      <div className="pos-line-head">
        <span><Link to={`${POS}/sales/${r.sale_id}`}>Sale #{r.sale_id}</Link> · total {money(r.sale_total)}{r.customer_name ? ` · ${r.customer_name}` : ''}
          <small>Asked by {r.requested_by}, {when(r.requested_at)}</small></span>
        <strong>{money(r.amount)}</strong>
      </div>
      <p>Second payment? {methodName[r.method]}{r.reference ? `, reference ${r.reference}` : ', no reference'}. Evidence: “{r.evidence}”</p>
      <p className="pos-muted">Looks like:</p>
      <ul>
        {r.matched.map((e) => <li key={e.id}>{money(e.amount)} {methodName[e.method]}{e.reference ? ` ${e.reference}` : ''}, {e.status === 'RECORDED' ? 'not verified' : e.status.toLowerCase()}, by {e.created_by}, {when(e.received_at)}</li>)}
        {r.matches.filter((x) => x.source === 'request').map((x) => <li key={`request-${x.id}`}>another request waiting for you</li>)}
      </ul>
      <label className="pos-field">Your note (required)<input value={note} maxLength={1000} onChange={(e) => setNote(e.target.value)} /></label>
      <label className="pos-check"><input type="checkbox" checked={excess} onChange={(e) => setExcess(e.target.checked)} /> If it is more than is still due, record the rest as owed back</label>
      <div className="pos-row">
        <button type="button" className="pos-button primary" disabled={busy || !note.trim()}
          onClick={() => act(() => salesAPI.approveDuplicate(r.id, { note, record_excess_as_overpayment: excess }), 'Approved and recorded.')}>Approve: record it</button>
        <button type="button" className="pos-button" disabled={busy || !note.trim()}
          onClick={() => act(() => salesAPI.rejectDuplicate(r.id, { note }), 'Rejected. Nothing was recorded.')}>Reject</button>
      </div>
    </li>
  );
}

function Changed({ sale, busy, act, run, setError }) {
  const [preview, setPreview] = useState(null);
  const [reason, setReason] = useState('');
  return (
    <li className="pos-card">
      <div className="pos-line-head">
        <span><Link to={`${POS}/sales/${sale.id}`}>Sale #{sale.id}</Link>{sale.customer_name ? ` · ${sale.customer_name}` : ''}
          <small>Held by {sale.created_by} · collected {money(sale.money.recorded)}</small></span>
        <strong>{money(sale.total)}</strong>
      </div>
      {!preview
        ? (
          <button type="button" className="pos-button" disabled={busy} onClick={() => run(async () => {
            try { setPreview(await salesAPI.reprice(sale.id, { preview: true })); } catch (e) { setError(failure(e).message); }
          })}>Compare held and today’s rate</button>
        )
        : (
          <>
            <Comparison preview={preview} />
            {!preview.below_collected && (
              <>
                <label className="pos-field">Reason<input value={reason} maxLength={1000} onChange={(e) => setReason(e.target.value)} /></label>
                <button type="button" className="pos-button primary" disabled={busy || !reason.trim()}
                  onClick={() => act(() => salesAPI.reprice(sale.id, { reason }), `Today’s rate applied to sale #${sale.id}.`)}>Apply today’s rate</button>
              </>
            )}
            <p className="pos-muted">To keep the held rate instead, open the sale and complete it at the held rate.</p>
          </>
        )}
    </li>
  );
}

// The owner's decision that sales are recorded here. Permanent: from then on a US website request is fulfilled only through a sale.
function Activation({ state, busy, act }) {
  const [note, setNote] = useState('');
  const [sure, setSure] = useState(false);
  if (!state) return null;
  if (state.active) {
    return (
      <section className="pos-card" aria-label="Sales recording">
        <h2>Sales recording is on</h2>
        <p>Turned on by {state.activated_by}, {when(state.activated_at)}: “{state.note}”.</p>
        <p className="pos-muted">US website requests are fulfilled only by recording their sale. Requests quoted for another country keep the older way. This cannot be switched off.</p>
      </section>
    );
  }
  return (
    <section className="pos-card" aria-label="Sales recording">
      <h2>Sales recording is not on yet</h2>
      <p>Until you turn it on, website requests are fulfilled the older way, without a sale. Turn it on when you are ready to write every US sale and payment down here.</p>
      {!state.tax_ready && <Notice kind="warning">First set up a sales location with a tax rate in force today (Sales Tax on the dashboard).</Notice>}
      <p className="pos-muted">{state.open_us_requests} confirmed US {state.open_us_requests === 1 ? 'request is' : 'requests are'} still open. Each will need its sale recorded (or a past sale entered) once this is on.</p>
      <label className="pos-field">What you checked before turning it on
        <input value={note} maxLength={1000} onChange={(e) => setNote(e.target.value)} placeholder="For example: tax rates and payment methods verified" />
      </label>
      <label className="pos-check"><input type="checkbox" checked={sure} onChange={(e) => setSure(e.target.checked)} /> I understand this cannot be switched off</label>
      <button type="button" className="pos-button primary" disabled={busy || !state.tax_ready || !sure || note.trim().length < 10}
        onClick={() => act(() => salesAPI.activate({ confirm: true, note: note.trim() }), 'Sales recording is on.')}>Turn on sales recording</button>
    </section>
  );
}

export default function PosOwnerPage() {
  const { ready } = useRequireSeller({ ownerOnly: true });
  const [requests, setRequests] = useState(null);
  const [changed, setChanged] = useState(null);
  const [rates, setRates] = useState(null);
  const [activation, setActivation] = useState(null);
  const [rate, setRate] = useState(noRate);
  const [error, setError] = useState(null);
  const [info, setInfo] = useState(null);
  const [busy, run] = useAction();

  const load = useCallback(async () => {
    try {
      const [d, u, f, a] = await Promise.all([salesAPI.duplicates(), salesAPI.unfinished(), salesAPI.feeRates(), salesAPI.activation()]);
      setActivation(a);
      setRequests(d.requests);
      setChanged(u.sales.filter((s) => s.tax_rate_changed));
      setRates(f.rates);
    } catch (e) { setError(failure(e).message); }
  }, []);

  useEffect(() => {
    if (!ready) return;
    load();
    setRate((r) => ({ ...r, effective_from: r.effective_from || businessToday() }));
  }, [ready, load]);

  const act = (work, done) => run(async () => {
    setError(null); setInfo(null);
    try { await work(); setInfo(done); await load(); return true; } catch (e) { await load(); setError(failure(e).message); return false; }
  });

  if (!ready) return null;
  const waiting = (requests || []).filter((r) => r.status === 'PENDING');
  const decided = (requests || []).filter((r) => r.status !== 'PENDING').slice(0, 10);
  const unrated = rates ? Object.entries(chaseChannelName).filter(([key]) => !rates.some((r) => r.in_force && r.chase_channel === key)).map(([, label]) => label) : [];

  return (
    <PosShell title="Owner">
      <Notice>{error}</Notice>
      <Notice kind="success">{info}</Notice>

      <Activation state={activation} busy={busy} act={act} />

      <h2>Possible duplicate payments{waiting.length ? ` (${waiting.length})` : ''}</h2>
      {requests && !waiting.length && <p className="pos-muted">Nothing is waiting.</p>}
      <ul className="pos-sales">{waiting.map((r) => <Duplicate key={r.id} r={r} busy={busy} act={act} />)}</ul>
      {decided.length > 0 && (
        <details>
          <summary>Already decided</summary>
          <ul>{decided.map((r) => <li key={r.id}>Sale #{r.sale_id}: {money(r.amount)} {methodName[r.method]}, {r.status.toLowerCase()} by {r.decided_by}{r.decision_note ? `: ${r.decision_note}` : ''}</li>)}</ul>
        </details>
      )}

      <h2>Held sales with a changed tax rate{changed && changed.length ? ` (${changed.length})` : ''}</h2>
      {changed && !changed.length && <p className="pos-muted">None.</p>}
      <ul className="pos-sales">{(changed || []).map((s) => <Changed key={`${s.id}-${s.total}`} sale={s} busy={busy} act={act} run={run} setError={setError} />)}</ul>

      <h2>Processing fee rates</h2>
      <p className="pos-muted">Used to estimate the fee when a payment is recorded. Chase has a separate rate for each way of taking a card. The fee on the statement is entered on the payment itself. A correction is a new entry.</p>
      {rates && !rates.length && <p className="pos-muted">No rate entered, so no fee is estimated.</p>}
      {unrated.length > 0 && rates?.length > 0 && <p className="pos-muted">No Chase rate in force for: {unrated.join(', ')}. No fee is estimated for these.</p>}
      <ul className="pos-sales">
        {(rates || []).map((r) => (
          <li key={r.id} className="pos-card">
            <div className="pos-line-head">
              <span>{methodLabel(r)} {r.in_force ? <span className="pos-badge COMPLETED">In force</span> : null}<small>From {r.effective_from} · {r.source_note}</small></span>
              <strong>{r.percent}%{toCents(r.fixed_amount) ? ` + ${money(r.fixed_amount)}` : ''}</strong>
            </div>
          </li>
        ))}
      </ul>
      <form className="pos-card" aria-label="Add a fee rate" onSubmit={(e) => {
        e.preventDefault();
        const { chase_channel, ...entry } = rate;
        act(() => salesAPI.addFeeRate(rate.method === 'CHASE' ? rate : entry), 'Fee rate added.').then((ok) => { if (ok) setRate({ ...noRate, effective_from: businessToday() }); });
      }}>
        <h3>Add a rate</h3>
        <div className="pos-row">
          <label className="pos-field">Method
            <select value={rate.method} onChange={(e) => setRate({ ...rate, method: e.target.value })}>
              {Object.entries(methodName).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
            </select>
          </label>
          {rate.method === 'CHASE' && (
            <label className="pos-field">Card taken by
              <select required value={rate.chase_channel} onChange={(e) => setRate({ ...rate, chase_channel: e.target.value })}>
                <option value="">Choose…</option>
                {Object.entries(chaseChannelName).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
              </select>
            </label>
          )}
          <label className="pos-field">Percent<input required inputMode="decimal" value={rate.percent} onChange={(e) => setRate({ ...rate, percent: e.target.value })} /></label>
          <label className="pos-field">Fixed fee ($)<input type="number" min="0" step="0.01" inputMode="decimal" value={rate.fixed_amount} onChange={(e) => setRate({ ...rate, fixed_amount: e.target.value })} /></label>
          <label className="pos-field">Applies from<input type="date" required value={rate.effective_from} onChange={(e) => setRate({ ...rate, effective_from: e.target.value })} /></label>
        </div>
        <label className="pos-field">Where the rate comes from<input required maxLength={500} value={rate.source_note} onChange={(e) => setRate({ ...rate, source_note: e.target.value })} /></label>
        <button type="submit" className="pos-button primary" disabled={busy}>Add rate</button>
      </form>
    </PosShell>
  );
}
