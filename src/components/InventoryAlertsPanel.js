import React, { useState, useEffect, useCallback } from 'react';
import { Link } from 'react-router-dom';
import { inventoryAPI } from '../services/api';
import '../styles/InventoryAlertsPanel.css';

const CAUSE_LABELS = {
  HISTORY_ONLY: 'Tracked before, but no current inventory records',
  INBOUND_ONLY: 'Only units still on the way or awaiting inspection',
  ALL_RESERVED: 'All units are reserved for orders',
  SOLD_OUT: 'All units have been sold',
  DAMAGED: 'Remaining units are damaged',
  ARCHIVED: 'Remaining units are archived',
  SIZED_UNITS_ONLY: 'Available units are recorded with a size, but this artwork has no sizes',
};

const STATUS_SHORT = {
  PENDING_SHIPMENT: 'Pending',
  IN_TRANSIT: 'In transit',
  RECEIVED: 'Received',
  INSPECTION_REQUIRED: 'Needs inspection',
  INSPECTED: 'Inspected',
  AVAILABLE: 'Available',
  RESERVED: 'Reserved',
  SOLD: 'Sold',
  DAMAGED: 'Damaged',
  ARCHIVED: 'Archived',
};

const ADMIN = '/ckk-secure-admin';
const DASHBOARD_PREVIEW = 5;

