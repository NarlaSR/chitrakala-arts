import React, { useEffect, useLayoutEffect, useState } from 'react';
import { Link, useLocation } from 'react-router-dom';
import '../styles/RequestConfirmation.css';
import { useCurrency } from '../context/CurrencyContext';
import { getStoredQuoteLabel, formatPrice, readableText, CONTACT_FOR_PRICING_LABEL, CHECKING_PRICE_LABEL } from '../utils/priceUtils';
import { AVAILABILITY_REQUEST_NOTICE } from '../utils/availability';

const STORAGE_KEY = 'orderRequestConfirmation';

// The snapshot records the catalog status at the time of the request (IN_STOCK / MADE_TO_ORDER). It is not a
// reservation: an in-stock request is confirmed (and a unit reserved) by us afterwards.
const availabilityLabel = (availability) =>
  availability === 'MADE_TO_ORDER' ? 'Made to Order' : 'In stock when requested';

// Reads the confirmation snapshot for the artwork request the customer just
// submitted. Route state (freshest, set at navigation time) is preferred;
// sessionStorage is the durable fallback so a page refresh or back/forward
// navigation still shows the same confirmation instead of losing it. Both
// sources only ever contain the customer's own submitted data plus the
// public artwork snapshot already shown to them before they submitted —
// nothing admin-only, and nothing fetched from any new API.
//
// `fresh` distinguishes "just navigated here straight from a successful
// submit" (route state present) from "revisiting this URL later in the same
// browser session" (sessionStorage only — e.g. back/forward, a refresh much
// later, or typing/bookmarking the URL directly). The data is identical
// either way, but the copy shown differs so a stale, previously-submitted
// confirmation can never read as if a new request was just received.
function readConfirmation(locationState) {
  if (locationState?.confirmation) {
    return { data: locationState.confirmation, fresh: true };
  }
  try {
    const stored = sessionStorage.getItem(STORAGE_KEY);
    return { data: stored ? JSON.parse(stored) : null, fresh: false };
  } catch {
    return { data: null, fresh: false };
  }
}

