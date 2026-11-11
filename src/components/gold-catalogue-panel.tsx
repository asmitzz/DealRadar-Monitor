'use client';

import { useCallback, useEffect, useMemo, useState } from 'react';
import { ArrowUpRight, BadgeIndianRupee, RefreshCw, ShieldCheck, Ticket, X } from 'lucide-react';
import BlinkDealPanel from '@/components/blinkdeal-panel';
import { shouldSkipExtraPe } from '@/lib/affiliate-platforms';
import {
  DEFAULT_GOLD_CATALOGUE_SETTINGS,
  GOLD_CATALOGUE_LANES,
  QC_LANES,
  filterAndSortItems,
  isIndependentLane,
  itemMatchesLane,
  type GoldCatalogueCoupon,
  type GoldCatalogueItem,
  type GoldCatalogueLane,
  type GoldCatalogueLaneName,
  type GoldCatalogueSnapshot,
  type GoldCatalogueSort,
  type GoldCatalogueStockFilter,
} from '@/lib/gold-catalogue-watch';

type ResponseBody = GoldCatalogueSnapshot & { brands?: string[]; error?: string };

const AUTO_KEY = 'dealradar-gold-catalogue-auto';
const THRESHOLD_CACHE_KEY = 'dealradar-gold-catalogue-threshold';
const GOLD_RATE_POLL_MS = 5 * 60 * 1000;
const THRESHOLD_BELOW_MARKET = 0.07;
const DEFAULT_THRESHOLD = DEFAULT_GOLD_CATALOGUE_SETTINGS.maxRatePerGram;

function thresholdFromMarketRate(marketRate: number) {
  return Math.round(marketRate * (1 - THRESHOLD_BELOW_MARKET));
}

function readCachedThreshold(): number | null {
  if (typeof window === 'undefined') return null;
  const raw = window.localStorage.getItem(THRESHOLD_CACHE_KEY);
  const value = raw == null ? NaN : Number(raw);
  return Number.isFinite(value) && value > 0 ? value : null;
}

function writeCachedThreshold(rate: number) {
  if (!(rate > 0)) return;
  window.localStorage.setItem(THRESHOLD_CACHE_KEY, String(Math.round(rate)));
}

function resolveThreshold(settingsRate: number | null | undefined, cachedRate: number | null) {
  if (typeof settingsRate === 'number' && settingsRate > 0 && settingsRate !== DEFAULT_THRESHOLD) return settingsRate;
  if (cachedRate != null) return cachedRate;
  if (typeof settingsRate === 'number' && settingsRate > 0) return settingsRate;
  return DEFAULT_THRESHOLD;
}
const TABS: Array<{ id: GoldCatalogueLaneName; label: string; cadence: string }> = [
  { id: 'myntra', label: 'Myntra', cadence: 'Every 1 min' },
  { id: 'blinkit', label: 'Blinkit', cadence: 'Every 1 min' },
  { id: 'zepto', label: 'Zepto', cadence: 'Every 1 min' },
  { id: 'instamart', label: 'Instamart', cadence: 'Every 1 min' },
  { id: 'flipkart', label: 'Flipkart', cadence: 'Every 5 min' },
  { id: 'amazon', label: 'Amazon', cadence: 'Every 5 min' },
];

function anyLaneStatus(
  lanes: ResponseBody['lanes'] | undefined,
  names: GoldCatalogueLaneName[] | 'running' | 'waiting',
  status?: 'running' | 'waiting',
) {
  // Guard older 2-arg calls and bad payloads so the panel never crashes on load.
  const laneNames = Array.isArray(names) ? names : GOLD_CATALOGUE_LANES;
  const wanted = status ?? (names === 'running' || names === 'waiting' ? names : 'running');
  return laneNames.some(name => lanes?.[name]?.status === wanted);
}

function laneEnabled(data: ResponseBody, lane: GoldCatalogueLaneName) {
  return Boolean(data.controls?.enabled?.[lane]);
}

