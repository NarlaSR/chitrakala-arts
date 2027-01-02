import React, { useState, useEffect, useCallback, useRef } from 'react';
import { invoicingAPI } from '../../services/api';
import { CATEGORY_LABELS, INVOICE_STATUS_LABELS, ISSUER_LABELS, money, dateTime, useAction, saveBlob } from './invoicingUtils';
import { Field, Notices, Table } from './shared';
import InvoiceEditor, { PartyFields } from './InvoiceEditor';
import { businessDate } from '../../utils/businessTime';
import { confirmDiscard, useUnsaved } from './unsaved';

const title = (i) => `${i.invoice_number || `Draft #${i.id}`}${i.revision > 0 ? ` · revision ${i.revision}` : ''}`;
const StatusBadge = ({ invoice }) => (
  <span className={`sinv-badge sinv-badge--${invoice.status.toLowerCase()}`}>
    {INVOICE_STATUS_LABELS[invoice.status]}{invoice.source === 'EXTERNAL' ? ' · attached file' : ''}
  </span>
);

const BusinessDetails = () => {
  const action = useAction();
  const [settings, setSettings] = useState(null);
  const [dirty, setDirty] = useState(false);
  useUnsaved(dirty);
  const load = async () => {
    const result = await action.run(() => invoicingAPI.getBusinessDetails());
    if (result) setSettings(result);
  };
  const set = (patch) => { setDirty(true); setSettings((s) => ({ ...s, data: { ...s.data, ...patch } })); };
  const save = async () => {
    const result = await action.run(() => invoicingAPI.saveBusinessDetails({ version: settings.version, data: settings.data }), 'Business details saved. New drafts will use them.');
    if (result) {
      setDirty(false);
      setSettings(result);
    }
  };
  const sign = settings?.data.signatory || {};
  return (
    <details className="sinv-party" onToggle={(e) => { if (e.target.open && !settings) load(); }}>
      <summary>Business details used for new invoices</summary>
      <Notices action={action} />
      {settings && (
        <>
          <PartyFields title="Default supplier / exporter" party={settings.data.seller} onChange={(p) => set({ seller: p })} />
          <PartyFields title="Default buyer / bill to" party={settings.data.buyer} onChange={(p) => set({ buyer: p })} />
          <PartyFields title="Default ship to" party={settings.data.ship_to} onChange={(p) => set({ ship_to: p })} />
          <div className="sinv-grid">
            <Field label="Default payment terms"><input className="asd-input" value={settings.data.payment_terms || ''} onChange={(e) => set({ payment_terms: e.target.value })} /></Field>
            <Field label="Default signatory name"><input className="asd-input" value={sign.name || ''} onChange={(e) => set({ signatory: { ...sign, name: e.target.value } })} /></Field>
            <Field label="Default signatory title"><input className="asd-input" value={sign.title || ''} onChange={(e) => set({ signatory: { ...sign, title: e.target.value } })} /></Field>
          </div>
          <button type="button" className="btn-primary" onClick={save} disabled={action.busy}>Save business details</button>
        </>
      )}
    </details>
  );
};

