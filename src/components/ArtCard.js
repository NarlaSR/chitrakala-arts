import React from 'react';
import { Link } from 'react-router-dom';
import { useCurrency } from '../context/CurrencyContext';
import { getListingPrice, formatPrice, CHOOSE_COUNTRY_LABEL } from '../utils/priceUtils';
import { PLACEHOLDER_IMAGE, handleImageError } from '../utils/imageFallback';
import { AVAILABILITY, availabilityLabel, getArtworkAvailability } from '../utils/availability';
import '../styles/ArtCard.css';

// Fixed: Use full URLs from backend directly
const ArtCard = ({ artwork }) => {
  const { countryCode } = useCurrency();
  
  // Add cache-busting query string to image URL
  const imageUrl = artwork.image
    ? `${artwork.image}?t=${artwork.updatedAt || Date.now()}`
    : PLACEHOLDER_IMAGE;
  
  // The same price as the artwork page: "Prices from X" for several sizes, the size's price for one.
  const listing = getListingPrice(artwork, countryCode);
  const formattedPrice = listing
    ? `${listing.from ? 'Prices from ' : ''}${formatPrice(listing.amount, listing.currency)}`
    : countryCode ? 'Price on request' : CHOOSE_COUNTRY_LABEL;

  // D6: the badge reflects eligible stock for the artwork (any size), not just the catalog status.
  const availability = getArtworkAvailability(artwork);
  
  return (
    <div className="art-card">
      <Link to={`/art/${artwork.id}`} className="art-card-link">
        <div className="art-card-image">
          <img
            src={imageUrl}
            alt={artwork.title}
            onError={handleImageError}
              onContextMenu={e => e.preventDefault()}
            draggable={false}
            style={{ userSelect: 'none', pointerEvents: 'none' }}
          />
          <div className="art-card-overlay">
            <span>View Details</span>
          </div>
        </div>
        <div className="art-card-content">
          <h3 className="art-card-title">{artwork.title}</h3>
          <p className="art-card-description">{artwork.description}</p>
          {/* Show price based on user's detected country */}
          <div className="art-card-footer">
            <span
              className={`art-card-badge art-card-badge--${availability === AVAILABILITY.MADE_TO_ORDER ? 'mto' : availability === AVAILABILITY.IN_STOCK ? 'instock' : 'unavailable'}`}
              data-testid="art-card-availability"
            >
              {availabilityLabel(availability)}
            </span>
            <span className="art-card-price">{formattedPrice}</span>
          </div>
        </div>
      </Link>
    </div>
  );
};

export default ArtCard;
