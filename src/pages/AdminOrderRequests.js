import React, { useState, useEffect, useCallback } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import { useAuth } from '../context/AuthContext';
import { orderRequestsAPI, salesAPI } from '../services/api';
import { isTerminalOrderStatus, getEditableOrderStatusOptions, terminalOrderMessage } from '../utils/orderStatus';
import { getNoCandidatesMessage, isMadeToOrderItem, MADE_TO_ORDER_NOTE } from '../utils/reservationMessages';
import { formatPrice } from '../utils/priceUtils';
import { getRequestTimeAvailability, getCatalogStatusLabel } from '../utils/orderAvailability';

import { formatCalendarDate, formatRecordedDate } from '../utils/shipmentStatus';
import '../styles/AdminOrderRequests.css';

const POS = '/ckk-secure-admin/pos';
const SALE_STATUS = { DRAFT: 'draft', OPEN: 'held', COMPLETED: 'completed', REFUNDED: 'refunded' };

const QUOTE_BASIS_LABELS = { INR_BASE: 'India (INR)', USD_BASE: 'United States price (USD)', USD_INTL_15: 'International (USD + 15%)' };

const STATUS_OPTIONS = ['NEW', 'REVIEWING', 'QUOTE_SENT', 'CONFIRMED', 'CANCELLED', 'FULFILLED'];
const FILTER_LABELS = {
  ALL: 'All',
  NEW: 'New',
  REVIEWING: 'Reviewing',
  QUOTE_SENT: 'Quote Sent',
  CONFIRMED: 'Confirmed',
  CANCELLED: 'Cancelled',
  FULFILLED: 'Fulfilled',
};

const STATUS_COLORS = {
  NEW: 'or-status-new',
  REVIEWING: 'or-status-reviewing',
  QUOTE_SENT: 'or-status-quote',
  CONFIRMED: 'or-status-confirmed',
  CANCELLED: 'or-status-cancelled',
  FULFILLED: 'or-status-fulfilled',
};

function getItemFulfillStatus(item) {
  if (item.physical_inventory_id != null) {
    return { eligible: true, type: 'pi', label: `Reserved: PI #${item.physical_inventory_id} → will be Sold` };
  }
  if (item.snapshot_availability === 'MADE_TO_ORDER') {
    return { eligible: true, type: 'mto', label: 'Made-to-Order — no PI required' };
  }
  if (item.snapshot_availability === 'IN_STOCK') {
    return { eligible: false, label: 'IN_STOCK item — reservation required before fulfillment' };
  }
  return { eligible: false, label: `Unresolved item type (snapshot: ${item.snapshot_availability ?? 'null'}) — review required` };
}

// What was left out of a request that became a sale, with the customer's agreement. Read from the sale.
function SaleOutcome({ saleId }) {
  const [record, setRecord] = useState(null);
  useEffect(() => {
    let live = true;
    salesAPI.get(saleId).then((s) => { if (live) setRecord(s.request_record); }).catch(() => {});
    return () => { live = false; };
  }, [saleId]);
  if (!record || !record.exclusions.length) return null;
  return (
    <ul className="or-sale-exclusions" aria-label="Left out of this request">
      {record.exclusions.map((x) => <li key={x.item_id}>Not sold, with the customer’s agreement: {x.quantity} × {x.title} ({x.reason})</li>)}
    </ul>
  );
}

