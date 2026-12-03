import React, { useState, useEffect, useCallback } from 'react';
import { Link, useNavigate, useLocation, useSearchParams } from 'react-router-dom';
import { useAuth } from '../context/AuthContext';
import { inventoryAPI } from '../services/api';
import InventoryAlertsPanel from '../components/InventoryAlertsPanel';
import { getUnitOfferability, summariseAvailable, OFFERABILITY_LABELS, OFFERABILITY_HELP } from '../utils/unitEligibility';
import { describeUnitArrival, formatRecordedDate } from '../utils/shipmentStatus';
import '../styles/AdminPhysicalInventory.css';

const PI_STATUSES = [
  'PENDING_SHIPMENT', 'IN_TRANSIT', 'RECEIVED', 'INSPECTION_REQUIRED',
  'INSPECTED', 'AVAILABLE', 'RESERVED', 'SOLD', 'DAMAGED', 'ARCHIVED',
];

const STATUS_LABELS = {
  ALL: 'All',
  PENDING_SHIPMENT: 'Pending',
  IN_TRANSIT: 'In Transit',
  RECEIVED: 'Received',
  INSPECTION_REQUIRED: 'Needs Inspection',
  INSPECTED: 'Inspected',
  AVAILABLE: 'Available',
  RESERVED: 'Reserved',
  SOLD: 'Sold',
  DAMAGED: 'Damaged',
  ARCHIVED: 'Archived',
};

const STATUS_COLORS = {
  PENDING_SHIPMENT: 'pi-status-pending',
  IN_TRANSIT: 'pi-status-transit',
  RECEIVED: 'pi-status-received',
  INSPECTION_REQUIRED: 'pi-status-inspection',
  INSPECTED: 'pi-status-inspected',
  AVAILABLE: 'pi-status-available',
  RESERVED: 'pi-status-reserved',
  SOLD: 'pi-status-sold',
  DAMAGED: 'pi-status-damaged',
  ARCHIVED: 'pi-status-archived',
};

