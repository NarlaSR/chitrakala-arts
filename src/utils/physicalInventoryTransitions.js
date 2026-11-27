// Physical-inventory status actions offered by the shipment detail page. Mirrors the server's
// PI_TRANSITION_MAP (server/dbQueries.js); the server remains the authority and re-checks everything.
//
// D4 (approved 2026-11-27): a DAMAGED unit can never go straight back to AVAILABLE. It is sent for
// re-inspection, receives a NEW documented inspection (notes required) and only then may be made
// available. An earlier inspection never satisfies this.

export const PI_TRANSITIONS = {
  IN_TRANSIT: [
    { status: 'RECEIVED', label: 'Mark Received', btnClass: 'asd-btn-pi-received' },
  ],
  RECEIVED: [
    { status: 'INSPECTION_REQUIRED', label: 'Needs Inspection', btnClass: 'asd-btn-pi-inspection' },
    { status: 'INSPECTED', label: 'Mark Inspected', btnClass: 'asd-btn-pi-inspected' },
    { status: 'DAMAGED', label: 'Mark Damaged', btnClass: 'asd-btn-pi-damaged', requiresNotes: true },
    { status: 'ARCHIVED', label: 'Archive', btnClass: 'asd-btn-pi-archive' },
  ],
  INSPECTION_REQUIRED: [
    { status: 'INSPECTED', label: 'Mark Inspected', btnClass: 'asd-btn-pi-inspected' },
    { status: 'DAMAGED', label: 'Mark Damaged', btnClass: 'asd-btn-pi-damaged', requiresNotes: true },
    { status: 'ARCHIVED', label: 'Archive', btnClass: 'asd-btn-pi-archive' },
  ],
  INSPECTED: [
    { status: 'AVAILABLE', label: 'Mark Available', btnClass: 'asd-btn-pi-available' },
    { status: 'DAMAGED', label: 'Mark Damaged', btnClass: 'asd-btn-pi-damaged', requiresNotes: true },
    { status: 'ARCHIVED', label: 'Archive', btnClass: 'asd-btn-pi-archive' },
  ],
  AVAILABLE: [
    { status: 'DAMAGED', label: 'Mark Damaged', btnClass: 'asd-btn-pi-damaged', requiresNotes: true },
    { status: 'ARCHIVED', label: 'Archive', btnClass: 'asd-btn-pi-archive' },
  ],
  DAMAGED: [
    { status: 'INSPECTION_REQUIRED', label: 'Request Re-inspection', btnClass: 'asd-btn-pi-inspection' },
    { status: 'ARCHIVED', label: 'Archive', btnClass: 'asd-btn-pi-archive' },
  ],
};

/**
 * Actions for one unit. For a unit whose latest damage has not yet been answered by a new inspection
 * (`needs_recovery_inspection`), "Mark Inspected" becomes "Record Recovery Inspection" and requires
 * notes, and "Mark Available" is never offered.
 */
export const getPiTransitions = (pi) => {
  const base = PI_TRANSITIONS[pi && pi.status] || [];
  if (!pi || !pi.needs_recovery_inspection) return base;
  return base
    .filter((t) => t.status !== 'AVAILABLE')
    .map((t) => (t.status === 'INSPECTED'
      ? {
          ...t,
          label: 'Record Recovery Inspection',
          requiresNotes: true,
          notesPlaceholder: 'Inspection notes (required — this unit was damaged)',
        }
      : t));
};
