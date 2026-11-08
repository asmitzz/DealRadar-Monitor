'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ArrowUpRight, BadgeIndianRupee, ChevronDown, RefreshCw, ShieldCheck, X } from 'lucide-react';
import BlinkDealPanel from '@/components/blinkdeal-panel';
import { shouldSkipExtraPe } from '@/lib/affiliate-platforms';
import {
  DEFAULT_GOLD_CATALOGUE_SETTINGS,
  GOLD_CATALOGUE_LANES,
  filterAndSortItems,
  itemMatchesLane,
  type GoldCatalogueItem,
  type GoldCatalogueLane,
  type GoldCatalogueLaneName,
  type GoldCatalogueSnapshot,
  type GoldCatalogueSort,
  type GoldCatalogueStockFilter,
} from '@/lib/gold-catalogue-watch';

type ResponseBody = GoldCatalogueSnapshot & { brands?: string[] };

const AUTO_KEY = 'dealradar-gold-catalogue-auto';
const TABS: Array<{ id: GoldCatalogueLaneName; label: string; cadence: string }> = [
  { id: 'myntra', label: 'Myntra', cadence: 'Every 1 min' },
  { id: 'blinkit', label: 'Blinkit', cadence: 'Every 1 min' },
  { id: 'zepto', label: 'Zepto', cadence: 'Every 1 min' },
  { id: 'instamart', label: 'Instamart', cadence: 'Every 1 min' },
  { id: 'flipkart', label: 'Flipkart', cadence: 'Every 5 min' },
  { id: 'amazon', label: 'Amazon', cadence: 'Every 5 min' },
];

function anyLaneStatus(lanes: ResponseBody['lanes'] | undefined, status: 'running' | 'waiting') {
  return GOLD_CATALOGUE_LANES.some(name => lanes?.[name]?.status === status);
}

const money = (value: number | null | undefined) => value == null
  ? '—'
  : new Intl.NumberFormat('en-IN', { style: 'currency', currency: 'INR', maximumFractionDigits: 0 }).format(value);
const decimal = (value: number) => new Intl.NumberFormat('en-IN', { maximumFractionDigits: 3 }).format(value);

function secondsLeft(deadline: number, now: number) {
  return Math.max(0, Math.ceil((deadline - now) / 1000));
}

function laneSeconds(lane: GoldCatalogueLane | undefined, now: number) {
  if (!lane?.nextRunAt || lane.status !== 'waiting') return null;
  return secondsLeft(new Date(lane.nextRunAt).getTime(), now);
}

function formatWait(seconds: number) {
  if (seconds >= 60) {
    const minutes = Math.floor(seconds / 60);
    const rest = seconds % 60;
    return rest ? `${minutes}m ${rest}s` : `${minutes}m`;
  }
  return `${seconds}s`;
}

function laneProgress(lane: GoldCatalogueLane | undefined) {
  if (!lane?.coverage || lane.coverage.total <= 0) return 0;
  return Math.round((lane.coverage.checked / lane.coverage.total) * 100);
}

function laneChip(lane: GoldCatalogueLane | undefined, now: number, needsRestart = false) {
  if (lane?.status === 'running') {
    const checked = lane.coverage?.checked ?? 0;
    if (checked === 0 && /waiting for a browser/i.test(lane.message ?? '')) return 'Queued';
    return `${laneProgress(lane)}%`;
  }
  const wait = laneSeconds(lane, now);
  if (wait != null) return formatWait(wait);
  if (lane?.status === 'complete') return 'Ready';
  if (lane?.status === 'failed') return 'Stopped';
  if (needsRestart) return 'Restart';
  return 'Idle';
}

