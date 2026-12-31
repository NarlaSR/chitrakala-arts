// ARCH-POS-01 (POS-8): record a confirmed website request as a sale. The customer, the artworks and the quoted prices
// come from the request; the seller says which pieces are given and where the sale takes place. The server creates the
// sale already held, so the next screen takes the money.
import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { salesAPI } from '../../services/api';
import { handleImageError, PLACEHOLDER_IMAGE } from '../../utils/imageFallback';
import { formatPrice } from '../../utils/priceUtils';
import { POS, PosShell, Notice, money, toCents, centsToText, failure, requestIdFor, useAction, useRequireSeller, countryName } from './posShared';
import { suggestPlan, countItem, priceOfItem } from './requestPlan';

const PLACE_KEY = 'posLocation';
const NEW_PAYMENT = { method: 'CASH', amount: '', date: '', reference: '' };
const NO_PAST = { on: false, date: '', reported: false, stateTax: '', localTax: '', confirmed: false, payments: [NEW_PAYMENT] };
const RELOAD_ON = ['REQUEST_CHANGED', 'UNIT_NOT_AVAILABLE', 'UNIT_MISMATCH', 'UNIT_IN_ANOTHER_SALE', 'ALREADY_CONVERTED', 'REQUEST_NOT_CONFIRMED'];

function Item({ item, choice, owner, takenElsewhere, change }) {
  const { sold, notSold, madeToOrder } = countItem(item, choice);
  const price = priceOfItem(item, choice);
  const toggle = (id) => change({ units: choice.units.includes(id) ? choice.units.filter((u) => u !== id) : [...choice.units, id], leaveOut: false });
  const catalogueDiffers = item.quoted_price !== null && item.catalogue_price !== null && toCents(item.catalogue_price) !== toCents(item.quoted_price);
  const cannotGive = !item.reserved_unit && !item.available_units.length && !item.made_to_order_allowed && !(owner && !item.in_catalogue);
  return (
    <li>
      <div className="pos-result pos-request-item">
        <img src={item.image || PLACEHOLDER_IMAGE} alt="" onError={handleImageError} />
        <div className="pos-result-text">
          <strong>{item.title}</strong>
          <span className="pos-muted">{[item.size_label, `${item.quantity} requested`].filter(Boolean).join(' · ')}</span>
          {item.quoted_price !== null
            ? <span>Quoted {money(item.quoted_price)} each</span>
            : <span className="pos-muted">No US dollar quote{item.other_quote ? ` (quoted ${formatPrice(Number(item.other_quote.unit_price), item.other_quote.currency)})` : ''}</span>}
          {catalogueDiffers && <small>Catalogue price now {money(item.catalogue_price)}. The quoted price is charged.</small>}
          {item.not_in_stock_when_requested && <small>Not in stock when the customer asked.</small>}
        </div>
      </div>

      {item.reserved_unit && !item.reserved_unit.usable && (
        <Notice kind="warning">Piece #{item.reserved_unit.id} is linked to this item but is not reserved. Check it in Order Requests.</Notice>
      )}
      {item.size_unknown && <Notice kind="warning">The requested size is not in the catalogue any more, so no piece can be matched to it.</Notice>}
      {!item.in_catalogue && <Notice kind="warning">This artwork is no longer in the catalogue.{owner ? '' : ' Only the owner can record it.'}</Notice>}

      <div className="pos-picks" role="group" aria-label={`Pieces for ${item.title}`}>
        {item.reserved_unit && item.reserved_unit.usable && (
          <label className="pos-check">
            <input type="checkbox" checked={choice.reserved} onChange={(e) => change({ reserved: e.target.checked, leaveOut: false })} />
            Piece #{item.reserved_unit.id} (reserved for this request)
          </label>
        )}
        {item.available_units.filter((id) => !takenElsewhere.has(id)).slice(0, Math.max(item.quantity + 2, choice.units.length)).map((id) => (
          <label className="pos-check" key={id}>
            <input type="checkbox" checked={choice.units.includes(id)} onChange={() => toggle(id)} />
            Piece #{id} (in stock)
          </label>
        ))}
        {(item.made_to_order_allowed || (owner && !item.in_catalogue)) && (
          <label className="pos-field small">{item.in_catalogue ? 'Made to order' : 'Sell as described'}
            <input type="number" min="0" max={item.quantity} inputMode="numeric" value={choice.madeToOrder}
              onChange={(e) => change({ madeToOrder: e.target.value, leaveOut: false })} />
          </label>
        )}
      </div>
      {cannotGive && <p className="pos-muted">No piece is available. It can be left out of this sale, or recorded later when stock arrives.</p>}
      {notSold > 0 && (
        <label className="pos-check">
          <input type="checkbox" checked={choice.leaveOut} onChange={(e) => change({ leaveOut: e.target.checked })} />
          Leave {notSold} out of this sale (the customer agreed)
        </label>
      )}
      {notSold > 0 && choice.leaveOut && (
        <label className="pos-field">Why {notSold} {notSold === 1 ? 'is' : 'are'} left out
          <input value={choice.reason} maxLength={500} placeholder="For example: customer chose only one" onChange={(e) => change({ reason: e.target.value })} />
          <small>Written down with this sale. The request is not marked as if these were delivered.</small>
        </label>
      )}
      {item.reserved_unit && item.reserved_unit.usable && !choice.reserved && (
        <fieldset className="pos-decision">
          <legend>Piece #{item.reserved_unit.id} is reserved for this request but is not on the sale</legend>
          <label className="pos-check"><input type="radio" name={`keep-${item.item_id}`} checked={choice.decision === 'RELEASE'} onChange={() => change({ decision: 'RELEASE' })} />
            Release it: it goes back on sale when this sale is completed</label>
          <label className="pos-check"><input type="radio" name={`keep-${item.item_id}`} checked={choice.decision === 'KEEP'} onChange={() => change({ decision: 'KEEP' })} />
            Keep it reserved: the request stays open until the owner closes it</label>
        </fieldset>
      )}
      {notSold < 0 && <Notice>That is {sold} pieces, but only {item.quantity} {item.quantity === 1 ? 'was' : 'were'} requested.</Notice>}

      {owner && sold > 0 && item.quoted_price === null && (
        <label className="pos-field">US dollar price each
          <input type="number" min="0.01" step="0.01" inputMode="decimal" value={choice.price} onChange={(e) => change({ price: e.target.value })} />
          {item.price_when_requested_usd !== null && <small>Catalogue price when requested: {money(item.price_when_requested_usd)}</small>}
        </label>
      )}
      {owner && sold > 0 && (
        <details>
          <summary>Discount</summary>
          <div className="pos-row">
            <label className="pos-field">Discount ($)<input type="number" min="0" step="0.01" inputMode="decimal" value={choice.discount} onChange={(e) => change({ discount: e.target.value })} /></label>
            <label className="pos-field">Reason for discount<input value={choice.discountReason} maxLength={500} onChange={(e) => change({ discountReason: e.target.value })} /></label>
          </div>
        </details>
      )}
      {sold > 0 && price !== '' && price !== null && (
        <p className="pos-item-total">
          {sold} × {money(price)}{madeToOrder > 0 ? ` (${madeToOrder} made to order)` : ''}
          <strong>{money(centsToText(toCents(price) * sold - (owner ? toCents(choice.discount) : 0)))}</strong>
        </p>
      )}
    </li>
  );
}

