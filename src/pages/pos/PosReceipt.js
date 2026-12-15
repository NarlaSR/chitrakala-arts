// ARCH-POS-01 (POS-7): a sale's receipts, and one receipt: preview, PDF, print, share and e-mail. Everything shown comes
// from the copy stored when the receipt was issued, so it reads the same however often it is opened.
import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { salesAPI } from '../../services/api';
import {
  POS, PosShell, Notice, money, toCents, failure, requestIdFor, useAction, useRequireSeller, methodName, chaseChannelName,
} from './posShared';

const LOGO = `${process.env.PUBLIC_URL || ''}/assets/images/sainar-receipt-logo.jpg`;
const kindName = (kind) => (kind === 'DEPOSIT' ? 'Part payment receipt' : 'Sales receipt');
const when = (value) => (value ? new Date(value).toLocaleString('en-US', { dateStyle: 'medium', timeStyle: 'short' }) : '');
// A calendar date as it is; a moment as the business's day.
const day = (value) => {
  if (!value) return '';
  const plain = /^\d{4}-\d{2}-\d{2}$/.test(value);
  return new Date(plain ? `${value}T12:00:00Z` : value).toLocaleDateString('en-US', { dateStyle: 'medium', timeZone: plain ? 'UTC' : 'America/New_York' });
};
// The e-mail service taking a message is not the same as it arriving, and nothing here learns whether it arrived.
const sentName = {
  ACCEPTED: 'Accepted by the e-mail service, delivery not confirmed', FAILED: 'Not accepted by the e-mail service',
  UNKNOWN: 'Not known whether the e-mail service accepted it', SENDING: 'Not known whether the e-mail service accepted it',
};
const sentShort = { ACCEPTED: 'accepted, delivery not confirmed', FAILED: 'not sent', UNKNOWN: 'not known if sent', SENDING: 'not known if sent' };
const signed = (value) => (String(value).startsWith('-') ? `−${money(String(value).slice(1))}` : money(value));

/** On the sale page: the receipts issued, and the button that issues one. */
export function SaleReceipts({ sale }) {
  const navigate = useNavigate();
  const [receipts, setReceipts] = useState(null);
  const [error, setError] = useState(null);
  const [busy, run] = useAction();

  const load = useCallback(async () => {
    // A refusal from the button stays on screen while the list is fetched again.
    try { setReceipts((await salesAPI.receipts(sale.id)).receipts); } catch (e) { setError(failure(e).message); }
  }, [sale.id]);
  // The sale object is replaced after every action on it, so the list follows.
  useEffect(() => { load(); }, [load, sale]);

  const { money: m, status } = sale;
  const completed = status === 'COMPLETED';
  const latest = receipts && receipts.find((r) => r.kind === 'SALE');
  const part = status === 'OPEN' && toCents(m.verified) > 0 && toCents(m.verified) < toCents(sale.total);
  const waiting = part && (toCents(m.unverified) !== 0 || sale.pending_approvals.length > 0);
  const haveFinal = !!latest;
  if (!completed && !part && !(receipts && receipts.length)) return null;

  const issue = () => run(async () => {
    setError(null);
    try {
      const receipt = await salesAPI.issueReceipt(sale.id);
      navigate(`${POS}/receipts/${receipt.id}`);
    } catch (e) {
      const problem = failure(e);
      setError(problem.code === 'NO_ANSWER' ? 'No answer from the server. Press the button again: it cannot issue the same receipt twice.' : problem.message);
      load();
    }
  });

  return (
    <section className="pos-card" aria-label="Receipts">
      <h2>Receipts</h2>
      <Notice>{error}</Notice>
      {completed && latest && (
        <Link className="pos-button primary wide" to={`${POS}/receipts/${latest.id}`}>Give the receipt: print, share or e-mail</Link>
      )}
      {receipts && receipts.length > 0 && (
        <ul className="pos-lines">
          {receipts.map((r) => (
            <li key={r.id}>
              <Link className="pos-receipt-link" to={`${POS}/receipts/${r.id}`}>
                <span>{r.number} · {kindName(r.kind)}
                  <small>
                    {day(r.issued_at)} · {r.received !== null ? `new ${signed(r.received)}, ` : ''}paid to date {money(r.paid)}{toCents(r.balance) > 0 ? `, balance due ${money(r.balance)}` : ''}
                    {r.deliveries[0] ? ` · e-mail: ${sentShort[r.deliveries[0].status]}` : ''}
                    {r.needs_wording ? ' · needs English wording before it can be given out' : ''}
                  </small>
                </span>
                <strong>Open</strong>
              </Link>
            </li>
          ))}
        </ul>
      )}
      {((completed && receipts && !haveFinal) || part) && (
        <button type="button" className="pos-button primary wide" disabled={busy || waiting} onClick={issue}>
          {completed ? 'Issue receipt' : 'Issue part payment receipt'}
        </button>
      )}
      {waiting && <p className="pos-muted">Verify the payments first: a receipt lists only money that has been seen.</p>}
      {completed && receipts && !haveFinal && <p className="pos-muted">No receipt has been issued for this sale yet. The sale is saved either way.</p>}
    </section>
  );
}