function Card({
  item,
  reference,
  convertingId,
  affiliateError,
  onBuy,
}: {
  item: GoldCatalogueItem;
  reference: number;
  convertingId: string | null;
  affiliateError?: string;
  onBuy: (item: GoldCatalogueItem) => void;
}) {
  const rate = item.ratePerGram;
  const discountPct = item.discountPct ?? (item.mrp != null && item.price != null && item.mrp > item.price
    ? ((item.mrp - item.price) / item.mrp) * 100
    : null);
  const referenceDifference = rate != null && reference > 0 ? ((rate - reference) / reference) * 100 : null;
  const stockLabel = item.stockStatus === 'in_stock' ? 'In stock' : item.stockStatus === 'out_of_stock' ? 'Out of stock' : item.stockStatus || null;
  return <article className={`gold-card${item.isDeal ? ' gc-deal-card' : ''}`}>
    <div className="gold-card-media">
      {item.image
        // Images come from marketplace PDPs during catalogue enrich.
        // eslint-disable-next-line @next/next/no-img-element
        ? <img src={item.image} alt={item.title} loading="lazy" referrerPolicy="no-referrer"/>
        : <div className="gold-image-fallback"><BadgeIndianRupee size={32}/><span>Image unavailable</span></div>}
      <span className="gold-site">{item.siteLabel}</span>
      {discountPct != null && discountPct > 0 && <span className="gold-discount">{decimal(discountPct)}% off</span>}
    </div>
    <div className="gold-card-body">
      <div className="gold-brand"><span>{item.brand || 'Gold listing'}</span><i>{item.siteLabel}</i></div>
      <h3>{item.title}</h3>
      <div className="gold-chips">
        {item.weightGrams != null && <span>{decimal(item.weightGrams)} g</span>}
        {item.purity && <span>{item.purity}</span>}
        {stockLabel && <span className={item.stockStatus === 'in_stock' ? 'below-reference' : undefined}>{stockLabel}</span>}
        {referenceDifference != null && referenceDifference < 0 && <span className="below-reference">Below gold rate</span>}
        {item.isDeal && <span className="below-reference">Deal</span>}
      </div>
      {rate != null && <div className="gold-rate"><strong>{money(rate)}</strong><span>/ g</span></div>}
      {referenceDifference != null && <div className={`gold-reference ${referenceDifference <= 0 ? 'below' : 'above'}`}>
        {Math.abs(referenceDifference).toFixed(1)}% {referenceDifference <= 0 ? 'below' : 'above'} reference
      </div>}
      <dl className="gold-price-breakdown">
        <div><dt>Product price</dt><dd>{money(item.price)}</dd></div>
        {item.mrp != null && item.price != null && item.mrp > item.price && <div><dt>MRP</dt><dd className="strike">{money(item.mrp)}</dd></div>}
      </dl>
      <div className="gold-pay"><span>Effective price</span><strong>{money(item.price)}</strong></div>
      <small className="gold-asof">Price as of {item.observedAt ? new Date(item.observedAt).toLocaleString('en-IN', { dateStyle: 'medium', timeStyle: 'short' }) : 'not checked yet'}</small>
    </div>
    <footer>
      <button type="button" disabled={convertingId !== null} onClick={() => onBuy(item)}>
        {convertingId === item.id ? <><RefreshCw size={15} className="spin"/>Generating affiliate link…</> : <>Buy on {item.siteLabel}<ArrowUpRight size={16}/></>}
      </button>
      {affiliateError && <span className="gold-affiliate-error">{affiliateError}</span>}
      <small>Verify availability and final checkout price before buying.</small>
    </footer>
  </article>;
}

