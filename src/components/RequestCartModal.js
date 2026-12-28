import React, { useState, useEffect, useLayoutEffect, useRef } from 'react';
import { useNavigate } from 'react-router-dom';
import '../styles/RequestCartModal.css';
import { useRequestCart } from '../context/RequestCartContext';
import RequestDetailsForm from './RequestDetailsForm';
import { orderRequestsAPI, artworksAPI } from '../services/api';
import { UNCONFIRMED_REQUEST } from '../services/storefront';
import { useCurrency } from '../context/CurrencyContext';
import {
  getCartItemPriceLabel, getCartTotal, getDisplayedPricePayload, formatPrice, readableText,
  CONTACT_FOR_PRICING_LABEL, CHECKING_PRICE_LABEL,
} from '../utils/priceUtils';
import { PLACEHOLDER_IMAGE, handleImageError } from '../utils/imageFallback';
import { availabilityLabel as sharedAvailabilityLabel, AVAILABILITY_REQUEST_NOTICE } from '../utils/availability';

const CONFIRMATION_STORAGE_KEY = 'orderRequestConfirmation';

// D6-R: an unavailable piece in the cart is an availability request, never presented as stock.
const availabilityLabel = (availability) =>
  availability === 'UNAVAILABLE' ? 'Availability request' : sharedAvailabilityLabel(availability);

// Shown when a list could not be sent because what may be shown changed. Neither message carries an amount.
export const PRICES_UPDATED = 'The prices in your list have been updated. Please check them and send your request again.';
export const PRICES_NOT_SHOWN = 'Prices are not shown for your current connection. Your list is kept. Please send your request again and we will reply with pricing.';

