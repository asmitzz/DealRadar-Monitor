'use client';

import { useEffect, useMemo, useRef, useState } from 'react';
import { CheckCircle2, Coins, Flag, Loader2, MapPin, Radar, Search, Send, Sparkles, Square, Timer, XCircle } from 'lucide-react';
import XPostModal from '@/components/x-post-modal';

type Deliverable = {
  pincode: string;
  place: string;
  area?: string | null;
  address?: string | null;
  latitude?: number | null;
  longitude?: number | null;
  mapsUrl?: string | null;
  coordSource?: string | null;
  delivery: string | null;
  channel?: string | null;
  availability: string | null;
  seller: string | null;
  price: number | null;
};

function mapsHref(row: Pick<Deliverable, 'mapsUrl' | 'latitude' | 'longitude' | 'address' | 'area' | 'pincode' | 'place' | 'coordSource'>) {
  // Minutes / verified store pin — exact lat/lng. Never city-centroid (wrong locality).
  if (
    row.latitude != null
    && row.longitude != null
    && row.coordSource !== 'city-centroid'
    && row.coordSource !== 'pincode'
  ) {
    return `https://www.google.com/maps?q=${row.latitude.toFixed(6)},${row.longitude.toFixed(6)}`;
  }
  if (row.mapsUrl) return row.mapsUrl;
  const pin = String(row.pincode || '').trim();
  if (/^\d{6}$/.test(pin)) {
    const place = (row.place || row.address || row.area || '').trim();
    const query = place ? `${pin} ${place} India` : `${pin} India`;
    return `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(query)}`;
  }
  return null;
}

type Report = {
  title: string | null;
  pid: string;
  seller: string | null;
  price: number | null;
  checked: number;
  deliverableCount: number;
  errorCount: number;
  deliverable: Deliverable[];
  channel?: string;
  phase?: string;
  complete?: boolean;
};

type TabId = 'flipkart' | 'minutes';

type ScanProgress = {
  done: number;
  total: number;
  hits: number;
  errors: number;
  elapsedSec: number;
  pincode?: string | null;
  place?: string;
  area?: string | null;
  status?: string | null;
  delivery?: string | null;
  partial?: boolean;
  hit?: Deliverable | null;
};

type Eligibility = {
  state: 'checking' | 'eligible' | 'ineligible' | 'unknown';
  label: string;
  percentage?: number | null;
  /** Yellow-banner Fulfilled-by seller from the pasted PDP (lid kept). */
  seller?: string | null;
};

const money = (value: number) => new Intl.NumberFormat('en-IN', { style: 'currency', currency: 'INR', maximumFractionDigits: 0 }).format(value);

const isAbort = (caught: unknown) =>
  (caught instanceof DOMException && caught.name === 'AbortError')
  || (caught instanceof Error && /aborted|cancelled/i.test(caught.message));

function normalizeSellerKey(value: string | null | undefined) {
  return (value ?? '').replace(/\s+/g, '').toLowerCase();
}

/**
 * When SuperCoins is eligible on the pasted listing, only count pins for that
 * banner seller. Otherwise the UI mixes lid eligibility (e.g. HS + banner) with
 * pid-only buy-box stock (e.g. Titan, no banner) — Tommy false-positive.
 */
function reportForBannerSeller(report: Report, bannerSeller: string | null | undefined): Report {
  const wanted = normalizeSellerKey(bannerSeller);
  if (!wanted) return report;
  const deliverable = (report.deliverable ?? []).filter(
    row => normalizeSellerKey(row.seller) === wanted,
  );
  const sample = deliverable[0];
  return {
    ...report,
    seller: bannerSeller?.trim() || report.seller,
    price: sample?.price ?? report.price,
    deliverableCount: deliverable.length,
    deliverable,
  };
}

function appendLiveHit(
  current: Report | null,
  progress: ScanProgress,
  hit: Deliverable,
  channel: TabId,
  bannerSeller?: string | null,
): Report {
  // Deep-scan live stream: drop other-seller hits when SuperCoins banner seller is known.
  if (channel === 'flipkart' && bannerSeller && normalizeSellerKey(hit.seller) !== normalizeSellerKey(bannerSeller)) {
    return {
      title: current?.title ?? null,
      pid: current?.pid ?? '',
      seller: bannerSeller,
      price: current?.price ?? null,
      checked: Math.max(current?.checked ?? 0, progress.done),
      deliverableCount: current?.deliverableCount ?? 0,
      errorCount: progress.errors,
      deliverable: current?.deliverable ?? [],
      channel,
      phase: `${channel}-live`,
      complete: false,
    };
  }
  const existing = current?.deliverable ?? [];
  if (existing.some(row => row.pincode === hit.pincode)) {
    return {
      ...(current as Report),
      checked: Math.max(current?.checked ?? 0, progress.done),
      deliverableCount: existing.length,
      errorCount: progress.errors,
      phase: `${channel}-live`,
      complete: false,
    };
  }
  const deliverable = [hit, ...existing];
  return {
    title: current?.title ?? null,
    pid: current?.pid ?? '',
    seller: hit.seller ?? current?.seller ?? null,
    price: hit.price ?? current?.price ?? null,
    checked: progress.done,
    deliverableCount: deliverable.length,
    errorCount: progress.errors,
    deliverable,
    channel,
    phase: `${channel}-live`,
    complete: false,
  };
}

