import React, { useState, useEffect, useCallback } from 'react';
import { useParams, useNavigate } from 'react-router-dom';
import { useAuth } from '../context/AuthContext';
import { inventoryAPI } from '../services/api';
import ArtworkSearchSelect from '../components/ArtworkSearchSelect';
import ShipmentInvoicing from '../components/invoicing/ShipmentInvoicing';
import { confirmLeave } from '../components/invoicing/unsaved';
import { isTerminalShipment, getShipmentStatusOptions, describeShipmentDate, getShipmentLockedMessage, READY_TO_SHIP_MANIFEST_NOTE, buildShipmentStatusFields } from '../utils/shipmentStatus';
import { getPiTransitions } from '../utils/physicalInventoryTransitions';
import '../styles/AdminShipmentDetail.css';
import labelCells from '../utils/cellLabels';
import { auditNotes, businessDate, businessDateTime } from '../utils/businessTime';

const STATUS_LABELS = {
  DRAFT: 'Draft',
  READY_TO_SHIP: 'Ready to Ship',
  SHIPPED: 'Shipped',
  IN_TRANSIT: 'In Transit',
  CUSTOMS: 'Customs',
  DELIVERED: 'Delivered',
  CLOSED: 'Closed',
  CANCELLED: 'Cancelled',
};

const STATUS_COLORS = {
  DRAFT: 'asd-status-draft',
  READY_TO_SHIP: 'asd-status-ready',
  SHIPPED: 'asd-status-shipped',
  IN_TRANSIT: 'asd-status-transit',
  CUSTOMS: 'asd-status-customs',
  DELIVERED: 'asd-status-delivered',
  CLOSED: 'asd-status-closed',
  CANCELLED: 'asd-status-cancelled',
};

