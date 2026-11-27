// Neutral placeholder shown when an artwork has no image, or its image URL fails to load.
export const PLACEHOLDER_IMAGE = '/assets/images/placeholder.svg';

// <img onError={handleImageError}> — swaps to the placeholder once (guards against an error loop).
export const handleImageError = (event) => {
  const img = event.currentTarget;
  if (img.getAttribute('data-fallback') === '1') return;
  img.setAttribute('data-fallback', '1');
  img.src = PLACEHOLDER_IMAGE;
};
