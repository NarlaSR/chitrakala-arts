import React, { useState, useEffect } from 'react';
import { invoicingAPI } from '../../services/api';
import { money, trimDecimals, dateTime, useAction } from './invoicingUtils';
import { Field, Notices, SetCondition, Table, UnsavedNote } from './shared';
import { useRecordForm } from './unsaved';

const unitsText = (units) => Object.entries(units || {}).map(([s, n]) => `${n} ${s.toLowerCase().replace(/_/g, ' ')}`).join(', ') || '—';
const lineName = (l) => `${l.title}${l.size_label ? ` (${l.size_label})` : ''}`;

// 1. What the shipment holds. Read only.
export function ContentsSection({ view }) {
  return (
    <>
      <p className="sinv-note">One row per artwork on the shipment. A set is <strong>one</strong> saleable artwork however many pieces it has.</p>
      {view.lines.length === 0 ? <p className="asd-empty">No artworks on this shipment.</p> : (
        <Table head={['Artwork', 'SKU', 'Saleable artworks / sets', 'Pieces per set', 'Physical pieces', 'Inventory units now']}>
          {view.lines.map((l) => (
            <tr key={l.shipment_item_id}>
              <td>{lineName(l)}</td>
              <td className="asd-td-sku">{l.sku || '—'}</td>
              <td className="asd-td-center">{l.quantity}</td>
              <td className="asd-td-center">{l.components_per_set || <span className="sinv-missing">Not recorded</span>}</td>
              <td className="asd-td-center">{l.total_components || '—'}</td>
              <td>{unitsText(l.inventory_units)}</td>
            </tr>
          ))}
        </Table>
      )}
    </>
  );
}

const settingsForm = (costing) => trimDecimals(costing, 'purchase_inr_per_usd', 'gross_weight');

const SettingsForm = ({ shipmentId, costing, allRecorded, refresh }) => {
  const action = useAction();
  const { form, dirty, edit, adjust, saved, discard } = useRecordForm(costing, settingsForm);
  const [recheck, setRecheck] = useState(false);
  const set = (k) => (e) => edit({ [k]: e.target.value });
  // A tick made (or carried over) before the lines changed does not cover them: it is cleared and must be given again.
  const linesChanged = form.components_basis !== costing.components_basis;
  useEffect(() => {
    if (!linesChanged) return;
    if (form.components_verified) setRecheck(true);
    adjust({ components_verified: false, components_basis: costing.components_basis });
  }, [linesChanged, form.components_verified, costing.components_basis, adjust]);
  const submit = async (e) => {
    e.preventDefault();
    const body = { ...form, gross_weight_unit: form.gross_weight ? form.gross_weight_unit || 'kg' : null };
    const done = await action.run(() => invoicingAPI.saveCostingSettings(shipmentId, body), 'Shipment settings saved.');
    if (!done) return;
    saved(form, { version: done.version });
    setRecheck(false);
    refresh();
  };
  return (
    <form className="sinv-box" onSubmit={submit} data-testid="sinv-settings-form">
      <h4 className="sinv-subtitle">Shipment costs and documents</h4>
      <Notices action={action} />
      <UnsavedNote dirty={dirty} changedElsewhere={dirty && form.version !== costing.version} onDiscard={() => { discard(); setRecheck(false); }} />
      <div className="sinv-grid">
        <Field label="Purchase costs are in">
          <select className="asd-select" value={form.purchase_currency} onChange={set('purchase_currency')}>
            <option value="INR">INR</option>
            <option value="USD">USD</option>
          </select>
        </Field>
        <Field label="Exchange rate used (INR for 1 USD)" hint="Only for the USD view. Leave blank if not known.">
          <input className="asd-input" inputMode="decimal" value={form.purchase_inr_per_usd ?? ''} onChange={set('purchase_inr_per_usd')} />
        </Field>
        <Field label="Shipping packages (parcels)" hint="As on the waybill. A parcel can hold several artworks.">
          <input className="asd-input" inputMode="numeric" value={form.package_count ?? ''} onChange={set('package_count')} />
        </Field>
        <Field label="Gross shipment weight">
          <span className="sinv-pair">
            <input className="asd-input" inputMode="decimal" aria-label="Gross shipment weight" value={form.gross_weight ?? ''} onChange={set('gross_weight')} />
            <select className="asd-select" aria-label="Gross weight unit" value={form.gross_weight_unit || 'kg'} onChange={set('gross_weight_unit')}>
              <option value="kg">kg</option>
              <option value="lb">lb</option>
            </select>
          </span>
        </Field>
        <Field label="Merchandise quantity declared in the documents" hint="For example the quantity on the courier's proforma invoice.">
          <input className="asd-input" inputMode="numeric" value={form.declared_merchandise_quantity ?? ''} onChange={set('declared_merchandise_quantity')} />
        </Field>
        <Field label="Which document declares it">
          <input className="asd-input" maxLength={255} value={form.declared_quantity_source ?? ''} onChange={set('declared_quantity_source')} />
        </Field>
        <Field label="Explanation of any quantity difference (for review)" wide>
          <input className="asd-input" maxLength={1000} value={form.quantity_exception_note ?? ''} onChange={set('quantity_exception_note')} />
        </Field>
      </div>
      <label className="sinv-ack">
        <input type="checkbox" checked={!!form.components_verified} disabled={!allRecorded}
          onChange={(e) => { setRecheck(false); edit({ components_verified: e.target.checked }); }} />
        <span>
          I have checked the pieces of every line, and anything missing or damaged, against the packing list. Where inventory shows damage after arrival, this is my statement of the condition when shipped.
          {!allRecorded && <span className="sinv-muted">Record the pieces of every line first. Until then the sets are not verified.</span>}
          {recheck && <span className="sinv-muted sinv-missing">The lines changed: check them again before confirming.</span>}
          {costing.components_verified && costing.components_verified_by && (
            <span className="sinv-muted">Confirmed by {costing.components_verified_by}, {dateTime(costing.components_verified_at)}.</span>
          )}
        </span>
      </label>
      <button type="submit" className="btn-primary" disabled={action.busy}>{action.busy ? 'Saving…' : 'Save settings'}</button>
    </form>
  );
};

