'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ArrowUpRight, Coins, Loader2, MapPin, RefreshCw, Search, ShieldCheck, Watch, X } from 'lucide-react';

type Deal = {
  id: string; title: string; brand: string | null; url: string; imageUrl?: string | null; price: number; coinAmount: number;
  supercoinPercentage: number; bannerText: string; observedAt: string;
};
type Coverage = { total: number; checked: number; failed: number; deals: number };
type LiveScan = {
  status?: 'running' | 'complete' | 'failed' | 'waiting';
  checkedAt?: string;
  message?: string | null;
  nextRunAt?: string | null;
  coverage?: Coverage;
  items?: Deal[];
};
type ResponseBody = {
  status?: 'not_started' | 'running' | 'complete' | 'failed' | 'waiting';
  checkedAt?: string;
  thresholdPercentage?: number;
  message?: string | null;
  error?: string;
  coverage?: Coverage;
  items?: Deal[];
  live?: LiveScan | null;
};

type Deliverable = { pincode: string; place: string; delivery: string | null; channel?: string | null };
type StockReport = {
  title: string | null;
  pid: string;
  seller: string | null;
  price: number | null;
  checked: number;
  deliverableCount: number;
  errorCount?: number;
  deliverable: Deliverable[];
  channel?: string;
  phase?: string;
};

const splitChannel = (channel: string | null | undefined) =>
  (channel ?? '').split('+').map(part => part.trim()).filter(Boolean);

const mergeDelivery = (left: string | null | undefined, right: string | null | undefined) => {
  const bits: string[] = [];
  for (const text of [left, right]) {
    if (!text?.trim()) continue;
    for (const part of text.split(' · ')) {
      const trimmed = part.trim();
      if (trimmed && !bits.includes(trimmed)) bits.push(trimmed);
    }
  }
  return bits.length ? bits.join(' · ') : null;
};

const mergeChannelReports = (flipkart: StockReport, minutes: StockReport): StockReport => {
  const byPin = new Map<string, Deliverable>();
  for (const row of flipkart.deliverable) byPin.set(row.pincode, { ...row });
  for (const row of minutes.deliverable) {
    const existing = byPin.get(row.pincode);
    if (!existing) {
      byPin.set(row.pincode, { ...row });
      continue;
    }
    const channels = new Set([...splitChannel(existing.channel), ...splitChannel(row.channel)]);
    const ordered = ['flipkart', 'minutes'].filter(name => channels.has(name));
    for (const name of channels) if (!ordered.includes(name)) ordered.push(name);
    existing.channel = ordered.join('+');
    existing.delivery = mergeDelivery(existing.delivery, row.delivery);
  }
  const deliverable = [...byPin.values()].sort((left, right) => left.pincode.localeCompare(right.pincode));
  return {
    ...flipkart,
    title: flipkart.title || minutes.title,
    seller: flipkart.seller || minutes.seller,
    price: flipkart.price ?? minutes.price,
    checked: Math.max(flipkart.checked, minutes.checked),
    deliverableCount: deliverable.length,
    deliverable,
    channel: 'both',
    phase: 'complete',
  };
};

const AUTO_KEY = 'dealradar-supercoin-auto';
const money = (value: number) => new Intl.NumberFormat('en-IN', { style: 'currency', currency: 'INR', maximumFractionDigits: 0 }).format(value);

function secondsLeft(deadline: number, now: number) {
  return Math.max(0, Math.ceil((deadline - now) / 1000));
}

