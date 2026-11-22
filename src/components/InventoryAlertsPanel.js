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

// "Reserved 1 · Sold 2" — only statuses that have units.
const breakdown = (counts) =>
  Object.entries(counts || {})
    .filter(([, n]) => n > 0)
    .map(([status, n]) => `${STATUS_SHORT[status] || status} ${n}`)
    .join(' · ');

const AlertLinks = ({ artworkId }) => (
  <span className="iap-links">
    <Link to={`${ADMIN}/physical-inventory?artwork_id=${encodeURIComponent(artworkId)}`}>View inventory</Link>
    <Link to={`${ADMIN}/inventory-movements?artwork_id=${encodeURIComponent(artworkId)}`}>Movement history</Link>
  </span>
);

const SizeRow = ({ size }) => (
  <li className={`iap-size iap-size--${size.tier.toLowerCase()}`}>
    <span className="iap-size-label">{size.size_label}</span>
    {size.tier === 'OK' && <span className="iap-size-detail">{size.available} available</span>}
    {size.tier === 'DEPLETED' && (
      <span className="iap-size-detail">
        0 available — {CAUSE_LABELS[size.likely_cause] || 'depleted'}
        {breakdown(size.status_counts) ? ` (${breakdown(size.status_counts)})` : ''}
      </span>
    )}
    {size.tier === 'UNTRACKED' && (
      <span className="iap-size-detail">No physical inventory records for this size</span>
    )}
  </li>
);

const UnspecifiedNote = ({ info }) =>
  info ? (
    <div className="iap-note">
      {info.total} unit{info.total === 1 ? ' is' : 's are'} recorded without a size
      {info.available > 0 ? ` (${info.available} available)` : ''}; these cannot be reserved for a sized order.
    </div>
  ) : null;

const DepletedCard = ({ item }) => (
  <li className="iap-card iap-card--depleted">
    <div className="iap-card-head">
      <span className="iap-card-title">{item.title}</span>
      <span className="iap-card-sku">{item.sku ? `SKU ${item.sku}` : 'No SKU yet'}</span>
      <AlertLinks artworkId={item.artwork_id} />
    </div>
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
  const visibleDepleted = showAll ? depleted : depleted.slice(0, DASHBOARD_PREVIEW);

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
                Action required — {depleted.length} publicly listed in-stock artwork{depleted.length === 1 ? '' : 's'} with no available units
              </div>
              <p className="iap-help">
                These artworks are still listed on the website as In Stock. Nothing has been changed
                automatically — decide whether to restock, or update the artwork&apos;s availability.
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
              No publicly listed in-stock artwork is out of available units.
            </div>
          )}

          {untracked.length > 0 && (
            <details className="iap-section iap-section--untracked">
              <summary>
                Not yet tracked — {untracked.length} publicly listed artwork{untracked.length === 1 ? '' : 's'} with no physical inventory records (informational)
              </summary>
              <p className="iap-help">
                These are typically older catalog items that were never entered into physical
                inventory. They are not a problem on their own; add them to a shipment when you want
                stock tracked.
              </p>
              <ul className="iap-list">
                {untracked.map(item => <UntrackedCard key={item.artwork_id} item={item} />)}
              </ul>
            </details>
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