const lineForm = (line) => trimDecimals(line, 'packed_weight');

const LineForm = ({ shipmentId, line, currency, refresh }) => {
  const action = useAction();
  const { form, dirty, edit, saved, discard } = useRecordForm(line, lineForm);
  const set = (k) => (e) => edit({ [k]: e.target.value });
  const pieces = Number(form.components_per_set) > 0 ? Number(form.components_per_set) * line.quantity : null;
  const submit = async (e) => {
    e.preventDefault();
    const body = { ...form, weight_unit: form.packed_weight ? form.weight_unit || 'kg' : null };
    const done = await action.run(() => invoicingAPI.saveLine(shipmentId, line.shipment_item_id, body), 'Saved.');
    if (!done) return;
    saved(form, { version: done.version });
    refresh();
  };
  return (
    <form className="sinv-box" onSubmit={submit} data-testid="sinv-line-form">
      <h4 className="sinv-subtitle">{lineName(line)} <span className="sinv-muted">{line.sku || ''} · {line.quantity} saleable artwork(s)/set(s)</span></h4>
      <Notices action={action} />
      <UnsavedNote dirty={dirty} changedElsewhere={dirty && form.version !== line.version} onDiscard={discard} />
      <div className="sinv-grid">
        <Field label="Physical pieces per artwork / set" hint={pieces ? `Total pieces on this line: ${pieces}` : 'Enter 1 for a single-piece artwork.'}>
          <input className="asd-input" inputMode="numeric" value={form.components_per_set ?? ''} onChange={set('components_per_set')} />
        </Field>
        <Field label={`Purchase cost per artwork / set (${currency})`} hint="What was agreed with the supplier, not the website price.">
          <input className="asd-input" inputMode="decimal" value={form.purchase_unit_cost ?? ''} onChange={set('purchase_unit_cost')} />
        </Field>
        <Field label="Total packed weight of the line (optional)">
          <span className="sinv-pair">
            <input className="asd-input" inputMode="decimal" aria-label="Packed weight" value={form.packed_weight ?? ''} onChange={set('packed_weight')} />
            <select className="asd-select" aria-label="Weight unit" value={form.weight_unit || 'kg'} onChange={set('weight_unit')}>
              <option value="kg">kg</option>
              <option value="g">g</option>
              <option value="lb">lb</option>
            </select>
          </span>
        </Field>
        <Field label="Piece / packing notes (optional)">
          <input className="asd-input" maxLength={1000} value={form.component_notes ?? ''} onChange={set('component_notes')} />
        </Field>
        <Field label="Incomplete or damaged sets" hint="They are not complete saleable artworks.">
          <input className="asd-input" inputMode="numeric" value={form.incomplete_sets ?? 0} onChange={set('incomplete_sets')} />
        </Field>
        <Field label="Missing or damaged pieces" hint="Counted together, because the record cannot yet show which were shipped. A customs invoice is not possible while this is above 0.">
          <input className="asd-input" inputMode="numeric" value={form.missing_components ?? 0} onChange={set('missing_components')} />
        </Field>
        <Field label="What is incomplete or damaged" wide>
          <input className="asd-input" maxLength={1000} value={form.condition_note ?? ''} onChange={set('condition_note')} />
        </Field>
      </div>
      <button type="submit" className="btn-primary" disabled={action.busy}>{action.busy ? 'Saving…' : 'Save line'}</button>
    </form>
  );
};

// 2. Pieces, weight, purchase cost and exceptions per line.
export function SetsSection({ shipmentId, view, refresh }) {
  const q = view.summary.quantities;
  return (
    <>
      <p className="sinv-total" data-testid="sinv-piece-totals">
        Saleable artworks / sets: <strong>{q.saleable_sets}</strong>
        {' · '}Physical pieces: <strong>{q.components_recorded ? q.components : `${q.components_recorded_so_far} recorded so far`}</strong>
        {q.components_recorded && <span className={q.components_verified ? '' : 'sinv-missing'}>{q.components_verified ? ' (verified)' : ' (not verified)'}</span>}
        {' · '}Declared in documents: <strong>{q.declared_merchandise_quantity ?? 'not entered'}</strong>
        {' · '}Shipping packages: <strong>{q.package_count ?? 'not entered'}</strong>
        {q.incomplete_sets ? <> · Incomplete sets: <strong>{q.incomplete_sets}</strong></> : null}
      </p>
      <SetCondition condition={view.summary.set_condition} />
      <p className="sinv-note">These four numbers are kept apart and never copied into one another. Saving here records cost, packing and document information only. It does not change the shipment or inventory.</p>
      <SettingsForm shipmentId={shipmentId} costing={view.costing} allRecorded={q.components_recorded} refresh={refresh} />
      {view.lines.map((l) => (
        <LineForm key={l.shipment_item_id} shipmentId={shipmentId} line={l} currency={view.costing.purchase_currency} refresh={refresh} />
      ))}
      {view.lines.some((l) => l.purchase_total) && (
        <p className="sinv-total">Supplier purchase total on the lines: <strong>{money(view.summary.totals.purchase[view.costing.purchase_currency], view.costing.purchase_currency)}</strong></p>
      )}
    </>
  );
}
