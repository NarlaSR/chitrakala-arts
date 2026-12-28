import React from 'react';
import { useCurrency } from '../context/CurrencyContext';
import '../styles/PricingNote.css';

/** Under the header of every public page where prices are shown: the currency and what the prices leave out (D-4). */
export default function PricingNote() {
  const { showsAmounts } = useCurrency();
  if (!showsAmounts) return null;
  return (
    <div className="pricing-bar" data-testid="pricing-note">
      <p>Prices are in US dollars ($). Shipping and taxes are not included.</p>
    </div>
  );
}
