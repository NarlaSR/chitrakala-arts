// ARCH-POS-01 (POS-10): what inventory and sold work cost. Nothing here changes a price, a shipment or a sale.
import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { financeAPI } from '../../services/api';
import { businessToday } from '../AdminSalesTaxPage';
import { POS, Notice, failure, useAction, requestIdFor, reveal, dayText, datesInWords } from './posShared';
import { signedMoney, inCurrency, CostBadge, Field, RateFields } from './financeShared';

// One amount typed for a piece or for a made-to-order line.
function CostEntry({ title, version, save, allowWithdraw, onDone, onDirty, works = [] }) {
  const today = businessToday();
  const [busy, run] = useAction();
  const [form, setForm] = useState({ status: 'COMPLETE', amount: '', currency: 'USD', fx: {}, reason: '' });
  const [error, setError] = useState(null);
  const [again, setAgain] = useState(''); // the returned work sold again
  const [differs, setDiffers] = useState({ asked: false, reason: '' });
  const ids = useRef(null);
  const set = (key) => (e) => setForm({ ...form, [key]: e.target.value });
  const withdraw = form.status === 'INCOMPLETE';
  const typed = [form.amount, form.reason, form.fx.rate, form.fx.date, form.fx.source, differs.reason].some((v) => String(v || '').trim()) || !!again || withdraw;
  useEffect(() => { onDirty(typed); return () => onDirty(false); }, [typed, onDirty]);

  const submit = (event) => {
    event.preventDefault();
    run(async () => {
      setError(null);
      const sent = { expected_version: version, status: again ? 'COMPLETE' : form.status, reason: form.reason };
      if (again) sent.resale_of_line_id = Number(again);
      else if (differs.reason.trim()) sent.not_resale_reason = differs.reason.trim();
      if (!withdraw && !again) {
        Object.assign(sent, { amount: form.amount.trim(), currency: form.currency });
        if (form.currency === 'INR') Object.assign(sent, { fx_rate: form.fx.rate || undefined, fx_date: form.fx.date || undefined, fx_source: form.fx.source || undefined });
      }
      try {
        await save({ ...sent, client_request_id: requestIdFor(ids, sent) });
        onDone(`Recorded: ${title}.`);
      } catch (e) {
        const f = failure(e);
        if (f.code === 'POSSIBLE_RETURNED_WORK') setDiffers((d) => ({ ...d, asked: true }));
        setError(f.message);
      }
    });
  };

  return (
    <form onSubmit={submit} className="pos-decision" data-testid="cost-entry">
      <p><strong>{title}</strong></p>
      {works.length > 0 && (
        <Field label="Returned work sold again?"><select value={again} onChange={(e) => { setAgain(e.target.value); setError(null); }}>
          <option value="">No, this has its own cost</option>
          {works.map((w) => <option key={w.line_id} value={w.line_id}>Yes: “{w.title}” from sale #{w.sale_id}, returned {dayText(w.returned_on)}</option>)}
        </select></Field>
      )}
      {again ? <p className="pos-muted">Its cost stays on the first sale, so none is added here.</p> : (
      <div className="pos-row">
        <Field label="This figure is" small><select value={form.status} onChange={set('status')}>
          <option value="COMPLETE">Actual</option><option value="ESTIMATED">An estimate</option>
          {allowWithdraw && version > 0 && <option value="INCOMPLETE">Withdraw: unknown</option>}
        </select></Field>
        {!withdraw && <Field label="Currency" small><select value={form.currency} onChange={set('currency')}><option value="USD">US dollars</option><option value="INR">Rupees</option></select></Field>}
        {!withdraw && <Field label="Total cost" small><input inputMode="decimal" required value={form.amount} onChange={set('amount')} /></Field>}
      </div>
      )}
      {!again && !withdraw && form.currency === 'INR' && <RateFields value={form.fx} today={today} onChange={(fx) => setForm({ ...form, fx })} />}
      {differs.asked && !again && <Field label="Reason it is different work"><input maxLength={500} value={differs.reason} onChange={(e) => setDiffers({ asked: true, reason: e.target.value })} /></Field>}
      <Field label="What it is based on"><input required minLength={10} maxLength={1000} value={form.reason} onChange={set('reason')} placeholder="Supplier receipt, artist invoice…" /></Field>
      <Notice>{error}</Notice>
      <button type="submit" className="pos-button primary" disabled={busy}>Record cost</button>
    </form>
  );
}

// What still stands between a rupee amount and its dollar amount, named field by field. A rate already filled in is only
// the one typed on the shipment: it is not used until all three are given here.
function rateNeeds(rate, component) {
  const missing = [!rate.rate && 'rupees for $1', !rate.date && 'the rate date', !rate.source && 'where the rate is from'].filter(Boolean);
  if (!missing.length) return 'Preview costs to see the dollar amount.';
  const filled = component.known_rate && Number(rate.rate) === Number(component.known_rate) ? `The rate ${Number(rate.rate)} is filled in from the shipment. ` : '';
  return `Dollar amount unknown until the rate, its date and its source are given. ${filled}Still missing: ${missing.join(' and ')}.`;
}

function ShipmentCosts({ id, onSaved, onDirty, onClose, seek }) {
  const today = businessToday();
  const [busy, run] = useAction();
  const [view, setView] = useState(null);
  const [form, setForm] = useState(null);
  const [fresh, setFresh] = useState(false); // the preview on screen matches the form
  const [notice, setNotice] = useState(null);
  const [accept, setAccept] = useState(false);
  const [needsAccept, setNeedsAccept] = useState(false);
  const [note, setNote] = useState('');
  const ids = useRef(null);
  const card = useRef(null);
  const ready = Boolean(view && form);
  // Opened beside its row: bring its heading into view, also when it is asked for again.
  useEffect(() => { if (ready) reveal(card.current); }, [ready, seek]);

  const load = useCallback(async () => {
    try {
      const data = await financeAPI.shipment(id);
      setView(data);
      const d = data.declaration;
      setForm({ rates: d.rates || {}, all_costs_recorded: d.all_costs_recorded, estimated: d.estimated, estimate_note: d.estimate_note || '' });
      setFresh(true);
      onDirty(false);
    } catch (e) { setNotice({ kind: 'error', text: failure(e).message }); }
  }, [id, onDirty]);
  useEffect(() => { load(); }, [load]);

  if (!view || !form) return <div className="pos-card">{notice ? <Notice kind={notice.kind}>{notice.text}</Notice> : 'Loading…'}</div>;

  const edit = (next) => { setForm(next); setFresh(false); onDirty(true); };
  const rateOf = (c) => form.rates[c.key] || (c.known_rate ? { rate: String(Number(c.known_rate)), date: c.paid_on || '', source: '' } : {});
  const declaration = () => ({
    rates: Object.fromEntries(view.components.filter((c) => c.needs_rate).map((c) => [c.key, rateOf(c)]).filter(([, r]) => r.rate || r.date || r.source)),
    all_costs_recorded: form.all_costs_recorded, estimated: form.estimated, estimate_note: form.estimate_note,
  });

  const preview = () => run(async () => {
    setNotice(null);
    try {
      // A rate with no source yet is left out, so the preview can still show what is known.
      const d = declaration();
      d.rates = Object.fromEntries(Object.entries(d.rates).filter(([, r]) => r.rate && r.date && r.source));
      setView({ ...(await financeAPI.previewShipment(id, d)), confirmed: view.confirmed });
      setFresh(true);
      setNeedsAccept(false);
      setAccept(false);
    } catch (e) { setNotice({ kind: 'error', text: failure(e).message }); }
  });

  const confirm = () => run(async () => {
    setNotice(null);
    const d = declaration();
    d.rates = Object.fromEntries(Object.entries(d.rates).filter(([, r]) => r.rate && r.date && r.source));
    const sent = { ...d, expected_hash: view.hash, reason: note, accept_unknown: accept };
    try {
      const done = await financeAPI.confirmShipment(id, { ...sent, client_request_id: requestIdFor(ids, sent) });
      setNotice({ kind: 'success', text: done.created === false ? 'This was already recorded; nothing was added twice.' : `Costs recorded for ${done.pieces_changed} piece(s).` });
      await load();
      onSaved();
    } catch (e) {
      const f = failure(e);
      if (f.code === 'WOULD_LOSE_COST') setNeedsAccept(true);
      if (f.code === 'STALE_COSTS') setFresh(false);
      setNotice({ kind: f.code === 'NO_ANSWER' ? 'warning' : 'error', text: f.message });
    }
  });

  const changing = view.pieces.filter((p) => p.changes).length;
  return (
    <section className="pos-card" data-testid="shipment-costs" ref={card} tabIndex={-1} aria-label={`Costs of ${view.shipment.reference_number}`}>
      <h2>{view.shipment.reference_number}: costs</h2>
      <p className="pos-muted">{view.confirmed ? `Last recorded by ${view.confirmed.by} on ${new Date(view.confirmed.at).toLocaleDateString('en-US', { dateStyle: 'medium' })}.` : view.components.length ? 'Cost per piece is not recorded yet: the amounts below are on the shipment, but no piece has a cost until you record it here.' : 'No cost is recorded on this shipment yet.'} Supplier cost and expenses are entered on the <Link to={`/ckk-secure-admin/shipments/${id}`}>shipment</Link>.</p>

      <h3>What makes up the cost</h3>
      {!view.components.length && <p className="pos-muted">No supplier cost or allocated expense is recorded on this shipment.</p>}
      {view.components.map((c) => (
        <div key={c.key} className="pos-decision">
          <div className="pos-line-head"><span>{c.name.charAt(0).toUpperCase() + c.name.slice(1)}</span><strong>{inCurrency(c.original, c.currency)}</strong></div>
          <p className="pos-muted">{c.usd === null ? rateNeeds(rateOf(c), c) : `In dollars: ${signedMoney(c.usd)}`}</p>
          {c.needs_rate && <RateFields name={c.name} value={rateOf(c)} today={today} onChange={(r) => edit({ ...form, rates: { ...form.rates, [c.key]: r } })} />}
        </div>
      ))}
      <label className="pos-check"><input type="checkbox" checked={form.all_costs_recorded} onChange={(e) => edit({ ...form, all_costs_recorded: e.target.checked })} /> Every cost of this shipment is recorded</label>
      <label className="pos-check"><input type="checkbox" checked={form.estimated} onChange={(e) => edit({ ...form, estimated: e.target.checked })} /> Some of these figures are estimates</label>
      {form.estimated && <Field label="What is estimated"><input maxLength={500} value={form.estimate_note} onChange={(e) => edit({ ...form, estimate_note: e.target.value })} /></Field>}
      <button type="button" className={`pos-button${fresh ? '' : ' primary'}`} disabled={busy} onClick={preview}>Preview costs</button>

      <h3>Cost per piece</h3>
      <p className="pos-muted">Worked out from the amounts above. A cost stays unknown until each of its parts has a dollar amount and is shared out to the artworks.</p>
      {!fresh && <Notice kind="warning">The figures below are from before your last change. Preview again.</Notice>}
      <ul className="pos-lines">
        {view.lines.map((l) => (
          <li key={l.shipment_item_id}>
            <div className="pos-line-head">
              <span>{l.title}{l.size_label ? ` · ${l.size_label}` : ''} × {l.quantity} <CostBadge status={l.cost_status} />
                {view.pieces.filter((p) => p.shipment_item_id === l.shipment_item_id).map((p) => (
                  <small key={p.unit_id}>Piece #{p.unit_id}: {p.amount === null ? `unknown (known so far ${signedMoney(p.known_amount)})` : signedMoney(p.amount)}{p.changes && p.current ? `, now ${p.current.amount === null ? 'unknown' : signedMoney(p.current.amount)}` : ''}</small>
                ))}
                {l.pieces_without_record > 0 && <small>{l.pieces_without_record} piece(s) of this line have no inventory record.</small>}
                {l.reasons.map((r) => <small key={r}>{datesInWords(r)}</small>)}
              </span>
              <strong>{l.total === null ? 'Unknown' : signedMoney(l.total)}</strong>
            </div>
          </li>
        ))}
      </ul>
      {view.unmatched_units.length > 0 && <p className="pos-muted">Pieces that match no shipment line (record their cost singly): {view.unmatched_units.map((u) => `#${u}`).join(', ')}</p>}

      {view.adjustments.length > 0 && (
        <>
          <h3>Sales already made that will be adjusted</h3>
          <ul className="pos-lines">
            {view.adjustments.map((a) => (
              <li key={`${a.sale_id}-${a.unit_id}`}><Link to={`${POS}/sales/${a.sale_id}`}>Sale #{a.sale_id}</Link> of {dayText(a.sale_date)}: {a.title}, cost {a.status_before === 'INCOMPLETE' ? 'unknown' : signedMoney(a.before)} → {a.status === 'INCOMPLETE' ? 'unknown' : signedMoney(a.after)}</li>
            ))}
          </ul>
        </>
      )}

      {changing > 0 ? (
        <>
          <Field label="Note (optional)"><input maxLength={1000} value={note} onChange={(e) => { setNote(e.target.value); onDirty(true); }} /></Field>
          {view.not_shipped > 0 && <Notice kind="warning">Costs can be recorded once the shipment is marked shipped. Until then its lines can still change.</Notice>}
          {needsAccept && <label className="pos-check"><input type="checkbox" checked={accept} onChange={(e) => setAccept(e.target.checked)} /> Yes, these costs are really unknown; replace the recorded ones</label>}
          {notice && <Notice kind={notice.kind}>{notice.text}</Notice>}
          <button type="button" className="pos-button primary wide" disabled={busy || !fresh || view.not_shipped > 0} onClick={confirm}>Record these costs ({changing} piece(s))</button>
        </>
      ) : (
        <>
          {notice && <Notice kind={notice.kind}>{notice.text}</Notice>}
          {fresh && view.pieces.length > 0 && <p className="pos-muted">These are the costs on record.</p>}
        </>
      )}
      <button type="button" className="pos-link" onClick={onClose}>Close these costs</button>
    </section>
  );
}

function PieceCost({ id, onSaved, onDirty, works }) {
  const [piece, setPiece] = useState(null);
  const [error, setError] = useState(null);
  const card = useRef(null);
  const ready = Boolean(piece);
  useEffect(() => { if (ready) reveal(card.current); }, [ready]);
  const load = useCallback(async () => {
    setError(null);
    try { setPiece(await financeAPI.piece(id)); } catch (e) { setPiece(null); setError(failure(e).message); }
  }, [id]);
  useEffect(() => { load(); }, [load]);
  if (!piece) return <div className="pos-card">{error ? <Notice>{error}</Notice> : 'Loading…'}</div>;
  return (
    <div className="pos-card" ref={card} tabIndex={-1}>
      <h2>Piece #{piece.id} · {piece.title}{piece.size_label ? ` · ${piece.size_label}` : ''}</h2>
      <ul className="pos-lines">
        {piece.versions.map((v) => (
          <li key={v.id}>
            <div className="pos-line-head">
              <span><CostBadge status={v.cost_status} /> {v.source === 'MANUAL' ? v.basis.reason : `Shipment ${v.basis.shipment_reference || ''}`}
                <small>Version {v.version} · {v.created_by}, {new Date(v.created_at).toLocaleDateString('en-US', { dateStyle: 'medium' })}{v.basis.currency === 'INR' ? ` · ${inCurrency(v.basis.original_amount, 'INR')} at ${v.basis.rate} on ${dayText(v.basis.rate_date)}, ${v.basis.rate_source}` : ''}</small>
              </span>
              <strong>{v.amount === null ? 'Unknown' : signedMoney(v.amount)}</strong>
            </div>
          </li>
        ))}
      </ul>
      {!piece.versions.length && <p className="pos-muted">No cost recorded.</p>}
      {piece.costed_with_shipment
        ? <p className="pos-muted">This piece is on a line of shipment {piece.reference_number}. Its cost is recorded with that shipment, above, so it is not counted twice.</p>
        : <CostEntry key={piece.version} onDirty={onDirty} works={works} title={`Cost of piece #${piece.id}`} version={piece.version} save={(b) => financeAPI.setPieceCost(piece.id, b)}
          onDone={(message) => { onSaved(message); load(); }} />}
    </div>
  );
}

export default function FinanceCosts({ unrecorded }) {
  const [shipments, setShipments] = useState(null);
  const [missing, setMissing] = useState(null);
  const [recorded, setRecorded] = useState([]);
  const [works, setWorks] = useState([]); // returned made-to-order or custom work not yet sold again
  const [shipment, setShipment] = useState(null);
  const [piece, setPiece] = useState(null);
  const [line, setLine] = useState(null);
  const [asked, setAsked] = useState('');
  const [notice, setNotice] = useState(null);
  const [seek, setSeek] = useState(0);
  // Which of the three entry places hold something typed and not recorded: the shipment, a line, a single piece.
  const mark = useCallback((key, on) => { if (on) unrecorded.current.add(key); else unrecorded.current.delete(key); }, [unrecorded]);
  const onDirty = useCallback((on) => mark('shipment', on), [mark]);
  const lineDirty = useCallback((on) => mark('line', on), [mark]);
  const pieceDirty = useCallback((on) => mark('piece', on), [mark]);
  const mayLeave = (key, what) => !unrecorded.current.has(key) || window.confirm(`The cost typed for ${what} is not recorded yet. Leave it?`);
  const openLine = (next) => { if (mayLeave('line', 'this work')) { unrecorded.current.delete('line'); setLine(next); } };
  const openPiece = (next) => { if (next !== piece && mayLeave('piece', 'this piece')) { unrecorded.current.delete('piece'); setPiece(next); } };
  const rows = useRef(new Map());
  // Opens one shipment's costs, or closes them (null). What was typed and not recorded is not thrown away without asking.
  const show = (next) => {
    if (next === shipment) { setSeek((n) => n + 1); return; }
    if (shipment && unrecorded.current.has('shipment') && !window.confirm('The costs typed for this shipment are not recorded yet. Leave them?')) return;
    unrecorded.current.delete('shipment');
    setShipment(next);
  };
  const close = () => { const open = shipment; show(null); rows.current.get(open)?.focus(); };

  const load = useCallback(async () => {
    try {
      const [s, m, r, w] = await Promise.all([financeAPI.shipments(), financeAPI.missing(), financeAPI.lineCosts(), financeAPI.returnedWork()]);
      setWorks(w.works);
      setShipments(s.shipments);
      setRecorded(r.lines);
      setMissing(m.lines);
    } catch (e) { setNotice({ kind: 'error', text: failure(e).message }); }
  }, []);
  useEffect(() => { load(); }, [load]);
  const saved = (message) => { if (message) setNotice({ kind: 'success', text: message }); load(); };
  const lineSaved = (message) => { setLine(null); saved(message); };

  return (
    <>
      {notice && <Notice kind={notice.kind}>{notice.text}</Notice>}
      <div className="pos-card" data-testid="missing-costs">
        <h2>Sold without a cost{missing && missing.length ? ` (${missing.length})` : ''}</h2>
        {missing && !missing.length && <p className="pos-muted">Every sold piece and work has a cost.</p>}
        <ul className="pos-lines">
          {(missing || []).map((m) => (
            <li key={m.line_id}>
              <div className="pos-line-head">
                <span><Link to={`${POS}/sales/${m.sale_id}`}>Sale #{m.sale_id}</Link> · {dayText(m.sale_date)} · {m.title}
                  <small>{m.unit_id ? `Piece #${m.unit_id}${m.reference_number ? ` from ${m.reference_number}` : ''}` : `Made to order or custom, quantity ${m.quantity}`}</small></span>
                {m.unit_id
                  ? <button type="button" className="pos-button" aria-label={`${m.costed_with_shipment ? 'Open shipment' : 'Enter cost'} for ${m.title}, sale #${m.sale_id}`}
                      onClick={() => (m.costed_with_shipment ? show(m.shipment_id) : openPiece(m.unit_id))}>{m.costed_with_shipment ? 'Open shipment' : 'Enter cost'}</button>
                  : <button type="button" className="pos-button" aria-label={`Enter cost for ${m.title}, sale #${m.sale_id}`} aria-expanded={line === m.line_id} onClick={() => openLine(line === m.line_id ? null : m.line_id)}>Enter cost</button>}
              </div>
              {line === m.line_id && <CostEntry works={works.filter((w) => w.line_id !== m.line_id)} title={`Cost of “${m.title}” on sale #${m.sale_id}`} version={m.version} allowWithdraw save={(b) => financeAPI.setLineCost(m.line_id, b)} onDirty={lineDirty} onDone={lineSaved} />}
            </li>
          ))}
        </ul>
      </div>

      {recorded.length > 0 && (
        <div className="pos-card" data-testid="recorded-costs">
          <h2>Made-to-order and custom work with a cost</h2>
          <ul className="pos-lines">
            {recorded.map((m) => (
              <li key={m.line_id}>
                <div className="pos-line-head">
                  <span><Link to={`${POS}/sales/${m.sale_id}`}>Sale #{m.sale_id}</Link> · {dayText(m.sale_date)} · {m.title} <CostBadge status={m.cost_status} />
                    <small>Cost {signedMoney(m.cost)}</small></span>
                  <button type="button" className="pos-button" onClick={() => openLine(line === m.line_id ? null : m.line_id)}>{line === m.line_id ? 'Close' : 'Change'}</button>
                </div>
                {line === m.line_id && <CostEntry works={works.filter((w) => w.line_id !== m.line_id)} title={`Cost of “${m.title}” on sale #${m.sale_id}`} version={m.version} allowWithdraw save={(b) => financeAPI.setLineCost(m.line_id, b)} onDirty={lineDirty} onDone={lineSaved} />}
              </li>
            ))}
          </ul>
        </div>
      )}

      <div className="pos-card">
        <h2>Shipments</h2>
        {shipments && !shipments.length && <p className="pos-muted">No shipment has inventory pieces.</p>}
        <ul className="pos-lines">
          {(shipments || []).map((s) => (
            <li key={s.id}>
              <div className="pos-line-head">
                <span>{s.reference_number}
                  <small>{s.pieces} piece(s): {s.actual} actual, {s.estimated} estimated, {s.incomplete} incomplete, {s.not_recorded} not recorded</small>
                  {s.changed > 0 && <small><strong>Shipment figures changed since confirmation: {s.changed} piece(s). Preview and record again.</strong></small>}</span>
                <button type="button" className="pos-button" ref={(node) => { if (node) rows.current.set(s.id, node); else rows.current.delete(s.id); }}
                  aria-expanded={shipment === s.id} aria-label={shipment === s.id ? `Close costs for ${s.reference_number}` : `Costs for ${s.reference_number}`}
                  onClick={() => show(shipment === s.id ? null : s.id)}>{shipment === s.id ? 'Close' : 'Costs'}</button>
              </div>
              {shipment === s.id && <ShipmentCosts key={s.id} id={s.id} onSaved={() => saved()} onDirty={onDirty} onClose={close} seek={seek} />}
            </li>
          ))}
        </ul>
      </div>
      {shipment && shipments && !shipments.some((s) => s.id === shipment) && <ShipmentCosts key={shipment} id={shipment} onSaved={() => saved()} onDirty={onDirty} onClose={close} seek={seek} />}

      <div className="pos-card">
        <h2>One piece</h2>
        <form className="pos-row" onSubmit={(e) => { e.preventDefault(); if (/^\d+$/.test(asked.trim())) openPiece(Number(asked.trim())); }}>
          <Field label="Piece number" small><input inputMode="numeric" value={asked} onChange={(e) => setAsked(e.target.value)} /></Field>
          <button type="submit" className="pos-button">Open</button>
        </form>
        <p className="pos-muted">For a piece with no shipment, such as one carried by hand without a shipment record.</p>
      </div>
      {piece && <PieceCost key={piece} id={piece} onSaved={saved} onDirty={pieceDirty} works={works} />}
    </>
  );
}
