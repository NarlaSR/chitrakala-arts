// ARCH-POS-01 (POS-8): confirmed website requests: those waiting to be recorded as a sale, and those on an open sale.
import React, { useCallback, useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { salesAPI } from '../../services/api';
import { formatPrice } from '../../utils/priceUtils';
import { POS, PosShell, Notice, failure, statusName, useRequireSeller, countryName } from './posShared';
import { businessDate } from '../../utils/businessTime';

export default function PosRequestsPage() {
  const { ready } = useRequireSeller();
  const [requests, setRequests] = useState(null);
  const [error, setError] = useState(null);

  const load = useCallback(() => {
    setError(null);
    salesAPI.requests().then((d) => setRequests(d.requests)).catch((e) => setError(failure(e).message));
  }, []);
  useEffect(() => { if (ready) load(); }, [ready, load]);

  if (!ready) return null;
  return (
    <PosShell title="Website requests">
      <p className="pos-muted">Confirmed requests from the website. Record one as a sale to take the deposit or payment.</p>
      <Notice>{error}</Notice>
      {error && <button type="button" className="pos-button" onClick={load}>Try again</button>}
      {!requests && !error && <p className="pos-muted">Loading…</p>}
      {requests && !requests.length && <p className="pos-muted">No confirmed request is waiting.</p>}
      <ul className="pos-sales">
        {requests && requests.map((r) => (
          <li key={r.id}>
            <Link to={r.sale_id && !r.part_sold ? `${POS}/sales/${r.sale_id}` : `${POS}/requests/${r.id}`} className="pos-card">
              <div className="pos-line-head">
                <span>
                  #{r.id} · {r.customer_name}
                  <small>{r.items}</small>
                  <small>{r.pieces} {r.pieces === 1 ? 'piece' : 'pieces'} · asked {businessDate(r.created_at)}</small>
                  {r.outside_us && <small>From a connection {countryName(r.access_country) ? `in ${countryName(r.access_country)}` : 'outside the United States'}: record only a sale made in the United States</small>}
                  {r.location_unknown && <small>Location not confirmed: record only a sale made in the United States</small>}
                </span>
                {r.quote_total != null && <strong>{formatPrice(Number(r.quote_total), r.quote_currency)}</strong>}
              </div>
              {r.part_sold
                ? <><span className={`pos-badge ${r.sale_status}`}>Sale #{r.sale_id} · {statusName[r.sale_status]}, a piece is kept reserved</span> <span className="pos-next">Sell the kept piece</span></>
                : r.sale_id
                  ? <span className={`pos-badge ${r.sale_status}`}>Sale #{r.sale_id} · {statusName[r.sale_status]}</span>
                  : <span className="pos-next">Record the sale</span>}
            </Link>
          </li>
        ))}
      </ul>
    </PosShell>
  );
}