const ExternalForm = ({ shipmentId, hasActive, onDone }) => {
  const action = useAction();
  const empty = { invoice_number: '', issue_date: '', currency: 'INR', total_amount: '', additional_reason: '', notes: '', issuer_type: '', supplier_approval_reference: '' };
  const [form, setForm] = useState(empty);
  const [file, setFile] = useState(null);
  useUnsaved(!!file || Object.keys(empty).some((k) => form[k] !== empty[k]));
  const set = (k) => (e) => setForm((f) => ({ ...f, [k]: e.target.value }));
  const submit = async (e) => {
    e.preventDefault();
    const element = e.target;
    const body = new FormData();
    Object.entries(form).forEach(([k, v]) => body.append(k, v));
    if (file) body.append('file', file);
    if (await action.run(() => invoicingAPI.attachExternal(shipmentId, body), 'External invoice attached.')) {
      setForm(empty);
      setFile(null);
      element.reset();
      onDone();
    }
  };
  return (
    <details className="sinv-party">
      <summary>Attach an existing external invoice</summary>
      <form onSubmit={submit}>
        <p className="sinv-note">The file is stored exactly as it is. Nothing is read from it or changed.</p>
        <Notices action={action} />
        <div className="sinv-grid">
          <Field label="Its invoice number"><input className="asd-input" value={form.invoice_number} onChange={set('invoice_number')} /></Field>
          <Field label="Its date"><input className="asd-input" type="date" value={form.issue_date} onChange={set('issue_date')} /></Field>
          <Field label="Its currency">
            <select className="asd-select" value={form.currency} onChange={set('currency')}><option value="INR">INR</option><option value="USD">USD</option></select>
          </Field>
          <Field label="Its total (optional)"><input className="asd-input" inputMode="decimal" value={form.total_amount} onChange={set('total_amount')} /></Field>
          <Field label="Who issued this document">
            <select className="asd-select" value={form.issuer_type} onChange={set('issuer_type')}>
              <option value="">Choose…</option>
              <option value="SUPPLIER_AUTHORIZED">The supplier (or with their authorization)</option>
              <option value="BUYER_PREPARED">Prepared by us, the buyer</option>
            </select>
          </Field>
          {form.issuer_type === 'SUPPLIER_AUTHORIZED' && <Field label="Supplier's reference (optional)"><input className="asd-input" value={form.supplier_approval_reference} onChange={set('supplier_approval_reference')} /></Field>}
          {hasActive && <Field label="Why this is needed in addition to the other invoice" wide><input className="asd-input" value={form.additional_reason} onChange={set('additional_reason')} /></Field>}
          <Field label="File (PDF, PNG or JPEG, up to 10 MB)" wide><input type="file" accept="application/pdf,image/png,image/jpeg" onChange={(e) => setFile(e.target.files[0] || null)} /></Field>
        </div>
        <button type="submit" className="btn-secondary" disabled={action.busy || !file || !form.issuer_type}>Attach invoice</button>
      </form>
    </details>
  );
};

export const downloadInvoice = (action, invoice) => action.run(async () => {
  const stored = invoice.documents?.find((d) => d.kind !== 'EXPENSE_RECEIPT');
  const blob = stored ? await invoicingAPI.getDocument(stored.id) : await invoicingAPI.getInvoicePdf(invoice.id);
  let name = stored ? stored.filename : `DRAFT_invoice_${invoice.id}.pdf`;
  if (invoice.status === 'VOID' || invoice.status === 'SUPERSEDED') name = name.replace(/(\.[a-z]+)$/, `_${invoice.status}$1`);
  await saveBlob(blob, name);
});