const PI_STATUS_LABELS = {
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

const PI_STATUS_COLORS = {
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

const fmtDate = (val) => businessDate(val) || '—';

const fmtDateTime = (val) => businessDateTime(val) || '—';

const AdminShipmentDetail = () => {
  const { id } = useParams();
  const { logout, isAdmin, loading: authLoading } = useAuth();
  const navigate = useNavigate();

  const [shipment, setShipment] = useState(null);
  const [loading, setLoading] = useState(true);
  const [errorMsg, setErrorMsg] = useState('');

  const [statusForm, setStatusForm] = useState({ status: '', carrier: '', shipped_date: '', delivered_date: '' });
  const [statusSubmitting, setStatusSubmitting] = useState(false);
  const [statusSuccess, setStatusSuccess] = useState('');
  const [statusError, setStatusError] = useState('');

  // Add-item form. The internal artwork id is never typed or shown: it comes from
  // `selectedArtwork` (chosen via the searchable picker) and is only sent to the API.
  const [itemForm, setItemForm] = useState({ artwork_size_id: '', quantity: 1, notes: '' });
  const [selectedArtwork, setSelectedArtwork] = useState(null);
  const [itemSubmitting, setItemSubmitting] = useState(false);
  const [itemError, setItemError] = useState('');

  const [artworkOptions, setArtworkOptions] = useState([]);
  const [optionsLoading, setOptionsLoading] = useState(false);
  const [optionsError, setOptionsError] = useState('');
  const [includeArchivedSold, setIncludeArchivedSold] = useState(false);

  const [removingId, setRemovingId] = useState(null);

  // Physical inventory rows for this shipment
  const [physicalItems, setPhysicalItems] = useState([]);
  const [piActions, setPiActions] = useState({}); // { [piId]: { damagedInput, conditionNotes, submitting, error } }

  useEffect(() => {
    if (!authLoading && !isAdmin()) navigate('/ckk-secure-admin');
  }, [authLoading, isAdmin, navigate]);

  const loadPhysicalItems = useCallback(async () => {
    try {
      const data = await inventoryAPI.getPhysicalInventoryByShipment(id);
      setPhysicalItems(Array.isArray(data) ? data : []);
    } catch {
      // non-fatal — shipment data is primary
    }
  }, [id]);

  const loadShipment = useCallback(async () => {
    setLoading(true);
    setErrorMsg('');
    try {
      const [shipData, piData] = await Promise.all([
        inventoryAPI.getShipmentById(id),
        inventoryAPI.getPhysicalInventoryByShipment(id),
      ]);
      setShipment(shipData);
      setStatusForm({
        status: shipData.status,
        carrier: shipData.carrier || '',
        shipped_date: shipData.shipped_date ? String(shipData.shipped_date).slice(0, 10) : '',
        delivered_date: shipData.delivered_date ? String(shipData.delivered_date).slice(0, 10) : '',
      });
      setPhysicalItems(Array.isArray(piData) ? piData : []);
    } catch (err) {
      setErrorMsg(
        err?.response?.status === 404 ? 'Shipment not found.' : 'Failed to load shipment.'
      );
    } finally {
      setLoading(false);
    }
  }, [id]);

  useEffect(() => {
    if (!authLoading && isAdmin()) loadShipment();
  }, [authLoading, isAdmin, loadShipment]);

  const handleStatusSubmit = async (e) => {
    e.preventDefault();
    setStatusError('');
    setStatusSuccess('');
    if (statusForm.status === 'SHIPPED' && !statusForm.carrier.trim()) {
      setStatusError('Carrier is required when marking as Shipped.');
      return;
    }
    if (statusForm.status === 'CANCELLED' && !(statusForm.cancellation_reason || '').trim()) {
      setStatusError('A cancellation reason is required.');
      return;
    }
    if (statusForm.status === 'CANCELLED' && shipment?.status === 'DRAFT' &&
        !window.confirm('Cancel this draft shipment? Its pending physical inventory units will be archived and cannot be reused. This cannot be undone.')) {
      return;
    }
    setStatusSubmitting(true);
    try {
      const fields = buildShipmentStatusFields(statusForm, shipment?.status);
      const updated = await inventoryAPI.updateShipment(id, fields);
      setShipment(prev => ({ ...prev, ...updated }));
      setStatusSuccess(`Status updated to ${STATUS_LABELS[updated.status]}.`);
      // Reload PI items in case DELIVERED cascade changed them
      await loadPhysicalItems();
    } catch (err) {
      setStatusError(err?.response?.data?.error || 'Failed to update status.');
    } finally {
      setStatusSubmitting(false);
    }
  };

  const handleItemFormChange = (e) => {
    const { name, value } = e.target;
    setItemForm(prev => ({
      ...prev,
      [name]: name === 'quantity' ? (Number(value) || 1) : value,
    }));
  };

  // Choosing (or clearing) an artwork always resets the previous size selection.
  const handleArtworkSelect = (artwork) => {
    setSelectedArtwork(artwork);
    setItemForm(prev => ({ ...prev, artwork_size_id: '' }));
    setItemError('');
  };

  const selectedSizes = selectedArtwork?.sizes || [];
  const artworkHasSizes = selectedSizes.length > 0;

  const handleAddItem = async (e) => {
    e.preventDefault();
    setItemError('');
    if (!selectedArtwork) {
      setItemError('Select an artwork.');
      return;
    }
    if (artworkHasSizes && !itemForm.artwork_size_id) {
      setItemError('This artwork has size variants — select a size.');
      return;
    }
    setItemSubmitting(true);
    try {
      await inventoryAPI.addShipmentItem(id, {
        artwork_id: selectedArtwork.id,
        // NULL when the artwork has no size variants (the server enforces the same rule).
        artwork_size_id: artworkHasSizes ? Number(itemForm.artwork_size_id) : null,
        quantity: itemForm.quantity || 1,
        notes: itemForm.notes.trim() || null,
      });
      setItemForm({ artwork_size_id: '', quantity: 1, notes: '' });
      setSelectedArtwork(null);
      await loadShipment();
    } catch (err) {
      setItemError(err?.response?.data?.error || 'Failed to add item.');
    } finally {
      setItemSubmitting(false);
    }
  };

  const handleRemoveItem = async (itemId) => {
    // Gate 3A (W5.7): removing a manifest item also deletes its pending units — confirm first.
    if (!window.confirm('Remove this item from the draft shipment? Its pending physical inventory units will also be deleted. This cannot be undone.')) {
      return;
    }
    setRemovingId(itemId);
    try {
      await inventoryAPI.removeShipmentItem(id, itemId);
      await loadShipment();
    } catch (err) {
      setErrorMsg(err?.response?.data?.error || 'Failed to remove item.');
    } finally {
      setRemovingId(null);
    }
  };

  const handlePiAction = async (piId, toStatus, conditionNotes = null) => {
    setPiActions(prev => ({
      ...prev,
      [piId]: { ...prev[piId], submitting: true, error: '' },
    }));
    try {
      await inventoryAPI.updatePhysicalInventoryStatus(piId, toStatus, conditionNotes);
      await loadPhysicalItems();
      setPiActions(prev => { const n = { ...prev }; delete n[piId]; return n; });
    } catch (err) {
      setPiActions(prev => ({
        ...prev,
        [piId]: {
          ...prev[piId],
          submitting: false,
          error: err?.response?.data?.error || 'Failed to update status.',
        },
      }));
    }
  };

  // ARCH-INV-11: unsaved invoicing entries are confirmed before signing out, not after.
  const handleLogout = () => { if (!confirmLeave()) return; logout(); navigate('/ckk-secure-admin'); };

  const canAddItems = shipment && ['DRAFT', 'READY_TO_SHIP'].includes(shipment.status);
  const isDraft = shipment?.status === 'DRAFT';

  // Load selector options only when the add-item form can actually be shown.
  const loadArtworkOptions = useCallback(async () => {
    setOptionsLoading(true);
    setOptionsError('');
    try {
      const data = await inventoryAPI.getArtworkOptions(includeArchivedSold);
      setArtworkOptions(Array.isArray(data) ? data : []);
    } catch {
      setOptionsError('Failed to load artworks.');
    } finally {
      setOptionsLoading(false);
    }
  }, [includeArchivedSold]);

  useEffect(() => {
    if (canAddItems) loadArtworkOptions();
  }, [canAddItems, loadArtworkOptions]);

  // Drop a selection that is no longer in the option list (e.g. "include archived/sold" turned off).
  useEffect(() => {
    if (selectedArtwork && !artworkOptions.some(a => a.id === selectedArtwork.id)) {
      setSelectedArtwork(null);
      setItemForm(prev => ({ ...prev, artwork_size_id: '' }));
    }
  }, [artworkOptions, selectedArtwork]);

  const header = (
    <div className="admin-header">
      <h1>Shipment {shipment ? `#${shipment.id}` : 'Detail'}</h1>
      <div className="admin-actions">
        <button onClick={() => navigate('/ckk-secure-admin/shipments')} className="btn-secondary">
          ← Shipments
        </button>
        <button onClick={handleLogout} className="btn-logout">Logout</button>
      </div>
    </div>
  );

  // A reload of the shipment already on screen keeps the page (and any unsaved invoicing entries) in place.
  if (loading && String(shipment?.id) !== String(id)) {
    return (
      <div className="admin-shipment-detail">
        {header}
        <div className="asd-loading">Loading…</div>
      </div>
    );
  }

  if (!shipment) {
    return (
      <div className="admin-shipment-detail">
        {header}
        <div className="asd-content">
          <div className="asd-error">{errorMsg || 'Shipment not found.'}</div>
        </div>
      </div>
    );
  }

  return (
    <div className="admin-shipment-detail">
      {header}

      <div className="asd-content">
        {errorMsg && <div className="asd-error">{errorMsg}</div>}

        {/* Shipment metadata */}
        <div className="asd-card">
          <div className="asd-card-header">
            <h2 className="asd-card-title">{shipment.reference_number}</h2>
            <span className={`asd-status-badge ${STATUS_COLORS[shipment.status] || ''}`}>
              {STATUS_LABELS[shipment.status] || shipment.status}
            </span>
          </div>
          <div className="asd-meta-grid">
            <div className="asd-meta-item">
              <span className="asd-meta-label">Origin</span>
              <span className="asd-meta-value">{shipment.source_location || '—'}</span>
            </div>
            <div className="asd-meta-item">
              <span className="asd-meta-label">Destination</span>
              <span className="asd-meta-value">{shipment.destination_location || '—'}</span>
            </div>
            <div className="asd-meta-item">
              <span className="asd-meta-label">Carrier</span>
              <span className="asd-meta-value">{shipment.carrier || '—'}</span>
            </div>
            <div className="asd-meta-item">
              <span className="asd-meta-label">Tracking</span>
              <span className="asd-meta-value">{shipment.tracking_number || '—'}</span>
            </div>
            <div className="asd-meta-item">
              <span className="asd-meta-label">Expected Ship</span>
              <span className="asd-meta-value">{describeShipmentDate(shipment, 'expected')}</span>
            </div>
            <div className="asd-meta-item">
              <span className="asd-meta-label">Shipped Date</span>
              <span className="asd-meta-value">{describeShipmentDate(shipment, 'shipped')}</span>
            </div>
            <div className="asd-meta-item">
              <span className="asd-meta-label">Delivered Date</span>
              <span className="asd-meta-value">{describeShipmentDate(shipment, 'delivered')}</span>
            </div>
            <div className="asd-meta-item">
              <span className="asd-meta-label">Created</span>
              <span className="asd-meta-value">{fmtDateTime(shipment.created_at)}</span>
            </div>
            {shipment.notes && (
              <div className="asd-meta-item asd-meta-full">
                <span className="asd-meta-label">Notes</span>
                <span className="asd-meta-value">{auditNotes(shipment.notes)}</span>
              </div>
            )}
          </div>
        </div>

        {/* Status update */}
        <div className="asd-card">
          <h3 className="asd-section-title">Update Status</h3>
          {statusSuccess && <div className="asd-success">{statusSuccess}</div>}
          {statusError && <div className="asd-error">{statusError}</div>}
          {isTerminalShipment(shipment) ? (
            <p className="asd-empty" data-testid="shipment-read-only">
              This shipment is <strong>{STATUS_LABELS[shipment.status] || shipment.status}</strong>. {getShipmentLockedMessage(shipment.status)}
              {shipment.status === 'CLOSED' && ' Supplier invoices and payments further down are separate records and can still be added.'}
            </p>
          ) : (
          <form className="asd-status-form" onSubmit={handleStatusSubmit}>
            <div className="asd-inline-row">
              <select
                className="asd-select"
                value={statusForm.status}
                onChange={(e) => setStatusForm(prev => ({ ...prev, status: e.target.value }))}
                disabled={statusSubmitting}
              >
                {getShipmentStatusOptions(shipment).map(s => (
                  <option key={s} value={s}>
                    {STATUS_LABELS[s]}{s === shipment.status ? ' (current)' : ''}
                  </option>
                ))}
              </select>
              {statusForm.status === 'SHIPPED' && (
                <input
                  className="asd-input"
                  type="text"
                  placeholder="Carrier (required)"
                  value={statusForm.carrier}
                  onChange={(e) => setStatusForm(prev => ({ ...prev, carrier: e.target.value }))}
                  disabled={statusSubmitting}
                />
              )}
              {statusForm.status === 'CANCELLED' && (
                <input
                  className="asd-input"
                  type="text"
                  placeholder="Cancellation reason (required)"
                  maxLength={500}
                  value={statusForm.cancellation_reason || ''}
                  onChange={(e) => setStatusForm(prev => ({ ...prev, cancellation_reason: e.target.value }))}
                  disabled={statusSubmitting}
                />
              )}
              {statusForm.status === 'SHIPPED' && shipment.status !== 'SHIPPED' && !statusForm.shipped_date_unknown && (
                <input
                  className="asd-input"
                  type="date"
                  title="Shipped date (defaults to today)"
                  aria-label="Shipped date (defaults to today)"
                  value={statusForm.shipped_date || ''}
                  onChange={(e) => setStatusForm(prev => ({ ...prev, shipped_date: e.target.value }))}
                  disabled={statusSubmitting}
                />
              )}
              {statusForm.status === 'SHIPPED' && shipment.status !== 'SHIPPED' && (
                <label className="asd-checkbox-label" title="Leaves the shipped date blank (shown as Not recorded) instead of recording today">
                  <input
                    type="checkbox"
                    aria-label="Departure date unknown"
                    checked={!!statusForm.shipped_date_unknown}
                    onChange={(e) => setStatusForm(prev => ({ ...prev, shipped_date_unknown: e.target.checked, shipped_date: '' }))}
                    disabled={statusSubmitting}
                  />
                  {' '}Departure date unknown
                </label>
              )}
              {statusForm.status === 'DELIVERED' && shipment.status !== 'DELIVERED' && (
                <input
                  className="asd-input"
                  type="date"
                  title="Delivered date (defaults to today)"
                  aria-label="Delivered date (defaults to today)"
                  value={statusForm.delivered_date}
                  onChange={(e) => setStatusForm(prev => ({ ...prev, delivered_date: e.target.value }))}
                  disabled={statusSubmitting}
                />
              )}
              <button type="submit" className="btn-primary" disabled={statusSubmitting}>
                {statusSubmitting ? 'Saving…' : 'Save Status'}
              </button>
            </div>
          </form>
          )}
        </div>

        {/* Manifest items */}
        <div className="asd-card">
          <h3 className="asd-section-title">
            Manifest Items ({shipment.items?.length || 0})
          </h3>

          {shipment.items?.length > 0 ? (
            <div className="asd-table-wrap">
              <table className="asd-table" ref={(table) => labelCells(table)}>
                <thead>
                  <tr>
                    <th>Item ID</th>
                    <th>Artwork</th>
                    <th>SKU</th>
                    <th>Size</th>
                    <th>Qty</th>
                    <th>Notes</th>
                    {isDraft && <th>Action</th>}
                  </tr>
                </thead>
                <tbody>
                  {shipment.items.map(item => (
                    <tr key={item.id}>
                      <td>#{item.id}</td>
                      <td>{item.artwork_title}</td>
                      <td className="asd-td-sku">{item.artwork_sku || '—'}</td>
                      <td className="asd-td-center">
                        {item.size_label
                          ? item.size_label
                          : item.artwork_has_sizes
                            ? <span className="asd-size-unspecified" title="Recorded before sizes were required">Not specified</span>
                            : <span className="asd-size-na">Not applicable</span>}
                      </td>
                      <td className="asd-td-center">{item.quantity}</td>
                      <td>{item.notes || '—'}</td>
                      {isDraft && (
                        <td>
                          <button
                            className="asd-btn-remove"
                            onClick={() => handleRemoveItem(item.id)}
                            disabled={removingId === item.id}
                          >
                            {removingId === item.id ? '…' : 'Remove'}
                          </button>
                        </td>
                      )}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : (
            <p className="asd-empty">No manifest items recorded.</p>
          )}

          {shipment.status === 'READY_TO_SHIP' && (
            <p className="asd-empty" data-testid="ready-to-ship-note">{READY_TO_SHIP_MANIFEST_NOTE}</p>
          )}

          {/* Add item form — only for DRAFT / READY_TO_SHIP */}
          {canAddItems && (
            <div className="asd-add-item">
              <h4 className="asd-add-title">Add Artwork to Shipment</h4>
              {itemError && <div className="asd-error">{itemError}</div>}
              <form className="asd-add-form" onSubmit={handleAddItem}>
                <div className="asd-add-row">
                  <div className="asd-add-field asd-add-field--wide">
                    <label className="asd-label">
                      Artwork <span className="asd-required">*</span>
                    </label>
                    <ArtworkSearchSelect
                      options={artworkOptions}
                      selected={selectedArtwork}
                      onSelect={handleArtworkSelect}
                      loading={optionsLoading}
                      error={optionsError}
                      onRetry={loadArtworkOptions}
                      disabled={itemSubmitting}
                    />
                    <label className="asd-picker-toggle">
                      <input
                        type="checkbox"
                        checked={includeArchivedSold}
                        onChange={(e) => setIncludeArchivedSold(e.target.checked)}
                        disabled={itemSubmitting}
                      />
                      Include archived and sold artworks
                    </label>
                  </div>
                  <div className="asd-add-field">
                    <label className="asd-label">
                      Size {artworkHasSizes && <span className="asd-required">*</span>}
                    </label>
                    {!selectedArtwork ? (
                      <select className="asd-select" disabled>
                        <option>Select an artwork first</option>
                      </select>
                    ) : artworkHasSizes ? (
                      <select
                        className="asd-select"
                        name="artwork_size_id"
                        value={itemForm.artwork_size_id}
                        onChange={handleItemFormChange}
                        disabled={itemSubmitting}
                      >
                        <option value="">Select size…</option>
                        {selectedSizes.map(s => (
                          <option key={s.id} value={s.id}>{s.size_label}</option>
                        ))}
                      </select>
                    ) : (
                      <span className="asd-size-hint">
                        This artwork has no size variants — size selection is not required.
                      </span>
                    )}
                  </div>
                  <div className="asd-add-field asd-add-field--small">
                    <label className="asd-label">Qty</label>
                    <input
                      className="asd-input"
                      name="quantity"
                      type="number"
                      min="1"
                      max="100"
                      value={itemForm.quantity}
                      onChange={handleItemFormChange}
                      disabled={itemSubmitting}
                    />
                  </div>
                  <div className="asd-add-field">
                    <label className="asd-label">Notes</label>
                    <input
                      className="asd-input"
                      name="notes"
                      type="text"
                      placeholder="Optional"
                      value={itemForm.notes}
                      onChange={handleItemFormChange}
                      disabled={itemSubmitting}
                    />
                  </div>
                </div>
                <button
                  type="submit"
                  className="btn-primary asd-add-btn"
                  disabled={itemSubmitting}
                >
                  {itemSubmitting ? 'Adding…' : 'Add to Shipment'}
                </button>
              </form>
            </div>
          )}
        </div>

        {/* Physical Inventory */}
        <div className="asd-card">
          <h3 className="asd-section-title">
            Physical Inventory ({physicalItems.length})
          </h3>
          {physicalItems.length === 0 ? (
            <p className="asd-empty">No physical inventory rows for this shipment.</p>
          ) : (
            <div className="asd-table-wrap">
              <table className="asd-table asd-pi-table" ref={(table) => labelCells(table)}>
                <thead>
                  <tr>
                    <th>PI ID</th>
                    <th>Artwork</th>
                    <th>Status</th>
                    <th title="When the receipt was recorded in the system. The arrival date is the shipment's Delivered date.">Receipt recorded</th>
                    <th>Inspected</th>
                    <th>Condition Notes</th>
                    <th>Actions</th>
                  </tr>
                </thead>
                <tbody>
                  {physicalItems.map(pi => {
                    const transitions = getPiTransitions(pi);
                    const actionState = piActions[pi.id] || {};
                    return (
                      <tr key={pi.id}>
                        <td>#{pi.id}</td>
                        <td>
                          {pi.artwork_title}{' '}
                          <span className="asd-artwork-id">({pi.artwork_id})</span>
                        </td>
                        <td>
                          <span className={`pi-status-badge ${PI_STATUS_COLORS[pi.status] || ''}`}>
                            {PI_STATUS_LABELS[pi.status] || pi.status}
                          </span>
                        </td>
                        <td className="asd-td-date">{fmtDate(pi.received_date)}</td>
                        <td className="asd-td-date">{fmtDate(pi.inspected_date)}</td>
                        <td className="asd-td-notes">
                          {pi.condition_notes || '—'}
                          {(pi.status === 'DAMAGED' || pi.needs_recovery_inspection) && (
                            <div className="asd-pi-hint" data-testid="recovery-hint">
                              Damaged: needs a new documented inspection before it can be made available.
                            </div>
                          )}
                        </td>
                        <td className="asd-pi-action-cell">
                          {actionState.error && (
                            <div className="asd-pi-row-error">{actionState.error}</div>
                          )}
                          {transitions.length === 0 ? (
                            <span className="asd-pi-no-actions">—</span>
                          ) : (
                            <div className="asd-pi-actions">
                              {transitions.map(t =>
                                t.requiresNotes ? (
                                  actionState.notesFor === t.status ? (
                                    <div key={t.status} className="asd-pi-notes-inline">
                                      <input
                                        className="asd-input asd-pi-notes-input"
                                        type="text"
                                        placeholder={t.notesPlaceholder || 'Condition notes (required)'}
                                        value={actionState.conditionNotes || ''}
                                        onChange={e => setPiActions(prev => ({
                                          ...prev,
                                          [pi.id]: { ...prev[pi.id], conditionNotes: e.target.value },
                                        }))}
                                        disabled={actionState.submitting}
                                      />
                                      <div className="asd-pi-notes-btns">
                                        <button
                                          className={`asd-btn-pi-action ${t.btnClass}`}
                                          onClick={() => handlePiAction(pi.id, t.status, actionState.conditionNotes)}
                                          disabled={actionState.submitting || !actionState.conditionNotes?.trim()}
                                        >
                                          {actionState.submitting ? '…' : 'Confirm'}
                                        </button>
                                        <button
                                          className="asd-btn-pi-action asd-btn-pi-cancel"
                                          onClick={() => setPiActions(prev => ({
                                            ...prev,
                                            [pi.id]: { ...prev[pi.id], notesFor: null, conditionNotes: '' },
                                          }))}
                                          disabled={actionState.submitting}
                                        >
                                          Cancel
                                        </button>
                                      </div>
                                    </div>
                                  ) : (
                                    <button
                                      key={t.status}
                                      className={`asd-btn-pi-action ${t.btnClass}`}
                                      onClick={() => setPiActions(prev => ({
                                        ...prev,
                                        [pi.id]: { ...prev[pi.id], notesFor: t.status },
                                      }))}
                                      disabled={actionState.submitting}
                                    >
                                      {t.label}
                                    </button>
                                  )
                                ) : (
                                  <button
                                    key={t.status}
                                    className={`asd-btn-pi-action ${t.btnClass}`}
                                    onClick={() => handlePiAction(pi.id, t.status)}
                                    disabled={actionState.submitting}
                                  >
                                    {actionState.submitting ? '…' : t.label}
                                  </button>
                                )
                              )}
                            </div>
                          )}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </div>

        {/* ARCH-INV-11: supplier invoices, expenses and landed cost (reads the shipment, never changes it) */}
        <ShipmentInvoicing
          shipmentId={id}
          shipmentStatus={shipment.status}
          manifestKey={(shipment.items || []).map(i => i.id).join(',')}
        />
      </div>
    </div>
  );
};

export default AdminShipmentDetail;
