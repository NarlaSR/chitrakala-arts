import React, { useState, useRef, useEffect, useMemo } from 'react';
import '../styles/ArtworkSearchSelect.css';

const STATUS_LABELS = {
  NEEDS_REVIEW: 'Needs review',
  IN_STOCK: 'In stock',
  MADE_TO_ORDER: 'Made to order',
  OUT_OF_STOCK: 'Out of stock',
  SOLD: 'Sold',
  ARCHIVED: 'Archived',
};

export const statusLabel = (status) => STATUS_LABELS[status] || status || '';

const matches = (artwork, term) => {
  if (!term) return true;
  const t = term.toLowerCase();
  return (
    (artwork.title || '').toLowerCase().includes(t) ||
    (artwork.sku || '').toLowerCase().includes(t)
  );
};

/**
 * Searchable artwork picker. Search matches title or SKU. The internal artwork id is
 * only ever passed back to the parent via onSelect — it is never displayed or typed.
 *
 * Props:
 *   options   [{ id, title, sku, status, sizes }]
 *   selected  the selected option object, or null
 *   onSelect  (option|null) => void
 *   loading, error, onRetry, disabled
 */
const ArtworkSearchSelect = ({
  options, selected, onSelect, loading, error, onRetry, disabled,
}) => {
  const [term, setTerm] = useState('');
  const [open, setOpen] = useState(false);
  const [highlight, setHighlight] = useState(0);
  const wrapRef = useRef(null);

  const results = useMemo(
    () => (options || []).filter(a => matches(a, term.trim())),
    [options, term]
  );

  useEffect(() => { setHighlight(0); }, [term, open]);

  useEffect(() => {
    const onDocClick = (e) => {
      if (wrapRef.current && !wrapRef.current.contains(e.target)) setOpen(false);
    };
    document.addEventListener('mousedown', onDocClick);
    return () => document.removeEventListener('mousedown', onDocClick);
  }, []);

  const choose = (artwork) => {
    onSelect(artwork);
    setTerm('');
    setOpen(false);
  };

  const onKeyDown = (e) => {
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      setOpen(true);
      setHighlight(h => Math.min(h + 1, Math.max(results.length - 1, 0)));
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      setHighlight(h => Math.max(h - 1, 0));
    } else if (e.key === 'Enter') {
      if (open && results[highlight]) {
        e.preventDefault(); // never submit the surrounding form from the picker
        choose(results[highlight]);
      }
    } else if (e.key === 'Escape') {
      setOpen(false);
    }
  };

  if (error) {
    return (
      <div className="asd-picker-state asd-picker-error" role="alert">
        {error}{' '}
        {onRetry && (
          <button type="button" className="asd-picker-link" onClick={onRetry}>Retry</button>
        )}
      </div>
    );
  }

  if (selected) {
    return (
      <div className="asd-picker-selected">
        <div className="asd-picker-selected-text">
          <span className="asd-picker-title">{selected.title}</span>
          <span className="asd-picker-meta">
            {selected.sku ? `SKU ${selected.sku}` : 'No SKU yet'}
            {selected.status ? ` · ${statusLabel(selected.status)}` : ''}
          </span>
        </div>
        <button
          type="button"
          className="asd-picker-link"
          onClick={() => onSelect(null)}
          disabled={disabled}
        >
          Change
        </button>
      </div>
    );
  }

  return (
    <div className="asd-picker" ref={wrapRef}>
      <input
        className="asd-input"
        type="text"
        role="combobox"
        aria-expanded={open}
        aria-controls="asd-picker-listbox"
        aria-autocomplete="list"
        placeholder={loading ? 'Loading artworks…' : 'Search by title or SKU…'}
        value={term}
        onChange={(e) => { setTerm(e.target.value); setOpen(true); }}
        onFocus={() => setOpen(true)}
        onKeyDown={onKeyDown}
        disabled={disabled || loading}
        autoComplete="off"
      />
      {open && !loading && (
        <ul className="asd-picker-list" id="asd-picker-listbox" role="listbox">
          {results.length === 0 ? (
            <li className="asd-picker-empty">
              {term.trim() ? `No artworks match “${term.trim()}”.` : 'No artworks available.'}
            </li>
          ) : (
            results.map((a, i) => (
              <li
                key={a.id}
                role="option"
                aria-selected={i === highlight}
                className={`asd-picker-option${i === highlight ? ' asd-picker-option--active' : ''}`}
                onMouseDown={(e) => { e.preventDefault(); choose(a); }}
                onMouseEnter={() => setHighlight(i)}
              >
                <span className="asd-picker-title">{a.title}</span>
                <span className="asd-picker-meta">
                  {a.sku ? `SKU ${a.sku}` : 'No SKU yet'}
                  {a.status ? ` · ${statusLabel(a.status)}` : ''}
                  {a.sizes && a.sizes.length > 0
                    ? ` · ${a.sizes.length} size${a.sizes.length > 1 ? 's' : ''}`
                    : ''}
                </span>
              </li>
            ))
          )}
        </ul>
      )}
    </div>
  );
};

export default ArtworkSearchSelect;
