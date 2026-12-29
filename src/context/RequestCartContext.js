import React, { createContext, useContext, useEffect, useState } from 'react';
import { useCurrency } from './CurrencyContext';

const STORAGE_KEY = 'orderRequestCart';
const RequestCartContext = createContext();
const withoutRupees = ({ price_inr: _inr, ...item }) => item;
// A line saved by an earlier copy of the website with no dollar price was never shown one: look it up, do not claim it was.
const upgraded = (item) => (item.priced === undefined && (item.price_usd === null || item.price_usd === undefined)
  ? { ...withoutRupees(item), priced: false } : withoutRupees(item));

function loadCart() {
  try {
    const stored = sessionStorage.getItem(STORAGE_KEY);
    const parsed = stored ? JSON.parse(stored) : [];
    // A list saved by an earlier copy of the website can hold rupee amounts: they are dropped.
    return Array.isArray(parsed) ? parsed.map(upgraded) : [];
  } catch {
    return [];
  }
}

// Same artwork + same size = the same line (dedup target).
// Different size on the same artwork is a distinct line — that's a
// deliberate, different request item, not a duplicate.
function itemKey(artworkId, artworkSizeId) {
  return `${artworkId}::${artworkSizeId ?? 'none'}`;
}

// Lightweight, public-only, session-scoped "artwork request cart" — this is
// an inquiry cart, not a payment cart. Items here are for DISPLAY only; the
// backend (POST /api/order-requests) re-validates every item against the
// current public/orderable artwork state and builds its own authoritative
// snapshot, so nothing stored here is trusted at submission time beyond
// artwork_id / artwork_size_id / quantity.
export function RequestCartProvider({ children }) {
  const [items, setItems] = useState(loadCart);
  const { inquiryOnly } = useCurrency();

  // A location that is shown no price: amounts kept from before are removed from the list. They are looked up again if a
  // priced location returns. The lines themselves, and anything typed into the form, stay.
  useEffect(() => {
    if (!inquiryOnly || !items.some((i) => i.priced !== false || i.price_usd != null)) return;
    setItems((prev) => prev.map((i) => ({ ...i, price_usd: null, priced: false })));
  }, [inquiryOnly, items]);

  useEffect(() => {
    sessionStorage.setItem(STORAGE_KEY, JSON.stringify(items));
  }, [items]);

  // item: { artwork_id, artwork_size_id, title, image, category, size_label, availability, price_usd, priced, priced_for }
  const addToRequest = (item) => {
    setItems((prev) => {
      const key = itemKey(item.artwork_id, item.artwork_size_id);
      if (prev.some((i) => itemKey(i.artwork_id, i.artwork_size_id) === key)) return prev;
      return [...prev, withoutRupees(item)];
    });
  };

  // The price looked up for a line that was added while none was shown.
  const setItemPrice = (artworkId, artworkSizeId, priceUsd, pricedFor) => {
    const key = itemKey(artworkId, artworkSizeId);
    setItems((prev) => prev.map((i) => (itemKey(i.artwork_id, i.artwork_size_id) === key ? { ...i, price_usd: priceUsd, priced: true, priced_for: pricedFor } : i)));
  };

  // Prices are looked up again before the list is sent, for instance after the server said one had changed.
  const forgetPrices = () => setItems((prev) => prev.map((i) => ({ ...i, price_usd: null, priced: false })));

  const removeFromRequest = (artworkId, artworkSizeId) => {
    const key = itemKey(artworkId, artworkSizeId);
    setItems((prev) => prev.filter((i) => itemKey(i.artwork_id, i.artwork_size_id) !== key));
  };

  const isInRequest = (artworkId, artworkSizeId) => {
    const key = itemKey(artworkId, artworkSizeId);
    return items.some((i) => itemKey(i.artwork_id, i.artwork_size_id) === key);
  };

  const clearRequestCart = () => setItems([]);

  return (
    <RequestCartContext.Provider
      value={{ items, addToRequest, removeFromRequest, isInRequest, clearRequestCart, setItemPrice, forgetPrices }}
    >
      {children}
    </RequestCartContext.Provider>
  );
}

export function useRequestCart() {
  return useContext(RequestCartContext);
}