function groupActive(data: ResponseBody, names: GoldCatalogueLaneName[]) {
  return names.some(name => {
    const status = data.lanes?.[name]?.status;
    return laneEnabled(data, name) || status === 'running' || status === 'waiting';
  });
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

function CouponModal({ coupon, onClose }: { coupon: GoldCatalogueCoupon; onClose: () => void }) {
  const endsLabel = coupon.endsAt
    ? (() => {
      const ms = coupon.endsAt - Date.now();
      if (ms <= 0) return 'Ended';
      const hours = Math.max(1, Math.round(ms / 3_600_000));
      return hours < 48 ? `Ends in ${hours}h` : `Ends ${new Date(coupon.endsAt).toLocaleString('en-IN', { dateStyle: 'medium', timeStyle: 'short' })}`;
    })()
    : null;
  return <div className="gc-coupon-backdrop" onMouseDown={event => { if (event.target === event.currentTarget) onClose(); }}>
    <div className="gc-coupon-modal" role="dialog" aria-modal="true" aria-label="Coupon details">
      <header>
        <span className="gc-coupon-icon"><Ticket size={18}/></span>
        <button className="icon-btn" type="button" aria-label="Close coupon details" onClick={onClose}><X size={16}/></button>
      </header>
      <h3>Coupon {money(coupon.saving)} off</h3>
      {coupon.label && <p className="gc-coupon-label">{coupon.label}</p>}
      <div className="gc-coupon-code-pill">Use code <b>{coupon.code}</b> at checkout</div>
      {coupon.note && <p className="gc-coupon-note">{coupon.note}</p>}
      {endsLabel && <p className="gc-coupon-ends">{endsLabel}</p>}
      <div className="gc-coupon-warn"><b>Check before buying:</b> Verify that this coupon is available for your account and applied at checkout.</div>
      <small>The price shown already includes this coupon.</small>
    </div>
  </div>;
}

function Card({
  item,
  threshold,
  convertingId,
  affiliateError,
  onBuy,
  onOpenCoupon,
}: {
  item: GoldCatalogueItem;
  threshold: number;
  convertingId: string | null;
  affiliateError?: string;
  onBuy: (item: GoldCatalogueItem) => void;
  onOpenCoupon: (coupon: GoldCatalogueCoupon) => void;
}) {
  const coupon = item.coupon;
  const payable = item.payablePrice ?? coupon?.price ?? item.price;
  const rate = item.ratePerGram;
  const discountPct = item.discountPct ?? (item.mrp != null && item.price != null && item.mrp > item.price
    ? ((item.mrp - item.price) / item.mrp) * 100
    : null);
  const vsThreshold = rate != null && threshold > 0 ? ((rate - threshold) / threshold) * 100 : null;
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
        {vsThreshold != null && vsThreshold < 0 && <span className="below-reference">Below gold rate</span>}
        {item.isDeal && <span className="below-reference">Deal</span>}
      </div>
      {rate != null && <div className="gold-rate"><strong>{money(rate)}</strong><span>/ g</span></div>}
      {vsThreshold != null && <div className={`gold-reference ${vsThreshold <= 0 ? 'below' : 'above'}`}>
        {Math.abs(vsThreshold).toFixed(1)}% {vsThreshold <= 0 ? 'below' : 'above'} threshold
      </div>}
      <dl className="gold-price-breakdown">
        <div>
          <dt>Price</dt>
          <dd className={coupon && payable != null && item.price != null && payable < item.price ? 'strike' : undefined}>{money(item.price)}</dd>
        </div>
        {item.mrp != null && item.price != null && item.mrp > item.price && <div><dt>MRP</dt><dd className="strike">{money(item.mrp)}</dd></div>}
        {coupon && coupon.saving > 0 && <div className="coupon">
          <dt>
            <button type="button" className="gc-coupon-link" onClick={() => onOpenCoupon(coupon)}>
              <Ticket size={12}/>Coupon
            </button>
          </dt>
          <dd>−{money(coupon.saving)}</dd>
        </div>}
        {coupon && coupon.fee > 0 && <div className="fee"><dt>Fee</dt><dd>+{money(coupon.fee)}</dd></div>}
      </dl>
      <div className="gold-pay"><span>You pay</span><strong>{money(payable)}</strong></div>
      {coupon?.code && <div className="gold-coupon-code">Use code <b>{coupon.code}</b> at checkout.</div>}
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
  const [threshold, setThreshold] = useState(DEFAULT_THRESHOLD);
  const [convertingId, setConvertingId] = useState<string | null>(null);
  const [affiliateErrors, setAffiliateErrors] = useState<Record<string, string>>({});
  const [convertedLinks, setConvertedLinks] = useState<Record<string, string>>({});
  const [couponModal, setCouponModal] = useState<GoldCatalogueCoupon | null>(null);
  const lanes = data.live?.lanes ?? data.lanes;
  const activeLane = lanes?.[tab];

  const applyGoldDealThreshold = useCallback(async (signal?: AbortSignal) => {
    const response = await fetch('/api/gold-deals?limit=1&sort=rate&order=asc', { cache: 'no-store', signal });
    const body = await response.json() as { reference?: { goldPerPureGram?: number | null } | null; error?: string };
    if (!response.ok) throw new Error(body.error ?? 'Could not load today’s gold rate');
    const marketRate = body.reference?.goldPerPureGram;
    if (typeof marketRate !== 'number' || !(marketRate > 0)) throw new Error('Today’s gold rate is unavailable');
    const rounded = thresholdFromMarketRate(marketRate);
    writeCachedThreshold(rounded);
    setThreshold(rounded);
    const save = await fetch('/api/gold-catalogue-watch', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'settings', maxRatePerGram: rounded }),
      signal,
    });
    const saved = await save.json() as ResponseBody;
    if (!save.ok) throw new Error(saved.error ?? 'Could not save deal threshold');
    setData(current => ({ ...current, ...saved, brands: saved.brands ?? current.brands }));
    return rounded;
  }, []);

  const load = useCallback(async (signal?: AbortSignal) => {
    try {
      const response = await fetch('/api/gold-catalogue-watch', { cache: 'no-store', signal });
      const body = await response.json() as ResponseBody;
      if (!response.ok) throw new Error(body.error ?? 'Could not load the gold catalogue scan');
      setData(body);
      setThreshold(current => resolveThreshold(body.settings?.maxRatePerGram, readCachedThreshold() ?? current));
      setError('');
      const liveLanes = body.live?.lanes ?? body.lanes;
      const active = body.status === 'running' || body.status === 'waiting'
        || anyLaneStatus(liveLanes, GOLD_CATALOGUE_LANES, 'running')
        || anyLaneStatus(liveLanes, GOLD_CATALOGUE_LANES, 'waiting');
      if (active) setRescanning(false);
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
    const cached = readCachedThreshold();
    if (cached != null) setThreshold(cached);
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    const sync = async (announce: boolean) => {
      try {
        const rate = await applyGoldDealThreshold(controller.signal);
        if (announce) setRescanNote(`Deal threshold · ${money(rate)}/g · 7% below market · auto-updates every 5 min`);
      } catch {
        // Keep cached/saved threshold if the GoldDeal rate is temporarily down.
      }
    };
    void sync(true);
    const poll = window.setInterval(() => void sync(false), GOLD_RATE_POLL_MS);
    return () => {
      window.clearInterval(poll);
      controller.abort();
    };
  }, [applyGoldDealThreshold]);

  const scanning = rescanning || data.status === 'running' || anyLaneStatus(lanes, GOLD_CATALOGUE_LANES, 'running');
  const waiting = data.status === 'waiting' || anyLaneStatus(lanes, GOLD_CATALOGUE_LANES, 'waiting');
  const active = scanning || waiting;
  const qcActive = groupActive(data, QC_LANES) || anyLaneStatus(lanes, QC_LANES, 'running') || anyLaneStatus(lanes, QC_LANES, 'waiting');
  const qcScanning = anyLaneStatus(lanes, QC_LANES, 'running') || (rescanning && !isIndependentLane(tab));
  const tabRunning = activeLane?.status === 'running';
  const tabWaiting = activeLane?.status === 'waiting';
  const tabEnabled = laneEnabled(data, tab);
  const tabProgress = laneProgress(activeLane);
  const tabWait = laneSeconds(activeLane, now);
  const tabIndependent = isIndependentLane(tab);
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

  const startLanes = useCallback(async (lanesToStart: GoldCatalogueLaneName[], note: string) => {
    setAuto(true);
    window.localStorage.setItem(AUTO_KEY, 'on');
    setRescanning(true);
    setRescanNote('');
    try {
      const response = await fetch('/api/gold-catalogue-watch', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ lanes: lanesToStart }),
      });
      const body = await response.json() as { error?: string };
      if (!response.ok) throw new Error(body.error ?? 'Could not start the scan');
      setRescanNote(note);
      void load();
    } catch (caught) {
      setRescanNote(caught instanceof Error ? caught.message : 'Could not start the scan');
    } finally {
      setRescanning(false);
    }
  }, [load]);

  const stopLanes = useCallback(async (lanesToStop: GoldCatalogueLaneName[], note: string) => {
    setRescanNote('');
    try {
      const response = await fetch('/api/gold-catalogue-watch', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'stop', lanes: lanesToStop }),
      });
      const body = await response.json() as { error?: string; controls?: ResponseBody['controls'] };
      if (!response.ok) throw new Error(body.error ?? 'Could not stop the scan');
      const stillOn = GOLD_CATALOGUE_LANES.some(name => body.controls?.enabled?.[name]);
      if (!stillOn) {
        setAuto(false);
        window.localStorage.setItem(AUTO_KEY, 'off');
      }
      setRescanNote(note);
      void load();
    } catch (caught) {
      setRescanNote(caught instanceof Error ? caught.message : 'Could not stop the scan');
    }
  }, [load]);

  const rescanQc = useCallback(() => startLanes(QC_LANES, 'Blinkit / Zepto / Instamart scanning every 1 min.'), [startLanes]);
  const stopQc = useCallback(() => stopLanes(QC_LANES, 'Quick-commerce scanning stopped.'), [stopLanes]);
  const rescanLane = useCallback((lane: GoldCatalogueLaneName) => {
    const label = TABS.find(entry => entry.id === lane)?.label ?? lane;
    return startLanes([lane], `${label} scanning on its own schedule.`);
  }, [startLanes]);
  const stopLane = useCallback((lane: GoldCatalogueLaneName) => {
    const label = TABS.find(entry => entry.id === lane)?.label ?? lane;
    return stopLanes([lane], `${label} scanning stopped.`);
  }, [stopLanes]);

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

  const showQcStop = auto || qcActive;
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
          <p>QC every 1 min · Myntra / Flipkart / Amazon each have their own Scan/Stop</p>
        </div>
      </div>
      <div className="gc-hero-actions">
        <button className="btn primary" type="button" onClick={() => void rescanQc()} disabled={qcScanning || rescanning}>
          <RefreshCw size={15} className={qcScanning ? 'spin' : ''}/>{qcScanning ? 'QC scanning…' : 'Scan QC'}
        </button>
        {showQcStop && <button className="btn secondary fk-watch-stop" type="button" onClick={() => void stopQc()}>Stop QC</button>}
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
        <div className="gc-lane-strip-head">
          <div>
            <small>{activeTabMeta.label}{tabIndependent ? ' · own control' : ' · QC group'}</small>
            <b>{tabRunning ? `Scanning ${tabProgress}%` : tabWaiting && tabWait != null ? `Next in ${formatWait(tabWait)}` : activeLane?.status === 'complete' || tabEnabled ? 'Ready' : activeLane?.status === 'failed' || activeLane?.status === 'idle' ? 'Stopped' : needsSiteRestart && ['myntra', 'blinkit', 'zepto', 'instamart'].includes(tab) ? 'Needs restart' : 'Idle'}</b>
            <p>{tabRunning ? `${activeLane?.coverage?.checked ?? 0} / ${activeLane?.coverage?.total ?? 0} checked` : tabWaiting && tabWait != null ? `Auto-rescan in ${formatWait(tabWait)}` : needsSiteRestart && ['myntra', 'blinkit', 'zepto', 'instamart'].includes(tab) ? 'This scan started before site tabs were split. Stop, then Scan again.' : tabIndependent ? `${activeTabMeta.cadence} · start/stop here without affecting QC` : activeTabMeta.cadence}</p>
          </div>
          {tabIndependent ? <div className="gc-lane-actions">
            <button className="btn primary" type="button" onClick={() => void rescanLane(tab)} disabled={tabRunning || rescanning}>
              <RefreshCw size={14} className={tabRunning ? 'spin' : ''}/>{tabRunning ? 'Scanning…' : tabEnabled || tabWaiting ? 'Restart' : 'Scan'}
            </button>
            {(tabEnabled || tabRunning || tabWaiting) && <button className="btn secondary fk-watch-stop" type="button" onClick={() => void stopLane(tab)}>Stop</button>}
          </div> : null}
        </div>
        <div className="gc-lane-bar" aria-hidden>
          <i style={{ width: `${tabRunning ? tabProgress : tabWaiting ? 100 : activeLane?.status === 'complete' || tabEnabled ? 100 : 0}%` }}/>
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
      </div>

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
              threshold={threshold}
              convertingId={convertingId}
              affiliateError={affiliateErrors[item.id]}
              onBuy={buy}
              onOpenCoupon={setCouponModal}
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
              threshold={threshold}
              convertingId={convertingId}
              affiliateError={affiliateErrors[item.id]}
              onBuy={buy}
              onOpenCoupon={setCouponModal}
            />
          ))}
        </div>}
      </aside>
    </>}
    {couponModal && <CouponModal coupon={couponModal} onClose={() => setCouponModal(null)}/>}
  </section>;
}
