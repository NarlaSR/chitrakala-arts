import React, { useState, useEffect } from 'react';
import { useNavigate } from 'react-router-dom';
import '../styles/RequestCartModal.css';
import { useRequestCart } from '../context/RequestCartContext';
import RequestDetailsForm from './RequestDetailsForm';
import { CountryChoices, countryName } from './PricingCountry';
import { orderRequestsAPI } from '../services/api';
import { useCurrency } from '../context/CurrencyContext';
import { getCartItemPriceLabel, getCartTotal, getDisplayedPricePayload, formatPrice } from '../utils/priceUtils';
import { PLACEHOLDER_IMAGE, handleImageError } from '../utils/imageFallback';
import { availabilityLabel as sharedAvailabilityLabel, AVAILABILITY_REQUEST_NOTICE } from '../utils/availability';

const CONFIRMATION_STORAGE_KEY = 'orderRequestConfirmation';

// D6-R: an unavailable piece in the cart is an availability request, never presented as stock.
const availabilityLabel = (availability) =>
  availability === 'UNAVAILABLE' ? 'Availability request' : sharedAvailabilityLabel(availability);

const RequestCartModal = ({ open, onClose }) => {
  const { items, removeFromRequest, clearRequestCart } = useRequestCart();
  const navigate = useNavigate();
  const { countryCode } = useCurrency();
  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState('');

  // Reset transient UI state whenever the modal is (re)opened
  useEffect(() => {
    if (open) {
      setSubmitError('');
    }
  }, [open]);

  if (!open) return null;

  const hasAvailabilityRequest = items.some((item) => item.availability === 'UNAVAILABLE');
  const total = getCartTotal(items.map((item) => ({ ...item, quantity: 1 })), countryCode);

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
        // D1-Q: the customer's pricing country and the price shown for each line are sent only so the server can
        // check them against its own price; the quote that is stored is always the server's.
        country_code: countryCode,
        items: items.map((item) => ({
          artwork_id: item.artwork_id,
          artwork_size_id: item.artwork_size_id || undefined,
          quantity: 1,
          ...getDisplayedPricePayload(item, countryCode),
        })),
      });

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
      if (err.response?.data?.code === 'QUOTE_MISMATCH') {
        setSubmitError('The price shown for one of your items has changed. Please remove it and add it again from its artwork page.');
      } else if (backendError && backendError.startsWith('Item ')) {
        // Backend validation rejected one or more items (no longer public/
        // orderable, bad size reference, etc.) — cart is preserved so the
        // customer can remove/update the offending item and retry.
        setSubmitError('One or more artworks in your request list are no longer available or valid. Please remove or update them and try again.');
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
        <h2>Your request list</h2>

        {items.length === 0 ? (
          <p>Your request list is empty.</p>
        ) : (
          <>
            <ul className="request-cart-list">
              {items.map((item) => (
                <li key={`${item.artwork_id}-${item.artwork_size_id || 'none'}`} className="request-cart-item">
                  <img
                    src={item.image || PLACEHOLDER_IMAGE}
                    alt={item.title}
                    className="request-cart-item-image"
                    onError={handleImageError}
                  />
                  <div className="request-cart-item-info">
                    <span className="request-cart-item-title">{item.title}</span>
                    <span className="request-cart-item-meta">
                      {item.category}
                      {item.size_label ? ` · ${item.size_label}` : ''}
                    </span>
                    <span
                      className={`request-cart-availability${
                        item.availability === 'MADE_TO_ORDER' ? ' request-cart-availability--mto' : ''
                      }`}
                    >
                      {availabilityLabel(item.availability)}
                    </span>
                    <span className="request-cart-item-price">{getCartItemPriceLabel(item, countryCode)}</span>
                  </div>
                  <button
                    className="request-cart-remove"
                    onClick={() => removeFromRequest(item.artwork_id, item.artwork_size_id)}
                    aria-label={`Remove ${item.title}`}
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

            {/* D-11: the quote is for a country the visitor has chosen; nothing is sent without one. */}
            <div className="request-cart-country">
              <p>{countryCode ? <>Your request is priced for <strong>{countryName(countryCode)}</strong>. Change it here if that is not where you are buying from.</>
                : <strong>Choose your country before sending the request.</strong>}</p>
              <CountryChoices idPrefix="request" />
            </div>
            <RequestDetailsForm onSubmit={handleSubmit} submitting={submitting} blocked={!countryCode} />
            {submitError && (
              <div className="request-form-error request-cart-submit-error">{submitError}</div>
            )}
          </>
        )}
      </div>
    </div>
  );
};

export default RequestCartModal;
