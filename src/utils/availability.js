// Inventory-aware PUBLIC availability (approved decision D6, 2026-11-28).
// The backend classifies each artwork (and each size) as IN_STOCK, MADE_TO_ORDER or UNAVAILABLE from the
// eligible physical inventory (server/publicAvailability.js); the UI only displays that classification.
// It never exposes counts or unit details, and it never changes any status or inventory record.

export const AVAILABILITY = Object.freeze({
  IN_STOCK: 'IN_STOCK',
  MADE_TO_ORDER: 'MADE_TO_ORDER',
  UNAVAILABLE: 'UNAVAILABLE',
});

const LABELS = {
  IN_STOCK: 'In Stock',
  MADE_TO_ORDER: 'Made to Order',
  UNAVAILABLE: 'Currently Unavailable',
};

/** Artwork-level availability. A response without the field (older backend) keeps the catalog-status reading. */
export const getArtworkAvailability = (artwork) => {
  if (!artwork) return AVAILABILITY.UNAVAILABLE;
  if (artwork.availability) return artwork.availability;
  return artwork.status === 'MADE_TO_ORDER' ? AVAILABILITY.MADE_TO_ORDER : AVAILABILITY.IN_STOCK;
};

/** Availability of one size of a sized artwork (exact size match), or of the artwork when it has no sizes. */
export const getSizeAvailability = (artwork, size) =>
  (size && size.availability) || getArtworkAvailability(artwork);

/** Availability shown for the CURRENT selection on the artwork page. */
export const getSelectedAvailability = (artwork, selectedSize) =>
  selectedSize ? getSizeAvailability(artwork, selectedSize) : getArtworkAvailability(artwork);

export const availabilityLabel = (availability) => LABELS[availability] || LABELS.UNAVAILABLE;

/** An unavailable piece must not be presented as immediately requestable. */
export const isRequestable = (availability) => availability !== AVAILABILITY.UNAVAILABLE;

/** Shown with an unavailable piece (D6-R): an availability request is possible, but it is not a reservation. */
export const UNAVAILABLE_NOTE =
  'This piece is currently unavailable. You can send an availability request: it is not a reservation, availability is not guaranteed, and we will get in touch if it becomes available.';

/** Shown in the request modal and on the confirmation when the request contains an availability inquiry. */
export const AVAILABILITY_REQUEST_NOTICE =
  'This is an inquiry only. It does not reserve the piece, availability is not guaranteed, and it does not mean the piece is in stock or ready for delivery.';

/** Label of the main button on the artwork page. */
export const requestButtonLabel = (availability, alreadyInRequest) => {
  if (alreadyInRequest) return 'Added to request list';
  return availability === AVAILABILITY.UNAVAILABLE ? 'Request Availability' : 'Add to request list';
};
