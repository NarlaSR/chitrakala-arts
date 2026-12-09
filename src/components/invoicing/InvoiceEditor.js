import React, { useState, useEffect } from 'react';
import { invoicingAPI } from '../../services/api';
import { money, toMinor, fromMinor, useAction, ISSUER_LABELS, USE_LABELS, INCOTERMS } from './invoicingUtils';
import { Field, Notices, SetCondition, UnsavedNote, WarningList } from './shared';
import { useRecordForm } from './unsaved';

const PARTIES = [
  ['seller', 'Supplier / exporter'],
  ['buyer', 'Buyer / bill to'],
  ['ship_to', 'Ship to (actual recipient)'],
  ['consignee', 'Consignee (only if different)'],
  ['importer_of_record', 'Importer of record (only if known)'],
];

export const PartyFields = ({ title, party, onChange, open }) => {
  const p = party || {};
  const set = (k) => (e) => onChange({ ...p, [k]: k === 'address_lines' ? e.target.value.split('\n') : e.target.value });
  return (
    <details className="sinv-party" open={open}>
      <summary>{title}: <span className="sinv-muted">{p.name || 'not entered'}</span></summary>
      <div className="sinv-grid">
        <Field label={`${title} name`}><input className="asd-input" value={p.name || ''} onChange={set('name')} /></Field>
        <Field label="Trading name (DBA)"><input className="asd-input" value={p.trade_name || ''} onChange={set('trade_name')} /></Field>
        <Field label="Address (one line each)" wide><textarea className="asd-input" rows={3} value={(p.address_lines || []).join('\n')} onChange={set('address_lines')} /></Field>
        <Field label="Country"><input className="asd-input" value={p.country || ''} onChange={set('country')} /></Field>
        <Field label="Tax / registration ID"><input className="asd-input" value={p.tax_id || ''} onChange={set('tax_id')} /></Field>
        <Field label="Contact"><input className="asd-input" value={p.contact || ''} onChange={set('contact')} /></Field>
      </div>
    </details>
  );
};

const fromView = (view) => ({
  lock_version: view.invoice.lock_version,
  invoice_number: view.invoice.invoice_number || '',
  issue_date: view.invoice.issue_date || '',
  currency: view.invoice.currency,
  header: view.invoice.header,
  lines: view.lines,
  revision_type: view.invoice.revision_type,
  supplier_approval_reference: view.invoice.supplier_approval_reference || '',
  issuer_type: view.invoice.issuer_type || 'BUYER_PREPARED',
  intended_use: view.invoice.intended_use || 'INTERNAL_RECORD',
});
const blank = (v) => v === null || v === undefined || String(v).trim() === '';

const lineAmount = (l) => {
  const unit = toMinor(l.unit_value);
  const qty = Number(l.quantity);
  return unit === null || !Number.isInteger(qty) || qty < 1 ? null : unit * qty;
};

const stampOf = (view) => `${view.invoice.id}:${view.invoice.lock_version}`;

