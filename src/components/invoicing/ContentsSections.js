import React, { useState, useEffect } from 'react';
import { invoicingAPI } from '../../services/api';
import { money, trimDecimals, useAction } from './invoicingUtils';
import { Field, Notices, Table } from './shared';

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

const SettingsForm = ({ shipmentId, costing, refresh }) => {
  const action = useAction();
  const [form, setForm] = useState(() => trimDecimals(costing, 'purchase_inr_per_usd'));
  useEffect(() => setForm(trimDecimals(costing, 'purchase_inr_per_usd')), [costing]);
  const set = (k) => (e) => setForm((f) => ({ ...f, [k]: e.target.value }));
  const submit = async (e) => {
    e.preventDefault();
    const done = await action.run(() => invoicingAPI.saveCostingSettings(shipmentId, form), 'Shipment cost settings saved.');
    if (done) refresh();
  };
  return (
    <form className="sinv-box" onSubmit={submit}>
      <h4 className="sinv-subtitle">Shipment cost settings</h4>
      <Notices action={action} />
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
        <Field label="Piece count in the shipment documents" hint="As written on the waybill or packing list.">
          <input className="asd-input" inputMode="numeric" value={form.documented_component_count ?? ''} onChange={set('documented_component_count')} />
        </Field>
        <Field label="Where that count comes from">
          <input className="asd-input" maxLength={255} value={form.documented_count_source ?? ''} onChange={set('documented_count_source')} />
        </Field>
      </div>
      <button type="submit" className="btn-primary" disabled={action.busy}>{action.busy ? 'Saving…' : 'Save settings'}</button>
    </form>
  );
};

const LineForm = ({ shipmentId, line, currency, refresh }) => {
  const action = useAction();
  const [form, setForm] = useState(() => trimDecimals(line, 'packed_weight'));
  useEffect(() => setForm(trimDecimals(line, 'packed_weight')), [line]);
  const set = (k) => (e) => setForm((f) => ({ ...f, [k]: e.target.value }));
  const pieces = Number(form.components_per_set) > 0 ? Number(form.components_per_set) * line.quantity : null;
  const submit = async (e) => {
    e.preventDefault();
    const body = { ...form, weight_unit: form.packed_weight ? form.weight_unit || 'kg' : null };
    const done = await action.run(() => invoicingAPI.saveLine(shipmentId, line.shipment_item_id, body), 'Saved.');
    if (done) refresh();
  };
  return (
    <form className="sinv-box" onSubmit={submit} data-testid="sinv-line-form">
      <h4 className="sinv-subtitle">{lineName(line)} <span className="sinv-muted">{line.sku || ''} · {line.quantity} saleable artwork(s)/set(s)</span></h4>
      <Notices action={action} />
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
        <Field label="Missing or damaged pieces">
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
  const sets = view.lines.reduce((a, l) => a + l.quantity, 0);
  const known = view.lines.every((l) => l.components_per_set);
  const pieces = view.lines.reduce((a, l) => a + (l.total_components || 0), 0);
  const incomplete = view.lines.reduce((a, l) => a + l.incomplete_sets, 0);
  const documented = view.costing.documented_component_count;
  return (
    <>
      <p className="sinv-total" data-testid="sinv-piece-totals">
        Saleable artworks / sets: <strong>{sets}</strong> · Physical pieces: <strong>{known ? pieces : `${pieces} recorded so far`}</strong>
        {documented ? <> · Documents state: <strong>{documented}</strong></> : null}
        {incomplete ? <> · Incomplete sets: <strong>{incomplete}</strong></> : null}
      </p>
      <p className="sinv-note">Saving here records cost and packing information only. It does not change the shipment or inventory.</p>
      <SettingsForm shipmentId={shipmentId} costing={view.costing} refresh={refresh} />
      {view.lines.map((l) => (
        <LineForm key={l.shipment_item_id} shipmentId={shipmentId} line={l} currency={view.costing.purchase_currency} refresh={refresh} />
      ))}
      {view.lines.some((l) => l.purchase_total) && (
        <p className="sinv-total">Supplier purchase total on the lines: <strong>{money(view.summary.totals.purchase[view.costing.purchase_currency], view.costing.purchase_currency)}</strong></p>
      )}
    </>
  );
}