// 3. The supplier commercial invoice.
export function InvoiceSection({ shipmentId, shipmentStatus, invoices, costing, refresh }) {
  const action = useAction();
  const [currency, setCurrency] = useState('INR');
  const [extraReason, setExtraReason] = useState('');
  const [askReason, setAskReason] = useState(false);
  const [open, setOpen] = useState(null);
  const [panel, setPanel] = useState(null); // { type: 'revise' | 'void', invoice }
  const [revise, setRevise] = useState({ revision_type: 'INTERNAL_CORRECTION', reason: '', supplier_approval_reference: '' });
  const [reason, setReason] = useState('');
  const [preview, setPreview] = useState(null);

  const editorDirty = useRef(false);
  const onDirty = useCallback((dirty) => { editorDirty.current = dirty; }, []);
  // Anything that would replace or close an edited draft asks first.
  const keepDraft = () => editorDirty.current && !confirmDiscard('The open draft has unsaved changes. Discard them?');
  useUnsaved(!!reason || !!revise.reason || !!revise.supplier_approval_reference || !!extraReason);

  const openId = useRef(null);
  openId.current = open?.invoice.status === 'DRAFT' ? open.invoice.id : null;
  const reloadDraft = useCallback(async () => {
    const id = openId.current;
    if (!id) return;
    try {
      const view = await invoicingAPI.getInvoice(id);
      setOpen((current) => (current && current.invoice.id === id && view.invoice.status === 'DRAFT' ? view : current));
    } catch { /* the next action reports the problem */ }
  }, []);
  // The shipment's records changed: refresh the open draft's checks. Typing in the editor is kept.
  useEffect(() => { reloadDraft(); }, [costing, reloadDraft]);

  const closePreview = useCallback(() => setPreview((p) => { if (p) URL.revokeObjectURL(p.url); return null; }), []);
  useEffect(() => closePreview, [closePreview]);

  const active = invoices.filter((i) => i.status === 'DRAFT' || i.status === 'ISSUED');
  // The latest ISSUED version: a revision draft that was voided before it was issued is not the version to correct.
  const latestOf = (seriesId) => invoices.filter((i) => i.series_id === seriesId && i.issued_at).reduce((a, i) => (a && a.revision > i.revision ? a : i), null);
  const withoutValid = [...new Set(invoices.map((i) => i.series_id))]
    .filter((s) => !invoices.some((i) => i.series_id === s && ['DRAFT', 'ISSUED'].includes(i.status)))
    .map(latestOf)
    .filter((i) => i && i.source === 'GENERATED' && ['VOID', 'SUPERSEDED'].includes(i.status));

  const startPanel = (type, invoice) => {
    if (keepDraft()) return;
    setPanel({ type, invoice });
    setOpen(null);
  };
  const openInvoice = async (id) => {
    if (keepDraft()) return;
    setPanel(null);
    closePreview();
    const view = await action.run(() => invoicingAPI.getInvoice(id));
    if (view) setOpen(view);
  };
  const generate = async () => {
    if (keepDraft()) return;
    const view = await action.run(async () => {
      try {
        return await invoicingAPI.createDraft(shipmentId, { currency, additional_reason: askReason ? extraReason : undefined });
      } catch (e) {
        if (e?.response?.data?.code === 'ACTIVE_INVOICE_EXISTS') setAskReason(true);
        throw e;
      }
    }, 'Draft created from the shipment. Check every line before issuing.');
    if (!view) return;
    setAskReason(false);
    setExtraReason('');
    setOpen(view);
    refresh();
  };
  const changed = (view) => { setOpen(view); closePreview(); refresh(); };
  const showPreview = async (view) => {
    closePreview();
    const blob = await action.run(() => invoicingAPI.getInvoicePdf(view.invoice.id));
    if (blob) setPreview({ url: URL.createObjectURL(blob), blob, name: `${view.invoice.status === 'DRAFT' ? 'DRAFT_' : ''}invoice_${view.invoice.id}.pdf` });
  };
  const doRevise = async () => {
    const view = await action.run(() => invoicingAPI.revise(panel.invoice.id, { lock_version: panel.invoice.lock_version, ...revise }), 'Revision draft created.');
    if (!view) return;
    setPanel(null);
    setRevise({ revision_type: 'INTERNAL_CORRECTION', reason: '', supplier_approval_reference: '' });
    changed(view);
  };
  const doVoid = async () => {
    const view = await action.run(() => invoicingAPI.voidInvoice(panel.invoice.id, { lock_version: panel.invoice.lock_version, reason }), 'Invoice voided. Its number will not be used again.');
    if (!view) return;
    setPanel(null);
    setReason('');
    setOpen(null);
    refresh();
  };

  return (
    <>
      <Notices action={action} />
      {shipmentStatus === 'CANCELLED' ? <p className="asd-empty">This shipment is cancelled; no new invoice can be created.</p> : (
        <div className="sinv-actions">
          <select className="asd-select" aria-label="Invoice currency" value={currency} onChange={(e) => setCurrency(e.target.value)}>
            <option value="INR">INR</option>
            <option value="USD">USD</option>
          </select>
          {askReason && <input className="asd-input sinv-grow" aria-label="Why a separate additional invoice is needed" placeholder="Why a separate additional invoice is needed" value={extraReason} onChange={(e) => setExtraReason(e.target.value)} />}
          <button type="button" className="btn-primary" onClick={generate} disabled={action.busy || (askReason && !extraReason.trim())}>
            {askReason ? 'Create additional invoice' : 'Generate Commercial Invoice'}
          </button>
        </div>
      )}

      {active.length === 0 ? <p className="asd-empty">{invoices.length ? 'No draft or issued invoice now. Earlier invoices are listed in section 7.' : 'No draft or issued invoice yet.'}</p> : (
        <Table head={['Invoice', 'Status', 'Date', 'Total', 'Actions']}>
          {active.map((i) => (
            <tr key={i.id} data-testid="sinv-invoice-row">
              <td>{title(i)}<span className="sinv-muted">{ISSUER_LABELS[i.issuer_type]}</span></td>
              <td><StatusBadge invoice={i} /></td>
              <td className="sinv-nowrap">{businessDate(i.issue_date) || '—'}</td>
              <td className="sinv-nowrap">{i.total_amount === null ? 'incomplete' : money(i.total_amount, i.currency)}</td>
              <td>
                <div className="sinv-actions">
                  <button type="button" className="sinv-link" onClick={() => openInvoice(i.id)}>{i.status === 'DRAFT' ? 'Edit draft' : 'View'}</button>
                  <button type="button" className="sinv-link" onClick={() => downloadInvoice(action, i)}>{i.status === 'DRAFT' ? 'Download draft PDF' : 'Download PDF'}</button>
                  {i.status === 'ISSUED' && i.source === 'GENERATED' && <button type="button" className="sinv-link" onClick={() => startPanel('revise', i)}>Create revised invoice</button>}
                  <button type="button" className="sinv-link sinv-link--danger" onClick={() => startPanel('void', i)}>Void</button>
                </div>
              </td>
            </tr>
          ))}
        </Table>
      )}

      {withoutValid.length > 0 && (
        <div className="sinv-box" data-testid="sinv-without-valid">
          <h5 className="sinv-subtitle">Voided invoices with no valid version</h5>
          <p className="sinv-note">Their numbers are never used for another invoice. To correct one, create a revision of it: it keeps the number with the next revision number.</p>
          <Table head={['Invoice', 'Status', 'Actions']}>
            {withoutValid.map((i) => (
              <tr key={i.id}>
                <td>{title(i)}</td>
                <td><StatusBadge invoice={i} /></td>
                <td><button type="button" className="sinv-link" onClick={() => startPanel('revise', i)}>Create revised invoice</button></td>
              </tr>
            ))}
          </Table>
        </div>
      )}

      {panel?.type === 'revise' && (
        <div className="sinv-box sinv-box--confirm" data-testid="sinv-revise">
          <h4 className="sinv-subtitle">Revise {title(panel.invoice)}</h4>
          <p className="sinv-note">
            {panel.invoice.status === 'ISSUED'
              ? 'You are revising an issued invoice. The original and its PDF are kept.'
              : 'This invoice was voided and has no valid version. The revision keeps its number; the voided versions and their PDFs stay as they are.'}
          </p>
          <div className="sinv-grid">
            <Field label="Type of correction">
              <select className="asd-select" value={revise.revision_type} onChange={(e) => setRevise((r) => ({ ...r, revision_type: e.target.value }))}>
                <option value="INTERNAL_CORRECTION">Internal accounting correction</option>
                <option value="SUPPLIER_AMENDMENT">Amendment approved by the supplier</option>
              </select>
            </Field>
            {revise.revision_type === 'SUPPLIER_AMENDMENT' && <Field label="Supplier approval reference"><input className="asd-input" value={revise.supplier_approval_reference} onChange={(e) => setRevise((r) => ({ ...r, supplier_approval_reference: e.target.value }))} /></Field>}
            <Field label="Reason (required)" wide><input className="asd-input" value={revise.reason} onChange={(e) => setRevise((r) => ({ ...r, reason: e.target.value }))} /></Field>
          </div>
          <div className="sinv-actions">
            <button type="button" className="btn-primary" onClick={doRevise} disabled={action.busy || !revise.reason.trim()}>Start the revision</button>
            <button type="button" className="btn-secondary" onClick={() => { setPanel(null); setRevise({ revision_type: 'INTERNAL_CORRECTION', reason: '', supplier_approval_reference: '' }); }}>Close</button>
          </div>
        </div>
      )}
      {panel?.type === 'void' && (
        <div className="sinv-box sinv-box--danger" data-testid="sinv-void">
          <h4 className="sinv-subtitle">Void {title(panel.invoice)}</h4>
          <p className="sinv-note">The record and any PDF are kept and marked void. This cannot be undone. The number is never used for another invoice.</p>
          {panel.invoice.status === 'ISSUED' && panel.invoice.revision > 0 && (
            <p className="sinv-note sinv-missing">
              Voiding revision {panel.invoice.revision} does not bring back revision {panel.invoice.revision - 1}, which stays replaced. The invoice then has no
              valid version until you issue a new revision of it.
            </p>
          )}
          <Field label="Reason (required)" wide><input className="asd-input" value={reason} onChange={(e) => setReason(e.target.value)} /></Field>
          <div className="sinv-actions">
            <button type="button" className="btn-primary" onClick={doVoid} disabled={action.busy || !reason.trim()}>Void invoice</button>
            <button type="button" className="btn-secondary" onClick={() => { setPanel(null); setReason(''); }}>Cancel</button>
          </div>
        </div>
      )}

      {open && open.invoice.status === 'DRAFT' && (
        <InvoiceEditor
          key={open.invoice.id}
          view={open}
          onChanged={changed}
          onPreview={showPreview}
          onClose={() => { if (keepDraft()) return; setOpen(null); closePreview(); }}
          onDirty={onDirty}
          onStale={reloadDraft}
        />
      )}
      {open && open.invoice.status !== 'DRAFT' && (
        <div className="sinv-box" data-testid="sinv-readonly">
          <h4 className="sinv-subtitle">{title(open.invoice)} <StatusBadge invoice={open.invoice} /></h4>
          <p className="sinv-note">Issued {dateTime(open.invoice.issued_at)} by {open.invoice.issued_by}. It is shown as issued and cannot be edited.</p>
          {open.lines.length > 0 && (
            <Table head={['Description', 'SKU / size', 'Sets', 'Pieces', 'Unit value', 'Amount']}>
              {open.lines.map((l) => (
                <tr key={l.line_no}>
                  <td>{l.description}</td>
                  <td>{[l.sku, l.size_label].filter(Boolean).join(' · ') || '—'}</td>
                  <td className="asd-td-center">{l.quantity}</td>
                  <td className="asd-td-center">{l.total_components || '—'}</td>
                  <td className="sinv-nowrap">{money(l.unit_value, open.invoice.currency)}</td>
                  <td className="sinv-nowrap">{money(l.line_total, open.invoice.currency)}</td>
                </tr>
              ))}
            </Table>
          )}
          <p className="sinv-total">Invoice total <strong className="sinv-grand">{open.invoice.total_amount === null ? 'not stated' : money(open.invoice.total_amount, open.invoice.currency)}</strong></p>
          <div className="sinv-actions">
            <button type="button" className="btn-secondary" onClick={() => showPreview(open)}>Preview</button>
            <button type="button" className="sinv-link" onClick={() => { setOpen(null); closePreview(); }}>Close</button>
          </div>
        </div>
      )}

      {preview && (
        <div className="sinv-box" data-testid="sinv-preview">
          <div className="sinv-actions">
            <strong>Preview</strong>
            <button type="button" className="sinv-link" onClick={() => saveBlob(preview.blob, preview.name)}>Download this file</button>
            <button type="button" className="sinv-link" onClick={closePreview}>Close preview</button>
          </div>
          <iframe className="sinv-preview-frame" title="Invoice preview" src={preview.url} />
        </div>
      )}

      {shipmentStatus !== 'CANCELLED' && <ExternalForm shipmentId={shipmentId} hasActive={active.length > 0} onDone={refresh} />}
      <BusinessDetails />
    </>
  );
}