export default function TargetSupercoinsPanel() {
  const [data, setData] = useState<ResponseBody>({ items: [] });
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [converting, setConverting] = useState<string | null>(null);
  const [conversionErrors, setConversionErrors] = useState<Record<string, string>>({});
  const [availabilityDeal, setAvailabilityDeal] = useState<Deal | null>(null);
  const [stockReports, setStockReports] = useState<Record<string, StockReport>>({});
  const [rescanning, setRescanning] = useState(false);
  const [rescanNote, setRescanNote] = useState('');
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [auto, setAuto] = useState(true);
  const [nextStartAt, setNextStartAt] = useState<number | null>(null);
  const [now, setNow] = useState(() => Date.now());
  const liveScanKey = useRef<string | null>(null);
  const seenRunning = useRef(false);

  const load = useCallback(async (signal?: AbortSignal) => {
    try {
      const response = await fetch('/api/flipkart-target-supercoins', { cache: 'no-store', signal });
      const body = await response.json() as ResponseBody;
      if (!response.ok) throw new Error(body.error ?? 'Could not load the assured SuperCoins scan');
      setData(body);
      setError('');
      if (body.status === 'running' || body.live?.status === 'running' || body.live?.status === 'waiting') setRescanning(false);
      if (body.live?.status === 'running') {
        if (!liveScanKey.current) {
          liveScanKey.current = body.live.checkedAt ?? 'running';
          setDrawerOpen(true);
        }
      } else if (!body.live) liveScanKey.current = null;
    } catch (caught) {
      if (caught instanceof Error && caught.name === 'AbortError') return;
      setError(caught instanceof Error ? caught.message : 'Could not load the assured SuperCoins scan');
    } finally {
      if (!signal?.aborted) setLoading(false);
    }
  }, []);

  useEffect(() => {
    const saved = window.localStorage.getItem(AUTO_KEY);
    if (saved === 'off') setAuto(false);
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    const timer = window.setTimeout(() => void load(controller.signal), 0);
    const watching = rescanning || nextStartAt !== null || data.status === 'running' || data.status === 'waiting' || data.live?.status === 'running' || data.live?.status === 'waiting' || data.status === undefined;
    const poll = window.setInterval(() => {
      if (watching) void load();
    }, 4000);
    return () => { window.clearTimeout(timer); window.clearInterval(poll); controller.abort(); };
  }, [load, data.status, data.live?.status, rescanning, nextStartAt]);

  useEffect(() => {
    if (data.live?.status !== 'waiting' && nextStartAt === null) return;
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [data.live?.status, nextStartAt]);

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

  const rescan = useCallback(async (source: 'user' | 'auto' = 'user') => {
    if (source === 'user') {
      setAuto(true);
      window.localStorage.setItem(AUTO_KEY, 'on');
    }
    setRescanning(true);
    setRescanNote('');
    setNextStartAt(null);
    try {
      const response = await fetch('/api/flipkart-target-supercoins', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
      const body = await response.json() as { error?: string };
      if (response.status === 409) {
        setRescanning(false);
        if (source !== 'auto') setRescanNote(body.error ?? 'A SuperCoins scan is already running.');
        return;
      }
      if (!response.ok) throw new Error(body.error ?? 'Could not start the scan');
      setRescanNote(source === 'auto' ? 'Next scan started.' : 'Scan started. It runs again 1 minute after it finishes.');
      void load();
    } catch (caught) {
      setRescanning(false);
      setRescanNote(caught instanceof Error ? caught.message : 'Could not start the scan');
    }
  }, [load]);

  const stop = async () => {
    setAuto(false);
    window.localStorage.setItem(AUTO_KEY, 'off');
    setNextStartAt(null);
    setRescanNote('');
    try {
      const response = await fetch('/api/flipkart-target-supercoins', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action: 'stop' }) });
      const body = await response.json() as { error?: string };
      if (!response.ok) throw new Error(body.error ?? 'Could not stop the scan');
      setRescanNote('Automatic scanning is off.');
      void load();
    } catch (caught) {
      setRescanNote(caught instanceof Error ? caught.message : 'Could not stop the scan');
    }
  };

  useEffect(() => {
    const active = data.status === 'running' || data.live?.status === 'running' || data.live?.status === 'waiting';
    if (active) {
      seenRunning.current = true;
      setNextStartAt(null);
      return;
    }
    if (!auto || !seenRunning.current) return;
    if (data.status !== 'complete' && data.status !== 'failed') return;
    const at = Date.now() + 60_000;
    setNextStartAt(at);
    const timer = window.setTimeout(() => {
      setNextStartAt(null);
      void rescan('auto');
    }, 60_000);
    return () => window.clearTimeout(timer);
  }, [auto, data.status, data.live?.status, data.checkedAt, rescan]);

  const scanning = rescanning || data.status === 'running' || data.live?.status === 'running';
  const waiting = data.live?.status === 'waiting' || data.status === 'waiting';
  const waitDeadline = data.live?.nextRunAt ? new Date(data.live.nextRunAt).getTime() : nextStartAt;
  const waitSeconds = waitDeadline ? secondsLeft(waitDeadline, now) : null;
  const showStop = auto || scanning || waiting;
  const items = [...(data.items ?? [])].sort((left, right) => right.supercoinPercentage - left.supercoinPercentage);
  const liveItems = [...(data.live?.items ?? [])].sort((left, right) => right.supercoinPercentage - left.supercoinPercentage);
  const coverage = data.coverage;
  const liveCoverage = data.live?.coverage;
  const progress = liveCoverage && liveCoverage.total > 0 ? Math.round((liveCoverage.checked / liveCoverage.total) * 100) : 0;
  return <section className="fk-watch-catalogue">
    <header className="fk-watch-hero">
      <div className="fk-watch-icon"><Watch size={24}/></div>
      <div><span>SAVED WATCH LIST</span><h2>SuperCoins on the watches you selected</h2><p>Only the saved watch-list pids are checked. A deal is the yellow banner worth more than half the current price.</p></div>
      <div className="fk-watch-actions">
        <button className="btn primary" type="button" onClick={() => void rescan()} disabled={scanning || waiting}><RefreshCw size={15} className={scanning ? 'spin' : ''}/>{scanning ? 'Scanning…' : 'Re-scan'}</button>
        {showStop && <button className="btn secondary fk-watch-stop" type="button" onClick={() => void stop()}>Stop scan</button>}
        {(data.live?.status === 'running' || waiting) && !drawerOpen && <button className="btn secondary" type="button" onClick={() => setDrawerOpen(true)}>Latest results</button>}
        <button className="btn secondary" onClick={() => void load()} disabled={loading}><RefreshCw size={15} className={loading ? 'spin' : ''}/>Refresh</button>
      </div>
    </header>
    <div className="fk-watch-summary">
      <div><small>Deals</small><strong>{items.length}</strong></div>
      <div><small>Checked</small><strong>{coverage?.checked ?? 0} / {coverage?.total ?? 0}</strong></div>
      <div><small>Minimum cashback</small><strong>&gt;50%</strong></div>
      <div><small>Scan</small><strong>{data.status === 'waiting' ? 'Up next' : data.status === 'running' ? 'Running' : data.status === 'complete' ? 'Complete' : data.status === 'failed' ? 'Failed' : 'Not started'}</strong></div>
    </div>
    {rescanNote && <p className="fk-watch-rescan-note">{rescanNote}</p>}
    {data.live?.status === 'running' && !drawerOpen && <div className="fk-watch-math"><span>Latest results</span><b>{progress}%</b></div>}
    {waiting && waitSeconds !== null && <div className="fk-watch-math"><span>Next scan</span><b>{waitSeconds}s</b></div>}
    {!scanning && !waiting && nextStartAt !== null && waitSeconds !== null && <div className="fk-watch-math"><span>Next scan</span><b>{waitSeconds}s</b></div>}
    {error && <div className="gold-alert"><ShieldCheck size={17}/><span><b>Scan unavailable</b>{error}</span></div>}
    {data.message && !items.length && <div className="fk-watch-empty"><Coins size={28}/><b>{data.status === 'running' ? 'Scan in progress' : 'No deals yet'}</b><p>{data.message}</p></div>}
    {loading && !items.length && data.status !== 'not_started' ? <div className="fk-watch-empty"><RefreshCw size={24} className="spin"/><b>Loading deals…</b></div> : items.length > 0 && <div className="fk-watch-grid">
      {items.map(deal => <DealCard
        key={deal.id}
        deal={deal}
        stock={stockReports[deal.id]}
        converting={converting}
        conversionError={conversionErrors[deal.id]}
        onAvailability={() => setAvailabilityDeal(deal)}
        onBuy={() => void buy(deal)}
      />)}
    </div>}
    {drawerOpen && data.live && <>
    <button className="fk-scan-backdrop" type="button" aria-label="Close latest results" onClick={() => setDrawerOpen(false)}/>
    <aside className="fk-scan-drawer" aria-label="Latest results">
      <header>
        <div><span>LATEST RESULTS</span><b>{data.live.status === 'failed' ? 'Scan failed' : data.live.status === 'waiting' ? 'Next scan' : 'In progress'}</b><p>{data.live.status === 'waiting' && waitSeconds !== null ? `Starts again in ${waitSeconds}s` : `${liveCoverage?.checked ?? 0} of ${liveCoverage?.total ?? 0} checked · ${liveItems.length} deals`}</p></div>
        <button className="icon-btn" type="button" onClick={() => setDrawerOpen(false)} aria-label="Close latest results"><X size={16}/></button>
      </header>
      {data.live.status === 'running' && <div className="fk-watch-math"><span>Progress</span><b>{progress}%</b></div>}
      {data.live.message && <p className="fk-watch-rescan-note">{data.live.message}</p>}
      {!liveItems.length && data.live.status === 'running' && <div className="fk-watch-empty"><RefreshCw size={24} className="spin"/><b>Checking the saved watch list</b><p>Deals found by this scan stay here until it finishes. The cards behind this drawer are the previous results.</p></div>}
      {liveItems.length > 0 && <div className="fk-scan-drawer-list">
        {liveItems.map(deal => <DealCard
          key={deal.id}
          deal={deal}
          stock={stockReports[deal.id]}
          converting={converting}
          conversionError={conversionErrors[deal.id]}
          onAvailability={() => setAvailabilityDeal(deal)}
          onBuy={() => void buy(deal)}
        />)}
      </div>}
    </aside>
    </>}
    {availabilityDeal && <AvailabilityDialog deal={availabilityDeal} onClose={() => setAvailabilityDeal(null)} onChecked={report => setStockReports(current => ({ ...current, [availabilityDeal.id]: report }))} />}
  </section>;
}

