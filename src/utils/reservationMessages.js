// Admin-facing explanations for the reservation picker. Wording only: no reservation rule is changed here
// (the server decides what can be reserved).

/** Why an item might have no reservation candidates, phrased for the situation of that line. */
export const getNoCandidatesMessage = (item) => {
  if (item && item.artwork_size_id == null) {
    return 'No Available unit can be matched to this line. The line has no size recorded. If the artwork has size variants, a unit can only be reserved against a specific size, so this line cannot be reserved as it stands; otherwise no unit of this artwork has been received, inspected and made Available yet.';
  }
  const label = item && item.snapshot_size_label ? `"${item.snapshot_size_label}"` : 'the requested size';
  return `No Available unit of size ${label} was found. Check that units of this size are received, inspected and Available, and that their size is recorded: units recorded without a size cannot be matched to a sized line.`;
};

export const isMadeToOrderItem = (item) => !!item && item.snapshot_availability === 'MADE_TO_ORDER';
export const MADE_TO_ORDER_NOTE = 'Made to order: no physical unit is required to fulfil this line.';