export default function GoldCataloguePanel() {
  const [data, setData] = useState<ResponseBody>({ items: [], brands: [] });
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [rescanning, setRescanning] = useState(false);
  const [rescanNote, setRescanNote] = useState('');
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [auto, setAuto] = useState(true);
  const [now, setNow] = useState(() => Date.now());
  const [tab, setTab] = useState<GoldCatalogueLaneName>('myntra');
  const [sort, setSort] = useState<GoldCatalogueSort>('rate-asc');
  const [stock, setStock] = useState<GoldCatalogueStockFilter>('all');
  const [dealsOnly, setDealsOnly] = useState(false);
  const [brand, setBrand] = useState('');
  const [ratesOpen, setRatesOpen] = useState(false);
  const [thresholdDraft, setThresholdDraft] = useState(String(DEFAULT_GOLD_CATALOGUE_SETTINGS.maxRatePerGram));
  const [referenceDraft, setReferenceDraft] = useState(String(DEFAULT_GOLD_CATALOGUE_SETTINGS.referenceRatePerGram));
  const [convertingId, setConvertingId] = useState<string | null>(null);
  const [affiliateErrors, setAffiliateErrors] = useState<Record<string, string>>({});
  const [convertedLinks, setConvertedLinks] = useState<Record<string, string>>({});
  const liveScanKey = useRef<string | null>(null);

  const lanes = data.live?.lanes ?? data.lanes;
  const activeLane = lanes?.[tab];

  const load = useCallback(async (signal?: AbortSignal) => {
    try {
      const response = await fetch('/api/gold-catalogue-watch', { cache: 'no-store', signal });
      const body = await response.json() as ResponseBody;
      if (!response.ok) throw new Error(body.error ?? 'Could not load the gold catalogue scan');
      setData(body);
      if (body.settings?.maxRatePerGram) setThresholdDraft(String(body.settings.maxRatePerGram));
      if (body.settings?.referenceRatePerGram) setReferenceDraft(String(body.settings.referenceRatePerGram));
      setError('');
      const liveLanes = body.live?.lanes ?? body.lanes;
      const active = body.status === 'running' || body.status === 'waiting'
        || anyLaneStatus(liveLanes, 'running') || anyLaneStatus(liveLanes, 'waiting');
      if (active) setRescanning(false);
      if (body.live?.status === 'running' || anyLaneStatus(liveLanes, 'running')) {
        if (!liveScanKey.current) {
          liveScanKey.current = body.live?.checkedAt ?? body.checkedAt ?? 'running';
          setDrawerOpen(true);
        }
      } else if (!body.live) liveScanKey.current = null;
    } catch (caught) {
      if (caught instanceof Error && caught.name === 'AbortError') return;
      setError(caught instanceof Error ? caught.message : 'Could not load the gold catalogue scan');
    } finally {
      if (!signal?.aborted) setLoading(false);
    }
  }, []);

  useEffect(() => {
    const saved = window.localStorage.getItem(AUTO_KEY);
    if (saved === 'off') setAuto(false);
  }, []);

  const scanning = rescanning || data.status === 'running' || anyLaneStatus(lanes, 'running');
  const waiting = data.status === 'waiting' || anyLaneStatus(lanes, 'waiting');
  const active = scanning || waiting;
  const tabRunning = activeLane?.status === 'running';
  const tabWaiting = activeLane?.status === 'waiting';
  const tabProgress = laneProgress(activeLane);
  const tabWait = laneSeconds(activeLane, now);
  // Older scans used a combined "other" lane; split site tabs need a fresh Scan.
  const needsSiteRestart = Boolean(lanes) && !lanes?.myntra && !lanes?.blinkit && Boolean((lanes as { other?: GoldCatalogueLane } | undefined)?.other);

  useEffect(() => {
    const controller = new AbortController();
    const timer = window.setTimeout(() => void load(controller.signal), 0);
    const poll = window.setInterval(() => { if (active || rescanning || data.status === undefined) void load(); }, 4000);
    return () => { window.clearTimeout(timer); window.clearInterval(poll); controller.abort(); };
  }, [load, active, rescanning, data.status]);

  useEffect(() => {
    if (!waiting) return;
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [waiting]);

  const rescan = useCallback(async () => {
    setAuto(true);
    window.localStorage.setItem(AUTO_KEY, 'on');
    setRescanning(true);
    setRescanNote('');
    try {
      const response = await fetch('/api/gold-catalogue-watch', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
      const body = await response.json() as { error?: string };
      if (response.status === 409) {
        setRescanning(false);
        setRescanNote(body.error ?? 'A gold catalogue scan is already running.');
        return;
      }
      if (!response.ok) throw new Error(body.error ?? 'Could not start the scan');
      setRescanNote('Scanning. Quick-commerce every 1 min · Flipkart & Amazon every 5 min until Stop.');
      void load();
    } catch (caught) {
      setRescanning(false);
      setRescanNote(caught instanceof Error ? caught.message : 'Could not start the scan');
    }
  }, [load]);

  const stop = async () => {
    setAuto(false);
    window.localStorage.setItem(AUTO_KEY, 'off');
    setRescanNote('');
    try {
      const response = await fetch('/api/gold-catalogue-watch', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action: 'stop' }) });
      const body = await response.json() as { error?: string };
      if (!response.ok) throw new Error(body.error ?? 'Could not stop the scan');
      setRescanNote('Automatic scanning is off.');
      void load();
    } catch (caught) {
      setRescanNote(caught instanceof Error ? caught.message : 'Could not stop the scan');
    }
  };

  const buy = async (item: GoldCatalogueItem) => {
    if (convertingId) return;
    if (!item.url) return;
    if (shouldSkipExtraPe(item.siteLabel, item.url) || shouldSkipExtraPe(item.site, item.url)) {
      window.open(item.url, '_blank', 'noopener,noreferrer');
      return;
    }
    const cached = convertedLinks[item.id];
    if (cached) {
      window.open(cached, '_blank', 'noopener,noreferrer');
      return;
    }
    const target = window.open('about:blank', '_blank');
    if (target) target.opener = null;
    setConvertingId(item.id);
    setAffiliateErrors(current => ({ ...current, [item.id]: '' }));
    try {
      const response = await fetch('/api/affiliate/convert', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ url: item.url }),
      });
      const body = await response.json() as { affiliateUrl?: string; error?: string };
      if (!response.ok || !body.affiliateUrl) throw new Error(body.error ?? 'Could not generate affiliate link');
      setConvertedLinks(current => ({ ...current, [item.id]: body.affiliateUrl! }));
      if (target) target.location.replace(body.affiliateUrl);
      else window.location.assign(body.affiliateUrl);
    } catch (caught) {
      target?.close();
      setAffiliateErrors(current => ({ ...current, [item.id]: caught instanceof Error ? caught.message : 'Could not generate affiliate link' }));
    } finally {
      setConvertingId(null);
    }
  };

  const saveSettings = async () => {
    const maxRatePerGram = Number(thresholdDraft);
    const referenceRatePerGram = Number(referenceDraft);
    if (!Number.isFinite(maxRatePerGram) || maxRatePerGram <= 0 || !Number.isFinite(referenceRatePerGram) || referenceRatePerGram <= 0) {
      setRescanNote('Enter valid ₹/g amounts for threshold and reference.');
      return;
    }
    try {
      const response = await fetch('/api/gold-catalogue-watch', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'settings', maxRatePerGram, referenceRatePerGram }),
      });
      const body = await response.json() as ResponseBody;
      if (!response.ok) throw new Error(body.error ?? 'Could not save settings');
      setData(current => ({ ...current, ...body, brands: body.brands ?? current.brands }));
      setRatesOpen(false);
      setRescanNote('Deal threshold saved.');
    } catch (caught) {
      setRescanNote(caught instanceof Error ? caught.message : 'Could not save settings');
    }
  };

  const showStop = auto || active;
  const reference = data.settings?.referenceRatePerGram ?? DEFAULT_GOLD_CATALOGUE_SETTINGS.referenceRatePerGram;
  const threshold = data.settings?.maxRatePerGram ?? DEFAULT_GOLD_CATALOGUE_SETTINGS.maxRatePerGram;
  const brandOptions = data.brands ?? [];
  const tabItems = useMemo(() => {
    const scoped = (data.items ?? []).filter(item => itemMatchesLane(item, tab));
    return filterAndSortItems(scoped, { brands: brand ? [brand] : [], stock, dealsOnly, sort });
  }, [data.items, tab, brand, stock, dealsOnly, sort]);
  const liveItems = useMemo(() => {
    const scoped = (data.live?.items ?? []).filter(item => itemMatchesLane(item, tab));
    return filterAndSortItems(scoped, { brands: brand ? [brand] : [], stock, dealsOnly, sort });
  }, [data.live?.items, tab, brand, stock, dealsOnly, sort]);
  const deals = tabItems.filter(item => item.isDeal).length;
  const inStock = tabItems.filter(item => item.stockStatus === 'in_stock').length;
  const activeTabMeta = TABS.find(entry => entry.id === tab)!;

  return <section className="gc-watch">
    <BlinkDealPanel/>
    <header className="gc-hero">
      <div className="gc-hero-copy">
        <div className="gc-hero-icon"><BadgeIndianRupee size={22}/></div>
        <div>
          <span>GOLD CATALOGUE</span>
          <h2>Price & stock watch</h2>
          <p>Myntra / Blinkit / Zepto / Instamart every 1 min · Flipkart & Amazon every 5 min · Stop ends all</p>
        </div>
      </div>
      <div className="gc-hero-actions">
        <button className="btn primary" type="button" onClick={() => void rescan()} disabled={scanning || waiting}>
          <RefreshCw size={15} className={scanning ? 'spin' : ''}/>{scanning ? 'Scanning…' : 'Scan'}
        </button>
        {showStop && <button className="btn secondary fk-watch-stop" type="button" onClick={() => void stop()}>Stop</button>}
        {active && !drawerOpen && <button className="btn secondary" type="button" onClick={() => setDrawerOpen(true)}>Latest</button>}
        <button className="btn secondary" type="button" onClick={() => void load()} disabled={loading}><RefreshCw size={15} className={loading ? 'spin' : ''}/></button>
      </div>
    </header>

    <div className="gc-tabs" role="tablist" aria-label="Catalogue lanes">
      {TABS.map(entry => {
        const lane = lanes?.[entry.id];
        const restart = needsSiteRestart && ['myntra', 'blinkit', 'zepto', 'instamart'].includes(entry.id);
        const chip = laneChip(lane, now, restart);
        const running = lane?.status === 'running';
        return <button
          key={entry.id}
          type="button"
          role="tab"
          aria-selected={tab === entry.id}
          className={`gc-tab${tab === entry.id ? ' active' : ''}${running ? ' running' : ''}`}
          onClick={() => setTab(entry.id)}
        >
          <span>{entry.label}</span>
          <small>{chip}</small>
        </button>;
      })}
    </div>

    <div className="gc-tab-panel" role="tabpanel">
      <div className={`gc-lane-strip${tabRunning ? ' active' : ''}`}>
        <div>
          <small>{activeTabMeta.label}</small>
          <b>{tabRunning ? `Scanning ${tabProgress}%` : tabWaiting && tabWait != null ? `Next in ${formatWait(tabWait)}` : activeLane?.status === 'complete' ? 'Ready' : activeLane?.status === 'failed' ? 'Stopped' : needsSiteRestart && ['myntra', 'blinkit', 'zepto', 'instamart'].includes(tab) ? 'Needs restart' : 'Idle'}</b>
          <p>{tabRunning ? `${activeLane?.coverage?.checked ?? 0} / ${activeLane?.coverage?.total ?? 0} checked` : tabWaiting && tabWait != null ? `Auto-rescan in ${formatWait(tabWait)}` : needsSiteRestart && ['myntra', 'blinkit', 'zepto', 'instamart'].includes(tab) ? 'This scan started before site tabs were split. Stop, then Scan again.' : activeTabMeta.cadence}</p>
        </div>
        <div className="gc-lane-bar" aria-hidden>
          <i style={{ width: `${tabRunning ? tabProgress : tabWaiting ? 100 : activeLane?.status === 'complete' ? 100 : 0}%` }}/>
        </div>
      </div>

      <div className="gc-stats">
        <div><small>Shown</small><strong>{tabItems.length}</strong></div>
        <div><small>Deals</small><strong>{deals}</strong></div>
        <div><small>In stock</small><strong>{inStock}</strong></div>
        <div><small>Threshold</small><strong>{money(threshold)}</strong></div>
      </div>

      <div className="gc-toolbar">
        <div className="gc-filters">
          <label>Brand
            <select value={brand} onChange={event => setBrand(event.target.value)}>
              <option value="">All brands</option>
              {brandOptions.map(option => <option key={option} value={option}>{option}</option>)}
            </select>
          </label>
          <label>Sort
            <select value={sort} onChange={event => setSort(event.target.value as GoldCatalogueSort)}>
              <option value="rate-asc">₹/g · low to high</option>
              <option value="rate-desc">₹/g · high to low</option>
              <option value="price-asc">Price · low to high</option>
              <option value="price-desc">Price · high to low</option>
            </select>
          </label>
          <label>Stock
            <select value={stock} onChange={event => setStock(event.target.value as GoldCatalogueStockFilter)}>
              <option value="all">All</option>
              <option value="in_stock">In stock</option>
              <option value="out_of_stock">Out of stock</option>
            </select>
          </label>
          <label className="gc-check">
            <input type="checkbox" checked={dealsOnly} onChange={event => setDealsOnly(event.target.checked)}/>
            Deals only
          </label>
        </div>
        <button className="btn secondary gc-rates-toggle" type="button" onClick={() => setRatesOpen(open => !open)}>
          Rates {money(threshold)} / g
          <ChevronDown size={14} className={ratesOpen ? 'open' : ''}/>
        </button>
      </div>

      {ratesOpen && <div className="gc-rates">
        <label>Deal threshold ₹/g
          <input value={thresholdDraft} onChange={event => setThresholdDraft(event.target.value)} inputMode="decimal"/>
        </label>
        <label>Reference ₹/g
          <input value={referenceDraft} onChange={event => setReferenceDraft(event.target.value)} inputMode="decimal" title="Placeholder until Pune spot rate is wired"/>
        </label>
        <button className="btn primary" type="button" onClick={() => void saveSettings()}>Save</button>
        <p>Reference is manual for now. Later this becomes the live Pune 24K rate.</p>
      </div>}

      {rescanNote && <p className="fk-watch-rescan-note">{rescanNote}</p>}
      {error && <div className="gold-alert"><ShieldCheck size={17}/><span><b>Scan unavailable</b>{error}</span></div>}
      {data.message && !tabItems.length && <div className="fk-watch-empty"><BadgeIndianRupee size={28}/><b>{scanning ? 'Scan in progress' : 'No results yet'}</b><p>{data.message}</p></div>}
      {loading && !tabItems.length && data.status !== 'not_started'
        ? <div className="fk-watch-empty"><RefreshCw size={24} className="spin"/><b>Loading catalogue…</b></div>
        : tabItems.length > 0
          ? <div className="gold-card-grid">{tabItems.map(item => (
            <Card
              key={item.id}
              item={item}
              reference={reference}
              convertingId={convertingId}
              affiliateError={affiliateErrors[item.id]}
              onBuy={buy}
            />
          ))}</div>
          : !loading && <div className="fk-watch-empty"><BadgeIndianRupee size={28}/><b>No products in this tab</b><p>Scan to refresh {activeTabMeta.label.toLowerCase()} listings, or clear filters.</p></div>}
    </div>

    {drawerOpen && data.live && <>
      <button className="fk-scan-backdrop" type="button" aria-label="Close latest results" onClick={() => setDrawerOpen(false)}/>
      <aside className="fk-scan-drawer" aria-label="Latest results">
        <header>
          <div>
            <span>LATEST · {activeTabMeta.label.toUpperCase()}</span>
            <b>{data.live.status === 'failed' ? 'Scan failed' : waiting ? 'Waiting for next pass' : 'In progress'}</b>
            <p>
              {TABS.map((entry, index) => (
                <span key={entry.id}>
                  {index > 0 ? ' · ' : ''}
                  {entry.label} {laneChip(lanes?.[entry.id], now)}
                </span>
              ))}
            </p>
          </div>
          <button className="icon-btn" type="button" onClick={() => setDrawerOpen(false)} aria-label="Close latest results"><X size={16}/></button>
        </header>
        {!liveItems.length && scanning && <div className="fk-watch-empty"><RefreshCw size={24} className="spin"/><b>Checking products</b><p>Each tab updates on its own schedule.</p></div>}
        {liveItems.length > 0 && <div className="fk-scan-drawer-list">
          {liveItems.map(item => (
            <Card
              key={item.id}
              item={item}
              reference={reference}
              convertingId={convertingId}
              affiliateError={affiliateErrors[item.id]}
              onBuy={buy}
            />
          ))}
        </div>}
      </aside>
    </>}
  </section>;
}
