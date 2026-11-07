'use client';

import { useCallback, useEffect, useState } from 'react';
import { ArrowUpRight, Coins, RefreshCw, ShieldCheck, Sparkles } from 'lucide-react';

type Deal = {
  productId: string;
  category: string;
  title: string;
  productUrl: string;
  imageUrl: string | null;
  affiliateUrl: string | null;
  affiliateProvider: string | null;
  affiliateStatus: 'pending' | 'ready' | 'failed';
  listedPrice: number | null;
  mrp: number | null;
  effectivePrice: number | null;
  supercoinDiscount: number | null;
  coinsUsed: number | null;
  coinsNeeded: number | null;
  supercoinLabel: string | null;
  stockStatus: string | null;
  offerObservedAt: string | null;
  firstSeenAt: string;
  lastSeenAt: string;
};

const categories = [
  ['mens_watches', "Men's watches"],
  ['womens_watches', "Women's watches"],
  ['kids_watches', "Kids' watches"],
] as const;

const money = (value: number | null) => value == null
  ? 'Not available'
  : new Intl.NumberFormat('en-IN', { style: 'currency', currency: 'INR', maximumFractionDigits: 0 }).format(value);

const observed = (value: string | null) => value
  ? new Date(value).toLocaleString('en-IN', { dateStyle: 'medium', timeStyle: 'short' })
  : 'Not supplied';

function stockPresentation(value: string | null) {
  const status = value?.trim().toLowerCase() ?? '';
  if (status === 'in') return { label: 'In stock', state: 'in' } as const;
  if (status === 'out') return { label: 'Out of stock', state: 'out' } as const;
  return { label: value ? `Stock: ${value}` : 'Stock unknown', state: 'unknown' } as const;
}