const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`;

// "Reserved 1 · Sold 2" — only statuses that have units.
const breakdown = (counts) =>
  Object.entries(counts || {})
    .filter(([, n]) => n > 0)
    .map(([status, n]) => `${STATUS_SHORT[status] || status} ${n}`)
    .join(' · ');

/**
 * One line that says what an artwork's state means on the public website (approved D6: availability is decided
 * per size from units that are AVAILABLE for that exact size). Exported for tests.
 */
export const describePublicEffect = (item) => {
  if (item.issue === 'UNSIZED_STOCK_ONLY') {
    return 'No size can be offered: every recorded unit has no size. The website shows each size as Currently Unavailable.';
  }
  if (item.has_sizes) {
    const s = item.sizes_summary || { total: item.sizes.length, available: 0 };
    if (item.public_state === 'SOME_SIZES') {
      return `Partly available — ${s.available} of ${plural(s.total, 'size', 'sizes')} can be offered. The other sizes show Currently Unavailable on the website.`;
    }
    return 'No size has an available unit. The website shows this artwork as Currently Unavailable.';
  }
  return 'No available unit. The website shows this artwork as Currently Unavailable.';
};

const AlertLinks = ({ artworkId }) => (
  <span className="iap-links">
    <Link to={`${ADMIN}/physical-inventory?artwork_id=${encodeURIComponent(artworkId)}`}>View inventory</Link>
    <Link to={`${ADMIN}/inventory-movements?artwork_id=${encodeURIComponent(artworkId)}`}>Movement history</Link>
  </span>
);

const SizeRow = ({ size }) => (
  <li className={`iap-size iap-size--${size.tier.toLowerCase()}`}>
    <span className="iap-size-label">{size.size_label}</span>
    {size.tier === 'OK' && (
      <span className="iap-size-detail">{size.available} available — shown as In Stock</span>
    )}
    {size.tier === 'DEPLETED' && (
      <span className="iap-size-detail">
        0 available — {CAUSE_LABELS[size.likely_cause] || 'depleted'}
        {breakdown(size.status_counts) ? ` (${breakdown(size.status_counts)})` : ''}
        {' '}— shown as Currently Unavailable
      </span>
    )}
    {size.tier === 'UNTRACKED' && (
      <span className="iap-size-detail">No physical inventory records for this size — shown as Currently Unavailable</span>
    )}
  </li>
);

const UnspecifiedNote = ({ info }) =>
  info ? (
    <div className="iap-note">
      {info.total} unit{info.total === 1 ? ' is' : 's are'} recorded without a size
      {info.available > 0 ? ` (${info.available} with status Available)` : ''}; these are not counted for any size
      and cannot be reserved for a sized order.
    </div>
  ) : null;

const DepletedCard = ({ item }) => (
  <li className={`iap-card iap-card--depleted${item.public_state === 'SOME_SIZES' ? ' iap-card--partial' : ''}`}>
    <div className="iap-card-head">
      <span className="iap-card-title">{item.title}</span>
      <span className="iap-card-sku">{item.sku ? `SKU ${item.sku}` : 'No SKU yet'}</span>
      <AlertLinks artworkId={item.artwork_id} />
    </div>
    <div className="iap-card-effect">{describePublicEffect(item)}</div>
    {item.has_sizes ? (
      <ul className="iap-sizes">{item.sizes.map(s => <SizeRow key={s.size_id} size={s} />)}</ul>
    ) : (
      <div className="iap-card-detail">
        0 available — {CAUSE_LABELS[item.likely_cause] || 'depleted'}
        {breakdown(item.status_counts) ? ` (${breakdown(item.status_counts)})` : ''}
      </div>
    )}
    <UnspecifiedNote info={item.unspecified_size_units} />
  </li>
);

const UntrackedCard = ({ item }) => {
  const untrackedSizes = item.sizes.filter(s => s.tier === 'UNTRACKED');
  const okSizes = item.sizes.filter(s => s.tier === 'OK');
  return (
    <li className="iap-card iap-card--untracked">
      <div className="iap-card-head">
        <span className="iap-card-title">{item.title}</span>
        <span className="iap-card-sku">{item.sku ? `SKU ${item.sku}` : 'No SKU yet'}</span>
        <AlertLinks artworkId={item.artwork_id} />
      </div>
      <div className="iap-card-detail">
        {item.has_sizes
          ? `No physical inventory records for: ${untrackedSizes.map(s => s.size_label).join(', ')}`
          : 'No physical inventory records'}
        {okSizes.length > 0 ? ` — ${okSizes.map(s => s.size_label).join(', ')} ${okSizes.length === 1 ? 'is' : 'are'} in stock` : ''}
      </div>
      <UnspecifiedNote info={item.unspecified_size_units} />
    </li>
  );
};

/**
 * Persistent, read-only availability warnings for publicly listed IN_STOCK artworks.
 * variant="dashboard": compact (first few depleted items, "show all" toggle)
 * variant="full":      everything expanded for depleted items
 * The data refreshes on mount and via the Refresh button; nothing here changes inventory,
 * artwork status or visibility.
 *
 * Wording follows approved D6: the public website decides availability per size from the units that are
 * AVAILABLE for that exact size. An artwork is therefore "partly available" when some sizes have units and
 * others do not — it is never described as having "no available units" while any size can be offered.
 */
const InventoryAlertsPanel = ({ variant = 'dashboard' }) => {
  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [showAll, setShowAll] = useState(variant === 'full');

  const load = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      setData(await inventoryAPI.getInventoryAlerts());
    } catch {
      setError('Could not load inventory availability warnings.');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => { load(); }, [load]);

  const depleted = data?.depleted || [];
  const untracked = data?.untracked || [];
  const mtoCount = data?.summary?.made_to_order_count || 0;
  const visibleDepleted = showAll ? depleted : depleted.slice(0, DASHBOARD_PREVIEW);
  const noneCount = depleted.filter(i => i.public_state !== 'SOME_SIZES').length;
  const partialCount = depleted.length - noneCount;

  return (
    <section className="iap-panel" id="inventory-alerts" aria-label="Inventory availability warnings">
      <div className="iap-header">
        <h2 className="iap-title">Inventory Availability</h2>
        <button type="button" className="iap-refresh" onClick={load} disabled={loading}>
          {loading ? 'Checking…' : 'Refresh'}
        </button>
      </div>

      {error && (
        <div className="iap-error" role="alert">
          {error}{' '}
          <button type="button" className="iap-link-btn" onClick={load}>Retry</button>
        </div>
      )}

      {!error && loading && !data && <div className="iap-muted">Checking inventory availability…</div>}

      {!error && data && (
        <>
          {depleted.length > 0 ? (
            <div className="iap-section iap-section--depleted">
              <div className="iap-section-title">
                Action required — {plural(depleted.length, 'publicly listed in-stock artwork', 'publicly listed in-stock artworks')} with
                sizes or units that cannot be offered
              </div>
              <div className="iap-summary" data-testid="iap-summary">
                {plural(noneCount, 'artwork', 'artworks')} with nothing available
                {' · '}
                {plural(partialCount, 'artwork', 'artworks')} partly available
              </div>
              <p className="iap-help">
                The website decides availability for each size from the units that are Available for
                that exact size. A size with no Available unit shows “Currently Unavailable” (customers
                can only send an availability request); sizes that do have an Available unit still show
                In Stock. The catalog status of these artworks is still In Stock — nothing has been
                changed automatically. Decide whether to restock, correct the inventory records, or update the
                artwork&apos;s availability.
              </p>
              <ul className="iap-list">
                {visibleDepleted.map(item => <DepletedCard key={item.artwork_id} item={item} />)}
              </ul>
              {depleted.length > DASHBOARD_PREVIEW && variant !== 'full' && (
                <button type="button" className="iap-link-btn" onClick={() => setShowAll(v => !v)}>
                  {showAll ? 'Show fewer' : `Show all ${depleted.length}`}
                </button>
              )}
            </div>
          ) : (
            <div className="iap-ok">
              Every tracked, publicly listed in-stock artwork has an available unit for each of its sizes.
            </div>
          )}

          {untracked.length > 0 && (
            <details className="iap-section iap-section--untracked">
              <summary>
                Not yet tracked — {plural(untracked.length, 'publicly listed artwork', 'publicly listed artworks')} with no physical inventory records (informational)
              </summary>
              <p className="iap-help">
                These are typically older catalog items that were never entered into physical
                inventory. Until a unit is received and made Available, the website shows the
                untracked size or artwork as Currently Unavailable. Add them to a shipment when you
                want stock tracked.
              </p>
              <ul className="iap-list">
                {untracked.map(item => <UntrackedCard key={item.artwork_id} item={item} />)}
              </ul>
            </details>
          )}

          {mtoCount > 0 && (
            <p className="iap-help iap-mto-note" data-testid="iap-mto-note">
              {plural(mtoCount, 'made-to-order artwork is', 'made-to-order artworks are')} not listed here: they show
              Made to Order on the website whether or not any unit exists.
            </p>
          )}

          {variant === 'dashboard' && (
            <Link className="iap-more" to={`${ADMIN}/physical-inventory#inventory-alerts`}>
              Open Physical Inventory for details
            </Link>
          )}
        </>
      )}
    </section>
  );
};

export default InventoryAlertsPanel;
