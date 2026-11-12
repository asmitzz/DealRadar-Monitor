'use client';

import { useMemo, useState } from 'react';
import type { StockPin } from '@/lib/manual-supercoin-notify';

function money(value: number) {
  return new Intl.NumberFormat('en-IN', { style: 'currency', currency: 'INR', maximumFractionDigits: 0 }).format(value);
}

export function ManualSupercoinStockTable({ pins }: { pins: StockPin[] }) {
  const [query, setQuery] = useState('');
  const rows = useMemo(() => {
    const needle = query.trim().toLowerCase();
    if (!needle) return pins;
    return pins.filter(pin =>
      `${pin.pincode} ${pin.place} ${pin.seller ?? ''} ${pin.delivery ?? ''} ${pin.price ?? ''}`
        .toLowerCase()
        .includes(needle));
  }, [pins, query]);

  return (
    <section className="msc-stock-results">
      <div className="msc-stock-search-sticky">
        <label className="msc-stock-search">
          <span aria-hidden="true">🔍</span>
          <input
            value={query}
            onChange={event => setQuery(event.target.value)}
            placeholder="Search pincode, city, seller…"
            aria-label="Filter locations"
            autoFocus
          />
        </label>
        <p className="msc-stock-filter-count">
          {query.trim()
            ? `${rows.length} of ${pins.length} match “${query.trim()}”`
            : `${pins.length} location${pins.length === 1 ? '' : 's'}`}
        </p>
      </div>

      <div className="msc-stock-table-wrap">
        <table className="msc-stock-desktop">
          <thead>
            <tr>
              <th>Pincode</th>
              <th>City</th>
              <th>Seller</th>
              <th>Price</th>
              <th>Delivery</th>
            </tr>
          </thead>
          <tbody>
            {rows.map(pin => (
              <tr key={`${pin.pincode}-${pin.place}-${pin.seller ?? ''}`}>
                <td className="msc-stock-pin">{pin.pincode}</td>
                <td>{pin.place || '—'}</td>
                <td>{pin.seller || '—'}</td>
                <td className="msc-stock-price">{pin.price != null ? money(pin.price) : '—'}</td>
                <td>{pin.delivery || '—'}</td>
              </tr>
            ))}
            {rows.length === 0 ? (
              <tr>
                <td colSpan={5}>No locations match that filter.</td>
              </tr>
            ) : null}
          </tbody>
        </table>

        <div className="msc-stock-cards">
          {rows.map(pin => (
            <article key={`card-${pin.pincode}-${pin.place}-${pin.seller ?? ''}`} className="msc-stock-card">
              <div className="msc-stock-card-top">
                <strong>{pin.pincode}</strong>
                <span>{pin.price != null ? money(pin.price) : '—'}</span>
              </div>
              <b>{pin.place || 'Unknown city'}</b>
              <div className="msc-stock-card-sub">
                {pin.seller ? <span>{pin.seller}</span> : null}
                {pin.delivery ? <span>{pin.delivery}</span> : null}
              </div>
            </article>
          ))}
          {rows.length === 0 ? (
            <div className="msc-stock-empty-filter">
              <b>No locations match</b>
              <p>Try another pincode or city name.</p>
            </div>
          ) : null}
        </div>
      </div>
    </section>
  );
}