function progressHit(progress: ScanProgress, channel: TabId): Deliverable {
  const hit = progress.hit!;
  return {
    pincode: String(hit.pincode),
    place: hit.place || progress.place || '',
    area: hit.area ?? progress.area ?? null,
    address: hit.address ?? null,
    latitude: hit.latitude ?? null,
    longitude: hit.longitude ?? null,
    mapsUrl: hit.mapsUrl ?? mapsHref(hit),
    coordSource: hit.coordSource ?? null,
    delivery: hit.delivery ?? progress.delivery ?? null,
    channel: hit.channel ?? channel,
    availability: hit.availability ?? null,
    seller: hit.seller ?? null,
    price: hit.price ?? null,
  };
}

async function readNdjsonReport(
  response: Response,
  onProgress: (progress: ScanProgress) => void,
): Promise<Report> {
  if (!response.body) throw new Error('Flipkart did not stream pincode progress.');
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let report: Report | null = null;
  let streamError = '';

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    const lines = buffer.split('\n');
    buffer = lines.pop() ?? '';
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      let event: { type?: string; report?: Report; error?: string; hit?: Deliverable } & Partial<ScanProgress>;
      try {
        event = JSON.parse(trimmed) as typeof event;
      } catch {
        continue;
      }
      if (event.type === 'progress') {
        onProgress({
          done: Number(event.done ?? 0),
          total: Number(event.total ?? 0),
          hits: Number(event.hits ?? 0),
          errors: Number(event.errors ?? 0),
          elapsedSec: Number(event.elapsedSec ?? 0),
          pincode: event.pincode,
          place: event.place,
          area: event.area,
          status: event.status,
          delivery: event.delivery,
          partial: event.partial,
          hit: event.hit ?? null,
        });
      } else if (event.type === 'done' && event.report) {
        report = event.report;
      } else if (event.type === 'error') {
        streamError = event.error || 'Could not check pincode delivery';
      }
    }
  }

  if (report) return report;
  throw new Error(streamError || 'Flipkart did not return a pincode check.');
}