function DealCard({
  deal, stock, converting, conversionError, onAvailability, onBuy,
}: {
  deal: Deal;
  stock?: StockReport;
  converting: string | null;
  conversionError?: string;
  onAvailability: () => void;
  onBuy: () => void;
}) {
  return <article className="fk-watch-card">
    <div className="fk-watch-media">
      {deal.imageUrl
        // eslint-disable-next-line @next/next/no-img-element
        ? <img src={deal.imageUrl} alt={deal.title} loading="lazy" referrerPolicy="no-referrer"/>
        : <Watch size={40}/>}
      {deal.supercoinPercentage > 50 && <em className="fk-watch-eligible">SuperCoins eligible</em>}
    </div>
    <div className="fk-watch-body">
      <div className="fk-watch-kicker">
        <small>{deal.brand ?? 'FLIPKART WATCH'}</small>
        <span>
          {stock && <em className={stock.deliverableCount > 0 ? 'fk-watch-available' : 'fk-watch-unavailable'}>{stock.deliverableCount > 0 ? 'Available' : 'Unavailable'}</em>}
        </span>
      </div>
      <h3>{deal.title}</h3>
      <div className="fk-watch-price"><strong>{money(deal.price)}</strong><span>Product price</span></div>
      <div className="fk-watch-coins"><Coins size={18}/><div><strong>{deal.coinAmount.toLocaleString('en-IN')} SuperCoins</strong><span>{deal.bannerText}</span></div></div>
      <div className="fk-watch-math"><span>Cashback-to-price ratio</span><b>{deal.supercoinPercentage}%</b></div>
    </div>
    <footer>
      <button type="button" className="fk-watch-availability" onClick={onAvailability}><MapPin size={15}/>{stock ? 'Re-check' : 'Check availability'}</button>
      <button disabled={converting !== null} onClick={onBuy}>{converting === deal.id ? <><RefreshCw size={15} className="spin"/>Generating link…</> : <>Buy on Flipkart<ArrowUpRight size={16}/></>}</button>
      {conversionError && <span>{conversionError}</span>}
    </footer>
  </article>;
}