export default function InvoiceEditor({ view, onChanged, onPreview, onClose, onDirty, onStale }) {
  const action = useAction();
  const { form, dirty, edit, saved, discard } = useRecordForm(view, fromView, stampOf);
  const [confirming, setConfirming] = useState(false);
  const [ack, setAck] = useState({});
  // An acknowledgement applies to exactly what was shown: it is withdrawn when the draft, a warning or the records change.
  const checked = `${stampOf(view)}|${view.set_condition?.key || ''}|${view.warnings.map((w) => w.message).join('|')}`;
  useEffect(() => { setConfirming(false); setAck({}); }, [checked]);
  useEffect(() => { if (onDirty) onDirty(dirty); }, [dirty, onDirty]);
  useEffect(() => () => { if (onDirty) onDirty(false); }, [onDirty]);

  const change = (patch) => { edit(patch); setConfirming(false); };
  const header = form.header;
  const setHeader = (patch) => change({ header: { ...header, ...patch } });
  const setShipment = (k) => (e) => setHeader({ shipment: { ...header.shipment, [k]: e.target.value } });
  const setCharge = (k) => (e) => setHeader({ charges: { ...header.charges, [k]: e.target.value } });
  const setSign = (k) => (e) => setHeader({ signatory: { ...(header.signatory || {}), [k]: e.target.value } });
  const setLine = (i, patch) => change({ lines: form.lines.map((l, j) => (j === i ? { ...l, ...patch } : l)) });
  const addLine = () => change({ lines: [...form.lines, { description: '', quantity: '', unit_value: '', unresolved: false }] });
  const removeLine = (i) => change({ lines: form.lines.filter((_, j) => j !== i) });

  const merchandise = form.lines.reduce((a, l) => a + (lineAmount(l) || 0), 0);
  const charges = ['packaging', 'shipping', 'insurance', 'other'].reduce((a, k) => a + (toMinor(header.charges?.[k]) || 0), 0);
  const complete = form.lines.length > 0 && form.lines.every((l) => lineAmount(l) !== null);
  const isRevision = view.invoice.revision > 0;
  // Amounts are never relabelled: the currency can change only while the draft holds no amount.
  const hasAmounts = form.lines.some((l) => !blank(l.unit_value)) || ['packaging', 'shipping', 'insurance', 'other'].some((k) => !blank(header.charges?.[k]));
  const issuer = isRevision ? (form.revision_type === 'SUPPLIER_AMENDMENT' ? 'SUPPLIER_AUTHORIZED' : 'BUYER_PREPARED') : form.issuer_type;

  const save = async () => {
    const result = await action.run(() => invoicingAPI.saveDraft(view.invoice.id, form), 'Draft saved.');
    if (!result) return;
    saved(form);
    onChanged(result);
  };
  const issue = async () => {
    const result = await action.run(() => invoicingAPI.issue(view.invoice.id, {
      lock_version: view.invoice.lock_version,
      expected_total: view.totals.total,
      expected_currency: view.invoice.currency,
      acknowledge_warnings: view.warnings.filter((w) => ack[w.code]).map((w) => w.code),
      expected_condition: view.set_condition?.key,
    }), 'Invoice issued.');
    if (result) onChanged(result);
    else if (onStale) onStale(); // refused: show the current checks
  };
  const allAcknowledged = view.warnings.every((w) => ack[w.code]);

  return (
    <div className="sinv-box sinv-editor" data-testid="sinv-editor">
      <h4 className="sinv-subtitle">
        {isRevision ? `Revision ${view.invoice.revision} (draft)` : 'Draft invoice'}
      </h4>
      {isRevision && (
        <div className="sinv-warnings sinv-warnings--warn">
          <strong>You are revising an issued invoice.</strong> The issued version and its PDF stay unchanged until you issue this revision, and are kept afterwards.
        </div>
      )}
      <Notices action={action} />
      <UnsavedNote dirty={dirty} changedElsewhere={dirty && form.lock_version !== view.invoice.lock_version} onDiscard={discard} />

      <div className="sinv-grid">
        <Field label="Invoice number" hint={isRevision ? 'A revision keeps the number of the invoice it revises.' : undefined}>
          <input className="asd-input" value={form.invoice_number} disabled={isRevision} onChange={(e) => change({ invoice_number: e.target.value })} />
        </Field>
        <Field label="Actual issue date"><input className="asd-input" type="date" value={form.issue_date} onChange={(e) => change({ issue_date: e.target.value })} /></Field>
        <Field label="Currency" hint={hasAmounts ? 'Clear every amount to change the currency. Amounts are never converted or relabelled.' : undefined}>
          <select className="asd-select" value={form.currency} disabled={hasAmounts} onChange={(e) => change({ currency: e.target.value })}>
            <option value="INR">INR</option>
            <option value="USD">USD</option>
          </select>
        </Field>
        <Field label="Payment terms"><input className="asd-input" value={header.payment_terms || ''} onChange={(e) => setHeader({ payment_terms: e.target.value })} /></Field>
        {!isRevision && (
          <Field label="Who stands behind this invoice">
            <select className="asd-select" value={form.issuer_type} onChange={(e) => change({ issuer_type: e.target.value })}>
              {Object.entries(ISSUER_LABELS).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
            </select>
          </Field>
        )}
        {!isRevision && form.issuer_type === 'SUPPLIER_AUTHORIZED' && (
          <Field label="Supplier's authorization reference" hint="For example their signed invoice number or approval e-mail.">
            <input className="asd-input" value={form.supplier_approval_reference} onChange={(e) => change({ supplier_approval_reference: e.target.value })} />
          </Field>
        )}
        <Field label="Intended use">
          <select className="asd-select" value={form.intended_use} onChange={(e) => change({ intended_use: e.target.value })}>
            {Object.entries(USE_LABELS).map(([k, v]) => <option key={k} value={k} disabled={k === 'CUSTOMS' && issuer !== 'SUPPLIER_AUTHORIZED'}>{v}</option>)}
          </select>
        </Field>
        {isRevision && (
          <>
            <Field label="Type of correction">
              <select className="asd-select" value={form.revision_type || ''} onChange={(e) => change({ revision_type: e.target.value })}>
                <option value="INTERNAL_CORRECTION">Internal accounting correction</option>
                <option value="SUPPLIER_AMENDMENT">Amendment approved by the supplier</option>
              </select>
            </Field>
            {form.revision_type === 'SUPPLIER_AMENDMENT' && (
              <Field label="Supplier approval reference"><input className="asd-input" value={form.supplier_approval_reference} onChange={(e) => change({ supplier_approval_reference: e.target.value })} /></Field>
            )}
          </>
        )}
      </div>

      <p className="sinv-note" data-testid="sinv-issuer-note">
        {issuer === 'BUYER_PREPARED'
          ? 'Printed as a buyer-prepared record: it states that it is not issued or authorized by the supplier and is not a customs document.'
          : "Printed as issued with the supplier's authorization, with the reference above."}
      </p>

      <h5 className="sinv-subtitle">Parties</h5>
      {PARTIES.map(([key, title]) => <PartyFields key={key} title={title} party={header[key]} onChange={(p) => setHeader({ [key]: p })} />)}

      <details className="sinv-party">
        <summary>Shipment details printed on the invoice: <span className="sinv-muted">{[header.shipment.reference, header.shipment.carrier, header.shipment.tracking].filter(Boolean).join(' · ') || 'not entered'}</span></summary>
        <p className="sinv-note">Corrections here change the invoice only, never the shipment record.</p>
        <div className="sinv-grid">
          {[['reference', 'Shipment reference'], ['carrier', 'Carrier'], ['tracking', 'Tracking / AWB'], ['origin', 'Origin'], ['destination', 'Destination']].map(([k, label]) => (
            <Field key={k} label={label}><input className="asd-input" value={header.shipment[k] || ''} onChange={setShipment(k)} /></Field>
          ))}
          <Field label="Shipment date"><input className="asd-input" type="date" value={header.shipment.shipment_date || ''} onChange={setShipment('shipment_date')} /></Field>
          <Field label="Delivery date"><input className="asd-input" type="date" value={header.shipment.delivery_date || ''} onChange={setShipment('delivery_date')} /></Field>
        </div>
      </details>

      <h5 className="sinv-subtitle">Shipping and customs details</h5>
      <div className="sinv-grid">
        <Field label="Shipping packages"><input className="asd-input" inputMode="numeric" value={header.packages ?? ''} onChange={(e) => setHeader({ packages: e.target.value })} /></Field>
        <Field label="Gross weight">
          <span className="sinv-pair">
            <input className="asd-input" inputMode="decimal" aria-label="Gross weight" value={header.gross_weight ?? ''} onChange={(e) => setHeader({ gross_weight: e.target.value, gross_weight_unit: header.gross_weight_unit || 'kg' })} />
            <select className="asd-select" aria-label="Gross weight unit" value={header.gross_weight_unit || 'kg'} onChange={(e) => setHeader({ gross_weight_unit: e.target.value })}>
              <option value="kg">kg</option>
              <option value="lb">lb</option>
            </select>
          </span>
        </Field>
        <Field label="Delivery terms (Incoterms 2020)">
          <select className="asd-select" value={header.incoterms || ''} onChange={(e) => setHeader({ incoterms: e.target.value || null })}>
            <option value="">Not stated</option>
            {INCOTERMS.map((t) => <option key={t} value={t}>{t}</option>)}
          </select>
        </Field>
        <Field label="Named place for the delivery terms"><input className="asd-input" value={header.incoterms_place || ''} onChange={(e) => setHeader({ incoterms_place: e.target.value })} /></Field>
      </div>

      <h5 className="sinv-subtitle">Items</h5>
      <datalist id="sinv-countries">
        {(view.country_names || []).map((name) => <option key={name} value={name} />)}
      </datalist>
      {form.lines.map((l, i) => (
        <div className={`sinv-line${l.unresolved ? ' sinv-line--unresolved' : ''}`} key={i} data-testid="sinv-invoice-line">
          <div className="sinv-grid">
            <Field label={`Line ${i + 1} description`} wide><input className="asd-input" value={l.description || ''} onChange={(e) => setLine(i, { description: e.target.value })} /></Field>
            <Field label="SKU"><input className="asd-input" value={l.sku || ''} onChange={(e) => setLine(i, { sku: e.target.value })} /></Field>
            <Field label="Size"><input className="asd-input" value={l.size_label || ''} onChange={(e) => setLine(i, { size_label: e.target.value })} /></Field>
            <Field label="HS / HTS code" hint="As given by the supplier or customs broker. Never guessed.">
              <input className="asd-input" value={l.hs_code || ''} onChange={(e) => setLine(i, { hs_code: e.target.value })} />
            </Field>
            <Field label="Country of origin"><input className="asd-input" list="sinv-countries" value={l.country_of_origin || ''} onChange={(e) => setLine(i, { country_of_origin: e.target.value })} /></Field>
            <Field label="Quantity (sets)"><input className="asd-input" inputMode="numeric" value={l.quantity ?? ''} onChange={(e) => setLine(i, { quantity: e.target.value })} /></Field>
            <Field label="Pieces per set"><input className="asd-input" inputMode="numeric" value={l.components_per_set ?? ''} onChange={(e) => setLine(i, { components_per_set: e.target.value, total_components: null })} /></Field>
            <Field label="Total pieces">
              <input className="asd-input" inputMode="numeric" disabled={!!l.components_per_set}
                value={l.components_per_set && l.quantity ? Number(l.components_per_set) * Number(l.quantity) || '' : l.total_components ?? ''}
                onChange={(e) => setLine(i, { total_components: e.target.value })} />
            </Field>
            <Field label={`Unit value (${form.currency})`}><input className="asd-input" inputMode="decimal" value={l.unit_value ?? ''} onChange={(e) => setLine(i, { unit_value: e.target.value })} /></Field>
            <div className="sinv-field">
              <span className="sinv-label">Amount</span>
              <span className="sinv-amount-text">{lineAmount(l) === null ? '—' : money(fromMinor(lineAmount(l)), form.currency)}</span>
            </div>
          </div>
          <div className="sinv-actions">
            <label className="asd-checkbox-label">
              <input type="checkbox" checked={!!l.unresolved} onChange={(e) => setLine(i, { unresolved: e.target.checked })} /> Details still unresolved
            </label>
            {l.unresolved && <input className="asd-input sinv-grow" aria-label={`Open question on line ${i + 1}`} placeholder="What still has to be confirmed" value={l.unresolved_note || ''} onChange={(e) => setLine(i, { unresolved_note: e.target.value })} />}
            <button type="button" className="sinv-link sinv-link--danger" onClick={() => removeLine(i)}>Remove line {i + 1}</button>
          </div>
        </div>
      ))}
      <button type="button" className="btn-secondary" onClick={addLine}>Add a line</button>

      <h5 className="sinv-subtitle">Charges, notes and signature</h5>
      <div className="sinv-grid">
        <Field label={`Packaging charge (${form.currency})`}><input className="asd-input" inputMode="decimal" value={header.charges?.packaging || ''} onChange={setCharge('packaging')} /></Field>
        <Field label={`Shipping charge (${form.currency})`}><input className="asd-input" inputMode="decimal" value={header.charges?.shipping || ''} onChange={setCharge('shipping')} /></Field>
        <Field label={`Insurance charge (${form.currency})`}><input className="asd-input" inputMode="decimal" value={header.charges?.insurance || ''} onChange={setCharge('insurance')} /></Field>
        <Field label={`Other charge (${form.currency})`}><input className="asd-input" inputMode="decimal" value={header.charges?.other || ''} onChange={setCharge('other')} /></Field>
        <Field label="Name of the other charge"><input className="asd-input" value={header.other_charges_label || ''} onChange={(e) => setHeader({ other_charges_label: e.target.value })} /></Field>
        <Field label="Signatory name"><input className="asd-input" value={header.signatory?.name || ''} onChange={setSign('name')} /></Field>
        <Field label="Signatory title"><input className="asd-input" value={header.signatory?.title || ''} onChange={setSign('title')} /></Field>
        <Field label="Signature date"><input className="asd-input" type="date" value={header.signatory?.date || ''} onChange={setSign('date')} /></Field>
        <Field label="Notes printed on the invoice" wide><textarea className="asd-input" rows={3} value={header.notes || ''} onChange={(e) => setHeader({ notes: e.target.value })} /></Field>
        <Field label="How items are printed">
          <select className="asd-select" value={header.presentation} onChange={(e) => setHeader({ presentation: e.target.value })}>
            <option value="ITEMIZED">Itemized (one row per line)</option>
            <option value="AGGREGATED">One summary row</option>
          </select>
        </Field>
        {header.presentation === 'AGGREGATED' && (
          <Field label="Description for the summary row" wide><input className="asd-input" value={header.aggregate_description || ''} onChange={(e) => setHeader({ aggregate_description: e.target.value })} /></Field>
        )}
      </div>

      <p className="sinv-total" data-testid="sinv-invoice-total">
        Merchandise <strong>{money(fromMinor(merchandise), form.currency)}</strong> + charges <strong>{money(fromMinor(charges), form.currency)}</strong> ={' '}
        Invoice total <strong className="sinv-grand">{complete ? money(fromMinor(merchandise + charges), form.currency) : 'incomplete'}</strong>
        {dirty && <span className="sinv-missing"> — not saved</span>}
      </p>

      <SetCondition condition={view.set_condition} />
      {!dirty && <WarningList title="Not ready to issue" items={view.blockers} tone="block" />}
      {!dirty && !confirming && <WarningList title="Check before issuing" items={view.warnings} />}
      {!dirty && <WarningList title="For information" items={view.notices} />}

      <div className="sinv-actions">
        <button type="button" className="btn-primary" onClick={save} disabled={action.busy}>{action.busy ? 'Working…' : 'Save draft'}</button>
        <button type="button" className="btn-secondary" onClick={() => onPreview(view)} disabled={action.busy || dirty}>Preview PDF</button>
        <button type="button" className="btn-secondary" onClick={() => setConfirming(true)} disabled={action.busy || dirty || view.blockers.length > 0}>Issue invoice…</button>
        <button type="button" className="sinv-link" onClick={onClose}>Close draft</button>
      </div>
      {dirty && <p className="sinv-hint">Save the draft before previewing or issuing it.</p>}

      {confirming && !dirty && (
        <div className="sinv-box sinv-box--confirm" data-testid="sinv-issue-confirm">
          <h5 className="sinv-subtitle">Issue invoice {view.invoice.invoice_number}</h5>
          <p className="sinv-note">An issued invoice can never be edited. A correction needs a revised invoice.</p>
          <p className="sinv-note">
            It will be issued as: <strong>{ISSUER_LABELS[view.invoice.issuer_type]}</strong> · {USE_LABELS[view.invoice.intended_use]} · total{' '}
            <strong>{view.totals.total === null ? 'incomplete' : money(view.totals.total, view.invoice.currency)}</strong>
          </p>
          {view.warnings.map((w) => (
            <label key={w.code} className="sinv-ack">
              <input type="checkbox" checked={!!ack[w.code]} onChange={(e) => setAck((a) => ({ ...a, [w.code]: e.target.checked }))} />
              <span>I checked: {w.message}</span>
            </label>
          ))}
          <div className="sinv-actions">
            <button type="button" className="btn-primary" onClick={issue} disabled={action.busy || !allAcknowledged}>Issue now</button>
            <button type="button" className="btn-secondary" onClick={() => setConfirming(false)}>Not yet</button>
          </div>
        </div>
      )}
    </div>
  );
}
