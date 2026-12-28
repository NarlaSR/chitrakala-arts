import React, { useState, useEffect } from 'react';
import { useRequestCart } from '../context/RequestCartContext';
import { useCurrency } from '../context/CurrencyContext';
import { useParams, Link } from 'react-router-dom';
import { artworksAPI, categoriesAPI } from '../services/api';
import { getLinePriceLabel, priceNotice, readableText, CHECKING_PRICE_LABEL } from '../utils/priceUtils';
import { PLACEHOLDER_IMAGE, handleImageError } from '../utils/imageFallback';
import {
  AVAILABILITY, availabilityLabel, getSelectedAvailability, getSizeAvailability, isRequestable, UNAVAILABLE_NOTE, requestButtonLabel,
} from '../utils/availability';
import '../styles/ArtDetails.css';

const ArtDetails = () => {
  const { artId } = useParams();
  const [artwork, setArtwork] = useState(null);
  const [category, setCategory] = useState(null);
  const [loading, setLoading] = useState(true);
  const { addToRequest, isInRequest } = useRequestCart();
  const access = useCurrency();
  const { countryCode, showsAmounts, inquiryOnly, status, epoch, observe } = access;
  const [showToast, setShowToast] = useState(false);
  const [selectedSizeIdx, setSelectedSizeIdx] = useState(0);

  useEffect(() => {
    setSelectedSizeIdx(0);
  }, [artId]);

  useEffect(() => {
    let superseded = false; // a later change of access location has its own load
    const loadArtwork = async () => {
      try {
        const data = await artworksAPI.getById(artId);
        if (superseded) return;
        setArtwork(data);

        if (data?.category) {
          // Category value may be stored as ID (recommended) or display name in older records.
          try {
            const categoryById = await categoriesAPI.getById(data.category);
            setCategory(categoryById || null);
          } catch {
            const allCategories = await categoriesAPI.getAll();
            const categoryValue = String(data.category).trim().toLowerCase();
            const matched = allCategories.find(
              (cat) =>
                String(cat.id).trim().toLowerCase() === categoryValue ||
                String(cat.name).trim().toLowerCase() === categoryValue
            );
            setCategory(matched || null);
          }
        }
      } catch (error) {
        console.error('Failed to load artwork:', error);
      } finally {
        // A superseded load must not end the loading state: the page would read "Artwork Not Found" while the newer one runs.
        if (!superseded) setLoading(false);
      }
    };
    loadArtwork();
    return () => { superseded = true; };
  }, [artId, epoch]);

  useEffect(() => { observe(artwork); }, [artwork, status, observe]);

  if (loading) {
    return (
      <div className="art-details">
        <div className="container">
          <div className="loading">Loading artwork...</div>
        </div>
      </div>
    );
  }

  if (!artwork) {
    return (
      <div className="art-details">
        <div className="container">
          <h1>Artwork Not Found</h1>
          <p>The artwork you're looking for doesn't exist.</p>
          <Link to="/" className="back-link">← Back to Home</Link>
        </div>
      </div>
    );
  }

  const categoryLabel = category?.name || artwork.category || 'Gallery';
  const categoryPath = category?.id || artwork.category;
  // Add cache-busting query string to image URL
  const imageUrl = artwork.image
    ? `${artwork.image}?t=${artwork.updatedAt || Date.now()}`
    : PLACEHOLDER_IMAGE;

  // Multi-size artworks require the customer to pick which size they're
  // requesting so the correct artwork_size_id (and its own price) is sent.
  const hasSizes = Array.isArray(artwork.sizes) && artwork.sizes.length > 0;
  const selectedSize = hasSizes ? artwork.sizes[selectedSizeIdx] || artwork.sizes[0] : null;
  const cartArtworkSizeId = selectedSize ? selectedSize.id : null;
  const alreadyInRequest = isInRequest(artwork.id, cartArtworkSizeId);
  // D6: availability follows the CURRENT size selection (exact-size stock), not just the catalog status.
  const selectedAvailability = getSelectedAvailability(artwork, selectedSize);
  const requestable = isRequestable(selectedAvailability); // false = currently unavailable -> an availability request
  // Words shown instead of an amount ("Contact us for pricing"), or null when amounts may be shown.
  const notice = priceNotice(access, artwork);
  const text = (value) => readableText(access, artwork, value);
  const hasSizeInfo = hasSizes || Boolean(artwork.dimensions);
  const priceLabel = (usd) => notice || getLinePriceLabel({ usd }, countryCode);

  const handleAddToRequest = () => {
    addToRequest({
      artwork_id: artwork.id,
      artwork_size_id: cartArtworkSizeId,
      title: text(artwork.title),
      image: artwork.image || null,
      category: categoryLabel,
      size_label: text(hasSizes ? selectedSize.size_label : (artwork.dimensions || null)),
      availability: selectedAvailability,
      // `priced: false`: added while no amount was shown; the request list looks the price up where prices are shown.
      price_usd: notice ? null : hasSizes ? (selectedSize.price_usd ?? null) : (artwork.price_usd ?? null),
      priced: !notice,
      priced_for: notice ? null : artwork.pricing_for, // the country the amount was answered for
    });
    setShowToast(true);
    setTimeout(() => setShowToast(false), 2000);
  };

  return (
    <div className="art-details">
      <div className="container">
        <Link to={`/category/${categoryPath}`} className="back-link">
          ← Back to {categoryLabel}
        </Link>

        <div className="art-details-content">
          <div className="art-details-image">
            <img
              src={imageUrl}
              alt={text(artwork.title)}
              onError={handleImageError}
              onContextMenu={e => e.preventDefault()}
              draggable={false}
              style={{ userSelect: 'none', pointerEvents: 'none' }}
            />
          </div>

          <div className="art-details-info">
            <div className="art-category-badge">{categoryLabel}</div>
            <h1 className="art-title">{text(artwork.title)}</h1>
            <div
              className={`art-availability-label art-availability--${selectedAvailability === AVAILABILITY.MADE_TO_ORDER ? 'mto' : selectedAvailability === AVAILABILITY.IN_STOCK ? 'instock' : 'unavailable'}`}
              data-testid="artwork-availability"
            >
              {availabilityLabel(selectedAvailability)}
              {hasSizes && artwork.sizes.length > 1 && selectedSize ? ` — ${text(selectedSize.size_label)}` : ''}
            </div>

            {/* Show all sizes/prices */}
            <div className="art-description">
              <h3>Description</h3>
              <p>{text(artwork.description)}</p>
            </div>

            <div className="art-specifications">
              <h3>{showsAmounts ? 'Available Sizes & Prices' : (hasSizeInfo ? 'Available Sizes' : 'Details')}</h3>
              {!showsAmounts ? (
                <p className="art-pricing-prompt" data-testid="pricing-prompt">
                  {inquiryOnly ? <Link to="/contact">Contact us for pricing</Link> : CHECKING_PRICE_LABEL}
                </p>
              ) : (
                <div style={{
                  background: '#fffbe6',
                  border: '1px solid #ffe58f',
                  borderRadius: '6px',
                  padding: '0.5rem 1rem',
                  fontWeight: 500,
                  fontSize: '0.75rem',
                  color: '#b36b00',
                  margin: '0.5rem 0 1rem 0'
                }}>
                  <span role="img" aria-label="info" style={{marginRight: '0.5rem'}}>ℹ️</span>
                  Price excludes shipping and applicable taxes. Please contact us for a detailed quote.
                </div>
              )}
              <ul>
                {/* Show sizes with their prices */}
                {Array.isArray(artwork.sizes) && artwork.sizes.length > 0 ? (
                  <>
                    {artwork.sizes.map((sp, idx) => {
                      const sizePrice = priceLabel(sp.price_usd);

                      return (
                        <li key={idx}>
                          <strong>Size:</strong> {text(sp.size_label)}
                          {showsAmounts && <> | <strong>Price:</strong> {sizePrice}</>}
                          {getSizeAvailability(artwork, sp) === AVAILABILITY.UNAVAILABLE && (
                            <span className="art-size-unavailable"> | Currently Unavailable</span>
                          )}
                        </li>
                      );
                    })}
                  </>
                ) : (
                  <>
                    {artwork.dimensions && (
                      <li>
                        <strong>Size:</strong> {text(artwork.dimensions)}
                      </li>
                    )}
                    {showsAmounts && (
                      <li>
                        <strong>Price:</strong> {priceLabel(artwork.price_usd)}
                      </li>
                    )}
                  </>
                )}
                <li>
                  <strong>Materials:</strong> {text(artwork.materials)}
                </li>
                <li>
                  <strong>Category:</strong> {categoryLabel}
                </li>
              </ul>
            </div>

            {hasSizes && artwork.sizes.length > 1 && (
              <div className="art-size-selector">
                <label htmlFor="request-size-select">
                  <strong>Choose a size to request:</strong>
                </label>
                <select
                  id="request-size-select"
                  value={selectedSizeIdx}
                  onChange={(e) => setSelectedSizeIdx(Number(e.target.value))}
                >
                  {artwork.sizes.map((sp, idx) => {
                    // Same label as the size list above (Gate 3A P2).
                    const optionPrice = priceLabel(sp.price_usd);
                    return (
                      <option key={idx} value={idx}>
                        {text(sp.size_label)}{notice ? '' : ` — ${optionPrice}`}
                        {getSizeAvailability(artwork, sp) === AVAILABILITY.UNAVAILABLE ? ' (currently unavailable)' : ''}
                      </option>
                    );
                  })}
                </select>
              </div>
            )}

            <div className="art-actions">
              <button
                className="btn-secondary"
                onClick={handleAddToRequest}
                disabled={alreadyInRequest}
                data-testid="request-button"
              >
                {requestButtonLabel(selectedAvailability, alreadyInRequest)}
              </button>
            </div>
            {!requestable && (
              <div className="art-unavailable-note" data-testid="artwork-unavailable-note">
                {UNAVAILABLE_NOTE}
              </div>
            )}
            {showToast && (
              <div className="request-toast">Added to your artwork request!</div>
            )}

            <div className="art-note">
              <p>
                <strong>Note:</strong> Each piece is handcrafted and unique. 
                Slight variations in color and design may occur, making your artwork truly one-of-a-kind.
              </p>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
};

export default ArtDetails;
