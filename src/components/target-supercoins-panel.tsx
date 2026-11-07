'use client';

import { useCallback, useEffect, useState } from 'react';
import { ArrowUpRight, Coins, RefreshCw, ShieldCheck, Watch } from 'lucide-react';

type Deal = {
  id: string; title: string; brand: string | null; url: string; price: number; coinAmount: number;
  supercoinPercentage: number; bannerText: string; observedAt: string;
};
type ResponseBody = {
  status?: 'not_started' | 'running' | 'complete' | 'failed';
  checkedAt?: string;
  thresholdPercentage?: number;
  message?: string | null;
  error?: string;
  coverage?: { total: number; checked: number; failed: number; deals: number };
  items?: Deal[];
};

const money = (value: number) => new Intl.NumberFormat('en-IN', { style: 'currency', currency: 'INR', maximumFractionDigits: 0 }).format(value);

export default function TargetSupercoinsPanel() {
  const [data, setData] = useState<ResponseBody>({ items: [] });
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [converting, setConverting] = useState<string | null>(null);
  const [conversionErrors, setConversionErrors] = useState<Record<string, string>>({});

  const load = useCallback(async (signal?: AbortSignal) => {
    try {
      const response = await fetch('/api/flipkart-target-supercoins', { cache: 'no-store', signal });
      const body = await response.json() as ResponseBody;
      if (!response.ok) throw new Error(body.error ?? 'Could not load the assured SuperCoins scan');
      setData(body);
      setError('');
    } catch (caught) {
      if (caught instanceof Error && caught.name === 'AbortError') return;
      setError(caught instanceof Error ? caught.message : 'Could not load the assured SuperCoins scan');
    } finally {
      if (!signal?.aborted) setLoading(false);
    }
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    const timer = window.setTimeout(() => void load(controller.signal), 0);
    const poll = window.setInterval(() => {
      if (data.status === 'running' || data.status === undefined) void load();
    }, 4000);
    return () => { window.clearTimeout(timer); window.clearInterval(poll); controller.abort(); };
  }, [load, data.status]);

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

  const items = [...(data.items ?? [])].sort((left, right) => right.supercoinPercentage - left.supercoinPercentage);
  const coverage = data.coverage;
  const progress = coverage && coverage.total > 0 ? Math.round((coverage.checked / coverage.total) * 100) : 0;
  return <section className="fk-watch-catalogue">
    <header className="fk-watch-hero">
      <div className="fk-watch-icon"><Watch size={24}/></div>
      <div><span>ASSURED WATCH LIST</span><h2>SuperCoins on the watches you selected</h2><p>Only the saved Assured pids are checked. A deal is the yellow banner worth more than half the current price.</p></div>
      <button className="btn secondary" onClick={() => void load()} disabled={loading}><RefreshCw size={15} className={loading ? 'spin' : ''}/>Refresh</button>
    </header>
    <div className="fk-watch-summary">
      <div><small>Deals</small><strong>{items.length}</strong></div>
      <div><small>Checked</small><strong>{coverage?.checked ?? 0} / {coverage?.total ?? 0}</strong></div>
      <div><small>Minimum cashback</small><strong>&gt;50%</strong></div>
      <div><small>Scan</small><strong>{data.status ?? 'Not started'}</strong></div>
    </div>
    {data.status === 'running' && <div className="fk-watch-math"><span>Progress</span><b>{progress}%</b></div>}
    {!items.length && data.status === 'running' && <div className="fk-watch-empty"><RefreshCw size={24} className="spin"/><b>Checking the saved watch list</b><p>{coverage?.checked ?? 0} of {coverage?.total ?? 0} products checked. Deals appear here as soon as a yellow banner is over 50%.</p></div>}
    {error && <div className="gold-alert"><ShieldCheck size={17}/><span><b>Scan unavailable</b>{error}</span></div>}
    {data.message && !items.length && <div className="fk-watch-empty"><Coins size={28}/><b>{data.status === 'running' ? 'Scan in progress' : 'No deals yet'}</b><p>{data.message}</p></div>}
    {loading && !items.length && data.status !== 'not_started' ? <div className="fk-watch-empty"><RefreshCw size={24} className="spin"/><b>Loading deals…</b></div> : items.length > 0 && <div className="fk-watch-grid">
      {items.map(deal => <article className="fk-watch-card" key={deal.id}>
        <div className="fk-watch-body">
          <small>{deal.brand ?? 'FLIPKART WATCH'}</small><h3>{deal.title}</h3>
          <div className="fk-watch-price"><strong>{money(deal.price)}</strong><span>Product price</span></div>
          <div className="fk-watch-coins"><Coins size={18}/><div><strong>{deal.coinAmount.toLocaleString('en-IN')} SuperCoins</strong><span>{deal.bannerText}</span></div></div>
          <div className="fk-watch-math"><span>Cashback-to-price ratio</span><b>{deal.supercoinPercentage}%</b></div>
        </div>
        <footer>
          <button disabled={converting !== null} onClick={() => void buy(deal)}>{converting === deal.id ? <><RefreshCw size={15} className="spin"/>Generating link…</> : <>Buy on Flipkart<ArrowUpRight size={16}/></>}</button>
          {conversionErrors[deal.id] && <span>{conversionErrors[deal.id]}</span>}
        </footer>
      </article>)}
    </div>}
  </section>;
}
