import React from 'react';
import { useCurrency } from '../context/CurrencyContext';
import '../styles/PricingNote.css';

const CHANGES = {
  updated: 'Prices have been updated because your internet connection is now in a different location.',
  hidden: 'Prices are no longer shown because of the location of your internet connection. Send a request and we will reply with pricing.',
  shown: 'Prices are now shown because your internet connection is in a different location.',
};

/**
 * Under the header of every public page: where prices are shown, the currency and what the prices leave out (D-4); and,
 * when the prices a visitor was looking at have changed, that they have.
 */
export default function PricingNote() {
  const { showsAmounts, priceChange, dismissPriceChange } = useCurrency();
  return (
    <>
      {/* Present before it has anything to say, so that what appears in it is read out. */}
      <div role="status">
        {priceChange && (
          <div className="pricing-changed" data-testid="price-change-notice">
            <p>{CHANGES[priceChange]}</p>
            <button type="button" onClick={dismissPriceChange}>Dismiss</button>
          </div>
        )}
      </div>
      {showsAmounts && (
        <div className="pricing-bar" data-testid="pricing-note">
          <p>Prices are in US dollars ($). Shipping and taxes are not included.</p>
        </div>
      )}
    </>
  );
}
