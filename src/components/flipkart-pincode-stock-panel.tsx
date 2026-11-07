'use client';

import { useMemo, useRef, useState, type FormEvent } from 'react';
import { Coins, Loader2, MapPin, Search, Sparkles } from 'lucide-react';
import XPostModal from '@/components/x-post-modal';

type Deliverable = {
  pincode: string;
  place: string;
  delivery: string | null;
  availability: string | null;
  seller: string | null;
  price: number | null;
};

type Report = {
  title: string | null;
  pid: string;
  seller: string | null;
  price: number | null;
  checked: number;
  deliverableCount: number;
  errorCount: number;
  deliverable: Deliverable[];
};

const money = (value: number) => new Intl.NumberFormat('en-IN', { style: 'currency', currency: 'INR', maximumFractionDigits: 0 }).format(value);

const deliveryLabel = (delivery: string | null) => delivery?.trim() || 'Available for delivery';

const deliveryTone = (delivery: string | null) => /tomorrow|today|\bin 1 day\b|\bin 2 days\b/i.test(delivery ?? '') ? 'soon' : 'later';

type Eligibility = { state: 'checking' | 'eligible' | 'ineligible' | 'unknown'; label: string; percentage?: number | null };

export default function FlipkartPincodeStockPanel() {
  const [url, setUrl] = useState('');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [report, setReport] = useState<Report | null>(null);
  const [query, setQuery] = useState('');
  const [postOpen, setPostOpen] = useState(false);
  const [eligibility, setEligibility] = useState<Eligibility | null>(null);
  const eligibilityRequest = useRef(0);

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setLoading(true);
    setError('');
    setReport(null);
    setQuery('');
    setPostOpen(false);
    const requestId = eligibilityRequest.current + 1;
    eligibilityRequest.current = requestId;
    setEligibility({ state: 'checking', label: 'Checking SuperCoins' });
    void fetch('/api/flipkart-supercoin-eligibility', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url }),
    }).then(async response => {
      const body = await response.json() as Eligibility;
      if (eligibilityRequest.current === requestId) setEligibility(body.state ? body : { state: 'unknown', label: 'SuperCoins check failed' });
    }).catch(() => {
      if (eligibilityRequest.current === requestId) setEligibility({ state: 'unknown', label: 'SuperCoins check failed' });
    });
    try {
      const response = await fetch('/api/flipkart-pincode-stock', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ url }),
      });
      const body = await response.json() as Report & { error?: string };
      if (!response.ok) throw new Error(body.error ?? 'Could not check this product');
      setReport(body);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : 'Could not check this product');
    } finally {
      setLoading(false);
    }
  };

  const rows = useMemo(() => {
    const needle = query.trim().toLowerCase();
    if (!report || !needle) return report?.deliverable ?? [];
    return report.deliverable.filter(row => `${row.pincode} ${row.place} ${row.delivery ?? ''}`.toLowerCase().includes(needle));
  }, [query, report]);

  const places = useMemo(() => {
    const counts = new Map<string, number>();
    for (const row of report?.deliverable ?? []) {
      const place = row.place || 'Unlabeled';
      counts.set(place, (counts.get(place) ?? 0) + 1);
    }
    return [...counts.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  }, [report]);

  return <section className="pin-stock">
    <form className="pin-stock-form" onSubmit={event => void submit(event)}>
      <label htmlFor="flipkart-product-url">Flipkart product URL</label>
      <div>
        <input id="flipkart-product-url" type="url" required value={url} onChange={event => setUrl(event.target.value)} placeholder="https://www.flipkart.com/..." disabled={loading}/>
        <button className="btn primary" type="submit" disabled={loading}>{loading ? <Loader2 size={15} className="spin"/> : <MapPin size={15}/>}{loading ? 'Checking…' : 'Check pincodes'}</button>
      </div>
      <p>Checks major cities across India and lists the pincodes where Flipkart can deliver this listing. A product link works without a pid.</p>
    </form>

    {loading && <div className="pin-stock-status" role="status"><Loader2 size={18} className="spin"/><div><b>Checking delivery</b><span>Asking Flipkart about each city pincode. This usually takes about 15 seconds.</span></div></div>}
    {error && <div className="pin-stock-error" role="alert">{error}</div>}

    {report && <div className="pin-stock-results">
      {eligibility && <div className={'pin-supercoin ' + eligibility.state} role="status">
        <Coins size={22}/>
        <div>
          <small>{eligibility.state === 'eligible' ? 'Above 50%' : 'SuperCoins check'}</small>
          <b>{eligibility.state === 'eligible' ? `SuperCoins eligible · ${eligibility.percentage}%` : eligibility.label}</b>
          {eligibility.state !== 'unknown' && <span>{eligibility.state === 'eligible' ? 'Cashback is more than half the selling price.' : eligibility.state === 'checking' ? 'Reading the yellow banner on the logged-in page.' : 'The yellow banner is missing, or cashback is not more than half the price.'}</span>}
        </div>
      </div>}
      <header>
        <div><small>PRODUCT</small><h2>{report.title || report.pid}</h2><p>{report.seller || 'Seller unavailable'}{report.price != null ? ` · ${money(report.price)}` : ''}</p></div>
        <div className="pin-stock-side">
          <button className="btn primary" type="button" onClick={() => setPostOpen(true)}><Sparkles size={14}/>Generate X post</button>
          <div className="pin-stock-count"><b>{report.deliverableCount}</b><span>of {report.checked} pincodes</span></div>
        </div>
      </header>
      {places.length > 0 && <div className="pin-stock-places">{places.map(([place, count]) => <span key={place}>{place}<b>{count}</b></span>)}</div>}
      {report.deliverableCount === 0 ? <div className="pin-stock-status"><MapPin size={18}/><div><b>Not deliverable</b><span>None of the checked city pincodes can receive this listing right now.</span></div></div> : <>
        <div className="pin-stock-search"><Search size={15}/><input value={query} onChange={event => setQuery(event.target.value)} placeholder="Filter by pincode, city or delivery date" aria-label="Filter pincode results"/></div>
        <div className="pin-stock-table-wrap">
          <table>
            <thead><tr><th>Pincode</th><th>Place</th><th>Delivery</th></tr></thead>
            <tbody>
              {rows.map(row => <tr key={row.pincode}><td>{row.pincode}</td><td>{row.place || '—'}</td><td>{row.delivery || 'Deliverable'}</td></tr>)}
              {rows.length === 0 && <tr><td colSpan={3}>No pincodes match that filter.</td></tr>}
            </tbody>
          </table>
        </div>
      </>}
    </div>}
    {report && <ShareCard report={report} />}
    {report && postOpen && <XPostModal report={report} productUrl={url} onClose={() => setPostOpen(false)} />}
  </section>;
}

function ShareCard({ report }: { report: Report }) {
  const rows = report.deliverable;
  return <div className="pin-share-wrap">
    <p>Post preview</p>
    <article className="pin-share">
      <header>
        <span>{rows.length ? 'Available for delivery' : 'Delivery update'}</span>
        {report.price != null && <strong>{money(report.price)}</strong>}
      </header>
      <h3>{report.title || 'Flipkart product'}</h3>
      {report.seller && <p className="pin-share-seller">Sold by {report.seller}</p>}
      {rows.length === 0 ? <p className="pin-share-empty">Not available for delivery right now.</p> : <ul>
        {rows.map(row => <li key={row.pincode}>
          <div className="pin-share-place"><b>{row.place || 'Pincode'}</b><em>{row.pincode}</em></div>
          <span className={'pin-share-when ' + deliveryTone(row.delivery)}>{deliveryLabel(row.delivery)}</span>
        </li>)}
      </ul>}
      <footer>Flipkart delivery</footer>
    </article>
  </div>;
}