function Preview({ s }) {
  const t = s.totals;
  const part = s.kind === 'DEPOSIT';
  const row = (label, value, className = '') => (<><dt className={className}>{label}</dt><dd className={className}>{value}</dd></>);
  return (
    <article className="pos-card pos-paper" aria-label="Receipt preview">
      <header className="pos-paper-head">
        <img src={LOGO} alt="Sainar Chitrakala Ventures logo" />
        <div>
          <strong>{s.business.name}</strong>
          <small>Operated by {s.business.operator}</small>
          {s.business.emails.map((e) => <small key={e}>{e}</small>)}
          <small>{s.business.website}</small>
        </div>
      </header>
      <h2>{kindName(s.kind)} {s.number}</h2>
      <p className="pos-muted">Issued {day(s.issued_at)} · Sale #{s.sale.id}{s.sale.date ? `, ${day(s.sale.date)}` : ''}{s.sale.location ? ` · ${s.sale.location}` : ''}</p>
      <p className={`pos-paper-band${part ? ' part' : ''}`}>
        <span>{part ? 'Partial payment — not paid in full' : 'Paid in full'}</span>
        <span>{part ? `Balance due ${money(s.money.balance)}` : `Total paid ${money(s.money.paid)}`}</span>
      </p>
      {(s.customer.name || s.customer.email || s.customer.phone || s.delivery) && (
        <p>{[s.customer.name, s.customer.email, s.customer.phone].filter(Boolean).join(' · ')}{s.delivery ? <small>Delivery to {s.delivery}</small> : null}</p>
      )}
      <ul className="pos-lines">
        {s.lines.map((l, i) => (
          <li key={i}>
            <div className="pos-line-head">
              <span>{l.title}
                <small>{[l.size, l.sku && `SKU ${l.sku}`, l.type === 'MADE_TO_ORDER' && 'Made to order'].filter(Boolean).join(' · ')}</small>
                <small>{l.quantity} × {money(l.unit_price)}{toCents(l.discount) > 0 ? `, discount −${money(l.discount)}` : ''}</small>
              </span>
              <strong>{money(l.amount)}</strong>
            </div>
          </li>
        ))}
      </ul>
      <dl className="pos-totals">
        {row('Items', money(t.items))}
        {toCents(t.discount) > 0 && row('Discount', `−${money(t.discount)}`)}
        {toCents(t.delivery) > 0 && row('Delivery charge', money(t.delivery))}
        {row('Subtotal before tax', money(t.subtotal))}
        {row(t.tax_exempt ? 'Sales tax (exempt)' : t.state_percent !== null ? `Sales tax (state ${t.state_percent}% + local ${t.local_percent}%)` : 'Sales tax', money(t.tax))}
        {row('Total', money(t.total), 'total')}
      </dl>
      <h3 className="pos-paper-payments"><span>Payments received</span><span>Net payment</span></h3>
      <ul className="pos-lines">
        {s.payments.map((p, i) => (
          <li key={i}>
            <div className="pos-line-head">
              <span>{p.kind === 'REFUND' ? 'Money returned · ' : p.kind === 'OVERPAYMENT' ? 'Paid above the total · ' : ''}{methodName[p.method]}{p.channel ? ` · ${chaseChannelName[p.channel]}` : ''}
                <small>{[day(p.date), s.money.earlier && (p.new ? 'New on this receipt' : 'On an earlier receipt'), p.reference && `Reference ${p.reference}`].filter(Boolean).join(' · ')}</small>
                {p.tendered && <small>Cash tendered {money(p.tendered)} · Change given {money(p.change_given)} · Net payment {money(p.amount)}</small>}
              </span>
              <strong>{p.kind === 'REFUND' ? '−' : ''}{money(p.amount)}</strong>
            </div>
          </li>
        ))}
      </ul>
      <dl className="pos-totals">
        {s.money.earlier ? (
          <>
            {row(`Paid on earlier receipts (latest ${s.money.earlier.number})`, money(s.money.earlier.paid))}
            {row(String(s.money.received).startsWith('-') ? 'Returned since then' : 'New on this receipt', signed(s.money.received), 'due')}
            {row('Total paid to date', money(s.money.paid))}
          </>
        ) : row('Paid toward this sale', money(s.money.paid))}
        {row('Balance due', money(s.money.balance), 'due')}
        {toCents(s.money.held) > 0 && row('Held above the total, to be returned to you', money(s.money.held))}
      </dl>
      {s.money.earlier && toCents(s.money.earlier.paid) < toCents(s.money.earlier.shown) && (
        <p className="pos-muted">An amount shown on receipt {s.money.earlier.number} is no longer counted.</p>
      )}
      <p className="pos-muted">{part ? 'This receipt is for part of the price only. The balance shown above has not been paid.' : 'Thank you for your purchase.'}</p>
    </article>
  );
}

