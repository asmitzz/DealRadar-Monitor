'use client';

import { useCallback, useEffect, useState } from 'react';
import { ArrowLeft, ArrowRight, ArrowUpRight, BadgeIndianRupee, RefreshCw, ShieldCheck, Sparkles } from 'lucide-react';
import { shouldSkipExtraPe } from '@/lib/affiliate-platforms';

type GoldDeal = {
  id: string; siteName: string; title: string; brand?: string | null; image?: string | null;
  price: number; mrp?: number | null; discountPct?: number | null; weightG?: number | null;
  purity?: string | null; finenessLabel?: string | null; ratePerPureGram?: number | null;
  netPrice?: number | null; netRatePerPureGram?: number | null; priceAsOf?: number | null;
  affiliateUrl?: string | null; url: string; affiliated?: boolean;
  coupon?: { code?: string | null; label?: string | null; saving?: number | null; netSaving?: number | null; fee?: number | null; price?: number | null } | null;
};

type Sort = 'price' | 'rate' | 'weight' | 'discount' | 'newest';
type Site = 'flipkart' | 'amazon_in' | 'tatacliq' | 'myntra' | 'ajio' | 'blinkit' | 'instamart' | 'zepto' | 'shopsy';
const PAGE_SIZE = 50;
const sortOptions: Array<[Sort, string]> = [
  ['price', 'Lowest total price'], ['rate', 'Lowest price / pure gram'], ['weight', 'Weight'],
  ['discount', 'Biggest discount'], ['newest', 'Newest'],
];
const siteOptions: Array<[Site, string]> = [
  ['flipkart', 'Flipkart'], ['amazon_in', 'Amazon'], ['tatacliq', 'Tata CLiQ'], ['myntra', 'Myntra'],
  ['ajio', 'AJIO'], ['blinkit', 'Blinkit'], ['instamart', 'Instamart'], ['zepto', 'Zepto'], ['shopsy', 'Shopsy'],
];

const money = (value: number | null | undefined) => value == null
  ? 'Not available'
  : new Intl.NumberFormat('en-IN', { style: 'currency', currency: 'INR', maximumFractionDigits: 0 }).format(value);

const decimal = (value: number) => new Intl.NumberFormat('en-IN', { maximumFractionDigits: 3 }).format(value);