export default function PosRequestSalePage() {
  const { ready, owner } = useRequireSeller();
  const { id } = useParams();
  const navigate = useNavigate();
  const [data, setData] = useState(null);
  const [plan, setPlan] = useState({});
  const [places, setPlaces] = useState([]);
  const [placeId, setPlaceId] = useState('');
  const [delivery, setDelivery] = useState({ on: false, charge: '', state: '', postal: '' });
  const [exempt, setExempt] = useState({ on: false, reference: '', document: '' });
  const [past, setPast] = useState(NO_PAST);
  const [usSale, setUsSale] = useState(false);
  const [error, setError] = useState(null);
  const [busy, run] = useAction();
  const request = useRef(null);

  const load = useCallback(async () => {
    try {
      const found = await salesAPI.request(id);
      setData(found);
      setPlan(suggestPlan(found.items));
    } catch (e) {
      setError(failure(e));
    }
  }, [id]);

  useEffect(() => {
    if (!ready) return;
    load();
    salesAPI.locations().then((d) => {
      const list = d.locations || d;
      setPlaces(list);
      let last = null;
      try { last = window.localStorage.getItem(PLACE_KEY); } catch { /* storage unavailable */ }
      const pick = list.find((p) => String(p.id) === last) || (list.length === 1 ? list[0] : null);
      if (pick) setPlaceId((current) => current || String(pick.id));
    }).catch((e) => setError(failure(e)));
  }, [ready, load]);

  if (!ready) return null;
  const title = `Website request #${id}${data && data.follow_on ? ': kept piece' : ''}`;
  if (!data) {
    return (
      <PosShell title={title}>
        <Notice>{error && error.message}</Notice>
        {error ? <button type="button" className="pos-button" onClick={() => { setError(null); load(); }}>Try again</button> : <p className="pos-muted">Loading…</p>}
      </PosShell>
    );
  }

  const { request: asked, sale, items } = data;
  const followOn = data.follow_on || null;
  const change = (itemId) => (patch) => { setError(null); setPlan((p) => ({ ...p, [itemId]: { ...p[itemId], ...patch } })); };
  const chosen = items.filter((i) => plan[i.item_id]).map((item) => ({ item, choice: plan[item.item_id], ...countItem(item, plan[item.item_id]) }));
  const soldTotal = chosen.reduce((a, c) => a + c.sold, 0);
  // Made-to-order work has no piece in stock, so the button does not promise to reserve one.
  const nothingToReserve = soldTotal > 0 && chosen.every((c) => !c.choice.reserved && !c.choice.units.length);
  const itemsCents = chosen.reduce((a, c) => (c.sold > 0 ? a + toCents(priceOfItem(c.item, c.choice)) * c.sold - (owner ? toCents(c.choice.discount) : 0) : a), 0);
  // A figure that leaves out an unpriced piece would look like the price of the whole sale.
  const unpricedPiece = chosen.some((c) => c.sold > 0 && !(Number(priceOfItem(c.item, c.choice)) > 0));
  const subtotal = unpricedPiece ? '—' : money(centsToText(Math.max(itemsCents, 0) + (delivery.on ? toCents(delivery.charge) : 0)));
  // A past sale: what was really paid must equal the subtotal plus the tax that was really collected.
  const handedOver = delivery.on || chosen.some((c) => c.madeToOrder > 0);
  const pastTotal = Math.max(itemsCents, 0) + (delivery.on ? toCents(delivery.charge) : 0) + toCents(past.stateTax) + toCents(past.localTax);
  const pastPaid = past.payments.reduce((a, p) => a + toCents(p.amount), 0);
  const needsOwner = !owner && items.some((i) => i.quoted_price === null || !i.in_catalogue);
  const outsideUs = asked.outside_us === true;
  const unknownPlace = asked.location_unknown === true;
  const confirmUs = outsideUs || unknownPlace; // only a connection known to be in the United States needs no tick
  const place = places.find((p) => String(p.id) === placeId);

  // The first thing still to be decided, said beside the button.
  const missing = () => {
    const over = chosen.find((c) => c.notSold < 0);
    if (over) return `Too many pieces are chosen for ${over.item.title}.`;
    const open = chosen.find((c) => c.notSold > 0 && !c.choice.leaveOut);
    if (open) {
      const { item, choice } = open;
      const used = new Set(chosen.flatMap((c) => c.choice.units));
      const more = item.made_to_order_allowed || (!!item.reserved_unit && item.reserved_unit.usable && !choice.reserved) || item.available_units.some((u) => !used.has(u));
      return more
        ? `Choose ${open.notSold} more for ${item.title}, or tick “Leave ${open.notSold} out”.`
        : `Only ${open.sold} of ${item.quantity} ${item.title} can be given now. Tick “Leave ${open.notSold} out” to sell without the rest.`;
    }
    const noReason = chosen.find((c) => c.notSold > 0 && c.choice.leaveOut && c.choice.reason.trim().length < 5);
    if (noReason) return `Enter the reason ${noReason.notSold} ${noReason.notSold === 1 ? 'is' : 'are'} left out of ${noReason.item.title}.`;
    const undecided = chosen.find((c) => c.item.reserved_unit && c.item.reserved_unit.usable && !c.choice.reserved && !c.choice.decision);
    if (undecided) return `Choose what happens to piece #${undecided.item.reserved_unit.id}: release it or keep it reserved.`;
    if (!soldTotal) return 'Choose at least one piece. If the customer is buying nothing, cancel the request instead.';
    const unpriced = chosen.find((c) => c.sold > 0 && c.item.quoted_price === null && !(Number(c.choice.price) > 0));
    if (unpriced) return `Enter the US dollar price for ${unpriced.item.title}.`;
    if (!placeId) return 'Choose the sales location.';
    if (confirmUs && !usSale) return 'Confirm that this sale is being made in the United States.';
    if (delivery.on && delivery.state.length !== 2) return 'Enter the state the delivery goes to.';
    if (past.on) {
      if (!past.date) return 'Enter the date the sale really happened.';
      if (past.payments.some((p) => !(toCents(p.amount) > 0) || !p.date || (p.method !== 'CASH' && !p.reference.trim()))) return 'Each payment needs an amount, the date it was received and, for Zelle or Chase, its reference.';
      if (pastPaid !== pastTotal) return `The payments (${money(centsToText(pastPaid))}) must add up to the total with tax (${money(centsToText(pastTotal))}).`;
      if (handedOver && !past.confirmed) return 'Confirm that the customer already has the order.';
    }
    return null;
  };
  const blocked = needsOwner ? null : missing();

  const submit = () => run(async () => {
    setError(null);
    const body = {
      tax_location_id: Number(placeId),
      ...(confirmUs && usSale ? { confirm_us_sale: true } : {}),
      ...(past.on ? {
        historical: {
          sale_date: past.date, already_reported: past.reported, state_tax: past.stateTax || '0', local_tax: past.localTax || '0',
          ...(handedOver ? { fulfilment_confirmed: past.confirmed } : {}),
          payments: past.payments.map((p) => ({ method: p.method, amount: p.amount, received_date: p.date, ...(p.method !== 'CASH' ? { reference: p.reference.trim() } : {}) })),
        },
      } : {}),
      ...(delivery.on ? { delivery_charge: delivery.charge || '0', ship_to: { state: delivery.state, postal: delivery.postal } } : {}),
      ...(exempt.on ? { tax_exempt: true, exempt_reference: exempt.reference, exempt_document_ref: exempt.document } : {}),
      items: chosen.map(({ item, choice, sold, notSold, madeToOrder }) => ({
        item_id: item.item_id,
        include_reserved: choice.reserved,
        unit_ids: choice.units,
        made_to_order: madeToOrder,
        not_sold: notSold,
        ...(notSold > 0 ? { customer_agreed: true, not_sold_reason: choice.reason.trim() } : {}),
        ...(item.reserved_unit && item.reserved_unit.usable && !choice.reserved ? { reserved_decision: choice.decision } : {}),
        ...(sold > 0 && item.quoted_price === null ? { unit_price: choice.price } : {}),
        ...(sold > 0 && owner && toCents(choice.discount) ? { discount_amount: choice.discount, discount_reason: choice.discountReason } : {}),
      })),
    };
    try {
      const made = await salesAPI.convertRequest(id, { client_request_id: requestIdFor(request, { id, ...body }), ...body });
      try { window.localStorage.setItem(PLACE_KEY, placeId); } catch { /* storage unavailable */ }
      navigate(`${POS}/sales/${made.id}`);
    } catch (e) {
      const problem = failure(e);
      if (problem.code === 'NO_ANSWER') {
        setError({ message: 'No answer from the server. Press the button again: if the sale was already made, it opens that one and does not make a second.' });
        return;
      }
      if (RELOAD_ON.includes(problem.code)) await load();
      setError(problem);
    }
  });

  return (
    <PosShell title={title}>
      <Notice>
        {error && <>{error.message}{error.sale_id ? <> <Link to={`${POS}/sales/${error.sale_id}`}>Open sale #{error.sale_id}</Link></> : null}</>}
      </Notice>
      {sale && (
        <>
          <Notice kind="info">This request is on sale #{sale.id}.</Notice>
          <Link className="pos-button primary wide" to={`${POS}/sales/${sale.id}`}>Open sale #{sale.id}</Link>
        </>
      )}
      {!sale && followOn && (
        <Notice kind="info">
          <strong>Buying the kept {items.length === 1 ? 'piece' : 'pieces'}.</strong> <Link to={`${POS}/sales/${followOn.sale_id}`}>Sale #{followOn.sale_id}</Link> already
          {' '}sold the rest of this request{followOn.settled.length ? ` (${followOn.settled.map((x) => `${x.quantity} × ${x.title}`).join(', ')})` : ''}.
          {' '}{items.length === 1 ? 'The piece below is' : 'The pieces below are'} still reserved for the customer. This new sale sells {items.length === 1 ? 'it' : 'them'}: nothing already paid or
          reserved is counted or recorded again.
        </Notice>
      )}
      {!sale && asked.status !== 'CONFIRMED' && (
        <Notice kind="info">Only a confirmed request can be recorded. This one is {asked.status.toLowerCase().replace('_', ' ')}.</Notice>
      )}

      {!sale && asked.status === 'CONFIRMED' && (
        <div className="pos-columns">
          <div>
            <section className="pos-card" aria-label="Customer">
              <h2>{asked.customer_name}</h2>
              <p className="pos-muted">{[asked.customer_phone, asked.customer_email].filter(Boolean).join(' · ')}</p>
              {asked.customer_message && <p>“{asked.customer_message}”</p>}
              {confirmUs && (
                <>
                  <Notice kind="warning">
                    {unknownPlace ? 'Location not confirmed: it is not known where this request came from.'
                      : `This request came from a connection ${countryName(asked.access_country) ? `in ${countryName(asked.access_country)}` : 'outside the United States'}.`}
                    {items.some((i) => i.quoted_price === null) ? ' No price was quoted to the customer.' : ''}
                    {outsideUs && items.some((i) => i.quoted_price !== null) ? ' The quoted price is the international price, which is higher than the United States price.' : ''}
                    {' '}Sales are recorded here only for sales made in the United States.
                  </Notice>
                  <label className="pos-check"><input type="checkbox" checked={usSale} onChange={(e) => setUsSale(e.target.checked)} /> This sale is being made in the United States</label>
                </>
              )}
            </section>
            <section className="pos-card" aria-label="Requested items">
              <h2>Pieces</h2>
              <ul className="pos-lines">
                {items.map((item) => plan[item.item_id] && (
                  <Item key={item.item_id} item={item} choice={plan[item.item_id]} owner={owner} change={change(item.item_id)}
                    takenElsewhere={new Set(items.filter((o) => o.item_id !== item.item_id).flatMap((o) => (plan[o.item_id] || { units: [] }).units))} />
                ))}
              </ul>
            </section>
          </div>

          <section className="pos-card" aria-label="Sale details">
            <h2>Sale details</h2>
            <label className="pos-field">Sales location
              <select value={placeId} onChange={(e) => setPlaceId(e.target.value)}>
                <option value="">Choose…</option>
                {places.map((p) => <option key={p.id} value={p.id}>{p.name}{p.rate_today ? '' : ' (no tax rate today)'}</option>)}
              </select>
            </label>
            {!places.length && <p className="pos-muted">No sales location is set up yet{owner ? ': add one under Sales Tax on the dashboard.' : '. Ask the owner.'}</p>}
            <label className="pos-check"><input type="checkbox" checked={delivery.on} onChange={(e) => setDelivery({ ...delivery, on: e.target.checked })} /> To be delivered</label>
            {delivery.on && (
              <>
                <p className="pos-muted">Choose the sales location where the customer receives the artwork: it decides the tax.</p>
                <div className="pos-row">
                  <label className="pos-field">Delivery charge ($)<input type="number" min="0" step="0.01" inputMode="decimal" value={delivery.charge} onChange={(e) => setDelivery({ ...delivery, charge: e.target.value })} /></label>
                  <label className="pos-field">State (2 letters)<input value={delivery.state} maxLength={2} autoCapitalize="characters" onChange={(e) => setDelivery({ ...delivery, state: e.target.value.toUpperCase() })} /></label>
                  <label className="pos-field">Postal code<input value={delivery.postal} maxLength={12} inputMode="numeric" onChange={(e) => setDelivery({ ...delivery, postal: e.target.value })} /></label>
                </div>
              </>
            )}
            {owner && (
              <>
                <label className="pos-check"><input type="checkbox" checked={exempt.on} onChange={(e) => setExempt({ ...exempt, on: e.target.checked })} /> Tax exempt sale</label>
                {exempt.on && (
                  <div className="pos-row">
                    <label className="pos-field">Exemption reference<input value={exempt.reference} maxLength={100} onChange={(e) => setExempt({ ...exempt, reference: e.target.value })} /></label>
                    <label className="pos-field">Document reference<input value={exempt.document} maxLength={100} onChange={(e) => setExempt({ ...exempt, document: e.target.value })} /></label>
                  </div>
                )}
              </>
            )}
            {delivery.on && place && (
              <p className="pos-muted">
                {place.delivery_taxable
                  ? 'Delivery is taxed with the artwork here.'
                  : `Delivery is not taxed at this location. The owner recorded: ${place.delivery_exception_note || 'no note'}`}
              </p>
            )}
            {owner && !followOn && (
              <label className="pos-check"><input type="checkbox" checked={past.on} onChange={(e) => setPast({ ...past, on: e.target.checked })} /> Already paid and delivered: record it as a past sale</label>
            )}
            {owner && past.on && (
              <fieldset className="pos-decision" aria-label="Past sale">
                <legend>Past sale: real dates and what was really collected</legend>
                <p className="pos-muted">The sale keeps the date below and each payment its own date. Reserved pieces are sold once; nothing is reserved or moved a second time.</p>
                <label className="pos-field">Date of the sale<input type="date" value={past.date} onChange={(e) => setPast({ ...past, date: e.target.value })} /></label>
                <label className="pos-check"><input type="checkbox" checked={past.reported} onChange={(e) => setPast({ ...past, reported: e.target.checked })} /> Already included in a filed tax return</label>
                <div className="pos-row">
                  <label className="pos-field">State tax collected ($)<input type="number" min="0" step="0.01" inputMode="decimal" value={past.stateTax} onChange={(e) => setPast({ ...past, stateTax: e.target.value })} /></label>
                  <label className="pos-field">Local tax collected ($)<input type="number" min="0" step="0.01" inputMode="decimal" value={past.localTax} onChange={(e) => setPast({ ...past, localTax: e.target.value })} /></label>
                </div>
                {past.payments.map((p, i) => {
                  const set = (patch) => setPast({ ...past, payments: past.payments.map((x, j) => (j === i ? { ...x, ...patch } : x)) });
                  return (
                    <div className="pos-past-payment" key={i} role="group" aria-label={`Payment ${i + 1}`}>
                      <label className="pos-field">Method
                        <select value={p.method} onChange={(e) => set({ method: e.target.value })}>
                          <option value="CASH">Cash</option><option value="ZELLE">Zelle</option><option value="CHASE">Chase</option>
                        </select>
                      </label>
                      <label className="pos-field">Amount ($)<input type="number" min="0.01" step="0.01" inputMode="decimal" value={p.amount} onChange={(e) => set({ amount: e.target.value })} /></label>
                      <label className="pos-field">Date received<input type="date" value={p.date} onChange={(e) => set({ date: e.target.value })} /></label>
                      {p.method !== 'CASH' && <label className="pos-field">Reference<input value={p.reference} maxLength={100} onChange={(e) => set({ reference: e.target.value })} /></label>}
                      {past.payments.length > 1 && <button type="button" className="pos-link" onClick={() => setPast({ ...past, payments: past.payments.filter((x, j) => j !== i) })}>Remove payment {i + 1}</button>}
                    </div>
                  );
                })}
                <button type="button" className="pos-link" onClick={() => setPast({ ...past, payments: [...past.payments, NEW_PAYMENT] })}>Add a payment</button>
                <p className="pos-muted">Total with the tax collected {money(centsToText(pastTotal))} · payments entered {money(centsToText(pastPaid))}</p>
                {handedOver && (
                  <label className="pos-check"><input type="checkbox" checked={past.confirmed} onChange={(e) => setPast({ ...past, confirmed: e.target.checked })} />
                    The customer already has the order (made-to-order artwork finished, delivery made)</label>
                )}
              </fieldset>
            )}
            <div className="pos-total"><span>Subtotal before tax</span><strong>{subtotal}</strong></div>
            <p className="pos-muted">
              {exempt.on ? 'Marked tax exempt: no sales tax is added.'
                : past.on ? `Sales tax is the tax actually collected, entered above (${money(centsToText(toCents(past.stateTax) + toCents(past.localTax)))} so far), not today’s rate. The sale total is the subtotal plus that tax.`
                : `Sales tax${place && place.rate_today ? ` (${place.rate_today.state_rate_percent}% state + ${place.rate_today.local_rate_percent}% local here today)` : ''} is added on the next screen, which shows the total to pay.`}
            </p>
            {needsOwner && <Notice kind="warning">Only the owner can record this request: it has an item without a US dollar quote or no longer in the catalogue.</Notice>}
            <button type="button" className="pos-button primary wide" disabled={busy || needsOwner || !!blocked} onClick={submit}>
              {busy ? 'Working…' : past.on ? 'Record the past sale' : followOn ? 'Sell the kept piece and take payment' : nothingToReserve ? 'Record the sale and take payment' : 'Reserve pieces and take payment'}
            </button>
            {blocked && <p className="pos-muted pos-hint">{blocked}</p>}
          </section>
        </div>
      )}
    </PosShell>
  );
}
