import React, { useCallback, useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { useRequireAdmin } from '../utils/useRequireAdmin';
import { taxAPI } from '../services/api';
import { useFieldErrors } from '../utils/fieldErrors';
import { failure, dayText } from './pos/posShared';
import '../styles/AdminSalesTax.css';

// ARCH-POS-01 (POS-5): where sales take place and the tax rates in force there, for the owner. No rate is built in.
const KINDS = { VENUE: 'Venue or exhibition', STORE: 'Store', DELIVERY: 'Delivery destination' };
const REASONS = {
  MISSING_LOCATION: 'No sales location recorded',
  MISSING_COUNTY: 'No county recorded',
  RATE_CHANGED_ACCEPTED: 'Completed at the held rate after the rate changed',
  RATE_CHANGE_APPLIED: 'Current rate applied after the rate changed',
};
// Approved policy: delivery is taxed with taxable artwork, so that is the starting point. "No" is an exception the owner has verified.
const NEW_LOCATION = { name: '', kind: 'VENUE', state: '', county_code: '', delivery_taxable: 'yes', delivery_exception_note: '', active: true };
const NEW_RATE = { state_rate_percent: '', local_rate_percent: '', effective_from: '', effective_to: '', source_note: '' };

// Rates are chosen by the business day in New York, as on the server.
export const businessToday = (now = new Date()) => new Intl.DateTimeFormat('en-CA', {
  timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit',
}).format(now);
const inForce = (rates, day) => rates.find((r) => r.effective_from <= day && (!r.effective_to || r.effective_to >= day));
const total = (r) => String(Math.round((Number(r.state_rate_percent) + Number(r.local_rate_percent)) * 10000) / 10000);
const messageOf = (error) => failure(error).message;

const AdminSalesTaxPage = () => {
  const navigate = useNavigate();
  useRequireAdmin();
  const fields = useFieldErrors();
  const [locations, setLocations] = useState(null);
  const [review, setReview] = useState([]);
  const [loadError, setLoadError] = useState('');
  const [form, setForm] = useState(null); // { mode, locationId, rateId, used, values }
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);

  const load = useCallback(async () => {
    try {
      const [list, flagged] = await Promise.all([taxAPI.list(), taxAPI.reconciliation()]);
      setLocations(list.locations);
      setReview(flagged.sales);
      setLoadError('');
    } catch (e) {
      setLoadError(messageOf(e));
    }
  }, []);
  useEffect(() => { load(); }, [load]);

  const open = (next) => { setError(''); setForm(next); };
  const set = (field) => (e) => {
    const value = e.target.type === 'checkbox' ? e.target.checked : e.target.value;
    setForm((f) => ({ ...f, values: { ...f.values, [field]: value } }));
  };

  const save = async (e) => {
    e.preventDefault();
    const { mode, locationId, rateId, values } = form;
    setSaving(true);
    setError('');
    try {
      if (mode === 'newLocation' || mode === 'location') {
        const taxed = values.delivery_taxable === '' ? undefined : values.delivery_taxable === 'yes';
        const { delivery_exception_note: exception, ...rest } = values;
        const body = { ...rest, delivery_taxable: taxed, ...(taxed === false ? { delivery_exception_note: exception } : {}) };
        await (mode === 'newLocation' ? taxAPI.createLocation(body) : taxAPI.updateLocation(locationId, body));
      } else {
        const body = { ...values, effective_to: values.effective_to || null };
        await (mode === 'newRate' ? taxAPI.addRate(locationId, body) : taxAPI.updateRate(rateId, body));
      }
      setForm(null);
      await load();
    } catch (failure) {
      setError(messageOf(failure));
    } finally {
      setSaving(false);
    }
  };

  const actions = (label) => (
    <>
      {error && <p className="tax-error" role="alert">{error}</p>}
      <div className="tax-actions">
        <button type="submit" className="tax-button primary" disabled={saving}>{saving ? 'Saving…' : label}</button>
        <button type="button" className="tax-button" onClick={() => setForm(null)}>Cancel</button>
      </div>
    </>
  );

  const locationForm = () => (
    <form className="tax-form" onSubmit={save} aria-label="Tax location">
      <label>Name<input id="tax-name" required value={form.values.name} onChange={set('name')} maxLength={200} /></label>
      <label>Kind
        <select id="tax-kind" value={form.values.kind} onChange={set('kind')}>
          {Object.entries(KINDS).map(([value, text]) => <option key={value} value={value}>{text}</option>)}
        </select>
      </label>
      <label>State (two letters)<input id="tax-state" required minLength={2} value={form.values.state} onChange={set('state')} maxLength={2} /></label>
      <label>County code (optional)<input id="tax-county" value={form.values.county_code} onChange={set('county_code')} maxLength={10} /></label>
      <label>Are delivery charges taxable here?
        <select id="tax-delivery" value={form.values.delivery_taxable} onChange={set('delivery_taxable')}>
          <option value="yes">Yes: taxed with the artwork (our policy)</option>
          <option value="no">No: an exception I have verified for this place</option>
        </select>
      </label>
      {form.values.delivery_taxable === 'no' && (
        <label className="tax-wide">What you verified (the rule for this place)
          <input id="tax-delivery-note" required value={form.values.delivery_exception_note || ''} onChange={set('delivery_exception_note')} maxLength={500} />
        </label>
      )}
      {form.mode === 'location' && (
        <label className="tax-check"><input id="tax-active" type="checkbox" checked={form.values.active} onChange={set('active')} /> In use (untick to retire it)</label>
      )}
      {actions(form.mode === 'newLocation' ? 'Add location' : 'Save location')}
    </form>
  );

  const rateForm = () => (
    <form className="tax-form" onSubmit={save} aria-label="Tax rate">
      {form.used > 0 && <p className="tax-note">Used by {form.used} {form.used === 1 ? 'sale' : 'sales'}: only the end date and the source can change. For a new percentage, add a new rate.</p>}
      <label>State rate %<input id="tax-state-rate" required inputMode="decimal" value={form.values.state_rate_percent} onChange={set('state_rate_percent')} disabled={form.used > 0} /></label>
      <label>Local rate %<input id="tax-local-rate" required inputMode="decimal" value={form.values.local_rate_percent} onChange={set('local_rate_percent')} disabled={form.used > 0} /></label>
      <label>Starts on<input id="tax-from" type="date" required value={form.values.effective_from} onChange={set('effective_from')} disabled={form.used > 0} /></label>
      <label>Ends on (empty: until further notice)<input id="tax-to" type="date" value={form.values.effective_to} onChange={set('effective_to')} /></label>
      <label className="tax-wide">Where the rate comes from<input id="tax-source" required value={form.values.source_note} onChange={set('source_note')} maxLength={500} /></label>
      {actions(form.mode === 'newRate' ? 'Add rate' : 'Save rate')}
    </form>
  );

  const today = businessToday();
  return (
    <div className="sales-tax-page" ref={fields}>
      <div className="tax-header">
        <h1>Sales Tax Locations &amp; Rates</h1>
        <button type="button" className="tax-button" onClick={() => navigate('/ckk-secure-admin/dashboard')}>Back to Dashboard</button>
      </div>
      <p>No rates are built in. Enter each rate from an official source and record where it came from. A sale keeps the rate it was held under.</p>

      {loadError && <p className="tax-error" role="alert">{loadError}</p>}
      {locations === null && !loadError && <p>Loading…</p>}

      {locations !== null && (
        <>
          {locations.length === 0 && <p className="tax-warning">No locations yet. A sale cannot be held until a location with a rate is set up.</p>}
          {locations.map((place) => {
            const current = inForce(place.rates, today);
            const editing = form && form.locationId === place.id;
            return (
              <section key={place.id} className={`tax-location${place.active ? '' : ' retired'}`}>
                <h2>{place.name}{!place.active && <span className="tax-badge">Retired</span>}</h2>
                <p>
                  {KINDS[place.kind]} · {place.state}{place.county_code ? ` · county ${place.county_code}` : ''} · delivery charges {place.delivery_taxable ? 'taxable' : 'not taxable (exception)'}
                </p>
                {!place.delivery_taxable && place.delivery_exception_note && <p className="tax-note">Verified: {place.delivery_exception_note}</p>}
                {place.active && (current
                  ? <p className="tax-current">Today: {current.state_rate_percent}% state + {current.local_rate_percent}% local = {total(current)}%</p>
                  : <p className="tax-warning">No rate is in force today. Sales cannot be held here.</p>)}

                {place.rates.length > 0 && (
                  <div className="tax-table-wrap">
                    <table>
                      <thead><tr><th>From</th><th>To</th><th>State</th><th>Local</th><th>Total</th><th>Source</th><th>Sales</th><th /></tr></thead>
                      <tbody>
                        {place.rates.map((r) => (
                          <tr key={r.id}>
                            <td>{dayText(r.effective_from)}</td>
                            <td>{dayText(r.effective_to) || 'open'}</td>
                            <td>{r.state_rate_percent}%</td>
                            <td>{r.local_rate_percent}%</td>
                            <td>{total(r)}%</td>
                            <td>{r.source_note}</td>
                            <td>{r.used_by_sales}</td>
                            <td>
                              <button type="button" className="tax-button" aria-label={`Edit rate from ${dayText(r.effective_from)}`} onClick={() => open({
                                mode: 'rate', locationId: place.id, rateId: r.id, used: r.used_by_sales,
                                values: {
                                  state_rate_percent: r.state_rate_percent, local_rate_percent: r.local_rate_percent,
                                  effective_from: r.effective_from, effective_to: r.effective_to || '', source_note: r.source_note || '',
                                },
                              })}>Edit</button>
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}

                {editing && (form.mode === 'location' ? locationForm() : rateForm())}
                {!editing && (
                  <div className="tax-actions">
                    <button type="button" className="tax-button" onClick={() => open({ mode: 'newRate', locationId: place.id, used: 0, values: NEW_RATE })}>Add rate</button>
                    <button type="button" className="tax-button" onClick={() => open({
                      mode: 'location', locationId: place.id,
                      values: {
                        name: place.name, kind: place.kind, state: place.state, county_code: place.county_code || '',
                        delivery_taxable: place.delivery_taxable ? 'yes' : 'no', delivery_exception_note: place.delivery_exception_note || '', active: place.active,
                      },
                    })}>Edit location</button>
                  </div>
                )}
              </section>
            );
          })}
          {form && form.mode === 'newLocation'
            ? <section className="tax-location"><h2>New location</h2>{locationForm()}</section>
            : <button type="button" className="tax-button primary" onClick={() => open({ mode: 'newLocation', values: NEW_LOCATION })}>Add location</button>}

          <section className="tax-location tax-review">
            <h2>Needs tax reconciliation ({review.length})</h2>
            {review.length === 0 ? <p>No sales need tax reconciliation.</p> : (
              <>
                <p>Go through these with the accountant before filing. The sales themselves are not changed.</p>
                <div className="tax-table-wrap">
                  <table>
                    <thead><tr><th>Sale</th><th>Date</th><th>Total</th><th>Tax</th><th>Why</th></tr></thead>
                    <tbody>
                      {review.map((s) => (
                        <tr key={s.id}>
                          <td>#{s.id}</td>
                          <td>{dayText(s.sale_date)}</td>
                          <td>${s.total}</td>
                          <td>${s.tax_total}</td>
                          <td>{s.reasons.map((r) => REASONS[r] || r).join('; ')}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </>
            )}
          </section>
        </>
      )}
    </div>
  );
};

export default AdminSalesTaxPage;