// Asked for when the PDF cannot print what was entered: the person says it in English and checks it, once.
function Wording({ needed, busy, onConfirm }) {
  const [words, setWords] = useState({});
  const [checked, setChecked] = useState(false);
  return (
    <form className="pos-card pos-noprint" aria-label="English wording" onSubmit={(e) => {
      e.preventDefault();
      onConfirm(needed.map(({ original }) => ({ original, english: (words[original] || '').trim() })), checked);
    }}>
      <h2>English wording needed</h2>
      <p>The receipt cannot print part of what was entered. Ask the customer if you are not sure, and write it in English.
        It is used on this receipt only and cannot be changed afterwards. The sale keeps what was entered.</p>
      {needed.map(({ original, what }) => (
        <label key={original} className="pos-field">{what}: “{original}”
          <input required maxLength={300} value={words[original] || ''} onChange={(e) => { setWords({ ...words, [original]: e.target.value }); setChecked(false); }} />
        </label>
      ))}
      <label className="pos-check">
        <input type="checkbox" required checked={checked} onChange={(e) => setChecked(e.target.checked)} />
        I have checked this English wording
      </label>
      <button type="submit" className="pos-button primary wide" disabled={busy}>Confirm wording</button>
    </form>
  );
}

export default function PosReceiptPage() {
  const { ready, owner } = useRequireSeller();
  const { id } = useParams();
  const [receipt, setReceipt] = useState(null);
  const [file, setFile] = useState(null); // the PDF, fetched once, so that sharing can start straight from the tap
  const [to, setTo] = useState('');
  const [error, setError] = useState(null); // loading, downloading, sharing
  const [sendError, setSendError] = useState(null); // e-mailing: said beside the address
  const [result, setResult] = useState(null);
  const [limited, setLimited] = useState(false); // refused by a safeguard the owner may pass
  const [why, setWhy] = useState('');
  const addressField = useRef(null);
  const [busy, run] = useAction();
  const sendRequest = useRef(null);

  const fetchFile = useCallback(async (number) => {
    const blob = await salesAPI.receiptPdf(id);
    const made = new File([blob], `${number}.pdf`, { type: 'application/pdf' });
    setFile(made);
    return made;
  }, [id]);

  const load = useCallback(async () => {
    setError(null);
    try {
      const found = await salesAPI.receipt(id);
      setReceipt(found);
      setTo((typed) => typed || found.snapshot.customer.email || '');
      if (!found.wording.needed.length || found.wording.confirmed) fetchFile(found.number).catch(() => {});
    } catch (e) {
      setError(failure(e).message);
    }
  }, [id, fetchFile]);

  useEffect(() => { if (ready) { setReceipt(null); setFile(null); setTo(''); setResult(null); setSendError(null); setLimited(false); setWhy(''); load(); } }, [ready, load]);

  if (!ready) return null;
  if (!receipt) {
    return (
      <PosShell title="Receipt">
        <Notice>{error}</Notice>
        {error ? <button type="button" className="pos-button" onClick={load}>Try again</button> : <p className="pos-muted">Loading…</p>}
      </PosShell>
    );
  }

  const cancelled = receipt.sale_status === 'CANCELLED';
  const { needed, confirmed } = receipt.wording;
  const blocked = needed.length > 0 && !confirmed; // not to be given out yet
  const superseded = receipt.kind === 'DEPOSIT' && receipt.sale_status === 'COMPLETED';
  let canShare = false;
  try { canShare = !!file && !!navigator.canShare && navigator.canShare({ files: [file] }); } catch { /* sharing not offered */ }

  const download = () => run(async () => {
    setError(null);
    try {
      const pdf = file || await fetchFile(receipt.number);
      const url = URL.createObjectURL(pdf);
      const link = document.createElement('a');
      link.href = url;
      link.download = pdf.name;
      document.body.appendChild(link);
      link.click();
      link.remove();
      setTimeout(() => URL.revokeObjectURL(url), 30000);
    } catch {
      setError('The PDF could not be fetched. The receipt and the sale are saved; try again.');
    }
  });

  const share = () => run(async () => {
    setError(null);
    try {
      await navigator.share({ files: [file], title: `Receipt ${receipt.number}` });
    } catch (e) {
      if (e.name !== 'AbortError') setError('This phone could not share the file. Download it and send it from your files.');
    }
  });

  const confirmWording = (wording, checked) => run(async () => {
    setError(null);
    try {
      const updated = await salesAPI.confirmWording(receipt.id, { wording, confirmed: checked });
      setReceipt(updated);
      fetchFile(updated.number).catch(() => {});
    } catch (e) {
      const problem = failure(e);
      if (problem.code === 'WORDING_CONFIRMED') load();
      else setError(problem.code === 'NO_ANSWER' ? 'No answer from the server. Press Confirm wording again.' : problem.message);
    }
  });

  const send = (e, overrideReason) => {
    e.preventDefault();
    run(async () => {
      setSendError(null); setResult(null);
      const address = to.trim();
      try {
        const body = { to: address, ...(overrideReason ? { override_reason: overrideReason } : {}) };
        const answer = await salesAPI.emailReceipt(receipt.id, { client_request_id: requestIdFor(sendRequest, { id: receipt.id, ...body }), ...body });
        setLimited(false); setWhy('');
        sendRequest.current = null; // answered: the next tap is a new send
        setReceipt(answer.receipt);
        const { status } = answer.delivery;
        setResult(status === 'ACCEPTED' ? { kind: 'info', text: `The e-mail service accepted it for ${address}. That does not confirm it arrived: ask the customer to check, including spam.` }
          : status === 'FAILED' ? { kind: 'error', text: 'The e-mail was not sent. The sale is not affected. Check the address and try again, or download the PDF and send it yourself.' }
            : { kind: 'warning', text: 'No answer from the e-mail service, so it may or may not have gone. Ask the customer before sending it again.' });
      } catch (err) {
        const problem = failure(err);
        setLimited(['RECENTLY_SENT', 'SEND_LIMIT'].includes(problem.code));
        // Without an answer the same request id is kept, so that trying again cannot send twice.
        setSendError(problem.code === 'NO_ANSWER' ? 'No answer from the server. Press send again: the same message will not go twice.' : problem.message);
      }
    });
  };

  // The same three ways of handing it over, in the card on a wide screen and in the bar that stays put on a phone.
  const handOver = (
    <>
      <button type="button" className="pos-button primary" disabled={busy} onClick={download}>Download PDF</button>
      {canShare && <button type="button" className="pos-button" disabled={busy} onClick={share}>Share PDF</button>}
      <button type="button" className="pos-button" onClick={() => window.print()}>Print</button>
    </>
  );
  const goToEmail = () => {
    const field = addressField.current;
    if (!field) return;
    field.scrollIntoView({ block: 'center' });
    field.focus({ preventScroll: true });
  };

  return (
    <PosShell title={`Receipt ${receipt.number}`}>
      <p className="pos-noprint pos-back"><Link to={`${POS}/sales/${receipt.sale_id}`}>Back to sale #{receipt.sale_id}</Link></p>
      <div className="pos-noprint">
        {cancelled && <Notice kind="warning">This sale was cancelled after the receipt was issued.</Notice>}
        {superseded && <Notice kind="info">This is an earlier part payment receipt. The sale has since been completed: the final receipt is issued from the sale.</Notice>}
        {confirmed && (
          <Notice kind="info">
            English wording confirmed by {confirmed.by}, {when(confirmed.at)}: {confirmed.entries.map((w) => `“${w.original}” is printed as “${w.english}”`).join('; ')}.
          </Notice>
        )}
      </div>
      {blocked && (
        <>
          <p className="pos-print-only">This receipt is not ready to give out: English wording is needed first.</p>
          <div className="pos-noprint"><Notice>{error}</Notice></div>
          <Wording key={receipt.id} needed={needed} busy={busy} onConfirm={confirmWording} />
        </>
      )}
      <div className={blocked ? 'pos-columns pos-noprint' : 'pos-columns'}>
        <Preview s={receipt.printed} />
        {!blocked && <div className="pos-noprint">
          <section className="pos-card pos-handover" aria-label="Receipt actions">
            <h2>Give it to the customer</h2>
            <Notice>{error}</Notice>
            {handOver}
          </section>
          <section className="pos-card" aria-label="E-mail receipt">
            <h2>E-mail it</h2>
            <Notice>{sendError}</Notice>
            {result && <Notice kind={result.kind}>{result.text}</Notice>}
            {cancelled ? <p className="pos-muted">The sale was cancelled, so this receipt is not e-mailed.</p> : (
              <form onSubmit={send}>
                <label className="pos-field">Customer’s e-mail address
                  <input ref={addressField} type="email" required maxLength={254} autoCapitalize="none" value={to} onChange={(e) => { setTo(e.target.value); setLimited(false); }} />
                </label>
                <button type="submit" className="pos-button primary wide" disabled={busy}>{busy ? 'Working…' : receipt.deliveries.length ? 'Send again' : 'Send receipt'}</button>
              </form>
            )}
            {limited && !owner && <p className="pos-muted">If the customer needs it again now, ask the owner to send it.</p>}
            {limited && owner && !cancelled && (
              <form aria-label="Send anyway" onSubmit={(e) => send(e, why.trim())}>
                <label className="pos-field">Why send it again now? (recorded with your name)
                  <input required minLength={5} maxLength={500} value={why} onChange={(e) => setWhy(e.target.value)} />
                </label>
                <button type="submit" className="pos-button wide" disabled={busy}>Send anyway</button>
              </form>
            )}
            {receipt.deliveries.length > 0 && (
              <ul className="pos-lines" aria-label="Sending history">
                {receipt.deliveries.map((d, i) => (
                  <li key={i}>{d.to}<small>{sentName[d.status]} · {when(d.at)} · by {d.by}{d.override ? ' · owner’s override' : ''}</small></li>
                ))}
              </ul>
            )}
          </section>
        </div>}
      </div>
      {!blocked && (
        <div className="pos-actionbar pos-noprint" role="group" aria-label="Give the receipt">
          <Notice>{error}</Notice>
          {handOver}
          {!cancelled && <button type="button" className="pos-button" onClick={goToEmail}>E-mail</button>}
        </div>
      )}
    </PosShell>
  );
}
