// ARCH-POS-01 (POS-10): damaged and retired pieces. A loss is only what the owner writes off; it can be reversed.
import React, { useCallback, useEffect, useRef, useState } from 'react';
import { financeAPI } from '../../services/api';
import { businessToday } from '../AdminSalesTaxPage';
import { Notice, failure, useAction, requestIdFor, dayText } from './posShared';
import { signedMoney, CostBadge, Field } from './financeShared';

export default function FinanceStock() {
  const today = businessToday();
  const [busy, run] = useAction();
  const [pieces, setPieces] = useState(null);
  const [open, setOpen] = useState(null);
  const [form, setForm] = useState({ written_off_on: today, reason: '', kind: '' });
  const [notice, setNotice] = useState(null);
  const ids = useRef(null);

  const load = useCallback(async () => {
    try { setPieces((await financeAPI.stock()).pieces); } catch (e) { setNotice({ kind: 'error', text: failure(e).message }); }
  }, []);
  useEffect(() => { load(); }, [load]);

  const act = (p) => run(async () => {
    setNotice(null);
    try {
      if (p.write_off_id) await financeAPI.reverseWriteOff(p.write_off_id, { reason: form.reason, kind: form.kind });
      else {
        const sent = { unit_id: p.unit_id, written_off_on: form.written_off_on, reason: form.reason };
        await financeAPI.writeOff({ ...sent, client_request_id: requestIdFor(ids, sent) });
      }
      ids.current = null;
      setNotice({ kind: 'success', text: p.write_off_id ? `Write-off of piece #${p.unit_id} reversed.` : `Piece #${p.unit_id} written off.` });
      setOpen(null);
      setForm({ written_off_on: today, reason: '', kind: '' });
      await load();
    } catch (e) { setNotice({ kind: 'error', text: failure(e).message }); }
  });

  return (
    <div className="pos-card">
      <h2>Damaged and archived pieces</h2>
      <p className="pos-muted">Writing a piece off counts its cost as a loss on the date you give. Mark a piece damaged or archived on the inventory screen first.</p>
      {notice && <Notice kind={notice.kind}>{notice.text}</Notice>}
      {pieces && !pieces.length && <p className="pos-muted">None.</p>}
      <ul className="pos-lines">
        {(pieces || []).map((p) => (
          <li key={p.unit_id}>
            <div className="pos-line-head">
              <span>Piece #{p.unit_id} · {p.title}{p.size_label ? ` · ${p.size_label}` : ''} <CostBadge status={p.cost_status} />{p.status === 'DAMAGED' && !p.write_off_id && <span className="pos-badge cost-ESTIMATED">Valuation review needed</span>}
                <small>{p.status === 'DAMAGED' ? 'Damaged' : p.status === 'ARCHIVED' ? 'Archived' : p.status}{p.write_off_id ? ` · written off ${dayText(p.written_off_on)} by ${p.created_by}: ${p.reason}` : ''}</small></span>
              <strong>{p.amount === null || p.amount === undefined ? 'Cost unknown' : signedMoney(p.amount)}</strong>
            </div>
            {open === p.unit_id ? (
              <div className="pos-row">
                {!p.write_off_id && <Field label="Date written off" small><input type="date" max={today} value={form.written_off_on} onChange={(e) => setForm({ ...form, written_off_on: e.target.value })} /></Field>}
                {p.write_off_id && (
                  <Field label="Which is it?"><select value={form.kind} onChange={(e) => setForm({ ...form, kind: e.target.value })}>
                    <option value="">Choose…</option>
                    <option value="MISTAKE">Written off by mistake: take it out of that period</option>
                    <option value="RECOVERED">Recovered or repaired: count the recovery today</option>
                  </select></Field>
                )}
                <Field label={p.write_off_id ? 'Why reverse it?' : 'What happened'}><input maxLength={1000} value={form.reason} onChange={(e) => setForm({ ...form, reason: e.target.value })} /></Field>
                <button type="button" className="pos-button primary" disabled={busy || form.reason.trim().length < 5 || (p.write_off_id && !form.kind)} onClick={() => act(p)}>{p.write_off_id ? 'Reverse' : 'Write off'}</button>
                <button type="button" className="pos-link" onClick={() => setOpen(null)}>Cancel</button>
              </div>
            ) : p.counted_with_shipment && !p.write_off_id ? (
              <p className="pos-muted">Its shipment was cancelled, and what was paid for it is already counted as a loss. It is not written off as well.</p>
            ) : (
              <button type="button" className="pos-link" aria-label={`${p.write_off_id ? 'Reverse the write-off of' : 'Write off'} piece #${p.unit_id}, ${p.title}`} onClick={() => { setOpen(p.unit_id); setForm({ written_off_on: today, reason: '', kind: '' }); }}>{p.write_off_id ? 'Reverse the write-off' : 'Write off'}</button>
            )}
          </li>
        ))}
      </ul>
    </div>
  );
}