const ACTION_LABELS = {
  LINE_DETAILS_SAVED: 'Pieces / cost of a line saved',
  COSTING_SETTINGS_SAVED: 'Shipment cost settings saved',
  EXPENSE_ADDED: 'Expense recorded',
  EXPENSE_CHANGED: 'Expense changed',
  EXPENSE_VOIDED: 'Expense voided',
  EXPENSE_ADDED_AFTER_CANCELLATION: 'Late expense recorded on the cancelled shipment',
  RECOVERY_RECORDED: 'Recovery recorded',
  RECOVERY_REVERSED: 'Recovery reversed',
  ALLOCATION_SAVED: 'Allocation saved',
  RECEIPT_ATTACHED: 'Receipt attached',
  DRAFT_CREATED: 'Invoice draft created',
  DRAFT_SAVED: 'Invoice draft saved',
  ISSUED: 'Invoice issued',
  REVISION_STARTED: 'Revision started',
  VOIDED: 'Invoice voided',
  EXTERNAL_INVOICE_ATTACHED: 'External invoice attached',
};

// What an entry recorded beyond its reason: a withdrawn allocation, or the warnings an administrator confirmed.
const AuditDetails = ({ entry }) => {
  const d = entry.details || {};
  const withdrawn = d.allocation_withdrawn;
  const expense = d.before && d.before.category ? `${CATEGORY_LABELS[d.before.category] || d.before.category} ${money(d.before.amount, d.before.currency)}` : 'this expense';
  const acknowledged = d.acknowledged?.map((a) => a.message) || (d.acknowledged_warnings || []).map((c) => c.toLowerCase().replace(/_/g, ' '));
  return (
    <>
      {withdrawn && (
        <span className="sinv-muted">
          Allocation version {withdrawn.run_no} of {expense} withdrawn (changed: {(withdrawn.changed || []).join(', ') || 'not recorded'}). Reason: {withdrawn.reason || 'not recorded'}
        </span>
      )}
      {entry.action === 'ISSUED' && acknowledged.length > 0 && <span className="sinv-muted">Confirmed before issuing: {acknowledged.join(' | ')}</span>}
    </>
  );
};