const RequestConfirmation = () => {
  const location = useLocation();
  const access = useCurrency();
  const { countryCode, showsAmounts, status, recheck } = access;
  const [{ data: confirmation, fresh }] = useState(() => readConfirmation(location.state));

  useEffect(() => {
    window.scrollTo(0, 0);
  }, []);

  // Stored amounts are shown only after asking again, so that none is drawn from an answer given earlier.
  useLayoutEffect(() => { recheck({ hide: true }); }, [recheck]);

  if (!confirmation) {
    return (
      <div className="request-confirmation-page">
        <div className="request-confirmation-card">
          <h1>No recent request confirmation found</h1>
          <p>
            We couldn&rsquo;t find a recent request confirmation stored in
            this browser. If you just submitted a request, please check your
            email for updates, or browse the gallery to submit a new one.
          </p>
          <Link to="/" className="btn-primary">Return to Gallery</Link>
        </div>
      </div>
    );
  }

  // The stored confirmation is history: its amounts are shown only where prices are shown now, and never for an India
  // inquiry, even if an earlier copy of the website or server stored one. A rupee amount is never shown.
  const withheld = !showsAmounts || confirmation.quote_country_code === 'IN'
    || (confirmation.items || []).some((i) => i.quote_country_code === 'IN');
  const lineAmount = (item) => {
    if (status !== 'ready') return CHECKING_PRICE_LABEL;
    if (withheld) return CONTACT_FOR_PRICING_LABEL;
    return (item.quoted_currency !== 'INR' && getStoredQuoteLabel(item)) || 'Price on request';
  };

  return (
    <div className="request-confirmation-page">
      <div className="request-confirmation-card">
        {fresh ? (
          <>
            <h1>Thank you. Your request has been received.</h1>
            <p className="request-confirmation-intro">
              We will review it and contact you soon. This is an inquiry, not a
              paid order &mdash; no payment has been collected.
            </p>
          </>
        ) : (
          <>
            <h1>Your Most Recent Request</h1>
            <p className="request-confirmation-intro">
              This is the most recent request confirmation stored in this
              browser session. This is an inquiry, not a paid order &mdash;
              no payment has been collected. Checking on an older or
              different request? Please refer to our email reply or{' '}
              <Link to="/contact">contact us</Link> directly.
            </p>
          </>
        )}

        {confirmation.id && (
          <p className="request-confirmation-ref">
            Request reference: <strong>#{confirmation.id}</strong>
          </p>
        )}

        <section className="request-confirmation-section">
          <h2>Your Details</h2>
          <dl className="request-confirmation-details">
            <dt>Name</dt>
            <dd>{confirmation.customer_name}</dd>
            <dt>Email</dt>
            <dd>{confirmation.customer_email}</dd>
            {confirmation.customer_phone && (
              <>
                <dt>Phone</dt>
                <dd>{confirmation.customer_phone}</dd>
              </>
            )}
          </dl>
        </section>

        {Array.isArray(confirmation.items) && confirmation.items.length > 0 && (
          <section className="request-confirmation-section">
            <h2>Requested Items</h2>
            <ul className="request-confirmation-items">
              {confirmation.items.map((item) => (
                <li key={item.id} className="request-confirmation-item">
                  <div className="request-confirmation-item-title">
                    {readableText(access, { pricing_for: countryCode }, item.snapshot_title)}
                    {item.quantity > 1 ? ` × ${item.quantity}` : ''}
                  </div>
                  <div className="request-confirmation-item-meta">
                    {item.snapshot_sku && <span>SKU: {item.snapshot_sku}</span>}
                    {item.snapshot_size_label && <span>{readableText(access, { pricing_for: countryCode }, item.snapshot_size_label)}</span>}
                    {item.inquiry_type === 'AVAILABILITY' ? (
                      <span className="request-confirmation-availability request-confirmation-availability--request" data-testid="availability-request-tag">
                        Availability request
                      </span>
                    ) : (
                      <span
                        className={`request-confirmation-availability${
                          item.snapshot_availability === 'MADE_TO_ORDER' ? ' request-confirmation-availability--mto' : ''
                        }`}
                      >
                        {availabilityLabel(item.snapshot_availability)}
                      </span>
                    )}
                  </div>
                  {/* D1-Q: the exact amount quoted when the request was submitted (never recomputed). A line without a
                      quote shows no amount: nothing is worked out from the catalogue afterwards. */}
                  <div className="request-confirmation-item-price">
                    {lineAmount(item)}
                  </div>
                </li>
              ))}
            </ul>
            {!withheld && confirmation.quote_total != null && confirmation.quote_currency !== 'INR' && (
              <p className="request-confirmation-total" data-testid="confirmation-total">
                Quoted total: <strong>{formatPrice(Number(confirmation.quote_total), confirmation.quote_currency)}</strong>
                <span> (excludes shipping and taxes; not a charge)</span>
              </p>
            )}
            {confirmation.items.some((i) => i.inquiry_type === 'AVAILABILITY') && (
              <p className="request-confirmation-notice" data-testid="availability-request-copy">
                <strong>Availability request:</strong> {AVAILABILITY_REQUEST_NOTICE}
              </p>
            )}
          </section>
        )}

        <section className="request-confirmation-section request-confirmation-next-steps">
          <h2>What happens next</h2>
          <ul>
            <li>Our team will review your request and item availability.</li>
            <li>Pricing, shipping, and other details will be confirmed manually.</li>
            <li>We will contact you by email{confirmation.customer_phone ? ' or phone' : ''} with next steps.</li>
            <li>No payment has been collected &mdash; this is a request only.</li>
          </ul>
        </section>

        <Link to="/" className="btn-primary request-confirmation-return">Return to Gallery</Link>
      </div>
    </div>
  );
};

export default RequestConfirmation;
