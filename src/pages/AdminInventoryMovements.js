import React, { useState, useEffect, useCallback, useMemo } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import { useAuth } from '../context/AuthContext';
import { inventoryAPI } from '../services/api';
import ArtworkSearchSelect from '../components/ArtworkSearchSelect';
import '../styles/AdminInventoryMovements.css';
import { businessDateTime } from '../utils/businessTime';

const ADMIN = '/ckk-secure-admin';
const PAGE_SIZE = 100;

const MOVEMENT_LABELS = {
  CREATED: 'Unit created',
  SHIPPED: 'Shipped',
  RECEIVED: 'Received',
  INSPECTED: 'Inspected',
  PUBLISHED: 'Published',
  REQUEST_CREATED: 'Order request created',
  RESERVED: 'Reserved',
  RESERVATION_RELEASED: 'Reservation released',
  SOLD: 'Sold',
  RETURNED: 'Returned',
  ADJUSTED: 'Adjusted',
  DAMAGED: 'Damaged',
  ARCHIVED: 'Archived',
};

const FILTER_KEYS = ['artwork_id', 'physical_inventory_id', 'movement_type', 'date_from', 'date_to'];

const fmtDateTime = (val) => businessDateTime(val) || '—';

// Human-readable "related reference" built only from what the database actually recorded.
const Reference = ({ m }) => {
  if (m.reference_type === 'shipment') {
    if (m.shipment_reference) {
      return <Link to={`${ADMIN}/shipments/${m.shipment_id}`}>Shipment {m.shipment_reference}</Link>;
    }
    return <span className="aim-muted">Shipment #{m.reference_id} (no longer exists)</span>;
  }
  if (m.reference_type === 'order_request') {
    if (m.order_request_id) {
      return (
        <Link to={`${ADMIN}/order-requests`}>
          Order request #{m.order_request_id}{m.order_request_status ? ` (${m.order_request_status.toLowerCase().replace(/_/g, ' ')})` : ''}
        </Link>
      );
    }
    return <span className="aim-muted">Order request #{m.reference_id} (no longer exists)</span>;
  }
  if (m.reference_type === 'sale') {
    return <Link to={`/ckk-secure-admin/pos/sales/${m.reference_id}`}>Sale #{m.reference_id}</Link>;
  }
  if (m.reference_type === 'physical_inventory') {
    return <span>Unit #{m.reference_id}</span>;
  }
  if (m.reference_type || m.reference_id) {
    return <span>{[m.reference_type, m.reference_id].filter(Boolean).join(' ')}</span>;
  }
  return <span className="aim-muted">—</span>;
};

const UnitCell = ({ m }) => {
  if (m.physical_inventory_linked) {
    return (
      <span>
        <Link to={`${ADMIN}/inventory-movements?physical_inventory_id=${m.physical_inventory_id}`}>
          Unit #{m.physical_inventory_id}
        </Link>
      </span>
    );
  }
  // physical_inventory_id is NULL: the unit this event referred to no longer exists.
  return (
    <span
      className="aim-removed"
      title="The physical inventory record for this event no longer exists (for example, its draft shipment item was removed). The event is kept as history."
    >
      Unit removed
      <span className="aim-removed-note">historical event</span>
    </span>
  );
};