const AdminOrderRequests = () => {
  const { logout, isAdmin, loading: authLoading } = useAuth();
  const navigate = useNavigate();
  const [searchParams, setSearchParams] = useSearchParams();

  const [requests, setRequests] = useState([]);
  const [loading, setLoading] = useState(true);
  const [filter, setFilter] = useState('ALL');
  const [expandedId, setExpandedId] = useState(null);
  const [detailCache, setDetailCache] = useState({});
  const [detailLoading, setDetailLoading] = useState(false);
  const [statusDrafts, setStatusDrafts] = useState({});
  const [statusSaving, setStatusSaving] = useState(false);
  const [statusErrors, setStatusErrors] = useState({}); // requestId -> persistent inline rejection message
  const [actionMsg, setActionMsg] = useState('');

  // Reservation state
  const [pickerOpen, setPickerOpen] = useState(null); // { orderId, itemId } or null
  const [candidatesCache, setCandidatesCache] = useState({}); // key: `${orderId}:${itemId}` → array
  const [candidatesLoading, setCandidatesLoading] = useState(false);
  const [reserveTarget, setReserveTarget] = useState(null); // { orderId, itemId, piId } pending confirm
  const [actionBusy, setActionBusy] = useState(false);

  // Fulfill state
  const [fulfillConfirmOpen, setFulfillConfirmOpen] = useState(false);
  const [fulfillBusy, setFulfillBusy] = useState(false);

  useEffect(() => {
    if (!authLoading && !isAdmin()) navigate('/ckk-secure-admin');
  }, [authLoading, isAdmin, navigate]);

  const loadRequests = useCallback(async () => {
    setLoading(true);
    try {
      const data = await orderRequestsAPI.getAll();
      setRequests(Array.isArray(data) ? data : []);
    } catch {
      setRequests([]);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (!authLoading && isAdmin()) loadRequests();
  }, [authLoading, isAdmin, loadRequests]);

  const counts = STATUS_OPTIONS.reduce((acc, s) => {
    acc[s] = requests.filter(r => r.status === s).length;
    return acc;
  }, { ALL: requests.length });

  const filtered = filter === 'ALL' ? requests : requests.filter(r => r.status === filter);
  // A link from a sale (?open=ID) opens that request.
  const wanted = Number(searchParams.get('open')) || null;
  useEffect(() => {
    if (!wanted || loading) return;
    const found = requests.find((r) => r.id === wanted);
    if (found && expandedId !== found.id) toggleExpand(found);
    setSearchParams({}, { replace: true });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [wanted, loading, requests]);

  const flash = (msg) => { setActionMsg(msg); setTimeout(() => setActionMsg(''), 4000); };

  const toggleExpand = async (request) => {
    if (expandedId === request.id) {
      setExpandedId(null);
      setPickerOpen(null);
      setReserveTarget(null);
      setFulfillConfirmOpen(false);
      return;
    }
    setExpandedId(request.id);
    setStatusDrafts(prev => ({ ...prev, [request.id]: prev[request.id] || request.status }));
    if (!detailCache[request.id]) {
      setDetailLoading(true);
      try {
        const detail = await orderRequestsAPI.getById(request.id);
        setDetailCache(prev => ({ ...prev, [request.id]: detail }));
      } catch {
        flash('Failed to load request details');
      } finally {
        setDetailLoading(false);
      }
    }
  };

  const refreshDetail = async (requestId) => {
    try {
      const detail = await orderRequestsAPI.getById(requestId);
      setDetailCache(prev => ({ ...prev, [requestId]: detail }));
    } catch {
      flash('Failed to refresh request details');
    }
  };

  const saveStatus = async (requestId, currentStatus) => {
    const newStatus = statusDrafts[requestId];
    if (!newStatus || newStatus === currentStatus) return;
    setStatusSaving(true);
    setStatusErrors(prev => ({ ...prev, [requestId]: '' }));
    try {
      const updated = await orderRequestsAPI.updateStatus(requestId, newStatus);
      flash(`Request #${requestId} → ${FILTER_LABELS[newStatus] || newStatus}`);
      setDetailCache(prev => ({
        ...prev,
        [requestId]: prev[requestId] ? { ...prev[requestId], status: updated.status } : prev[requestId],
      }));
      // Close any open reservation picker for this order so stale picker state cannot dangle.
      setPickerOpen(prev => (prev?.orderId === requestId ? null : prev));
      setReserveTarget(prev => (prev?.orderId === requestId ? null : prev));
      // Refresh detail to pick up any auto-released reservations from CANCELLED
      if (newStatus === 'CANCELLED') {
        await refreshDetail(requestId);
        // Clear all candidate caches for this order since reservations were released
        setCandidatesCache(prev => {
          const next = { ...prev };
          Object.keys(next).forEach(k => { if (k.startsWith(`${requestId}:`)) delete next[k]; });
          return next;
        });
      }
      loadRequests();
    } catch (err) {
      const message = err.response?.data?.error || 'Status update failed';
      // Gate 3A (W8.14): a rejection must stay visible next to the control, not only as a 4-second flash.
      setStatusErrors(prev => ({ ...prev, [requestId]: message }));
      flash(`Error: ${message}`);
      // A 409 means the order is already final on the server: reload so the screen shows the real status.
      if (err.response?.status === 409) {
        refreshDetail(requestId);
        loadRequests();
      }
    } finally {
      setStatusSaving(false);
    }
  };

  const openPicker = async (orderId, itemId) => {
    const key = `${orderId}:${itemId}`;
    setPickerOpen({ orderId, itemId });
    setReserveTarget(null);
    if (!candidatesCache[key]) {
      setCandidatesLoading(true);
      try {
        const candidates = await orderRequestsAPI.getReservationCandidates(orderId, itemId);
        setCandidatesCache(prev => ({ ...prev, [key]: candidates }));
      } catch {
        flash('Failed to load reservation candidates');
        setPickerOpen(null);
      } finally {
        setCandidatesLoading(false);
      }
    }
  };

  const closePicker = () => {
    setPickerOpen(null);
    setReserveTarget(null);
  };

  const selectCandidate = (orderId, itemId, piId) => {
    setReserveTarget({ orderId, itemId, piId });
  };

  const confirmReserve = async () => {
    if (!reserveTarget) return;
    const { orderId, itemId, piId } = reserveTarget;
    setActionBusy(true);
    try {
      await orderRequestsAPI.reserve(orderId, itemId, piId);
      flash(`PI #${piId} reserved for item #${itemId}`);
      setPickerOpen(null);
      setReserveTarget(null);
      // Invalidate all candidate caches for this order — the reserved PI may have been
      // visible in sibling items' cached candidate lists.
      setCandidatesCache(prev => {
        const next = { ...prev };
        Object.keys(next).forEach(k => { if (k.startsWith(`${orderId}:`)) delete next[k]; });
        return next;
      });
      await refreshDetail(orderId);
    } catch (err) {
      flash(`Reserve failed: ${err.response?.data?.error || 'Unknown error'}`);
    } finally {
      setActionBusy(false);
    }
  };

  const handleRelease = async (orderId, itemId, piId) => {
    if (!window.confirm(`Release reservation of PI #${piId} from item #${itemId}? The unit will return to Available.`)) return;
    setActionBusy(true);
    try {
      await orderRequestsAPI.release(orderId, itemId);
      flash(`PI #${piId} reservation released`);
      // Invalidate all candidate caches for this order — the newly AVAILABLE PI may
      // now be eligible to appear in sibling items' candidate lists.
      setCandidatesCache(prev => {
        const next = { ...prev };
        Object.keys(next).forEach(k => { if (k.startsWith(`${orderId}:`)) delete next[k]; });
        return next;
      });
      await refreshDetail(orderId);
    } catch (err) {
      flash(`Release failed: ${err.response?.data?.error || 'Unknown error'}`);
    } finally {
      setActionBusy(false);
    }
  };

  const handleFulfill = async (requestId) => {
    setFulfillBusy(true);
    try {
      await orderRequestsAPI.updateStatus(requestId, 'FULFILLED');
      flash(`Order #${requestId} marked as Fulfilled`);
      setFulfillConfirmOpen(false);
      await refreshDetail(requestId);
      loadRequests();
    } catch (err) {
      flash(`Fulfill failed: ${err.response?.data?.error || 'Unknown error'}`);
    } finally {
      setFulfillBusy(false);
    }
  };

  const handleLogout = () => { logout(); navigate('/ckk-secure-admin'); };

  if (loading) {
    return (
      <div className="admin-order-requests">
        <div className="admin-header">
          <h1>Order Requests</h1>
          <div className="admin-actions">
            <button onClick={() => navigate('/ckk-secure-admin/dashboard')} className="btn-secondary">← Dashboard</button>
            <button onClick={handleLogout} className="btn-logout">Logout</button>
          </div>
        </div>
        <div className="or-loading">Loading order requests…</div>
      </div>
    );
  }

  return (
    <div className="admin-order-requests">
      <div className="admin-header">
        <h1>Order Requests</h1>
        <div className="admin-actions">
          <button onClick={() => navigate('/ckk-secure-admin/review-queue')} className="btn-secondary">
            Review Queue
          </button>
          <button onClick={() => navigate('/ckk-secure-admin/dashboard')} className="btn-secondary">
            ← Dashboard
          </button>
          <button onClick={() => navigate('/')} className="btn-secondary">View Site</button>
          <button onClick={handleLogout} className="btn-logout">Logout</button>
        </div>
      </div>

      <div className="or-content">
        {actionMsg && <div className="or-flash">{actionMsg}</div>}

        <div className="or-summary">
          {[['ALL', counts.ALL], ...STATUS_OPTIONS.map(s => [s, counts[s]])].map(([key, n]) => (
            <button
              key={key}
              className={`or-count-card${filter === key ? ' or-count-active' : ''}`}
              onClick={() => setFilter(key)}
            >
              <span className="or-count-num">{n}</span>
              <span className="or-count-lbl">{FILTER_LABELS[key]}</span>
            </button>
          ))}
        </div>

        <div className="or-filter-tabs">
          {Object.entries(FILTER_LABELS).map(([key, label]) => (
            <button
              key={key}
              className={`or-tab${filter === key ? ' or-tab-active' : ''}`}
              onClick={() => setFilter(key)}
            >
              {label}
              <span className="or-tab-count">{counts[key] ?? 0}</span>
            </button>
          ))}
        </div>

        {filtered.length === 0 ? (
          <div className="or-empty">
            No order requests in <strong>{FILTER_LABELS[filter]}</strong>.
          </div>
        ) : (
          <div className="or-table-wrap">
            <table className="or-table">
              <thead>
                <tr>
                  <th>ID</th>
                  <th>Customer</th>
                  <th>Email</th>
                  <th>Status</th>
                  <th>Items</th>
                  <th title="The subtotal shown to the customer when the request was submitted, before sales tax and delivery">Price shown to customer</th>
                  <th>Submitted</th>
                  <th>Actions</th>
                </tr>
              </thead>
              <tbody>
                {filtered.map(request => {
                  const detail = detailCache[request.id];
                  const isExpanded = expandedId === request.id;
                  return (
                    <React.Fragment key={request.id}>
                      <tr className={isExpanded ? 'or-row-expanded' : ''}>
                        <td className="or-td-id">#{request.id}</td>
                        <td className="or-td-title">{request.customer_name}</td>
                        <td>{request.customer_email}</td>
                        <td>
                          <span className={`or-status-badge ${STATUS_COLORS[request.status] || ''}`}>
                            {FILTER_LABELS[request.status] || request.status}
                          </span>
                          {request.has_availability_request && (
                            <span className="or-avail-request-badge" data-testid="list-availability-request" title="Contains an availability request: a piece that was unavailable when the customer asked. Not a reservation.">
                              Availability request
                            </span>
                          )}
                          {request.sale && (
                            <Link className="or-sale-link" to={`${POS}/sales/${request.sale.id}`}>Sale #{request.sale.id} ({SALE_STATUS[request.sale.status]})</Link>
                          )}
                          {request.quote_total == null && request.quote_country_code && (
                            <span className="or-quote-total" data-testid="list-no-quote" title="Open the request to see what was quoted">
                              {request.quote_country_code === 'IN' ? 'India inquiry: no price quoted'
                                : request.quote_country_code === 'ZZ' ? 'Location not confirmed: no price quoted' : 'No total quoted'}
                            </span>
                          )}
                        </td>
                        <td className="or-td-center">{request.item_count}</td>
                        <td className="or-td-quote" data-testid="list-price-shown">
                          {request.quote_total != null
                            ? formatPrice(Number(request.quote_total), request.quote_currency)
                            : <span className="or-quote-none">Not recorded</span>}
                        </td>
                        <td className="or-td-date">
                          {request.created_at ? new Date(request.created_at).toLocaleString() : '—'}
                        </td>
                        <td className="or-td-actions">
                          <button className="or-btn or-btn-view" onClick={() => toggleExpand(request)}>
                            {isExpanded ? 'Hide' : 'View'}
                          </button>
                        </td>
                      </tr>

                      {isExpanded && (
                        <tr className="or-detail-row">
                          <td colSpan={8}>
                            <div className="or-detail-panel">
                              {detailLoading && !detail ? (
                                <div className="or-detail-loading">Loading details…</div>
                              ) : detail ? (
                                <>
                                  <div className="or-detail-grid">
                                    <div>
                                      <h4>Customer</h4>
                                      <p><strong>Name:</strong> {detail.customer_name}</p>
                                      <p><strong>Email:</strong> {detail.customer_email}</p>
                                      <p><strong>Phone:</strong> {detail.customer_phone || '—'}</p>
                                      {detail.customer_message && (
                                        <p><strong>Message:</strong> {detail.customer_message}</p>
                                      )}
                                    </div>
                                    <div>
                                      <h4>Status</h4>
                                      {isTerminalOrderStatus(detail.status) ? (
                                        <div className="or-status-final" data-testid="order-status-final">
                                          <span className={`or-status-badge ${STATUS_COLORS[detail.status] || ''}`}>
                                            {FILTER_LABELS[detail.status] || detail.status}
                                          </span>
                                          <p className="or-status-final-note">{terminalOrderMessage(detail.status)}</p>
                                        </div>
                                      ) : detail.sale ? (
                                        <div className="or-status-final">
                                          <span className={`or-status-badge ${STATUS_COLORS[detail.status] || ''}`}>
                                            {FILTER_LABELS[detail.status] || detail.status}
                                          </span>
                                          <p className="or-status-final-note">This request is on sale #{detail.sale.id}. It changes through the sale.</p>
                                        </div>
                                      ) : (
                                      <div className="or-status-edit">
                                        <select
                                          value={statusDrafts[request.id] ?? detail.status}
                                          onChange={e => {
                                            setStatusErrors(prev => ({ ...prev, [request.id]: '' }));
                                            setStatusDrafts(prev => ({ ...prev, [request.id]: e.target.value }));
                                          }}
                                        >
                                          {getEditableOrderStatusOptions(detail.status).map(s => (
                                            <option key={s} value={s}>{FILTER_LABELS[s]}</option>
                                          ))}
                                        </select>
                                        <button
                                          className="btn-primary"
                                          disabled={statusSaving || (statusDrafts[request.id] ?? detail.status) === detail.status}
                                          onClick={() => saveStatus(request.id, detail.status)}
                                        >
                                          {statusSaving ? 'Saving…' : 'Save Status'}
                                        </button>
                                      </div>
                                      )}
                                      {statusErrors[request.id] && (
                                        <div className="or-status-error" role="alert">{statusErrors[request.id]}</div>
                                      )}
                                    </div>
                                  </div>

                                  <h4 className="or-items-heading">Requested Items</h4>
                                  <div className="or-items-table-wrap">
                                    <table className="or-items-table">
                                      <thead>
                                        <tr>
                                          <th>Image</th>
                                          <th>SKU</th>
                                          <th>Title</th>
                                          <th>Category</th>
                                          <th>Size</th>
                                          <th>Qty</th>
                                          <th>Price (INR)</th>
                                          <th>Price (USD)</th>
                                          <th>Availability when requested</th>
                                          <th>Quoted to customer (before tax and delivery)</th>
                                        </tr>
                                      </thead>
                                      <tbody>
                                        {(detail.items || []).map(item => (
                                          <tr key={item.id}>
                                            <td className="or-td-thumb">
                                              {item.snapshot_image ? (
                                                <img src={item.snapshot_image} alt={item.snapshot_title} className="or-thumb" />
                                              ) : (
                                                <span className="or-thumb-placeholder">No image</span>
                                              )}
                                            </td>
                                            <td className="or-td-sku">{item.snapshot_sku || '—'}</td>
                                            <td>{item.snapshot_title}</td>
                                            <td>{item.snapshot_category || '—'}</td>
                                            <td>{item.snapshot_size_label || '—'}</td>
                                            <td className="or-td-center">{item.quantity}</td>
                                            <td className="or-td-right">
                                              {item.snapshot_price_inr != null ? `₹${Number(item.snapshot_price_inr).toLocaleString('en-IN')}` : '—'}
                                            </td>
                                            <td className="or-td-right">
                                              {item.snapshot_price_usd != null ? `$${Number(item.snapshot_price_usd).toLocaleString()}` : '—'}
                                            </td>
                                            <td>
                                              {/* Request-time availability of THIS size (server-classified from eligible physical inventory),
                                                  kept apart from the artwork's catalog status, which says nothing about the chosen size. */}
                                              {(() => {
                                                const av = getRequestTimeAvailability(item);
                                                return (
                                                  <>
                                                    <span className={`or-avail-badge or-avail-${av.tone}`} data-testid="line-availability" data-availability={av.key}>
                                                      {av.label}
                                                    </span>
                                                    {/* What was found then, not what is in stock today. */}
                                                    {av.key !== 'NOT_RECORDED' && detail.created_at && (
                                                      <div className="or-avail-catalog" data-testid="line-availability-date">
                                                        As of {new Date(detail.created_at).toLocaleDateString('en-US', { dateStyle: 'medium' })}
                                                      </div>
                                                    )}
                                                  </>
                                                );
                                              })()}
                                              {item.inquiry_type === 'AVAILABILITY' && (
                                                <span className="or-avail-request-badge" data-testid="line-availability-request">
                                                  Availability request: not a reservation
                                                </span>
                                              )}
                                              {getCatalogStatusLabel(item) && (
                                                <div className="or-avail-catalog" data-testid="line-catalog-status" title="How the artwork was listed when the request was made. It is not stock for the chosen size.">
                                                  {getCatalogStatusLabel(item)}
                                                </div>
                                              )}
                                            </td>
                                            <td className="or-td-quote" data-testid="line-quote">
                                              {item.quoted_unit_price != null ? (
                                                <>
                                                  {formatPrice(Number(item.quoted_unit_price), item.quoted_currency)}
                                                  {Number(item.quantity) > 1 ? ` × ${item.quantity} = ${formatPrice(Number(item.quoted_line_total), item.quoted_currency)}` : ''}
                                                  {[item.quote_country_code, QUOTE_BASIS_LABELS[item.quote_basis] || item.quote_basis].filter(Boolean).length > 0 && (
                                                    <div className="or-quote-meta">{[item.quote_country_code, QUOTE_BASIS_LABELS[item.quote_basis] || item.quote_basis].filter(Boolean).join(' · ')}</div>
                                                  )}
                                                </>
                                              ) : (
                                                <span className="or-quote-none">
                                                  {item.quote_country_code === 'IN' ? 'India inquiry: no price was quoted to the customer.'
                                                    : item.quote_country_code === 'ZZ' ? 'Visitor location not confirmed: no price was quoted to the customer.'
                                                    : item.quote_country_code ? 'No price was quoted to the customer.' : 'No quote recorded'}
                                                </span>
                                              )}
                                            </td>
                                          </tr>
                                        ))}
                                      </tbody>
                                    </table>
                                  </div>

                                  {/* Inventory Reservation Section */}
                                  <h4 className="or-items-heading or-inv-heading">Inventory Reservation</h4>
                                  <div className="or-inv-section">
                                    {(detail.items || []).map(item => {
                                      const isReserved = item.physical_inventory_id != null;
                                      const isConfirmed = detail.status === 'CONFIRMED';
                                      // The piece's real status: one an earlier sale sold stays linked to its item but is Sold, not Reserved.
                                      const isFulfilled = detail.status === 'FULFILLED' || item.physical_inventory_status === 'SOLD';
                                      const isTerminal = isFulfilled || detail.status === 'CANCELLED';
                                      const pickerKey = `${detail.id}:${item.id}`;
                                      const isPickerOpenForThis =
                                        pickerOpen && pickerOpen.orderId === detail.id && pickerOpen.itemId === item.id;
                                      const candidates = candidatesCache[pickerKey] || [];

                                      return (
                                        <div key={item.id} className="or-inv-item-row">
                                          <div className="or-inv-item-info">
                                            <span className="or-inv-item-label">
                                              Item #{item.id} — {item.snapshot_title}
                                              {item.snapshot_size_label ? ` (${item.snapshot_size_label})` : ''}
                                            </span>
                                            {isReserved && isFulfilled ? (
                                              <span className="or-inv-sold-badge">
                                                Sold: PI #{item.physical_inventory_id}
                                              </span>
                                            ) : isReserved ? (
                                              <span className="or-inv-reserved-badge">
                                                Reserved: PI #{item.physical_inventory_id}
                                              </span>
                                            ) : (
                                              <span className="or-inv-unreserved-badge">Not reserved</span>
                                            )}
                                          </div>

                                          <div className="or-inv-actions">
                                            {isReserved && !isFulfilled && !detail.sale && (
                                              <button
                                                className="or-btn or-btn-release"
                                                disabled={actionBusy}
                                                onClick={() => handleRelease(detail.id, item.id, item.physical_inventory_id)}
                                              >
                                                Release Reservation
                                              </button>
                                            )}
                                            {!isReserved && isConfirmed && !detail.sale && !isPickerOpenForThis && (
                                              <button
                                                className="or-btn or-btn-reserve"
                                                disabled={actionBusy}
                                                onClick={() => openPicker(detail.id, item.id)}
                                              >
                                                {isMadeToOrderItem(item) ? 'Reserve a unit (optional)' : 'Reserve Inventory'}
                                              </button>
                                            )}
                                            {!isReserved && isMadeToOrderItem(item) && !isTerminal && !detail.sale && (
                                              <span className="or-inv-status-note">{MADE_TO_ORDER_NOTE}</span>
                                            )}
                                            {!isReserved && !isConfirmed && !isTerminal && (
                                              <span className="or-inv-status-note">
                                                Reservation requires CONFIRMED status
                                              </span>
                                            )}
                                          </div>

                                          {isPickerOpenForThis && (
                                            <div className="or-inv-picker">
                                              <div className="or-inv-picker-header">
                                                <strong>Select a physical inventory unit to reserve</strong>
                                                <button className="or-inv-picker-close" onClick={closePicker}>✕</button>
                                              </div>
                                              {candidatesLoading ? (
                                                <div className="or-inv-picker-loading">Loading candidates…</div>
                                              ) : candidates.length === 0 ? (
                                                <div className="or-inv-empty-state">
                                                  {getNoCandidatesMessage(item)}
                                                </div>
                                              ) : (
                                                <ul className="or-inv-candidate-list">
                                                  {candidates.map(pi => {
                                                    const isSelected =
                                                      reserveTarget &&
                                                      reserveTarget.orderId === detail.id &&
                                                      reserveTarget.itemId === item.id &&
                                                      reserveTarget.piId === pi.id;
                                                    return (
                                                      <li
                                                        key={pi.id}
                                                        className={`or-inv-candidate${isSelected ? ' or-inv-candidate-selected' : ''}`}
                                                        onClick={() => selectCandidate(detail.id, item.id, pi.id)}
                                                      >
                                                        <span className="or-inv-candidate-id">PI #{pi.id}</span>
                                                        {pi.size_label && (
                                                          <span className="or-inv-candidate-size">{pi.size_label}</span>
                                                        )}
                                                        {pi.source && (
                                                          <span className="or-inv-candidate-source">Source: {pi.source}</span>
                                                        )}
                                                        {pi.condition_notes && (
                                                          <span className="or-inv-candidate-notes">{pi.condition_notes}</span>
                                                        )}
                                                        {formatCalendarDate(pi.shipment_delivered_date) && (
                                                          <span className="or-inv-candidate-date">
                                                            Arrived: {formatCalendarDate(pi.shipment_delivered_date)}
                                                          </span>
                                                        )}
                                                        {pi.received_date && (
                                                          <span className="or-inv-candidate-date">
                                                            Receipt recorded: {formatRecordedDate(pi.received_date)}
                                                          </span>
                                                        )}
                                                      </li>
                                                    );
                                                  })}
                                                </ul>
                                              )}
                                              {reserveTarget &&
                                                reserveTarget.orderId === detail.id &&
                                                reserveTarget.itemId === item.id && (
                                                  <div className="or-inv-picker-confirm">
                                                    <span>Reserve PI #{reserveTarget.piId} for this item?</span>
                                                    <button
                                                      className="btn-primary"
                                                      disabled={actionBusy}
                                                      onClick={confirmReserve}
                                                    >
                                                      {actionBusy ? 'Reserving…' : 'Confirm Reserve'}
                                                    </button>
                                                    <button
                                                      className="btn-secondary"
                                                      disabled={actionBusy}
                                                      onClick={() => setReserveTarget(null)}
                                                    >
                                                      Cancel
                                                    </button>
                                                  </div>
                                                )}
                                            </div>
                                          )}
                                        </div>
                                      );
                                    })}
                                  </div>

                                  {/* ARCH-POS-01 (POS-8): once sales can be recorded, a request is fulfilled through its sale. */}
                                  {(detail.sale || (detail.sales_required && detail.status === 'CONFIRMED')) && (
                                    <div className="or-fulfill-section">
                                      <h4 className="or-items-heading or-inv-heading">Sale and payment</h4>
                                      {detail.sale ? (
                                        <>
                                          <p>
                                            <Link className="or-btn-fulfill or-sale-action" to={`${POS}/sales/${detail.sale.id}`}>Open sale #{detail.sale.id}</Link>
                                            {' '}{detail.status === 'FULFILLED' ? 'The request was fulfilled by this sale.'
                                              : detail.sale.status === 'COMPLETED' ? 'The sale is completed, but a piece is kept reserved for the customer, so the request is not fulfilled and is still open. Sell the kept piece to the customer, or the owner closes the request on the sale page.'
                                                : 'Take payments there. Completing it marks this request fulfilled, unless a piece is kept reserved for the customer.'}
                                          </p>
                                          {detail.status === 'CONFIRMED' && detail.sale.status === 'COMPLETED' && (
                                            <p><Link className="or-btn-fulfill or-sale-action" to={`${POS}/requests/${detail.id}`}>Sell the kept piece</Link></p>
                                          )}
                                          <SaleOutcome saleId={detail.sale.id} />
                                        </>
                                      ) : (
                                        <p>
                                          <Link className="or-btn-fulfill or-sale-action" to={`${POS}/requests/${detail.id}`}>Record the sale</Link>
                                          {' '}Take the deposit or payment. Completing the sale marks this request fulfilled.
                                        </p>
                                      )}
                                    </div>
                                  )}

                                  {/* Fulfill Order Section — CONFIRMED orders only, before sales are set up */}
                                  {detail.status === 'CONFIRMED' && !detail.sale && !detail.sales_required && (() => {
                                    const items = detail.items || [];
                                    const fulfillStatuses = items.map(getItemFulfillStatus);
                                    const allEligible = fulfillStatuses.every(s => s.eligible);
                                    const blockedItems = fulfillStatuses.filter(s => !s.eligible);
                                    return (
                                      <div className="or-fulfill-section">
                                        <h4 className="or-items-heading or-inv-heading">Fulfill Order</h4>
                                        <ul className="or-fulfill-eligibility-list">
                                          {items.map((item, i) => {
                                            const fs = fulfillStatuses[i];
                                            return (
                                              <li
                                                key={item.id}
                                                className={`or-fulfill-item-row${fs.eligible ? ' or-fulfill-eligible' : ' or-fulfill-item-blocked'}`}
                                              >
                                                <strong>Item #{item.id}</strong> — {item.snapshot_title}
                                                {item.snapshot_size_label ? ` (${item.snapshot_size_label})` : ''}
                                                <span className={fs.eligible ? ' or-fulfill-eligible' : ' or-fulfill-blocked'}>
                                                  {' '}{fs.label}
                                                </span>
                                              </li>
                                            );
                                          })}
                                        </ul>
                                        {!allEligible && (
                                          <p className="or-fulfill-blocked-note">
                                            {blockedItems.length} item{blockedItems.length > 1 ? 's' : ''} must be resolved before fulfillment.
                                          </p>
                                        )}
                                        {allEligible && !fulfillConfirmOpen && (
                                          <button
                                            className="or-btn-fulfill"
                                            disabled={fulfillBusy}
                                            onClick={() => setFulfillConfirmOpen(true)}
                                          >
                                            Fulfill Order
                                          </button>
                                        )}
                                        {allEligible && fulfillConfirmOpen && (
                                          <div className="or-fulfill-confirm">
                                            <span>Mark order #{detail.id} as Fulfilled? PI units will be permanently marked Sold.</span>
                                            <button
                                              className="btn-primary"
                                              disabled={fulfillBusy}
                                              onClick={() => handleFulfill(detail.id)}
                                            >
                                              {fulfillBusy ? 'Fulfilling…' : 'Confirm Fulfillment'}
                                            </button>
                                            <button
                                              className="btn-secondary"
                                              disabled={fulfillBusy}
                                              onClick={() => setFulfillConfirmOpen(false)}
                                            >
                                              Cancel
                                            </button>
                                          </div>
                                        )}
                                      </div>
                                    );
                                  })()}
                                </>
                              ) : (
                                <div className="or-detail-loading">Failed to load details.</div>
                              )}
                            </div>
                          </td>
                        </tr>
                      )}
                    </React.Fragment>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  );
};

export default AdminOrderRequests;