const RequestCartModal = ({ open, onClose }) => {
  const { items, removeFromRequest, clearRequestCart, setItemPrice, forgetPrices } = useRequestCart();
  const navigate = useNavigate();
  const access = useCurrency();
  const { countryCode, showsAmounts, inquiryOnly, status, recheck, observe } = access;
  const checkingAccess = status !== 'ready';

  // Opening the list asks again where it is being opened from. A layout effect: the earlier amounts are gone before the
  // list is first drawn.
  useLayoutEffect(() => { if (open) recheck({ hide: true }); }, [open, recheck]);
  const [lookupFailed, setLookupFailed] = useState(false);
  // A line's amount counts only for the country it was answered for. One kept from another country, from an earlier copy
  // of the website, or from where no amount was shown is looked up again, and is neither drawn nor sent until it has been.
  const current = (item) => item.priced !== false && item.priced_for === countryCode;
  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState('');
  const checkingPrices = showsAmounts && !lookupFailed && !items.every(current);
  // The message appears under the button, often below the visible part of the window: bring it into view, and again once
  // the prices have been looked up, because the returning total pushes it down.
  const errorRef = useRef(null);
  useEffect(() => { errorRef.current?.scrollIntoView?.({ block: 'nearest' }); }, [submitError, checkingPrices, checkingAccess]);

  // Reset transient UI state whenever the modal is (re)opened
  useEffect(() => {
    if (open) {
      setSubmitError('');
    }
  }, [open]);

  // Looked up where prices are shown, so that the visitor sees the amount before sending. If that fails the line is sent
  // without a price, and is not quoted.
  useEffect(() => {
    setLookupFailed(false);
    const missing = open && showsAmounts ? items.filter((i) => !current(i)) : [];
    if (!missing.length) return undefined;
    let superseded = false;
    Promise.all(missing.map(async (item) => {
      try {
        const artwork = await artworksAPI.getById(item.artwork_id);
        observe(artwork); // answered for another location than the page knows: ask again
        const record = item.artwork_size_id ? (artwork.sizes || []).find((s) => s.id === item.artwork_size_id) : artwork;
        return record && artwork.public_pricing === 'shown' && artwork.pricing_for === countryCode
          ? { item, price: record.price_usd ?? null } : null;
      } catch { return null; /* the line stays without a price */ }
    })).then((found) => {
      if (superseded) return;
      // Applied together, so that one answer does not restart the look-up of the others.
      found.filter(Boolean).forEach(({ item, price }) => setItemPrice(item.artwork_id, item.artwork_size_id, price, countryCode));
      if (found.some((f) => !f)) setLookupFailed(true);
    });
    return () => { superseded = true; };
    // setItemPrice only changes `items`, which is listed.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, showsAmounts, countryCode, items]);

  if (!open) return null;

  const priceOfLine = (item) => {
    if (checkingAccess) return CHECKING_PRICE_LABEL;
    if (inquiryOnly) return CONTACT_FOR_PRICING_LABEL;
    if (!current(item)) return checkingPrices ? CHECKING_PRICE_LABEL : CONTACT_FOR_PRICING_LABEL;
    return getCartItemPriceLabel(item, countryCode);
  };

  const hasAvailabilityRequest = items.some((item) => item.availability === 'UNAVAILABLE');
  const total = showsAmounts && items.every(current)
    ? getCartTotal(items.map((item) => ({ ...item, quantity: 1 })), countryCode)
    : null;

  const handleSubmit = async (formData) => {
    setSubmitting(true);
    setSubmitError('');
    try {
      const result = await orderRequestsAPI.create({
        name: formData.name,
        email: formData.email,
        phone: formData.phone || undefined,
        message: formData.message || undefined,
        // Only the artwork/size reference and quantity are sent — the
        // backend is the source of truth for SKU/title/category/size/price/
        // image/availability snapshots. Display-only fields on the cart
        // item (title, image, price, etc.) are never sent.
        // D1-Q: the price shown for each line is sent only so the server can check it against its own; the quote that is
        // stored is always the server's. No country is sent: the server uses the access location.
        items: items.map((item) => ({
          artwork_id: item.artwork_id,
          artwork_size_id: item.artwork_size_id || undefined,
          quantity: 1,
          ...(showsAmounts && current(item) ? getDisplayedPricePayload(item, countryCode) : {}),
        })),
      }, { showsAmounts });

      // Capture a confirmation snapshot from the already-safe response data
      // (the customer's own submitted details + the artwork snapshot already
      // shown to them) — no new API call, nothing admin-only. Stored in both
      // sessionStorage (survives refresh/back) and route state (freshest at
      // navigation time) before the cart is cleared or the modal closes, so
      // the confirmation can never be lost between submit and the next page.
      try {
        sessionStorage.setItem(CONFIRMATION_STORAGE_KEY, JSON.stringify(result.orderRequest));
      } catch {
        // sessionStorage can fail (private browsing, quota) — route state
        // below still carries the confirmation for this navigation.
      }

      // Only clear the cart and leave the modal after the confirmation data
      // is safely captured, per the required success ordering.
      clearRequestCart();
      onClose();
      navigate('/request-confirmation', { state: { confirmation: result.orderRequest } });
    } catch (err) {
      const backendError = err.response?.data?.error;
      if (err.unconfirmed) {
        setSubmitError(UNCONFIRMED_REQUEST);
      } else if (err.priceNotShown || err.response?.data?.code === 'QUOTE_MISMATCH') {
        // Out-of-date amounts are removed and the access location asked again; the list and the form are kept.
        forgetPrices();
        const now = await recheck({ hide: true });
        setSubmitError(now?.showsAmounts ? PRICES_UPDATED : PRICES_NOT_SHOWN);
      } else if (backendError && backendError.startsWith('Item ')) {
        // Backend validation rejected one or more items (no longer public/
        // orderable, bad size reference, etc.) — cart is preserved so the
        // customer can remove/update the offending item and retry.
        setSubmitError('One or more items in your request are no longer available or valid. Please remove or update them and try again.');
      } else if (backendError) {
        // Every error message this endpoint returns (validation errors,
        // the maintenance-mode 503, the generic 500 fallback) is already a
        // customer-safe, human-written string — safe to show verbatim.
        setSubmitError(backendError);
      } else {
        setSubmitError('Something went wrong submitting your request. Please try again in a moment.');
      }
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="request-cart-overlay" onClick={onClose}>
      <div className="request-cart-modal" onClick={(e) => e.stopPropagation()}>
        <button className="request-cart-close" onClick={onClose} aria-label="Close">&times;</button>
        <h2>Your Artwork Request</h2>

        {items.length === 0 ? (
          <p>You haven&rsquo;t added any artworks to your request yet.</p>
        ) : (
          <>
            <ul className="request-cart-list">
              {items.map((item) => (
                <li key={`${item.artwork_id}-${item.artwork_size_id || 'none'}`} className="request-cart-item">
                  <img
                    src={item.image || PLACEHOLDER_IMAGE}
                    alt={readableText(access, { pricing_for: countryCode }, item.title)}
                    className="request-cart-item-image"
                    onError={handleImageError}
                  />
                  <div className="request-cart-item-info">
                    <span className="request-cart-item-title">{readableText(access, { pricing_for: countryCode }, item.title)}</span>
                    <span className="request-cart-item-meta">
                      {item.category}
                      {item.size_label ? ` · ${readableText(access, { pricing_for: countryCode }, item.size_label)}` : ''}
                    </span>
                    <span
                      className={`request-cart-availability${
                        item.availability === 'MADE_TO_ORDER' ? ' request-cart-availability--mto' : ''
                      }`}
                    >
                      {availabilityLabel(item.availability)}
                    </span>
                    <span className="request-cart-item-price">{priceOfLine(item)}</span>
                  </div>
                  <button
                    className="request-cart-remove"
                    onClick={() => removeFromRequest(item.artwork_id, item.artwork_size_id)}
                    aria-label={`Remove ${readableText(access, { pricing_for: countryCode }, item.title)}`}
                  >
                    Remove
                  </button>
                </li>
              ))}
            </ul>

            {hasAvailabilityRequest && (
              <div className="request-cart-notice" data-testid="availability-request-notice">
                <strong>Availability request:</strong> {AVAILABILITY_REQUEST_NOTICE}
              </div>
            )}
            {total && (
              <div className="request-cart-total" data-testid="request-total">
                Estimated total: <strong>{formatPrice(total.amount, total.currency)}</strong>
                <span className="request-cart-total-note"> (excludes shipping and taxes; not a charge)</span>
              </div>
            )}
            <div className="request-cart-actions">
              <button className="btn-secondary" onClick={onClose}>Continue Browsing</button>
            </div>

            {inquiryOnly && <p className="request-cart-country">We will reply to your request with pricing.</p>}
            <RequestDetailsForm onSubmit={handleSubmit} submitting={submitting} waiting={checkingAccess || checkingPrices} />
            {submitError && (
              <div className="request-form-error request-cart-submit-error" role="alert" ref={errorRef}>{submitError}</div>
            )}
          </>
        )}
      </div>
    </div>
  );
};

export default RequestCartModal;
