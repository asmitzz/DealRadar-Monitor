'use client';

import { useCallback, useEffect, useState } from 'react';
import { ArrowUpRight, Coins, RefreshCw, ShieldCheck, Watch } from 'lucide-react';

type Deal = {
  id: string; title: string; url: string; imageUrl: string | null; price: number; coinAmount: number;
  supercoinPercentage: number; bannerText: string; observedAt: string;
  source: { type: 'api_json' | 'rendered_dom'; endpoint: string | null; jsonPath: string | null };
};
type ResponseBody = {
  status?: 'not_started' | 'running' | 'complete'; checkedAt?: string; thresholdPercentage?: number;
  coverage?: { candidatesDiscovered: number; candidatesChecked: number; candidatesFailed: number };
  items?: Deal[]; message?: string; error?: string;
};

const money = (value: number) => new Intl.NumberFormat('en-IN', { style: 'currency', currency: 'INR', maximumFractionDigits: 0 }).format(value);

export default function FlipkartSupercoinWatchesPanel() {
  const [data, setData] = useState<ResponseBody>({ items: [] });
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [converting, setConverting] = useState<string | null>(null);
  const [conversionErrors, setConversionErrors] = useState<Record<string, string>>({});

  const load = useCallback(async (signal?: AbortSignal) => {
    setLoading(true);
    try {
      const response = await fetch('/api/flipkart-supercoin-watches', { cache: 'no-store', signal });
      const body = await response.json() as ResponseBody;
      if (!response.ok) throw new Error(body.error ?? 'Could not load verified watch deals');
      setData(body); setError('');
    } catch (caught) {
      if (caught instanceof Error && caught.name === 'AbortError') return;
      setError(caught instanceof Error ? caught.message : 'Could not load verified watch deals');
    } finally { if (!signal?.aborted) setLoading(false); }
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    const timer = window.setTimeout(() => void load(controller.signal), 0);
    return () => { window.clearTimeout(timer); controller.abort(); };
  }, [load]);

  const buy = async (deal: Deal) => {
    const target = window.open('about:blank', '_blank');
    if (target) target.opener = null;
    setConverting(deal.id);
    setConversionErrors(current => ({ ...current, [deal.id]: '' }));
    try {
      const response = await fetch('/api/affiliate/convert', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ url: deal.url }) });
      const body = await response.json() as { affiliateUrl?: string; error?: string };
      if (!response.ok || !body.affiliateUrl) throw new Error(body.error ?? 'Could not generate affiliate link');
      if (target) target.location.replace(body.affiliateUrl); else window.location.assign(body.affiliateUrl);
    } catch (caught) {
      target?.close();
      setConversionErrors(current => ({ ...current, [deal.id]: caught instanceof Error ? caught.message : 'Could not generate affiliate link' }));
    } finally { setConverting(null); }
  };

  const items = data.items ?? [];
  return <section className="fk-watch-catalogue">
    <header className="fk-watch-hero">
      <div className="fk-watch-icon"><Watch size={24}/></div>
      <div><span>SCRAPLING · AUTHENTICATED FLIPKART CHECK</span><h2>Watch deals with serious SuperCoins cashback</h2><p>Only exact product cashback banners above 50% of the current product price are shown.</p></div>
      <button className="btn secondary" onClick={() => void load()} disabled={loading}><RefreshCw size={15} className={loading ? 'spin' : ''}/>Refresh snapshot</button>
    </header>

    <div className="fk-watch-summary">
      <div><small>Verified matches</small><strong>{items.length}</strong></div>
      <div><small>Products checked</small><strong>{data.coverage?.candidatesChecked ?? 0}</strong></div>
      <div><small>Minimum cashback</small><strong>&gt;50%</strong></div>
      <div><small>Snapshot</small><strong>{data.status ?? 'Not started'}</strong></div>
    </div>

    {error && <div className="gold-alert"><ShieldCheck size={17}/><span><b>Snapshot unavailable</b>{error}</span></div>}
    {data.message && !items.length && <div className="fk-watch-empty"><Coins size={28}/><b>No Scrapling scan yet</b><p>{data.message}</p></div>}
    {loading && !items.length ? <div className="fk-watch-empty"><RefreshCw size={24} className="spin"/><b>Loading verified offers…</b></div> : items.length > 0 && <div className="fk-watch-grid">
      {items.map(deal => <article className="fk-watch-card" key={deal.id}>
        <div className="fk-watch-media">
          {deal.imageUrl
            // eslint-disable-next-line @next/next/no-img-element
            ? <img src={deal.imageUrl} alt={deal.title} loading="lazy" referrerPolicy="no-referrer"/>
            : <Watch size={40}/>} 
          <span className="fk-watch-percent">{deal.supercoinPercentage}% cashback value</span>
        </div>
        <div className="fk-watch-body">
          <small>FLIPKART WATCH</small><h3>{deal.title}</h3>
          <div className="fk-watch-price"><strong>{money(deal.price)}</strong><span>Product price</span></div>
          <div className="fk-watch-coins"><Coins size={18}/><div><strong>{deal.coinAmount.toLocaleString('en-IN')} SuperCoins</strong><span>cashback on this product</span></div></div>
          <div className="fk-watch-math"><span>Cashback-to-price ratio</span><b>{deal.supercoinPercentage}%</b></div>
          <small className="fk-watch-proof">Verified via {deal.source.type === 'api_json' ? 'Flipkart JSON response' : 'rendered product banner'} · {new Date(deal.observedAt).toLocaleString('en-IN')}</small>
        </div>
        <footer>
          <button disabled={converting !== null} onClick={() => void buy(deal)}>{converting === deal.id ? <><RefreshCw size={15} className="spin"/>Generating link…</> : <>Buy on Flipkart<ArrowUpRight size={16}/></>}</button>
          {conversionErrors[deal.id] && <span>{conversionErrors[deal.id]}</span>}
        </footer>
      </article>)}
    </div>}
  </section>;
}