const AdminPhysicalInventory = () => {
  const { logout, isAdmin, loading: authLoading } = useAuth();
  const navigate = useNavigate();
  const location = useLocation();
  const [searchParams, setSearchParams] = useSearchParams();
  // Optional deep link from availability warnings: ?artwork_id=<id> narrows the list to one artwork.
  const artworkFilterId = searchParams.get('artwork_id') || '';
  const [items, setItems] = useState([]);
  const [loading, setLoading] = useState(true);
  const [filter, setFilter] = useState('ALL');
  const [errorMsg, setErrorMsg] = useState('');

  useEffect(() => {
    if (!authLoading && !isAdmin()) navigate('/ckk-secure-admin');
  }, [authLoading, isAdmin, navigate]);

  const loadItems = useCallback(async () => {
    setLoading(true);
    try {
      const data = await inventoryAPI.getPhysicalInventory();
      setItems(Array.isArray(data) ? data : []);
    } catch {
      setItems([]);
      setErrorMsg('Failed to load physical inventory.');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (!authLoading && isAdmin()) loadItems();
  }, [authLoading, isAdmin, loadItems]);

  // Jump to the warnings section when arriving via the dashboard link (#inventory-alerts).
  useEffect(() => {
    if (!loading && location.hash === '#inventory-alerts') {
      document.getElementById('inventory-alerts')?.scrollIntoView();
    }
  }, [loading, location.hash]);

  const scopedItems = artworkFilterId
    ? items.filter(r => r.artwork_id === artworkFilterId)
    : items;
  const artworkFilterTitle = artworkFilterId
    ? (scopedItems[0]?.artwork_title || 'selected artwork')
    : '';

  const counts = PI_STATUSES.reduce((acc, s) => {
    acc[s] = scopedItems.filter(r => r.status === s).length;
    return acc;
  }, { ALL: scopedItems.length });

  const filtered = filter === 'ALL' ? scopedItems : scopedItems.filter(i => i.status === filter);
  // The "Available" count is every unit with that status. Only some of them can be offered to customers (D6).
  const availableSummary = summariseAvailable(scopedItems);

  const handleLogout = () => { logout(); navigate('/ckk-secure-admin'); };

  if (loading) {
    return (
      <div className="admin-physical-inventory">
        <div className="admin-header">
          <h1>Physical Inventory</h1>
          <div className="admin-actions">
            <button onClick={() => navigate('/ckk-secure-admin/dashboard')} className="btn-secondary">← Dashboard</button>
            <button onClick={handleLogout} className="btn-logout">Logout</button>
          </div>
        </div>
        <div className="pi-loading">Loading physical inventory…</div>
      </div>
    );
  }

  return (
    <div className="admin-physical-inventory">
      <div className="admin-header">
        <h1>Physical Inventory</h1>
        <div className="admin-actions">
          <button onClick={() => navigate('/ckk-secure-admin/inventory-movements')} className="btn-secondary">
            Movements
          </button>
          <button onClick={() => navigate('/ckk-secure-admin/shipments')} className="btn-secondary">
            Shipments
          </button>
          <button onClick={() => navigate('/ckk-secure-admin/dashboard')} className="btn-secondary">
            ← Dashboard
          </button>
          <button onClick={() => navigate('/')} className="btn-secondary">View Site</button>
          <button onClick={handleLogout} className="btn-logout">Logout</button>
        </div>
      </div>

      <div className="pi-content">
        {errorMsg && <div className="pi-error">{errorMsg}</div>}

        <InventoryAlertsPanel variant="full" />

        {artworkFilterId && (
          <div className="pi-scope-banner">
            Showing inventory for <strong>{artworkFilterTitle}</strong>.{' '}
            <button type="button" className="pi-link-btn" onClick={() => setSearchParams({})}>
              Show all artworks
            </button>
          </div>
        )}

        <div className="pi-filter-row">
          {[['ALL', counts.ALL], ...PI_STATUSES.map(s => [s, counts[s]])].map(([key, n]) => (
            <button
              key={key}
              className={`pi-filter-btn${filter === key ? ' pi-filter-active' : ''}`}
              onClick={() => setFilter(key)}
            >
              {STATUS_LABELS[key]} <span className="pi-filter-count">{n}</span>
            </button>
          ))}
        </div>

        {availableSummary.available > 0 && (
          <div className="pi-available-summary" data-testid="pi-available-summary">
            <strong>{availableSummary.available}</strong> unit{availableSummary.available === 1 ? '' : 's'} with status Available:{' '}
            <strong>{availableSummary.offerable}</strong> can be offered to customers
            {availableSummary.notOfferable > 0 && (
              <>
                , <strong>{availableSummary.notOfferable}</strong> cannot
                {' ('}
                {[
                  availableSummary.noSize > 0 && `${availableSummary.noSize} recorded without a size on an artwork that is sold in sizes`,
                  availableSummary.sizeOnUnsized > 0 && `${availableSummary.sizeOnUnsized} carry a size but the artwork has no sizes`,
                  availableSummary.madeToOrder > 0 && `${availableSummary.madeToOrder} on made-to-order artworks, which do not use stock for availability`,
                  availableSummary.notPublic > 0 && `${availableSummary.notPublic} on artworks not shown on the website`,
                ].filter(Boolean).join('; ')}
                {')'}
              </>
            )}
            . A size is shown as In Stock only when a unit is Available for that exact size.
          </div>
        )}

        {filtered.length === 0 ? (
          <div className="pi-empty">
            {filter === 'ALL'
              ? 'No physical inventory records.'
              : <>No physical inventory rows with status <strong>{STATUS_LABELS[filter]}</strong>.</>}
          </div>
        ) : (
          <div className="pi-table-wrap">
            <table className="pi-table">
              <thead>
                <tr>
                  <th>ID</th>
                  <th>Artwork</th>
                  <th>SKU</th>
                  <th>Size</th>
                  <th>Status</th>
                  <th>Shipment</th>
                  <th title="The shipment's delivered date: when the unit actually arrived">Arrived</th>
                  <th title="When the receipt was recorded in the system">Receipt recorded</th>
                  <th>Inspected</th>
                  <th>Source</th>
                  <th>Notes</th>
                  <th>Links</th>
                </tr>
              </thead>
              <tbody>
                {filtered.map(item => (
                  <tr key={item.id}>
                    <td>#{item.id}</td>
                    <td className="pi-td-title">
                      {item.artwork_title}
                      <span className="pi-artwork-id"> ({item.artwork_id})</span>
                    </td>
                    <td className="pi-td-sku">{item.artwork_sku || '—'}</td>
                    <td>
                      {item.size_label || (item.artwork_has_sizes
                        ? <span className="pi-size-missing" title="This artwork is sold in sizes but this unit has no size recorded">Not recorded</span>
                        : '—')}
                    </td>
                    <td>
                      <span className={`pi-status-badge ${STATUS_COLORS[item.status] || ''}`}>
                        {STATUS_LABELS[item.status] || item.status}
                      </span>
                      {(() => {
                        const { offerable, reason } = getUnitOfferability(item);
                        if (item.status !== 'AVAILABLE') return null;
                        return offerable
                          ? <span className="pi-offer-tag pi-offer-ok" title="Counts as available for this artwork or size on the website">Offerable</span>
                          : <span className="pi-offer-tag pi-offer-no" title={OFFERABILITY_HELP[reason]}>{OFFERABILITY_LABELS[reason]}</span>;
                      })()}
                    </td>
                    <td>{item.shipment_reference || '—'}</td>
                    <td className="pi-td-date">{describeUnitArrival(item)}</td>
                    <td className="pi-td-date">{formatRecordedDate(item.received_date)}</td>
                    <td className="pi-td-date">
                      {item.inspected_date
                        ? new Date(item.inspected_date).toLocaleDateString()
                        : '—'}
                    </td>
                    <td>{item.source || '—'}</td>
                    <td className="pi-td-notes">
                      {item.condition_notes || item.notes || '—'}
                    </td>
                    <td className="pi-td-links">
                      {/* Only link when the unit actually has a shipment relationship. */}
                      {item.shipment_id && item.shipment_reference ? (
                        <Link to={`/ckk-secure-admin/shipments/${item.shipment_id}`}>
                          View/Manage Shipment
                        </Link>
                      ) : (
                        <span className="pi-no-shipment">No shipment</span>
                      )}
                      <Link to={`/ckk-secure-admin/inventory-movements?physical_inventory_id=${item.id}`}>
                        History
                      </Link>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  );
};

export default AdminPhysicalInventory;