export default function SupercoinDealsPanel() {
  const [category, setCategory] = useState('mens_watches');
  const [deals, setDeals] = useState<Deal[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [stale, setStale] = useState(false);

  const applyResponse = useCallback((body: { deals?: Deal[]; stale?: boolean }) => {
    setDeals(body.deals ?? []);
    setStale(Boolean(body.stale));
    setError('');
  }, []);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const response = await fetch(`/api/supercoin-deals?category=${encodeURIComponent(category)}&page=1`, { cache: 'no-store' });
      const body = await response.json() as { deals?: Deal[]; error?: string; stale?: boolean };
      if (!response.ok) throw new Error(body.error ?? 'Could not load SuperCoin deals');
      applyResponse(body);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : 'Could not load SuperCoin deals');
    } finally {
      setLoading(false);
    }
  }, [applyResponse, category]);

  useEffect(() => {
    const controller = new AbortController();
    fetch(`/api/supercoin-deals?category=${encodeURIComponent(category)}&page=1`, { cache: 'no-store', signal: controller.signal })
      .then(async (response) => {
        const body = await response.json() as { deals?: Deal[]; error?: string; stale?: boolean };
        if (!response.ok) throw new Error(body.error ?? 'Could not load SuperCoin deals');
        return body;
      })
      .then(applyResponse)
      .catch((caught: unknown) => {
        if (caught instanceof Error && caught.name === 'AbortError') return;
        setError(caught instanceof Error ? caught.message : 'Could not load SuperCoin deals');
      })
      .finally(() => { if (!controller.signal.aborted) setLoading(false); });
    return () => controller.abort();
  }, [applyResponse, category]);

  function changeCategory(nextCategory: string) {
    setLoading(true);
    setCategory(nextCategory);
  }

  return (
    <section className="supercoin-catalogue">
      <div className="supercoin-toolbar">
        <div>
          <span className="supercoin-kicker"><Sparkles size={13} /> Curated offer feed</span>
          <h2>Deals worth your SuperCoins</h2>
          <p>{deals.length} unique products cached in DealRadar</p>
        </div>
        <div className="supercoin-controls">
          <label>
            Category
            <select value={category} onChange={(event) => changeCategory(event.target.value)}>
              {categories.map(([value, label]) => <option value={value} key={value}>{label}</option>)}
            </select>
          </label>
          <button className="btn secondary" onClick={() => void load()} disabled={loading}>
            <RefreshCw size={15} className={loading ? 'spin' : ''} /> Refresh
          </button>
        </div>
      </div>

      {error && <div className="supercoin-alert error"><ShieldCheck size={16} /><span><b>Could not refresh deals</b>{error}</span></div>}
      {stale && <div className="supercoin-alert"><ShieldCheck size={16} /><span><b>Showing saved deals</b>The upstream service is unavailable, so these results may be older.</span></div>}

      {loading && !deals.length ? <div className="supercoin-loading"><RefreshCw size={20} /><b>Finding the best SuperCoin deals…</b></div> : deals.length ? (
        <div className="supercoin-card-grid">
          {deals.map((deal) => {
            const percentage = deal.mrp && deal.listedPrice && deal.mrp > deal.listedPrice
              ? Math.round((1 - deal.listedPrice / deal.mrp) * 100)
              : null;
            const stock = stockPresentation(deal.stockStatus);
            return <article className="supercoin-card" key={deal.productId}>
              <div className="supercoin-card-media">
                {deal.imageUrl
                  // The upstream image host varies by product, so optimization cannot use a fixed allowlist.
                  // eslint-disable-next-line @next/next/no-img-element
                  ? <img src={deal.imageUrl} alt={deal.title} loading="lazy" referrerPolicy="no-referrer" />
                  : <div className="supercoin-image-fallback"><Coins size={36} /><span>Product image unavailable</span></div>}
                <span className="supercoin-badge"><Coins size={12} /> SuperCoin deal</span>
                {percentage != null && <span className="supercoin-saving">{percentage}% off</span>}
                <span className={`supercoin-stock-banner ${stock.state}`}><i />{stock.label}</span>
              </div>

              <div className="supercoin-card-body">
                <div className="supercoin-card-meta"><span>{deal.category.replaceAll('_', ' ')}</span><span className={`stock-text ${stock.state}`}>{stock.label}</span></div>
                <h3>{deal.title}</h3>
                <div className="supercoin-price-row">
                  <strong>{money(deal.listedPrice)}</strong>
                  {deal.mrp != null && <del>{money(deal.mrp)}</del>}
                </div>

                <div className="supercoin-offer-box">
                  <Coins size={19} />
                  <div>
                    <b>{deal.supercoinLabel ?? '100% SuperCoins Back offer'}</b>
                    <span>
                      {deal.supercoinDiscount != null && deal.supercoinDiscount > 0 ? `${money(deal.supercoinDiscount)} benefit` : 'Cashback amount: verify on Flipkart'}
                      {deal.coinsNeeded != null ? ` · ${deal.coinsNeeded} coins needed` : ''}
                      {deal.coinsUsed != null ? ` · ${deal.coinsUsed} coins used` : ''}
                    </span>
                  </div>
                </div>

                <dl className="supercoin-facts">
                  <div><dt>Effective price</dt><dd>{money(deal.effectivePrice)}</dd></div>
                  <div><dt>Offer observed</dt><dd>{observed(deal.offerObservedAt)}</dd></div>
                  <div><dt>Product ID</dt><dd>{deal.productId}</dd></div>
                  <div><dt>Affiliate link</dt><dd>{deal.affiliateStatus === 'ready' ? deal.affiliateProvider ?? 'Ready' : deal.affiliateStatus}</dd></div>
                </dl>
              </div>

              <footer>
                {deal.affiliateUrl && stock.state !== 'out' ? (
                  <a className="supercoin-buy" href={deal.affiliateUrl} target="_blank" rel="noreferrer sponsored">
                    Buy on Flipkart <ArrowUpRight size={16} />
                  </a>
                ) : stock.state === 'out' ? (
                  <button className="supercoin-buy out-of-stock" disabled>Currently out of stock</button>
                ) : (
                  <button className="supercoin-buy" disabled>Affiliate link {deal.affiliateStatus}</button>
                )}
                <small>Price and eligibility may vary by account. Verify before buying.</small>
              </footer>
            </article>;
          })}
        </div>
      ) : !error && <div className="supercoin-empty"><Coins size={28} /><b>No SuperCoin deals found</b><p>Try another category or refresh the feed.</p></div>}
    </section>
  );
}