export default function GoldDealsPanel() {
  const [sort, setSort] = useState<Sort>('rate');
  const [offset, setOffset] = useState(0);
  const [sites, setSites] = useState<Site[]>([]);
  const [items, setItems] = useState<GoldDeal[]>([]);
  const [total, setTotal] = useState(0);
  const [referenceRate, setReferenceRate] = useState<number | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [convertingId, setConvertingId] = useState<string | null>(null);
  const [affiliateErrors, setAffiliateErrors] = useState<Record<string, string>>({});
  const [convertedLinks, setConvertedLinks] = useState<Record<string, string>>({});

  const order = sort === 'discount' || sort === 'newest' ? 'desc' : 'asc';
  const load = useCallback(async (signal?: AbortSignal) => {
    setLoading(true);
    try {
      const params = new URLSearchParams({ sort, order, limit: String(PAGE_SIZE), offset: String(offset) });
      sites.forEach(site => params.append('site', site));
      const response = await fetch(`/api/gold-deals?${params}`, { cache: 'no-store', signal });
      const body = await response.json() as { items?: GoldDeal[]; total?: number; reference?: { goldPerPureGram?: number | null } | null; error?: string };
      if (!response.ok) throw new Error(body.error ?? 'Could not load gold deals');
      setItems(body.items ?? []);
      setTotal(body.total ?? 0);
      setReferenceRate(body.reference?.goldPerPureGram ?? null);
      setError('');
    } catch (caught) {
      if (caught instanceof Error && caught.name === 'AbortError') return;
      setError(caught instanceof Error ? caught.message : 'Could not load gold deals');
    } finally {
      if (!signal?.aborted) setLoading(false);
    }
  }, [offset, order, sites, sort]);

  useEffect(() => {
    const controller = new AbortController();
    const timer = window.setTimeout(() => void load(controller.signal), 0);
    return () => { window.clearTimeout(timer); controller.abort(); };
  }, [load]);

  const page = Math.floor(offset / PAGE_SIZE) + 1;
  const pages = Math.max(1, Math.ceil(total / PAGE_SIZE));
  const toggleSite = (site: Site) => {
    setOffset(0);
    setSites(current => current.includes(site) ? current.filter(value => value !== site) : [...current, site]);
  };

  const openAffiliateLink = async (deal: GoldDeal) => {
    if (convertingId) return;
    if (shouldSkipExtraPe(deal.siteName, deal.url)) {
      window.open(deal.url, '_blank', 'noopener,noreferrer');
      return;
    }
    const cached = convertedLinks[deal.id];
    if (cached) {
      window.open(cached, '_blank', 'noopener,noreferrer');
      return;
    }
    const target = window.open('about:blank', '_blank');
    if (target) target.opener = null;
    setConvertingId(deal.id);
    setAffiliateErrors(current => ({ ...current, [deal.id]: '' }));
    try {
      const response = await fetch('/api/affiliate/convert', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ url: deal.url }),
      });
      const body = await response.json() as { affiliateUrl?: string; error?: string };
      if (!response.ok || !body.affiliateUrl) throw new Error(body.error ?? 'Could not generate affiliate link');
      setConvertedLinks(current => ({ ...current, [deal.id]: body.affiliateUrl! }));
      if (target) target.location.replace(body.affiliateUrl);
      else window.location.assign(body.affiliateUrl);
    } catch (caught) {
      target?.close();
      setAffiliateErrors(current => ({ ...current, [deal.id]: caught instanceof Error ? caught.message : 'Could not generate affiliate link' }));
    } finally {
      setConvertingId(null);
    }
  };

  return <section className="gold-catalogue">
    <div className="gold-toolbar">
      <div>
        <span className="gold-kicker"><Sparkles size={13}/> Live multi-store catalogue</span>
        <h2>Gold deals across the market</h2>
        <p>{total.toLocaleString('en-IN')} products · prices are fetched live and never stored in DealRadar</p>
      </div>
      <div className="gold-controls">
        <label>Sort by<select value={sort} onChange={(event) => { setSort(event.target.value as Sort); setOffset(0); }}>
          {sortOptions.map(([value, label]) => <option value={value} key={value}>{label}</option>)}
        </select></label>
        <button className="btn secondary" onClick={() => void load()} disabled={loading}><RefreshCw size={15} className={loading ? 'spin' : ''}/>Refresh</button>
      </div>
    </div>

    <div className="gold-site-filters" aria-label="Filter gold deals by marketplace">
      <button className={sites.length === 0 ? 'active' : ''} onClick={() => { setSites([]); setOffset(0); }}>All platforms</button>
      {siteOptions.map(([value, label]) => <button key={value} className={sites.includes(value) ? 'active' : ''} onClick={() => toggleSite(value)}>{label}</button>)}
    </div>

    {error && <div className="gold-alert"><ShieldCheck size={17}/><span><b>Could not load live gold prices</b>{error}</span></div>}

    {loading && !items.length ? <div className="gold-loading"><RefreshCw size={22}/><b>Comparing live gold prices…</b></div> : items.length ? <>
      <div className="gold-card-grid">
        {items.map((deal) => {
          const payable = deal.netPrice ?? deal.price;
          const rate = deal.netRatePerPureGram ?? deal.ratePerPureGram;
          const referenceDifference = rate != null && referenceRate != null ? ((rate - referenceRate) / referenceRate) * 100 : null;
          return <article className="gold-card" key={deal.id}>
            <div className="gold-card-media">
              {deal.image
                // Images are supplied by several upstream marketplaces.
                // eslint-disable-next-line @next/next/no-img-element
                ? <img src={deal.image} alt={deal.title} loading="lazy" referrerPolicy="no-referrer"/>
                : <div className="gold-image-fallback"><BadgeIndianRupee size={32}/><span>Image unavailable</span></div>}
              <span className="gold-site">{deal.siteName}</span>
              {deal.discountPct != null && deal.discountPct > 0 && <span className="gold-discount">{decimal(deal.discountPct)}% off</span>}
            </div>
            <div className="gold-card-body">
              <div className="gold-brand"><span>{deal.brand || 'Gold deal'}</span><i>{deal.siteName}</i></div>
              <h3>{deal.title}</h3>
              <div className="gold-chips">
                {deal.weightG != null && <span>{decimal(deal.weightG)} g</span>}
                {deal.purity && <span>{deal.purity}{deal.finenessLabel ? ` · ${deal.finenessLabel}` : ''}</span>}
                {referenceDifference != null && referenceDifference < 0 && <span className="below-reference">Below gold rate</span>}
              </div>
              {rate != null && <div className="gold-rate"><strong>{money(rate)}</strong><span>/ g at stated purity</span></div>}
              {referenceDifference != null && <div className={`gold-reference ${referenceDifference <= 0 ? 'below' : 'above'}`}>{Math.abs(referenceDifference).toFixed(1)}% {referenceDifference <= 0 ? 'below' : 'above'} reference</div>}
              <dl className="gold-price-breakdown">
                <div><dt>Product price</dt><dd className={payable < deal.price ? 'strike' : ''}>{money(deal.price)}</dd></div>
                {deal.mrp != null && deal.mrp > deal.price && <div><dt>MRP</dt><dd className="strike">{money(deal.mrp)}</dd></div>}
                {deal.coupon?.saving != null && deal.coupon.saving > 0 && <div className="coupon"><dt>Coupon saving</dt><dd>−{money(deal.coupon.saving)}</dd></div>}
                {deal.coupon?.fee != null && deal.coupon.fee > 0 && <div className="fee"><dt>Fee</dt><dd>+{money(deal.coupon.fee)}</dd></div>}
              </dl>
              <div className="gold-pay"><span>Effective price</span><strong>{money(payable)}</strong></div>
              {deal.coupon?.code && <div className="gold-coupon-code">Use code <b>{deal.coupon.code}</b> at checkout</div>}
              <small className="gold-asof">Price as of {deal.priceAsOf ? new Date(deal.priceAsOf).toLocaleString('en-IN', { dateStyle: 'medium', timeStyle: 'short' }) : 'not supplied'}</small>
            </div>
            <footer>
              <button type="button" disabled={convertingId !== null} onClick={() => void openAffiliateLink(deal)}>
                {convertingId === deal.id ? <><RefreshCw size={15} className="spin"/>Generating affiliate link…</> : <>Buy on {deal.siteName}<ArrowUpRight size={16}/></>}
              </button>
              {affiliateErrors[deal.id] && <span className="gold-affiliate-error">{affiliateErrors[deal.id]}</span>}
              <small>Verify availability and final checkout price before buying.</small>
            </footer>
          </article>;
        })}
      </div>
      <div className="gold-pagination">
        <button className="btn secondary" disabled={offset === 0 || loading} onClick={() => setOffset(current => Math.max(0, current - PAGE_SIZE))}><ArrowLeft size={15}/>Previous</button>
        <span>Page <b>{page}</b> of {pages}</span>
        <button className="btn secondary" disabled={offset + PAGE_SIZE >= total || loading} onClick={() => setOffset(current => current + PAGE_SIZE)}>Next<ArrowRight size={15}/></button>
      </div>
    </> : !error && <div className="gold-loading"><BadgeIndianRupee size={24}/><b>No gold deals found</b></div>}
  </section>;
}