const AdminInventoryMovements = () => {
  const { logout, isAdmin, loading: authLoading } = useAuth();
  const navigate = useNavigate();
  const [searchParams, setSearchParams] = useSearchParams();

  // Applied filters live in the URL so links (from alerts / inventory rows) work and survive reloads.
  const applied = useMemo(() => {
    const out = {};
    FILTER_KEYS.forEach(k => { out[k] = searchParams.get(k) || ''; });
    return out;
  }, [searchParams]);

  // Draft values for the form; applied on submit.
  const [draft, setDraft] = useState(applied);
  useEffect(() => { setDraft(applied); }, [applied]);

  const [artworkOptions, setArtworkOptions] = useState([]);
  const [optionsLoading, setOptionsLoading] = useState(true);
  const [optionsError, setOptionsError] = useState('');

  const [rows, setRows] = useState([]);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState('');
  const [hasMore, setHasMore] = useState(false);

  useEffect(() => {
    if (!authLoading && !isAdmin()) navigate(ADMIN);
  }, [authLoading, isAdmin, navigate]);

  const loadOptions = useCallback(async () => {
    setOptionsLoading(true);
    setOptionsError('');
    try {
      // Include archived/sold: history may refer to any artwork.
      const data = await inventoryAPI.getArtworkOptions(true);
      setArtworkOptions(Array.isArray(data) ? data : []);
    } catch {
      setOptionsError('Failed to load artworks.');
    } finally {
      setOptionsLoading(false);
    }
  }, []);

  useEffect(() => {
    if (!authLoading && isAdmin()) loadOptions();
  }, [authLoading, isAdmin, loadOptions]);

  const fetchPage = useCallback(async (offset) => {
    // One extra row is requested only to learn whether another page exists, so "Load next page" never stays on screen
    // after the last full page (a total that is an exact multiple of the page size used to show it once too often).
    const data = await inventoryAPI.getInventoryMovements({
      ...applied, limit: PAGE_SIZE + 1, offset,
    });
    const all = Array.isArray(data) ? data : [];
    return { rows: all.slice(0, PAGE_SIZE), more: all.length > PAGE_SIZE };
  }, [applied]);

  const load = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      const page = await fetchPage(0);
      setRows(page.rows);
      setHasMore(page.more);
    } catch (err) {
      setRows([]);
      setHasMore(false);
      setError(err?.response?.data?.error || 'Failed to load inventory movements.');
    } finally {
      setLoading(false);
    }
  }, [fetchPage]);

  useEffect(() => {
    if (!authLoading && isAdmin()) load();
  }, [authLoading, isAdmin, load]);

  const loadMore = async () => {
    setLoadingMore(true);
    try {
      const page = await fetchPage(rows.length);
      setRows(prev => [...prev, ...page.rows]);
      setHasMore(page.more);
    } catch (err) {
      setError(err?.response?.data?.error || 'Failed to load more movements.');
    } finally {
      setLoadingMore(false);
    }
  };

  const selectedArtwork = useMemo(() => {
    if (!draft.artwork_id) return null;
    return artworkOptions.find(a => a.id === draft.artwork_id)
      || { id: draft.artwork_id, title: 'Artwork (not in current catalog)', sku: null, status: null, sizes: [] };
  }, [draft.artwork_id, artworkOptions]);

  const applyFilters = (e) => {
    e.preventDefault();
    const next = {};
    FILTER_KEYS.forEach(k => { if (draft[k]) next[k] = draft[k]; });
    setSearchParams(next);
  };

  const clearFilters = () => setSearchParams({});

  const activeFilterCount = FILTER_KEYS.filter(k => applied[k]).length;
  const handleLogout = () => { logout(); navigate(ADMIN); };

  return (
    <div className="admin-inventory-movements">
      <div className="admin-header">
        <h1>Inventory Movements</h1>
        <div className="admin-actions">
          <button onClick={() => navigate(`${ADMIN}/physical-inventory`)} className="btn-secondary">Physical Inventory</button>
          <button onClick={() => navigate(`${ADMIN}/shipments`)} className="btn-secondary">Shipments</button>
          <button onClick={() => navigate(`${ADMIN}/dashboard`)} className="btn-secondary">← Dashboard</button>
          <button onClick={handleLogout} className="btn-logout">Logout</button>
        </div>
      </div>

      <div className="aim-content">
        <p className="aim-intro">
          A permanent, read-only history of every stock event. Records are never edited or deleted;
          events whose unit has since been removed stay visible and are marked as historical.
        </p>

        <form className="aim-filters" onSubmit={applyFilters}>
          <div className="aim-field aim-field--wide">
            <label className="aim-label">Artwork</label>
            <ArtworkSearchSelect
              options={artworkOptions}
              selected={selectedArtwork}
              onSelect={(a) => setDraft(d => ({ ...d, artwork_id: a ? a.id : '' }))}
              loading={optionsLoading}
              error={optionsError}
              onRetry={loadOptions}
            />
          </div>
          <div className="aim-field">
            <label className="aim-label" htmlFor="aim-type">Event type</label>
            <select
              id="aim-type"
              className="aim-input"
              value={draft.movement_type}
              onChange={(e) => setDraft(d => ({ ...d, movement_type: e.target.value }))}
            >
              <option value="">All events</option>
              {Object.entries(MOVEMENT_LABELS).map(([value, label]) => (
                <option key={value} value={value}>{label}</option>
              ))}
            </select>
          </div>
          <div className="aim-field aim-field--small">
            <label className="aim-label" htmlFor="aim-pi">Unit #</label>
            <input
              id="aim-pi"
              className="aim-input"
              type="number"
              min="1"
              placeholder="Any"
              value={draft.physical_inventory_id}
              onChange={(e) => setDraft(d => ({ ...d, physical_inventory_id: e.target.value }))}
            />
          </div>
          <div className="aim-field">
            <label className="aim-label" htmlFor="aim-from">From date</label>
            <input
              id="aim-from"
              className="aim-input"
              type="date"
              value={draft.date_from}
              onChange={(e) => setDraft(d => ({ ...d, date_from: e.target.value }))}
            />
          </div>
          <div className="aim-field">
            <label className="aim-label" htmlFor="aim-to">To date</label>
            <input
              id="aim-to"
              className="aim-input"
              type="date"
              value={draft.date_to}
              onChange={(e) => setDraft(d => ({ ...d, date_to: e.target.value }))}
            />
          </div>
          <div className="aim-actions">
            <button type="submit" className="btn-primary">Apply filters</button>
            <button type="button" className="btn-secondary" onClick={clearFilters} disabled={activeFilterCount === 0}>
              Clear
            </button>
          </div>
        </form>

        {error && (
          <div className="aim-error" role="alert">
            {error}{' '}
            <button type="button" className="aim-link-btn" onClick={load}>Retry</button>
          </div>
        )}

        {loading ? (
          <div className="aim-loading">Loading movements…</div>
        ) : rows.length === 0 ? (
          // With an error the message above already explains why there is nothing to show.
          error ? null : (
            <div className="aim-empty">
              {activeFilterCount > 0
                ? 'No movements match these filters.'
                : 'No inventory movements have been recorded yet.'}
            </div>
          )
        ) : (
          <>
            <div className="aim-count">
              Showing {rows.length} movement{rows.length === 1 ? '' : 's'}, newest first
              {activeFilterCount > 0 ? ' (filtered)' : ''}
              {hasMore && (
                <>
                  {' — more available: '}
                  {/* Gate 3A (W7.2): load the next page from the top, no need to scroll to the bottom. */}
                  <button type="button" className="aim-link-btn" onClick={loadMore} disabled={loadingMore}>
                    {loadingMore ? 'Loading…' : 'Load next page'}
                  </button>
                </>
              )}
            </div>
            <div className="aim-table-wrap">
              <table className="aim-table">
                <thead>
                  <tr>
                    <th>When</th>
                    <th>Event</th>
                    <th>Artwork</th>
                    <th>Size</th>
                    <th>Unit</th>
                    <th>Qty</th>
                    <th>Related to</th>
                    <th>Notes</th>
                    <th>By</th>
                  </tr>
                </thead>
                <tbody>
                  {rows.map(m => (
                    <tr key={m.id} className={m.physical_inventory_linked ? '' : 'aim-row-historical'}>
                      <td className="aim-td-date">{fmtDateTime(m.created_at)}</td>
                      <td>
                        <span className={`aim-type aim-type-${String(m.movement_type).toLowerCase()}`}>
                          {MOVEMENT_LABELS[m.movement_type] || m.movement_type}
                        </span>
                      </td>
                      <td>
                        {m.artwork_title
                          ? <>
                              {m.artwork_title}
                              {m.artwork_sku && <span className="aim-sku">{m.artwork_sku}</span>}
                            </>
                          : <span className="aim-muted">Artwork no longer in catalog</span>}
                      </td>
                      <td>{m.size_label || <span className="aim-muted">—</span>}</td>
                      <td><UnitCell m={m} /></td>
                      <td className="aim-td-center">{m.quantity_change > 0 ? `+${m.quantity_change}` : m.quantity_change}</td>
                      <td><Reference m={m} /></td>
                      <td className="aim-td-notes">{m.notes || <span className="aim-muted">—</span>}</td>
                      <td>{m.created_by || <span className="aim-muted">—</span>}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            {hasMore && (
              <div className="aim-more">
                <button type="button" className="btn-secondary" onClick={loadMore} disabled={loadingMore}>
                  {loadingMore ? 'Loading…' : 'Load more'}
                </button>
              </div>
            )}
          </>
        )}
      </div>
    </div>
  );
};

export default AdminInventoryMovements;