// 7. Every version, document and action. Nothing here is ever removed.
export function HistorySection({ shipmentId, invoices }) {
  const action = useAction();
  const [audit, setAudit] = useState(null);
  const auditShown = useRef(false);
  const { run } = action;
  const load = useCallback(async () => {
    const result = await run(() => invoicingAPI.getAudit(shipmentId));
    if (result) {
      auditShown.current = true;
      setAudit(result);
    }
  }, [run, shipmentId]);
  // `invoices` is a new list after every change on this card, so an open activity list is read again.
  useEffect(() => { if (auditShown.current) load(); }, [invoices, load]);
  return (
    <>
      <Notices action={action} />
      {invoices.length === 0 ? <p className="asd-empty">No invoices recorded for this shipment.</p> : (
        <Table head={['Invoice', 'Status', 'Date', 'Total', 'Why', 'Document']}>
          {invoices.map((i) => (
            <tr key={i.id} data-testid="sinv-history-row">
              <td>{title(i)}</td>
              <td><StatusBadge invoice={i} /></td>
              <td className="sinv-nowrap">{businessDate(i.issue_date) || '—'}</td>
              <td className="sinv-nowrap">{i.total_amount === null ? '—' : money(i.total_amount, i.currency)}</td>
              <td>{[i.revision_reason, i.additional_reason, i.void_reason ? `Void: ${i.void_reason}` : null].filter(Boolean).join(' · ') || '—'}</td>
              <td>
                {i.documents.length > 0 || i.status === 'DRAFT'
                  ? <button type="button" className="sinv-link" onClick={() => downloadInvoice(action, i)}>{i.status === 'DRAFT' ? 'Draft PDF' : 'Download'}</button>
                  : '—'}
              </td>
            </tr>
          ))}
        </Table>
      )}
      <button type="button" className="btn-secondary" onClick={load} disabled={action.busy}>{audit ? 'Refresh activity' : 'Show activity history'}</button>
      {audit && (
        <Table head={['When', 'Who', 'What']}>
          {audit.map((a) => (
            <tr key={a.id}>
              <td className="sinv-nowrap">{dateTime(a.created_at)}</td>
              <td>{a.actor}</td>
              <td>{ACTION_LABELS[a.action] || a.action}{a.details?.reason ? `: ${a.details.reason}` : ''}<AuditDetails entry={a} /></td>
            </tr>
          ))}
        </Table>
      )}
    </>
  );
}