function AvailabilityDialog({ deal, onClose, onChecked }: { deal: Deal; onClose: () => void; onChecked: (report: StockReport) => void }) {
  const onCheckedRef = useRef(onChecked);
  onCheckedRef.current = onChecked;
  const [report, setReport] = useState<StockReport | null>(null);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(true);
  const [minutesLoading, setMinutesLoading] = useState(false);
  const [query, setQuery] = useState('');

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => { if (event.key === 'Escape') onClose(); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  useEffect(() => {
    const controller = new AbortController();
    const run = async () => {
      setLoading(true);
      setMinutesLoading(false);
      setError('');
      setReport(null);
      try {
        const flipkartResponse = await fetch('/api/flipkart-pincode-stock', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ url: deal.url, channel: 'flipkart' }),
          signal: controller.signal,
        });
        const flipkartBody = await flipkartResponse.json() as StockReport & { error?: string };
        if (!flipkartResponse.ok) throw new Error(flipkartBody.error ?? 'Could not check this product');
        if (controller.signal.aborted) return;
        setReport(flipkartBody);
        onCheckedRef.current(flipkartBody);
        setLoading(false);
        setMinutesLoading(true);

        const minutesResponse = await fetch('/api/flipkart-pincode-stock', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ url: deal.url, channel: 'minutes' }),
          signal: controller.signal,
        });
        const minutesBody = await minutesResponse.json() as StockReport & { error?: string };
        if (controller.signal.aborted) return;
        if (!minutesResponse.ok) {
          setError(minutesBody.error ?? 'Minutes check failed; Flipkart results are still shown.');
          return;
        }
        const merged = mergeChannelReports(flipkartBody, minutesBody);
        setReport(merged);
        onCheckedRef.current(merged);
      } catch (caught) {
        if (caught instanceof Error && caught.name === 'AbortError') return;
        setError(caught instanceof Error ? caught.message : 'Could not check this product');
      } finally {
        if (!controller.signal.aborted) {
          setLoading(false);
          setMinutesLoading(false);
        }
      }
    };
    void run();
    return () => controller.abort();
  }, [deal.url]);

  const rows = useMemo(() => {
    const needle = query.trim().toLowerCase();
    if (!report || !needle) return report?.deliverable ?? [];
    return report.deliverable.filter(row => `${row.pincode} ${row.place} ${row.delivery ?? ''}`.toLowerCase().includes(needle));
  }, [query, report]);

  const places = useMemo(() => {
    const counts = new Map<string, number>();
    for (const row of report?.deliverable ?? []) counts.set(row.place || 'Unlabeled', (counts.get(row.place || 'Unlabeled') ?? 0) + 1);
    return [...counts.entries()].sort((left, right) => right[1] - left[1] || left[0].localeCompare(right[0]));
  }, [report]);

  return <div className="backdrop" onMouseDown={onClose}>
    <div className="modal x-post-modal" role="dialog" aria-modal="true" aria-labelledby="availability-title" onMouseDown={event => event.stopPropagation()}>
      <div className="modal-head">
        <div>
          <b id="availability-title">Availability</b>
          <p>{deal.title}</p>
        </div>
        <button className="icon-btn" type="button" onClick={onClose} aria-label="Close"><X size={16}/></button>
      </div>
      {loading && <div className="pin-stock-status" role="status"><Loader2 size={18} className="spin"/><div><b>Checking Flipkart</b><span>Scanning city pincodes on Flipkart first. Minutes follows right after.</span></div></div>}
      {!loading && minutesLoading && <div className="pin-stock-status" role="status"><Loader2 size={18} className="spin"/><div><b>Checking Minutes</b><span>Flipkart results are ready. Updating Minutes delivery.</span></div></div>}
      {error && <div className="pin-stock-error" role="alert">{error}</div>}
      {report && <div className="pin-stock pin-stock-results">
        <header>
          <div><small>PRODUCT</small><h2>{report.title || deal.title}</h2><p>{report.seller || 'Seller unavailable'}{report.price != null ? ` · ${money(report.price)}` : ''}</p></div>
          <div className="pin-stock-count"><b>{report.deliverableCount}</b><span>of {report.checked} pincodes</span></div>
        </header>
        {places.length > 0 && <div className="pin-stock-places">{places.map(([place, count]) => <span key={place}>{place}<b>{count}</b></span>)}</div>}
        {report.deliverableCount === 0 ? <div className="pin-stock-status"><MapPin size={18}/><div><b>Not deliverable</b><span>{minutesLoading ? 'No Flipkart hits yet — still checking Minutes.' : 'None of the checked city pincodes can receive this listing right now.'}</span></div></div> : <>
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
    </div>
  </div>;
}