export default function FlipkartPincodeStockPanel() {
  const [url, setUrl] = useState('');
  const [sellerName, setSellerName] = useState('');
  const [tab, setTab] = useState<TabId>('flipkart');
  const [flipkartLoading, setFlipkartLoading] = useState(false);
  const [flipkartDeep, setFlipkartDeep] = useState(false);
  const [bannerProbe, setBannerProbe] = useState(false);
  const [minutesLoading, setMinutesLoading] = useState(false);
  const [stopping, setStopping] = useState(false);
  const [flipkartError, setFlipkartError] = useState('');
  const [minutesError, setMinutesError] = useState('');
  const [flipkartReport, setFlipkartReport] = useState<Report | null>(null);
  const [minutesReport, setMinutesReport] = useState<Report | null>(null);
  const [flipkartProgress, setFlipkartProgress] = useState<ScanProgress | null>(null);
  const [minutesProgress, setMinutesProgress] = useState<ScanProgress | null>(null);
  const [query, setQuery] = useState('');
  const [postOpen, setPostOpen] = useState(false);
  const [eligibility, setEligibility] = useState<Eligibility | null>(null);
  const [postingTelegram, setPostingTelegram] = useState(false);
  const [toast, setToast] = useState<{ kind: 'ok' | 'bad'; text: string } | null>(null);
  const eligibilityRequest = useRef(0);
  const scanRequest = useRef(0);
  const switchedToMinutes = useRef(false);
  const scanAbort = useRef<AbortController | null>(null);
  const toastTimer = useRef<number | null>(null);
  /** Live deep-scan filter — manual seller input wins over eligibility banner. */
  const bannerSellerRef = useRef<string | null>(null);

  const sellerLock = sellerName.trim() || (eligibility?.state === 'eligible' ? eligibility.seller?.trim() || '' : '');

  const flipkartDisplayReport = useMemo(() => {
    if (!flipkartReport) return null;
    if (sellerLock) {
      return reportForBannerSeller(flipkartReport, sellerLock);
    }
    return flipkartReport;
  }, [flipkartReport, sellerLock]);
  const activeReport = tab === 'flipkart' ? flipkartDisplayReport : minutesReport;
  const activeLoading = tab === 'flipkart' ? flipkartLoading : minutesLoading;
  const activeError = tab === 'flipkart' ? flipkartError : minutesError;
  const productReport = flipkartDisplayReport || minutesReport;
  const scanning = flipkartLoading || minutesLoading;
  const bannerSellerOos = Boolean(
    tab === 'flipkart'
    && sellerLock
    && flipkartReport
    && flipkartReport.deliverableCount > 0
    && (flipkartDisplayReport?.deliverableCount ?? 0) === 0,
  );

  const showToast = (kind: 'ok' | 'bad', text: string) => {
    if (toastTimer.current) window.clearTimeout(toastTimer.current);
    setToast({ kind, text });
    toastTimer.current = window.setTimeout(() => setToast(null), 3200);
  };

  const stopAllScans = async () => {
    setStopping(true);
    scanAbort.current?.abort();
    scanAbort.current = null;
    scanRequest.current += 1;
    setFlipkartLoading(false);
    setMinutesLoading(false);
    try {
      await fetch('/api/flipkart-pincode-stock/stop', { method: 'POST' });
    } catch {
      // best-effort kill
    } finally {
      setStopping(false);
    }
  };

  const postToTelegram = async () => {
    if (!url.trim() || postingTelegram || scanning || stopping) return;
    setPostingTelegram(true);
    try {
      const response = await fetch('/api/flipkart-manual-supercoins', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'post-telegram-url', url: url.trim() }),
      });
      const body = await response.json() as {
        posted?: boolean;
        reason?: string;
        error?: string;
        pins?: number;
      };
      if (body.posted) {
        showToast('ok', `Posted to Telegram · ${body.pins ?? 0} pins`);
        return;
      }
      const reason = body.reason ?? '';
      if (reason === 'out_of_stock') showToast('bad', 'Out of stock — not posted');
      else if (reason === 'already_refreshing') showToast('bad', 'Stock check already running — try again');
      else if (reason === 'telegram_not_configured') showToast('bad', 'Telegram is not configured');
      else if (reason === 'no_seller') showToast('bad', 'No seller match — not posted');
      else showToast('bad', body.error ?? 'Could not post to Telegram');
    } catch (caught) {
      showToast('bad', caught instanceof Error ? caught.message : 'Could not post to Telegram');
    } finally {
      setPostingTelegram(false);
    }
  };

  useEffect(() => {
    // Abort only this tab's in-flight fetch. Do NOT call the global /stop API here —
    // that pkills every flipkart-pincode-stock.py, so React Strict Mode remounts or a
    // duplicated tab would kill scans still running in other tabs.
    const release = () => {
      scanAbort.current?.abort();
      scanAbort.current = null;
    };
    window.addEventListener('pagehide', release);
    window.addEventListener('beforeunload', release);
    return () => {
      release();
      window.removeEventListener('pagehide', release);
      window.removeEventListener('beforeunload', release);
    };
  }, []);

  const beginRequest = () => {
    scanAbort.current?.abort();
    const abort = new AbortController();
    scanAbort.current = abort;
    const requestId = scanRequest.current + 1;
    scanRequest.current = requestId;
    return { abort, signal: abort.signal, requestId };
  };

  const checkEligibility = (signal: AbortSignal) => {
    const eligibilityId = eligibilityRequest.current + 1;
    eligibilityRequest.current = eligibilityId;
    const manualSeller = sellerName.trim();
    // Manual seller lock always wins for live deep-scan filtering.
    bannerSellerRef.current = manualSeller || null;
    setEligibility({ state: 'checking', label: 'Checking SuperCoins' });
    void fetch('/api/flipkart-supercoin-eligibility', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url }),
      signal,
    }).then(async response => {
      const body = await response.json() as Eligibility;
      if (eligibilityRequest.current !== eligibilityId) return;
      const next = body.state ? body : { state: 'unknown' as const, label: 'SuperCoins check failed' };
      if (!manualSeller) {
        bannerSellerRef.current = next.state === 'eligible' && next.seller ? next.seller : null;
      }
      setEligibility(next);
    }).catch(caught => {
      if (caught instanceof DOMException && caught.name === 'AbortError') return;
      if (eligibilityRequest.current === eligibilityId) {
        if (!manualSeller) bannerSellerRef.current = null;
        setEligibility({ state: 'unknown', label: 'SuperCoins check failed' });
      }
    });
  };

  const runFlipkart = async () => {
    if (!url.trim()) return;
    // Kill leftovers first so Flipkart is not starved by a stuck Minutes scan.
    await fetch('/api/flipkart-pincode-stock/stop', { method: 'POST' }).catch(() => undefined);
    const { signal, requestId } = beginRequest();
    switchedToMinutes.current = false;
    setTab('flipkart');
    setFlipkartDeep(false);
    setBannerProbe(false);
    setFlipkartLoading(true);
    setMinutesLoading(false);
    setFlipkartError('');
    setFlipkartReport(null);
    setFlipkartProgress(null);
    setQuery('');
    setPostOpen(false);
    checkEligibility(signal);

    try {
      const response = await fetch('/api/flipkart-pincode-stock', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          url,
          channel: 'flipkart',
          ...(sellerName.trim() ? { seller: sellerName.trim() } : {}),
        }),
        signal,
      });
      const body = await response.json() as Report & { error?: string };
      if (scanRequest.current !== requestId || signal.aborted) return;
      if (!response.ok) throw new Error(body.error ?? 'Could not check Flipkart delivery');
      setFlipkartReport(body);
      setMinutesReport(current => current ? {
        ...current,
        title: current.title || body.title,
        pid: current.pid || body.pid,
        seller: current.seller || body.seller,
        price: current.price ?? body.price,
      } : current);
    } catch (caught) {
      if (scanRequest.current !== requestId || isAbort(caught)) return;
      setFlipkartError(caught instanceof Error ? caught.message : 'Could not check Flipkart delivery');
    } finally {
      if (scanRequest.current === requestId) setFlipkartLoading(false);
    }
  };

  const runDeepScan = async () => {
    if (!url.trim()) return;
    await fetch('/api/flipkart-pincode-stock/stop', { method: 'POST' }).catch(() => undefined);
    const { signal, requestId } = beginRequest();
    switchedToMinutes.current = false;
    setTab('flipkart');
    setFlipkartDeep(true);
    setBannerProbe(false);
    setFlipkartLoading(true);
    setMinutesLoading(false);
    setFlipkartError('');
    setFlipkartReport(null);
    setFlipkartProgress(null);
    setQuery('');
    setPostOpen(false);
    checkEligibility(signal);

    try {
      const response = await fetch('/api/flipkart-pincode-stock', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          url,
          channel: 'flipkart',
          deep: true,
          stream: true,
          ...(sellerName.trim() ? { seller: sellerName.trim() } : {}),
        }),
        signal,
      });
      if (!response.ok) {
        const body = await response.json().catch(() => ({})) as { error?: string };
        throw new Error(body.error ?? 'Could not start Flipkart deep scan');
      }
      const body = await readNdjsonReport(response, progress => {
        if (scanRequest.current !== requestId || signal.aborted) return;
        setFlipkartProgress(progress);
        if (progress.hit?.pincode) {
          setFlipkartReport(current => appendLiveHit(
            current,
            progress,
            progressHit(progress, 'flipkart'),
            'flipkart',
            bannerSellerRef.current,
          ));
        } else {
          setFlipkartReport(current => current ? {
            ...current,
            checked: Math.max(current.checked, progress.done),
            errorCount: progress.errors,
          } : current);
        }
      });
      if (scanRequest.current !== requestId || signal.aborted) return;
      setFlipkartReport(body);
      setMinutesReport(current => current ? {
        ...current,
        title: current.title || body.title,
        pid: current.pid || body.pid,
        seller: current.seller || body.seller,
        price: current.price ?? body.price,
      } : current);
    } catch (caught) {
      if (scanRequest.current !== requestId || isAbort(caught)) return;
      setFlipkartError(caught instanceof Error ? caught.message : 'Could not finish Flipkart deep scan');
    } finally {
      // Keep flipkartDeep true after finish so empty-state copy still says all-India.
      if (scanRequest.current === requestId) setFlipkartLoading(false);
    }
  };

  const runBannerProbe = async () => {
    if (!url.trim()) return;
    await fetch('/api/flipkart-pincode-stock/stop', { method: 'POST' }).catch(() => undefined);
    const { signal, requestId } = beginRequest();
    switchedToMinutes.current = false;
    setTab('flipkart');
    setFlipkartDeep(false);
    setBannerProbe(true);
    setFlipkartLoading(true);
    setMinutesLoading(false);
    setFlipkartError('');
    setFlipkartReport(null);
    setFlipkartProgress(null);
    setQuery('');
    setPostOpen(false);
    checkEligibility(signal);

    try {
      const response = await fetch('/api/flipkart-pincode-stock', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          url,
          channel: 'banner',
          bannerProbe: true,
          stream: true,
          ...(sellerName.trim() ? { seller: sellerName.trim() } : {}),
        }),
        signal,
      });
      if (!response.ok) {
        const body = await response.json().catch(() => ({})) as { error?: string };
        throw new Error(body.error ?? 'Could not start banner probe');
      }
      const body = await readNdjsonReport(response, progress => {
        if (scanRequest.current !== requestId || signal.aborted) return;
        setFlipkartProgress(progress);
        if (progress.hit?.pincode) {
          setFlipkartReport(current => appendLiveHit(
            current,
            progress,
            progressHit(progress, 'flipkart'),
            'flipkart',
            bannerSellerRef.current,
          ));
        } else {
          setFlipkartReport(current => current ? {
            ...current,
            checked: Math.max(current.checked, progress.done),
            errorCount: progress.errors,
          } : current);
        }
      });
      if (scanRequest.current !== requestId || signal.aborted) return;
      setFlipkartReport(body);
    } catch (caught) {
      if (scanRequest.current !== requestId || isAbort(caught)) return;
      setFlipkartError(caught instanceof Error ? caught.message : 'Could not finish banner probe');
    } finally {
      if (scanRequest.current === requestId) setFlipkartLoading(false);
    }
  };

  const runMinutes = async () => {
    if (!url.trim()) return;
    await fetch('/api/flipkart-pincode-stock/stop', { method: 'POST' }).catch(() => undefined);
    const { signal, requestId } = beginRequest();
    switchedToMinutes.current = false;
    setTab('minutes');
    setMinutesLoading(true);
    setFlipkartLoading(false);
    setFlipkartDeep(false);
    setBannerProbe(false);
    setMinutesError('');
    setMinutesReport(null);
    setMinutesProgress(null);
    setQuery('');
    setPostOpen(false);
    checkEligibility(signal);

    try {
      const response = await fetch('/api/flipkart-pincode-stock', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ url, channel: 'minutes', stream: true }),
        signal,
      });
      if (!response.ok) {
        const body = await response.json().catch(() => ({})) as { error?: string };
        throw new Error(body.error ?? 'Could not check Minutes delivery');
      }
      const body = await readNdjsonReport(response, progress => {
        if (scanRequest.current !== requestId || signal.aborted) return;
        setMinutesProgress(progress);
        if (progress.hit?.pincode) {
          setMinutesReport(current => appendLiveHit(current, progress, progressHit(progress, 'minutes'), 'minutes'));
          if (!switchedToMinutes.current) {
            switchedToMinutes.current = true;
            setTab('minutes');
          }
        } else {
          setMinutesReport(current => current ? {
            ...current,
            checked: Math.max(current.checked, progress.done),
            errorCount: progress.errors,
          } : current);
        }
      });
      if (scanRequest.current !== requestId || signal.aborted) return;
      setMinutesReport(body);
    } catch (caught) {
      if (scanRequest.current !== requestId || isAbort(caught)) return;
      setMinutesError(caught instanceof Error ? caught.message : 'Could not check Minutes delivery');
    } finally {
      if (scanRequest.current === requestId) setMinutesLoading(false);
    }
  };

  const rows = useMemo(() => {
    const source = activeReport?.deliverable ?? [];
    const needle = query.trim().toLowerCase();
    const filtered = !needle ? source : source.filter(row =>
      `${row.pincode} ${row.place} ${row.area ?? ''} ${row.address ?? ''} ${row.delivery ?? ''} ${row.seller ?? ''} ${row.price ?? ''}`.toLowerCase().includes(needle));
    if (tab !== 'flipkart') return filtered;
    // Flipkart prices can vary by city — cheapest first makes the scan useful.
    return [...filtered].sort((left, right) => {
      if (left.price == null && right.price == null) return left.pincode.localeCompare(right.pincode);
      if (left.price == null) return 1;
      if (right.price == null) return -1;
      return left.price - right.price || left.pincode.localeCompare(right.pincode);
    });
  }, [query, activeReport, tab]);

  const flipkartPriceRange = useMemo(() => {
    if (tab !== 'flipkart' || !activeReport?.deliverable?.length) return null;
    const prices = activeReport.deliverable.map(row => row.price).filter((value): value is number => typeof value === 'number');
    if (!prices.length) return null;
    const low = Math.min(...prices);
    const high = Math.max(...prices);
    return low === high ? money(low) : `${money(low)} – ${money(high)}`;
  }, [tab, activeReport]);

  const places = useMemo(() => {
    const counts = new Map<string, number>();
    for (const row of activeReport?.deliverable ?? []) {
      const place = row.place || 'Unlabeled';
      counts.set(place, (counts.get(place) ?? 0) + 1);
    }
    return [...counts.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  }, [activeReport]);

  const minutesPercent = minutesProgress && minutesProgress.total > 0
    ? Math.min(100, Math.round((minutesProgress.done / minutesProgress.total) * 100))
    : 0;
  const flipkartPercent = flipkartProgress && flipkartProgress.total > 0
    ? Math.min(100, Math.round((flipkartProgress.done / flipkartProgress.total) * 100))
    : 0;

  const showMinutesLive = tab === 'minutes' && (minutesLoading || !!minutesReport);
  const flipkartSweep = flipkartDeep || bannerProbe;
  const showFlipkartSweepLive = tab === 'flipkart' && flipkartSweep && (flipkartLoading || !!flipkartProgress);
  const liveChecked = minutesProgress?.done ?? minutesReport?.checked ?? 0;
  const liveTotal = minutesProgress?.total ?? minutesReport?.checked ?? 0;
  const flipkartLiveChecked = flipkartProgress?.done ?? flipkartReport?.checked ?? 0;
  const flipkartLiveTotal = flipkartProgress?.total ?? flipkartReport?.checked ?? 0;
  const showFlipkartMap = tab === 'flipkart';
  const flipkartColSpan = showFlipkartMap ? 6 : 5;
  const minutesColSpan = 6;
  const flipkartQuickLoading = flipkartLoading && !flipkartSweep;

  return <section className="pin-stock">
    {toast && (
      <div className={`toast${toast.kind === 'bad' ? ' toast-bad' : ''}`}>
        {toast.kind === 'ok' ? <CheckCircle2 size={17}/> : <XCircle size={17}/>}
        {toast.text}
      </div>
    )}
    <div className="pin-stock-form">
      <label htmlFor="flipkart-product-url">Flipkart product URL</label>
      <div>
        <input
          id="flipkart-product-url"
          type="url"
          required
          value={url}
          onChange={event => setUrl(event.target.value)}
          placeholder="https://www.flipkart.com/..."
          disabled={scanning || stopping || postingTelegram}
        />
        <button
          className="btn primary"
          type="button"
          disabled={!url.trim() || scanning || stopping || postingTelegram}
          onClick={() => void runFlipkart()}
        >
          {flipkartQuickLoading ? <Loader2 size={15} className="spin"/> : <MapPin size={15}/>}
          {flipkartQuickLoading ? 'Flipkart…' : 'Check Flipkart'}
        </button>
        <button
          className="btn secondary"
          type="button"
          disabled={!url.trim() || scanning || stopping || postingTelegram}
          onClick={() => void runDeepScan()}
          title="Flipkart sellers API across every unique India pincode (~23,915)"
        >
          {flipkartLoading && flipkartDeep ? <Loader2 size={15} className="spin"/> : <Radar size={15}/>}
          {flipkartLoading && flipkartDeep ? 'Deep scan…' : 'Deep scan'}
        </button>
        <button
          className="btn secondary"
          type="button"
          disabled={!url.trim() || scanning || stopping || postingTelegram}
          onClick={() => void runBannerProbe()}
          title="page/fetch SuperCoins banner on metro + Tier C city pins (~3,000 from the all-India list)"
        >
          {flipkartLoading && bannerProbe ? <Loader2 size={15} className="spin"/> : <Flag size={15}/>}
          {flipkartLoading && bannerProbe ? 'Banner…' : 'Banner probe'}
        </button>
        <button
          className="btn secondary"
          type="button"
          disabled={!url.trim() || scanning || stopping || postingTelegram}
          onClick={() => void runMinutes()}
        >
          {minutesLoading ? <Loader2 size={15} className="spin"/> : <Timer size={15}/>}
          {minutesLoading ? 'Minutes…' : 'Check Minutes'}
        </button>
        <button
          className="btn secondary"
          type="button"
          disabled={!url.trim() || scanning || stopping || postingTelegram}
          onClick={() => void postToTelegram()}
          title="Run a live city-pin stock check, then post to Telegram only if in stock"
        >
          {postingTelegram ? <Loader2 size={15} className="spin"/> : <Send size={15}/>}
          {postingTelegram ? 'Posting…' : 'Post to Telegram'}
        </button>
        <button
          className="btn secondary pin-stock-stop"
          type="button"
          disabled={!scanning || stopping || postingTelegram}
          onClick={() => void stopAllScans()}
          title="Kill all Flipkart / Minutes scanner processes"
        >
          {stopping ? <Loader2 size={15} className="spin"/> : <Square size={14}/>}
          {stopping ? 'Stopping…' : 'Stop'}
        </button>
      </div>
      <label htmlFor="flipkart-seller-name">Seller name (optional)</label>
      <div>
        <input
          id="flipkart-seller-name"
          type="text"
          value={sellerName}
          onChange={event => {
            const next = event.target.value;
            setSellerName(next);
            bannerSellerRef.current = next.trim() || (
              eligibility?.state === 'eligible' && eligibility.seller ? eligibility.seller : null
            );
          }}
          placeholder="e.g. HSAtlastradeFashion — Flipkart / Deep / Banner lock to this seller"
          disabled={scanning || stopping || postingTelegram}
          autoComplete="off"
        />
      </div>
      <p>Check Flipkart: 144 city pins (sellers). Deep scan: sellers across ~23,915 India pins. Banner probe: SuperCoins banner on metro + Tier C city pins only (~3,000 from the all-India list). Optional seller locks hits. Minutes unchanged.</p>
    </div>

    {(flipkartLoading || flipkartReport || flipkartError || minutesLoading || minutesReport || minutesError) && <div className="pin-stock-tabs" role="tablist" aria-label="Delivery channels">
      <button type="button" role="tab" aria-selected={tab === 'flipkart'} className={tab === 'flipkart' ? 'active' : ''} onClick={() => setTab('flipkart')}>
        {bannerProbe ? 'Banner' : 'Flipkart'}
        {flipkartLoading ? <Loader2 size={12} className="spin"/> : flipkartReport ? <em>{flipkartReport.deliverableCount}</em> : null}
      </button>
      <button type="button" role="tab" aria-selected={tab === 'minutes'} className={tab === 'minutes' ? 'active' : ''} onClick={() => setTab('minutes')}>
        Flipkart Minutes
        {minutesLoading || minutesReport ? <em className={minutesLoading ? 'live' : undefined}>{minutesReport?.deliverableCount ?? minutesProgress?.hits ?? 0}</em> : null}
        {minutesLoading ? <Loader2 size={12} className="spin"/> : null}
      </button>
    </div>}

    {activeLoading && tab === 'flipkart' && !flipkartSweep && <div className="pin-stock-status" role="status">
      <Loader2 size={18} className="spin"/>
      <div>
        <b>Checking Flipkart</b>
        <span>Sellers API across city pincodes, with the Flipkart price at each hit. Usually under 15 seconds.</span>
      </div>
    </div>}

    {showFlipkartSweepLive && flipkartLoading && <div className="pin-stock-progress" role="status" aria-live="polite">
      <div className="pin-stock-progress-head">
        <Loader2 size={18} className="spin"/>
        <div>
          <b>{bannerProbe ? 'Banner probe' : 'Deep Flipkart scan'}</b>
          <span>
            {flipkartProgress
              ? `${flipkartProgress.done} / ${flipkartProgress.total} pins · ${flipkartReport?.deliverableCount ?? flipkartProgress.hits} hits · ${flipkartProgress.elapsedSec.toFixed(0)}s`
              : bannerProbe
                ? 'Starting metro + Tier C SuperCoins banner sweep…'
                : 'Starting all-India sellers sweep…'}
          </span>
        </div>
        <strong>{flipkartPercent}%</strong>
      </div>
      <div className="pin-stock-progress-bar" aria-hidden="true"><i style={{ width: `${flipkartPercent}%` }}/></div>
      {flipkartProgress?.pincode ? <p>
        <span>{flipkartProgress.pincode}</span>
        <span>{flipkartProgress.place || '—'}</span>
        <span className={flipkartProgress.status === 'deliverable' ? 'hit' : ''}>{flipkartProgress.status || 'checking'}</span>
      </p> : null}
    </div>}

    {showMinutesLive && minutesLoading && <div className="pin-stock-progress" role="status" aria-live="polite">
      <div className="pin-stock-progress-head">
        <Loader2 size={18} className="spin"/>
        <div>
          <b>Checking Flipkart Minutes</b>
          <span>
            {minutesProgress
              ? `${minutesProgress.done} / ${minutesProgress.total} pins · ${minutesReport?.deliverableCount ?? minutesProgress.hits} hits · ${minutesProgress.elapsedSec.toFixed(0)}s`
              : 'Starting store-area scan…'}
          </span>
        </div>
        <strong>{minutesPercent}%</strong>
      </div>
      <div className="pin-stock-progress-bar" aria-hidden="true"><i style={{ width: `${minutesPercent}%` }}/></div>
      {minutesProgress?.pincode ? <p>
        <span>{minutesProgress.pincode}</span>
        <span>{minutesProgress.place || '—'}</span>
        {minutesProgress.area ? <span>{minutesProgress.area}</span> : null}
        <span className={minutesProgress.status === 'deliverable' ? 'hit' : ''}>{minutesProgress.status || 'checking'}</span>
      </p> : null}
    </div>}

    {activeError && <div className="pin-stock-error" role="alert">{activeError}</div>}

    {(productReport || (tab === 'minutes' && minutesReport)) && <div className="pin-stock-results">
      {eligibility && <div className={'pin-supercoin ' + eligibility.state} role="status">
        <Coins size={22}/>
        <div>
          <small>{eligibility.state === 'eligible' ? 'Above 50%' : 'SuperCoins check'}</small>
          <b>{eligibility.state === 'eligible' ? `SuperCoins eligible · ${eligibility.percentage}%` : eligibility.label}</b>
          {eligibility.state !== 'unknown' && <span>{
            eligibility.state === 'eligible'
              ? (sellerLock
                ? `Seller lock ${sellerLock}. Pins below are only for this seller.`
                : 'Cashback is more than half the selling price.')
              : eligibility.state === 'checking'
                ? 'Reading the yellow banner on the logged-in page.'
                : 'The yellow banner is missing, or cashback is not more than half the price.'
          }</span>}
          {sellerName.trim() && eligibility.state !== 'eligible' && (
            <span>Manual seller lock: {sellerName.trim()}. Pins below are only for this seller.</span>
          )}
        </div>
      </div>}
      {!eligibility && sellerName.trim() && tab === 'flipkart' && <div className="pin-supercoin eligible" role="status">
        <Coins size={22}/>
        <div>
          <small>Seller lock</small>
          <b>{sellerName.trim()}</b>
          <span>Pins below are only for this seller.</span>
        </div>
      </div>}
      <header>
        <div><small>PRODUCT</small><h2>{(productReport || minutesReport)?.title || (productReport || minutesReport)?.pid || 'Scanning…'}</h2><p>{(productReport || minutesReport)?.seller || 'Seller unavailable'}{tab === 'flipkart' && flipkartPriceRange ? ` · ${flipkartPriceRange}` : (productReport || minutesReport)?.price != null ? ` · ${money((productReport || minutesReport)!.price!)}` : ''}</p></div>
        <div className="pin-stock-side">
          {activeReport && !minutesLoading && !flipkartLoading && <button className="btn primary" type="button" onClick={() => setPostOpen(true)}><Sparkles size={14}/>Generate X post</button>}
          {activeReport && <div className="pin-stock-count"><b>{activeReport.deliverableCount}</b><span>of {tab === 'minutes' && minutesLoading ? `${liveChecked}/${liveTotal}` : tab === 'flipkart' && flipkartLoading && flipkartSweep ? `${flipkartLiveChecked}/${flipkartLiveTotal}` : activeReport.checked} pincodes{((minutesLoading && tab === 'minutes') || (flipkartLoading && flipkartSweep && tab === 'flipkart')) ? ' · live' : activeReport.complete === false ? ' (partial)' : ''}</span></div>}
        </div>
      </header>

      {activeReport?.complete === false && !minutesLoading && tab === 'minutes' && <div className="pin-stock-status" role="status"><MapPin size={18}/><div><b>Partial Minutes scan</b><span>Stopped at the time budget so the UI stays responsive. Hits below are from the pins checked so far (metros first).</span></div></div>}
      {activeReport && places.length > 0 && <div className="pin-stock-places">{places.map(([place, count]) => <span key={place}>{place}<b>{count}</b></span>)}</div>}
      {activeReport && (activeReport.deliverableCount === 0 ? (!minutesLoading || tab !== 'minutes') && !(flipkartLoading && flipkartSweep && tab === 'flipkart') && <div className="pin-stock-status"><MapPin size={18}/><div><b>{bannerSellerOos ? 'Seller out of stock' : bannerProbe ? 'No SuperCoins banner' : `Not deliverable on ${tab === 'flipkart' ? 'Flipkart' : 'Minutes'}`}</b><span>{
        bannerSellerOos
          ? `${sellerLock} is locked, but none of the checked pins are deliverable for that seller (${flipkartReport?.deliverableCount ?? 0} pins belong to other sellers).`
          : tab === 'minutes'
            ? 'No seeded area under the checked pincodes returned Minutes delivery for this listing.'
            : bannerProbe
              ? 'None of the metro / Tier C city pins showed the yellow SuperCoins cashback banner for this listing.'
              : flipkartDeep
              ? 'None of the ~23,915 unique India pincodes returned Flipkart sellers delivery for this listing.'
              : 'None of the checked city pincodes can receive this listing on Flipkart right now.'
      }</span></div></div> : <>
        <div className="pin-stock-search"><Search size={15}/><input value={query} onChange={event => setQuery(event.target.value)} placeholder={tab === 'minutes' ? 'Filter by pincode, city, area, address or delivery' : bannerProbe ? 'Filter by pincode, city, seller or banner text' : 'Filter by pincode, city, seller, price or delivery'} aria-label="Filter pincode results"/></div>
        <div className="pin-stock-table-wrap">
          <table>
            <thead><tr><th>Pincode</th><th>Place</th>{tab === 'minutes' && <th>Area</th>}{tab === 'minutes' && <th>Address</th>}{tab === 'flipkart' && <th>Seller</th>}{tab === 'flipkart' && <th>Price</th>}<th>{bannerProbe ? 'Banner' : 'Delivery'}</th>{(tab === 'minutes' || showFlipkartMap) && <th>Map</th>}</tr></thead>
            <tbody>
              {rows.map((row, index) => {
                const href = (tab === 'minutes' || showFlipkartMap) ? mapsHref(row) : null;
                return <tr key={row.pincode} className={((minutesLoading && tab === 'minutes') || (flipkartLoading && flipkartSweep && tab === 'flipkart')) && index === 0 ? 'pin-stock-new' : undefined}>
                <td>{row.pincode}</td>
                <td>{row.place || '—'}</td>
                {tab === 'minutes' && <td>{row.area || '—'}</td>}
                {tab === 'minutes' && <td className="pin-stock-address">{row.address || '—'}{row.latitude != null && row.longitude != null ? <small>{row.latitude.toFixed(4)}, {row.longitude.toFixed(4)}{row.coordSource ? ` · ${row.coordSource}` : ''}</small> : null}</td>}
                {tab === 'flipkart' && <td>{row.seller || '—'}</td>}
                {tab === 'flipkart' && <td className="pin-stock-price">{row.price != null ? money(row.price) : '—'}</td>}
                <td>{row.delivery || 'Deliverable'}</td>
                {(tab === 'minutes' || showFlipkartMap) && <td>{href ? <a className="pin-stock-maps" href={href} target="_blank" rel="noreferrer">Maps</a> : '—'}</td>}
              </tr>;
              })}
              {rows.length === 0 && <tr><td colSpan={tab === 'minutes' ? minutesColSpan : flipkartColSpan}>No pincodes match that filter.</td></tr>}
            </tbody>
          </table>
        </div>
      </>)}
    </div>}

    {activeReport && postOpen && <XPostModal report={activeReport} productUrl={url} onClose={() => setPostOpen(false)} />}
  </section>;
}
