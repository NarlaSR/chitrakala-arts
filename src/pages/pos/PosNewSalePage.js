// ARCH-POS-01 (POS-6): a new sale, or the change of a draft. The server decides prices, tax and what is available;
// this screen only collects the choice.
import React, { useCallback, useEffect, useRef, useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { salesAPI } from '../../services/api';
import { handleImageError, PLACEHOLDER_IMAGE } from '../../utils/imageFallback';
import {
  POS, CART_KEY, PosShell, money, toCents, centsToText, failure, requestIdFor, useAction, useRequireSeller, Outcome, reveal,
} from './posShared';

const PLACE_KEY = 'posLocation';
const emptyCart = {
  draftId: null, version: null, channel: 'EXHIBITION', taxLocationId: '', lines: [],
  customer: { name: '', email: '', phone: '' }, delivery: false, deliveryCharge: '', shipTo: { state: '', postal: '' },
  exempt: false, exemptReference: '', exemptDocument: '',
};

const stored = (username) => {
  try {
    const saved = JSON.parse(window.sessionStorage.getItem(CART_KEY));
    return saved && saved.username === username ? saved : null;
  } catch { return null; }
};

const cartFromSale = (sale) => {
  const delivery = sale.lines.find((l) => l.line_type === 'DELIVERY');
  return {
    ...emptyCart,
    draftId: sale.id,
    version: sale.version,
    channel: sale.channel,
    taxLocationId: sale.tax_location_id ? String(sale.tax_location_id) : '',
    customer: { name: sale.customer_name || '', email: sale.customer_email || '', phone: sale.customer_phone || '' },
    delivery: !!delivery,
    deliveryTitle: delivery ? delivery.title : null,
    deliveryCharge: delivery ? delivery.unit_price : '',
    shipTo: { state: sale.ship_to_state || '', postal: sale.ship_to_postal || '' },
    exempt: !!sale.tax_exempt,
    exemptReference: sale.exempt_reference || '',
    exemptDocument: sale.exempt_document_ref || '',
    lines: sale.lines.filter((l) => l.line_type !== 'DELIVERY').map((l) => ({
      key: `line-${l.id}`, type: l.line_type, unitId: l.physical_inventory_id, artworkId: l.artwork_id, sizeId: l.artwork_size_id,
      title: l.title, sizeLabel: l.size_label, quantity: l.quantity, listPrice: l.list_price,
      price: l.list_price === l.unit_price ? '' : l.unit_price,
      discount: toCents(l.discount_amount) ? l.discount_amount : '', discountReason: l.discount_reason || '',
    })),
  };
};

const priceOf = (l) => (l.price !== '' && l.price !== undefined ? l.price : l.listPrice);

export default function PosNewSalePage() {
  const { ready, owner, user } = useRequireSeller();
  const navigate = useNavigate();
  const [params] = useSearchParams();
  const draftParam = params.get('draft');
  const [cart, setCart] = useState(null);
  const [places, setPlaces] = useState([]);
  const [query, setQuery] = useState('');
  const [found, setFound] = useState({ artworks: [], more: false });
  const [searching, setSearching] = useState(true);
  const [error, setError] = useState(null);
  const [busy, run] = useAction();
  const request = useRef(null);
  const latest = useRef(0);
  const cartSection = useRef(null);
  const placeSelect = useRef(null);
  const [noPlace, setNoPlace] = useState(false); // "take payment" pressed with no sales location chosen
  const [cartInView, setCartInView] = useState(false);
  // The bar below only leads to the cart: once the cart is on screen it goes, so it never covers a field or a button.
  const watcher = useRef(null);
  const watchCart = useCallback((node) => {
    cartSection.current = node;
    if (watcher.current) watcher.current.disconnect();
    if (!node || !window.IntersectionObserver) return;
    watcher.current = new window.IntersectionObserver(([entry]) => setCartInView(entry.isIntersecting), { rootMargin: '0px 0px -64px 0px' });
    watcher.current.observe(node);
  }, []);

  const change = (patch) => setCart((c) => ({ ...c, ...patch }));
  const changeLine = (key, patch) => setCart((c) => ({ ...c, lines: c.lines.map((l) => (l.key === key ? { ...l, ...patch } : l)) }));

  useEffect(() => {
    if (!ready) return;
    const saved = stored(user.username);
    if (draftParam && (!saved || String(saved.draftId) !== draftParam)) {
      salesAPI.get(draftParam)
        .then((sale) => (sale.status === 'DRAFT' ? setCart(cartFromSale(sale)) : navigate(`${POS}/sales/${sale.id}`, { replace: true })))
        .catch((e) => { setError(failure(e)); setCart(emptyCart); });
    } else if (saved && (draftParam || !saved.draftId)) {
      setCart(saved);
    } else {
      setCart(emptyCart);
    }
    salesAPI.locations().then((data) => {
      const list = data.locations || data;
      setPlaces(list);
    }).catch((e) => setError(failure(e)));
  }, [ready, draftParam, user, navigate]);

  // The place used last, or the only one there is.
  useEffect(() => {
    if (!cart || cart.taxLocationId || !places.length) return;
    let last = null;
    try { last = window.localStorage.getItem(PLACE_KEY); } catch { /* storage unavailable */ }
    const pick = places.find((p) => String(p.id) === last) || (places.length === 1 ? places[0] : null);
    if (pick) change({ taxLocationId: String(pick.id) });
  }, [cart, places]);

  // What has been chosen survives a reload of this tab.
  useEffect(() => {
    if (!cart || !user) return;
    try { window.sessionStorage.setItem(CART_KEY, JSON.stringify({ ...cart, username: user.username })); } catch { /* storage unavailable */ }
  }, [cart, user]);

  const search = useCallback(async (q) => {
    const turn = ++latest.current;
    setSearching(true);
    try {
      const data = await salesAPI.catalogue(q.trim());
      if (turn === latest.current) setFound(data);
    } catch (e) {
      if (turn === latest.current) setError(failure(e));
    } finally {
      if (turn === latest.current) setSearching(false);
    }
  }, []);

  useEffect(() => {
    if (!ready) return undefined;
    const t = setTimeout(() => search(query), query ? 250 : 0);
    return () => clearTimeout(t);
  }, [ready, query, search]);

  if (!ready || !cart) return null;

  const place = places.find((p) => String(p.id) === cart.taxLocationId);
  const inCart = new Set(cart.lines.filter((l) => l.unitId).map((l) => l.unitId));

  const addUnit = (art, unit) => {
    setError(null);
    change({ lines: [...cart.lines, {
      key: `unit-${unit.id}`, type: 'UNIT', unitId: unit.id, artworkId: art.artwork_id, sizeId: unit.size_id, title: art.title,
      sizeLabel: unit.size_label, quantity: 1, listPrice: unit.price, price: '', discount: '', discountReason: '',
    }] });
  };
  const addMadeToOrder = (art, size) => {
    setError(null);
    const key = `order-${art.artwork_id}-${size ? size.id : 0}`;
    if (cart.lines.some((l) => l.key === key)) {
      change({ lines: cart.lines.map((l) => (l.key === key ? { ...l, quantity: Number(l.quantity) + 1 } : l)) });
      return;
    }
    change({ lines: [...cart.lines, {
      key, type: 'MADE_TO_ORDER', unitId: null, artworkId: art.artwork_id, sizeId: size ? size.id : null, title: art.title,
      sizeLabel: size ? size.label : null, quantity: 1, listPrice: size ? size.price : art.price, price: '', discount: '', discountReason: '',
    }] });
  };
  const addCustom = () => change({ lines: [...cart.lines, {
    key: `custom-${Date.now()}`, type: 'CUSTOM', unitId: null, artworkId: null, sizeId: null, title: '', quantity: 1, listPrice: null, price: '', discount: '', discountReason: '',
  }] });

  const itemsCents = cart.lines.reduce((a, l) => a + toCents(priceOf(l)) * Number(l.quantity || 1) - toCents(l.discount), 0);
  const deliveryCents = cart.delivery ? toCents(cart.deliveryCharge) : 0;
  const unpriced = cart.lines.some((l) => priceOf(l) === null || priceOf(l) === '');

  const body = () => ({
    tax_location_id: cart.taxLocationId ? Number(cart.taxLocationId) : null,
    customer: cart.customer,
    ship_to: cart.delivery ? cart.shipTo : {},
    tax_exempt: cart.exempt,
    ...(cart.exempt ? { exempt_reference: cart.exemptReference, exempt_document_ref: cart.exemptDocument } : {}),
    lines: [
      ...cart.lines.map((l) => ({
        line_type: l.type,
        ...(l.type === 'UNIT' ? { physical_inventory_id: l.unitId } : {}),
        ...(l.type === 'MADE_TO_ORDER' ? { artwork_id: l.artworkId, artwork_size_id: l.sizeId } : {}),
        ...(l.type === 'CUSTOM' ? { title: l.title, ...(l.artworkId ? { artwork_id: l.artworkId } : {}) } : {}),
        ...(l.type !== 'UNIT' ? { quantity: Number(l.quantity) || 1 } : {}),
        ...(l.price !== '' ? { unit_price: l.price } : {}),
        ...(toCents(l.discount) ? { discount_amount: l.discount, discount_reason: l.discountReason } : {}),
      })),
      ...(cart.delivery ? [{ line_type: 'DELIVERY', unit_price: cart.deliveryCharge || '0', ...(owner && cart.deliveryTitle ? { title: cart.deliveryTitle } : {}) }] : []),
    ],
  });

  const startOver = () => {
    request.current = null;
    try { window.sessionStorage.removeItem(CART_KEY); } catch { /* storage unavailable */ }
    setCart(emptyCart);
    setError(null);
    if (draftParam) navigate(POS, { replace: true });
  };

  // Saves the cart and, to take payment, holds its pieces. A repeat of the same cart makes the same sale.
  const showCart = () => cartSection.current && cartSection.current.scrollIntoView({ behavior: 'smooth' });

  const save = (holdNow) => run(async () => {
    setError(null);
    // Said beside the field that needs it, and the field is brought into view.
    if (holdNow && !cart.taxLocationId) { setNoPlace(true); reveal(placeSelect.current); return; }
    let sale;
    try {
      if (cart.draftId) {
        sale = await salesAPI.update(cart.draftId, { ...body(), version: cart.version });
      } else {
        const payload = { channel: cart.channel, ...body() };
        sale = await salesAPI.create({ client_request_id: requestIdFor(request, payload), ...payload });
      }
    } catch (e) {
      const problem = failure(e);
      // Someone else changed this draft: show it as it now is, so nothing of theirs is overwritten.
      if (problem.code === 'STALE_SALE') {
        try { setCart(cartFromSale(await salesAPI.get(cart.draftId))); } catch { /* the message stands */ }
      }
      setError(problem);
      search(query);
      return;
    }
    try { window.localStorage.setItem(PLACE_KEY, cart.taxLocationId); } catch { /* storage unavailable */ }
    let problem = null;
    if (holdNow) {
      try { await salesAPI.hold(sale.id, { version: sale.version }); } catch (e) { problem = failure(e).message; }
    }
    try { window.sessionStorage.removeItem(CART_KEY); } catch { /* storage unavailable */ }
    navigate(`${POS}/sales/${sale.id}`, { state: problem ? { problem } : undefined });
  });

  return (
    <PosShell title={cart.draftId ? `Change draft #${cart.draftId}` : 'New sale'}>
      {error && (
        <Outcome kind="error" label="The sale was not saved" watch={error}><p>{error.message}{error.sale_id ? <> <button type="button" className="pos-link" onClick={() => navigate(`${POS}/sales/${error.sale_id}`)}>Open sale #{error.sale_id}</button></> : null}</p></Outcome>
      )}

      <div className="pos-columns">
        <section className="pos-card" aria-label="Find artwork">
          <label className="pos-field">Find artwork
            <input type="search" value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Title, SKU or piece number" />
          </label>
          {searching && <p className="pos-muted">Searching…</p>}
          {!searching && !found.artworks.length && <p className="pos-muted">Nothing available matches.</p>}
          <ul className="pos-results">
            {found.artworks.map((art) => {
              const groups = new Map();
              for (const u of art.units) {
                const key = `${u.size_id || 0}-${u.size_missing}`;
                if (!groups.has(key)) groups.set(key, []);
                groups.get(key).push(u);
              }
              return (
                <li key={art.artwork_id} className="pos-result">
                  <img src={art.image || PLACEHOLDER_IMAGE} alt="" onError={handleImageError} />
                  <div className="pos-result-text">
                    <strong>{art.title}</strong>
                    {art.sku && <span className="pos-muted">{art.sku}</span>}
                    <div className="pos-adds">
                      {[...groups.values()].map((units) => {
                        const [sample] = units;
                        const free = units.filter((u) => !u.on_sale_id && !inCart.has(u.id));
                        const label = sample.size_label ? `${sample.size_label} · ` : '';
                        if (sample.size_missing) return <span key="missing" className="pos-muted">Piece {units.map((u) => `#${u.id}`).join(', ')}: record its size before selling</span>;
                        // No catalogue price: the owner sets it, a seller cannot.
                        if (!sample.price && !owner) return <span key={sample.size_id || 0} className="pos-muted">{label}No catalogue price: only the owner can sell it</span>;
                        if (free.length) {
                          return (
                            <button type="button" key={sample.size_id || 0} className="pos-button" onClick={() => addUnit(art, free[0])}>
                              Add {label}{sample.price ? money(sample.price) : 'price needed'}<small>#{free[0].id}{free.length > 1 ? ` · ${free.length} in stock` : ''}</small>
                            </button>
                          );
                        }
                        const held = units.find((u) => u.on_sale_id);
                        return held
                          ? <button type="button" key={sample.size_id || 0} className="pos-link" onClick={() => navigate(`${POS}/sales/${held.on_sale_id}`)}>{label}On sale #{held.on_sale_id}</button>
                          : <span key={sample.size_id || 0} className="pos-muted">{label}✓ In the cart</span>;
                      })}
                      {art.made_to_order && (art.sizes.length ? art.sizes : [null]).map((size) => {
                        const price = size ? size.price : art.price;
                        const label = size ? `${size.label} · ` : '';
                        if (!price && !owner) return <span key={`order-${size ? size.id : 0}`} className="pos-muted">{label}Made to order, no catalogue price: only the owner can sell it</span>;
                        return (
                          <button type="button" key={`order-${size ? size.id : 0}`} className="pos-button" onClick={() => addMadeToOrder(art, size)}>
                            Order {label}{price ? money(price) : 'price needed'}<small>made to order</small>
                          </button>
                        );
                      })}
                    </div>
                  </div>
                </li>
              );
            })}
          </ul>
          {found.more && <p className="pos-muted">More match. Type more of the title.</p>}
        </section>

        <section className="pos-card" aria-label="Cart" ref={watchCart}>
          <h2>Cart{cart.lines.length ? ` (${cart.lines.length})` : ''}</h2>
          {!cart.lines.length && <p className="pos-muted">Add an artwork from the list.</p>}
          <ul className="pos-lines">
            {cart.lines.map((l) => (
              <li key={l.key}>
                <div className="pos-line-head">
                  <span>
                    {l.type === 'CUSTOM' ? 'Custom item' : l.title}
                    <small>{[l.sizeLabel, l.unitId ? `piece #${l.unitId}` : null, l.type === 'MADE_TO_ORDER' ? 'made to order' : null].filter(Boolean).join(' · ')}</small>
                  </span>
                  <strong>{priceOf(l) === null || priceOf(l) === '' ? '—' : money(centsToText(toCents(priceOf(l)) * Number(l.quantity || 1) - toCents(l.discount)))}</strong>
                  <button type="button" className="pos-remove" aria-label={`Remove ${l.title || 'custom item'}`} onClick={() => change({ lines: cart.lines.filter((x) => x.key !== l.key) })}>×</button>
                </div>
                {l.type === 'CUSTOM' && owner && (
                  <label className="pos-field">Description<input value={l.title} onChange={(e) => changeLine(l.key, { title: e.target.value })} maxLength={500} /></label>
                )}
                {l.type !== 'UNIT' && (
                  <label className="pos-field small">Quantity<input type="number" min="1" inputMode="numeric" value={l.quantity} onChange={(e) => changeLine(l.key, { quantity: e.target.value })} /></label>
                )}
                {l.listPrice === null && owner && (
                  <label className="pos-field small">Price<input type="number" min="0" step="0.01" inputMode="decimal" value={l.price} onChange={(e) => changeLine(l.key, { price: e.target.value })} /></label>
                )}
                {owner && (
                  <details open={!!(l.discount || (l.price !== '' && l.listPrice !== null))}>
                    <summary>{l.listPrice === null ? 'Discount' : 'Price and discount'}</summary>
                    <div className="pos-row">
                      {l.listPrice !== null && (
                        <label className="pos-field">Price instead of {money(l.listPrice)}<input type="number" min="0" step="0.01" inputMode="decimal" value={l.price} onChange={(e) => changeLine(l.key, { price: e.target.value })} /></label>
                      )}
                      <label className="pos-field">Discount ($)<input type="number" min="0" step="0.01" inputMode="decimal" value={l.discount} onChange={(e) => changeLine(l.key, { discount: e.target.value })} /></label>
                      <label className="pos-field">Reason for discount<input value={l.discountReason} onChange={(e) => changeLine(l.key, { discountReason: e.target.value })} maxLength={500} /></label>
                    </div>
                  </details>
                )}
              </li>
            ))}
          </ul>
          {owner && <button type="button" className="pos-link" onClick={addCustom}>+ Custom item</button>}

          <label className="pos-field">Sales location
            <select ref={placeSelect} value={cart.taxLocationId} aria-invalid={noPlace && !cart.taxLocationId ? true : undefined} aria-describedby={noPlace && !cart.taxLocationId ? 'no-place' : undefined}
              onChange={(e) => change({ taxLocationId: e.target.value })}>
              <option value="">Choose…</option>
              {places.map((p) => <option key={p.id} value={p.id}>{p.name}{p.rate_today ? '' : ' (no tax rate today)'}</option>)}
            </select>
          </label>
          {noPlace && !cart.taxLocationId && <p id="no-place" className="field-error" role="alert">Choose where the sale takes place.</p>}
          {!places.length && <p className="pos-muted">No sales location is set up yet{owner ? ': add one under Sales Tax on the dashboard.' : '. Ask the owner.'}</p>}
          <label className="pos-field">Type of sale
            <select value={cart.channel} disabled={!!cart.draftId} onChange={(e) => change({ channel: e.target.value })}>
              <option value="EXHIBITION">Exhibition</option>
              <option value="STORE">Store</option>
            </select>
          </label>

          <details open={!!(cart.customer.name || cart.customer.phone || cart.customer.email)}>
            <summary>Customer (optional)</summary>
            <label className="pos-field">Name<input value={cart.customer.name} autoComplete="off" onChange={(e) => change({ customer: { ...cart.customer, name: e.target.value } })} /></label>
            <label className="pos-field">Phone<input type="tel" value={cart.customer.phone} autoComplete="off" onChange={(e) => change({ customer: { ...cart.customer, phone: e.target.value } })} /></label>
            <label className="pos-field">E-mail<input type="email" value={cart.customer.email} autoComplete="off" onChange={(e) => change({ customer: { ...cart.customer, email: e.target.value } })} /></label>
          </details>

          <label className="pos-check"><input type="checkbox" checked={cart.delivery} onChange={(e) => change({ delivery: e.target.checked })} /> To be delivered</label>
          {cart.delivery && <p className="pos-muted">Choose the sales location where the customer receives the artwork: it decides the tax.</p>}
          {cart.delivery && (
            <div className="pos-row">
              <label className="pos-field">Delivery charge ($)<input type="number" min="0" step="0.01" inputMode="decimal" value={cart.deliveryCharge} onChange={(e) => change({ deliveryCharge: e.target.value })} /></label>
              <label className="pos-field">State (2 letters)<input value={cart.shipTo.state} maxLength={2} autoCapitalize="characters" onChange={(e) => change({ shipTo: { ...cart.shipTo, state: e.target.value.toUpperCase() } })} /></label>
              <label className="pos-field">Postal code<input value={cart.shipTo.postal} maxLength={12} inputMode="numeric" onChange={(e) => change({ shipTo: { ...cart.shipTo, postal: e.target.value } })} /></label>
            </div>
          )}

          {owner && (
            <>
              <label className="pos-check"><input type="checkbox" checked={cart.exempt} onChange={(e) => change({ exempt: e.target.checked })} /> Tax exempt sale</label>
              {cart.exempt && (
                <div className="pos-row">
                  <label className="pos-field">Exemption reference<input value={cart.exemptReference} maxLength={100} onChange={(e) => change({ exemptReference: e.target.value })} /></label>
                  <label className="pos-field">Document reference<input value={cart.exemptDocument} maxLength={100} onChange={(e) => change({ exemptDocument: e.target.value })} /></label>
                </div>
              )}
            </>
          )}

          <div className="pos-total">
            <span>Subtotal before tax</span><strong>{money(centsToText(Math.max(itemsCents, 0) + deliveryCents))}{unpriced ? ' + unpriced' : ''}</strong>
          </div>
          <p className="pos-muted">
            {cart.exempt ? 'Marked tax exempt: no sales tax is added at checkout.'
              : `Sales tax${place && place.rate_today ? ` (${place.rate_today.state_rate_percent}% state + ${place.rate_today.local_rate_percent}% local here today)` : ''} is added at checkout, which shows the total to pay.`}
          </p>
          <button type="button" className="pos-button primary wide" disabled={busy || !cart.lines.length} onClick={() => save(true)}>
            {busy ? 'Working…' : 'Hold pieces and take payment'}
          </button>
          <div className="pos-row spread">
            <button type="button" className="pos-link" disabled={busy || !cart.lines.length} onClick={() => save(false)}>Save as draft</button>
            <button type="button" className="pos-link" disabled={busy} onClick={startOver}>Clear cart</button>
          </div>
        </section>
      </div>
      {/* On a phone the cart is below the results: this keeps it one tap away. */}
      {cart.lines.length > 0 && !cartInView && (
        <button type="button" className="pos-button primary pos-cartbar" onClick={showCart}>
          Cart ({cart.lines.length}) · Subtotal before tax {money(centsToText(Math.max(itemsCents, 0) + deliveryCents))} ↓
        </button>
      )}
    </PosShell>
  );
}
