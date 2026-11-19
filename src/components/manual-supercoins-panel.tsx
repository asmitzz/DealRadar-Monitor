'use client';

import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import { ArrowUpRight, Bell, BellOff, CheckCircle2, Coins, Copy, Laptop, MessageCircle, Plus, RefreshCw, RotateCcw, Send, Server, ShieldCheck, Timer, Trash2, Watch, XCircle } from 'lucide-react';

type StockFilter = 'in-stock' | 'out-of-stock' | 'all';

type Deal = {
  productId: string;
  label: string;
  sourceShortUrl: string | null;
  productUrl: string;
  title: string | null;
  brand: string | null;
  imageUrl: string | null;
  price: number | null;
  coinAmount: number | null;
  supercoinPercentage: number | null;
  bannerText: string | null;
  hasBanner: boolean;
  eligible: boolean;
  inStock: boolean | null;
  stockDeliverableCount: number | null;
  stockChecked: number | null;
  stockCheckedAt: string | null;
  stockError: string | null;
  lastCheckedAt: string | null;
  /** When false, product is skipped in the scan loop (no eligibility/stock) and scanner Telegram is muted. Manual Post still works. Default true. */
  scanNotify?: boolean;
  /** When true, probe waits for 2 consecutive buyable passes before Telegram. Default false. */
  notifyDebounce?: boolean;
  affiliateUrl?: string | null;
  affiliateStatus?: 'pending' | 'ready' | 'failed' | null;
  earnlyAffiliateUrl?: string | null;
  earnlyAffiliateStatus?: 'pending' | 'ready' | 'failed' | 'skipped' | null;
};

type ResponseBody = {
  status?: string;
  stopped?: boolean;
  nextRunAt?: string | null;
  progress?: {
    checked: number;
    total: number;
    percent: number;
    label: string | null;
    withBanner: number;
    eligible: number;
    failed: number;
    active?: { workerId: string; productId: string; label: string }[];
  };
  workers?: { mac: number; vm: number; waiting: number } | null;
  coverage?: {
    total: number;
    withBanner: number;
    eligible: number;
    inStock?: number;
    outOfStock?: number;
  };
  pagination?: {
    page: number;
    pageSize: number;
    total: number;
    totalPages: number;
    stock: StockFilter;
  };
  affiliateProvider?: 'earnly' | 'extrape';
  items?: Deal[];
  latestScan?: {
    status: string;
    startedAt: string;
    completedAt: string | null;
    productsChecked: number;
    productsTotal?: number;
    productsWithBanner: number;
    productsEligible: number;
    productsFailed: number;
    progressLabel?: string | null;
    errorMessage: string | null;
  } | null;
  error?: string;
};

const AUTO_KEY = 'dealradar-manual-supercoin-auto';
const SCAN_BREAK_MS = 3_000;
const PAGE_SIZE = 50;

const money = (value: number) => new Intl.NumberFormat('en-IN', { style: 'currency', currency: 'INR', maximumFractionDigits: 0 }).format(value);

function secondsLeft(deadline: number, now: number) {
  return Math.max(0, Math.ceil((deadline - now) / 1000));
}

function workerPercents(mac: number, vm: number) {
  const assigned = mac + vm;
  if (assigned <= 0) return { mac: 50, vm: 50 };
  const macPercent = Math.round((mac / assigned) * 100);
  return { mac: macPercent, vm: 100 - macPercent };
}

function formatTimer(totalSeconds: number) {
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return `${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`;
}

function displayDealTitle(deal: Deal) {
  const candidates = [deal.title, deal.label, deal.productId].filter(Boolean) as string[];
  const isStub = (value: string) => /^(?:[AXI]|Item)\s+Store\s+Online\b/i.test(value)
    || /\bStore Online\s*-\s*Buy\b/i.test(value);
  return candidates.find(value => !isStub(value)) ?? deal.productId;
}

function preferredBuyLink(deal: Deal, preferred: 'earnly' | 'extrape') {
  const earnlyReady = deal.earnlyAffiliateStatus === 'ready' && Boolean(deal.earnlyAffiliateUrl);
  const extrapeReady = deal.affiliateStatus === 'ready' && Boolean(deal.affiliateUrl);
  if (preferred === 'earnly') {
    if (earnlyReady) return { url: deal.earnlyAffiliateUrl as string, source: 'Earnly' as const };
    if (extrapeReady) return { url: deal.affiliateUrl as string, source: 'ExtraPe' as const };
  } else {
    if (extrapeReady) return { url: deal.affiliateUrl as string, source: 'ExtraPe' as const };
    if (earnlyReady) return { url: deal.earnlyAffiliateUrl as string, source: 'Earnly' as const };
  }
  const fallback = deal.productUrl || deal.sourceShortUrl || '';
  return fallback ? { url: fallback, source: 'Flipkart' as const } : null;
}

export default function ManualSupercoinsPanel() {
  const [data, setData] = useState<ResponseBody>({ items: [] });
  const [loading, setLoading] = useState(true);
  const [starting, setStarting] = useState(false);
  const [adding, setAdding] = useState(false);
  const [error, setError] = useState('');
  const [note, setNote] = useState('');
  const [label, setLabel] = useState('');
  const [url, setUrl] = useState('');
  const [addOpen, setAddOpen] = useState(false);
  const [stockFilter, setStockFilter] = useState<StockFilter>('in-stock');
  const [page, setPage] = useState(1);
  const [auto, setAuto] = useState(true);
  const [now, setNow] = useState(() => Date.now());
  const [telegramPollRunning, setTelegramPollRunning] = useState(false);
  const [telegramPollBusy, setTelegramPollBusy] = useState(false);
  const [resettingNotify, setResettingNotify] = useState(false);
  const [affiliateProviderBusy, setAffiliateProviderBusy] = useState(false);
  const [postingProductId, setPostingProductId] = useState<string | null>(null);
  const [assigningWorkers, setAssigningWorkers] = useState(false);
  const [toast, setToast] = useState<{ kind: 'ok' | 'bad'; text: string } | null>(null);
  const toastTimer = useRef<number | null>(null);
  const seenRunning = useRef(false);
  const startingRef = useRef(false);
  const loadSeq = useRef(0);
  const loadAbortRef = useRef<AbortController | null>(null);
  const loadInFlight = useRef(false);
  const scanningRef = useRef(false);
  const pageRef = useRef(page);
  const stockFilterRef = useRef(stockFilter);
  pageRef.current = page;
  stockFilterRef.current = stockFilter;

  const scanning = data.status === 'running' || data.latestScan?.status === 'running' || starting;
  scanningRef.current = scanning;
  const waitDeadline = data.nextRunAt ? Date.parse(data.nextRunAt) : null;
  // Reflect server cooldown even if UI auto is off (Mac/VM scan-loop still runs).
  const waiting = !scanning && !data.stopped && (
    data.status === 'waiting' || Boolean(waitDeadline && waitDeadline > now)
  );
  const waitSeconds = waiting && waitDeadline && waitDeadline > now ? secondsLeft(waitDeadline, now) : null;
  const startingNext = !scanning && !waiting && !data.stopped && (
    starting || (auto && seenRunning.current && data.status === 'success')
  );

  const loadTelegramPoll = useCallback(async (signal?: AbortSignal) => {
    try {
      const response = await fetch('/api/telegram/poll', { cache: 'no-store', signal });
      const body = await response.json() as { running?: boolean; error?: string };
      if (!response.ok) throw new Error(body.error ?? 'Could not load Telegram listener status');
      setTelegramPollRunning(Boolean(body.running));
    } catch (caught) {
      if ((caught as Error).name === 'AbortError') return;
      // Non-fatal: scan UI still works without poller status.
    }
  }, []);

  const load = useCallback(async (signal?: AbortSignal, opts?: { page?: number; stock?: StockFilter }) => {
    if (loadInFlight.current && !opts) return;
    const seq = ++loadSeq.current;
    loadInFlight.current = true;
    const nextPage = opts?.page ?? pageRef.current;
    const nextStock = opts?.stock ?? stockFilterRef.current;
    try {
      const params = new URLSearchParams({
        page: String(nextPage),
        stock: nextStock,
        pageSize: String(PAGE_SIZE),
      });
      const response = await fetch(`/api/flipkart-manual-supercoins?${params}`, { cache: 'no-store', signal });
      const body = await response.json() as ResponseBody;
      if (!response.ok) throw new Error(body.error ?? 'Could not load manual SuperCoins watches');
      // Drop stale responses — overlapping polls used to re-apply an old "waiting" note.
      if (signal?.aborted || seq !== loadSeq.current) return;
      setData(body);
      // Only sync when the server clamped the page (avoids a refetch loop via setPage).
      if (body.pagination?.page != null && body.pagination.page !== nextPage) {
        pageRef.current = body.pagination.page;
        setPage(body.pagination.page);
      }
      setError('');
      if (body.status === 'running' || body.latestScan?.status === 'running') {
        startingRef.current = false;
        setStarting(false);
      } else if (body.stopped || body.status === 'stopped') {
        startingRef.current = false;
        setStarting(false);
      } else if (body.status === 'waiting') {
        startingRef.current = false;
        setStarting(false);
      } else if (body.latestScan?.status === 'success' || body.latestScan?.status === 'failed') {
        startingRef.current = false;
        setStarting(false);
      }
    } catch (caught) {
      if ((caught as Error).name === 'AbortError') return;
      if (seq !== loadSeq.current) return;
      setError(caught instanceof Error ? caught.message : 'Could not load manual SuperCoins watches');
    } finally {
      if (seq === loadSeq.current) {
        loadInFlight.current = false;
        setLoading(false);
      }
    }
  }, []);

  useEffect(() => {
    const saved = window.localStorage.getItem(AUTO_KEY);
    if (saved === 'off') setAuto(false);
  }, []);

  // Mount + page/stock changes only (not on every poll tick).
  useEffect(() => {
    loadAbortRef.current?.abort();
    const controller = new AbortController();
    loadAbortRef.current = controller;
    setLoading(true);
    void load(controller.signal, { page, stock: stockFilter });
    return () => controller.abort();
  }, [page, stockFilter, load]);

  // Local countdown only — catalogue poll is much slower; Telegram status is separate.
  useEffect(() => {
    const nowTimer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(nowTimer);
  }, []);

  useEffect(() => {
    const pollMs = scanning ? 8_000 : 20_000;
    const pollTimer = window.setInterval(() => {
      if (loadInFlight.current) return;
      void load();
    }, pollMs);
    return () => window.clearInterval(pollTimer);
  }, [scanning, load]);

  useEffect(() => {
    const controller = new AbortController();
    void loadTelegramPoll(controller.signal);
    const timer = window.setInterval(() => {
      void loadTelegramPoll();
    }, 60_000);
    return () => {
      controller.abort();
      window.clearInterval(timer);
    };
  }, [loadTelegramPoll]);

  const assignWorkers = useCallback(async (mode: 'mac' | 'vm') => {
    setAssigningWorkers(true);
    setError('');
    try {
      const response = await fetch('/api/flipkart-manual-supercoins', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'assign-workers', mode }),
      });
      const body = await response.json() as { error?: string };
      if (!response.ok) throw new Error(body.error ?? 'Could not update the split');
      await load();
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : 'Could not update the split');
    } finally {
      setAssigningWorkers(false);
    }
  }, [load]);

  const scan = useCallback(async (source: 'user' | 'auto' = 'user') => {
    if (startingRef.current) return;
    if (source === 'user') {
      setAuto(true);
      window.localStorage.setItem(AUTO_KEY, 'on');
    }
    startingRef.current = true;
    setStarting(true);
    setError('');
    setNote(source === 'auto' ? 'Starting next automatic scan…' : 'Starting scan…');
    try {
      const response = await fetch('/api/flipkart-manual-supercoins', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'scan' }),
      });
      const body = await response.json() as { started?: boolean; error?: string; nextRunAt?: string };
      if (response.status === 409 || response.status === 429) {
        startingRef.current = false;
        setStarting(false);
        if (source === 'user') setError(body.error ?? 'Scan is not available yet.');
        await load();
        return;
      }
      if (!response.ok) throw new Error(body.error ?? 'Scan failed');
      setNote('Scanning banners and pincode stock…');
      await load();
    } catch (caught) {
      startingRef.current = false;
      setStarting(false);
      if (source === 'user') {
        setError(caught instanceof Error ? caught.message : 'Scan failed');
        setNote('');
      }
    }
  }, [load]);

  useEffect(() => {
    if (scanning) {
      seenRunning.current = true;
      return;
    }
    if (!auto || data.stopped || !seenRunning.current) return;
    if (!waitDeadline || waitDeadline > Date.now()) return;
    void scan('auto');
  }, [auto, scanning, waitDeadline, now, scan, data.stopped]);

  useEffect(() => {
    if (!auto || scanning || waiting || loading || data.stopped) return;
    if (seenRunning.current) return;
    if ((data.items?.length ?? 0) === 0 && (data.coverage?.total ?? 0) === 0) return;
    // First visit with auto on: kick off a scan once watches exist.
    seenRunning.current = true;
    void scan('auto');
  }, [auto, scanning, waiting, loading, data.items, data.coverage?.total, data.stopped, scan]);

  const showToast = (kind: 'ok' | 'bad', text: string) => {
    if (toastTimer.current) window.clearTimeout(toastTimer.current);
    setToast({ kind, text });
    toastTimer.current = window.setTimeout(() => setToast(null), 3200);
  };

  const postToTelegram = async (deal: Deal) => {
    if (postingProductId) return;
    setPostingProductId(deal.productId);
    setError('');
    try {
      const response = await fetch('/api/flipkart-manual-supercoins', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'post-telegram', productId: deal.productId }),
      });
      const body = await response.json() as {
        posted?: boolean;
        reason?: string;
        error?: string;
        pins?: number;
        seller?: string | null;
      };
      if (body.posted) {
        showToast('ok', `Posted to Telegram · ${body.pins ?? 0} pins`);
        await load();
        return;
      }
      const reason = body.reason ?? '';
      if (reason === 'out_of_stock') {
        showToast('bad', 'Out of stock — not posted');
      } else if (reason === 'already_refreshing') {
        showToast('bad', 'Stock check already running — try again');
      } else if (reason === 'telegram_not_configured') {
        showToast('bad', 'Telegram is not configured');
      } else if (reason === 'no_seller') {
        showToast('bad', 'No seller match — not posted');
      } else {
        showToast('bad', body.error ?? 'Could not post to Telegram');
      }
      await load();
    } catch (caught) {
      showToast('bad', caught instanceof Error ? caught.message : 'Could not post to Telegram');
    } finally {
      setPostingProductId(null);
    }
  };

  const resetNotify = async () => {
    setResettingNotify(true);
    setError('');
    try {
      const response = await fetch('/api/flipkart-manual-supercoins', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'reset-notify' }),
      });
      const body = await response.json() as { count?: number; error?: string };
      if (!response.ok) throw new Error(body.error ?? 'Could not reset notify state');
      setNote(`Notify reset for ${body.count ?? 0} watches. Next scan can re-alert in-stock deals.`);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : 'Could not reset notify state');
    } finally {
      setResettingNotify(false);
    }
  };

  const setAffiliateProvider = async (provider: 'earnly' | 'extrape') => {
    if (data.affiliateProvider === provider || affiliateProviderBusy) return;
    setAffiliateProviderBusy(true);
    setError('');
    try {
      const response = await fetch('/api/flipkart-manual-supercoins', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'set-affiliate-provider', provider }),
      });
      const body = await response.json() as { affiliateProvider?: 'earnly' | 'extrape'; error?: string };
      if (!response.ok) throw new Error(body.error ?? 'Could not update affiliate provider');
      setData(current => ({ ...current, affiliateProvider: body.affiliateProvider ?? provider }));
      setNote(provider === 'earnly'
        ? 'Telegram Buy links will prefer Earnly (ExtraPe fallback).'
        : 'Telegram Buy links will prefer ExtraPe.');
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : 'Could not update affiliate provider');
    } finally {
      setAffiliateProviderBusy(false);
    }
  };

  const toggleTelegramPoll = async () => {
    setTelegramPollBusy(true);
    try {
      const response = await fetch('/api/telegram/poll', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: telegramPollRunning ? 'stop' : 'start' }),
      });
      const body = await response.json() as { running?: boolean; error?: string };
      if (!response.ok) throw new Error(body.error ?? 'Could not update Telegram listener');
      setTelegramPollRunning(Boolean(body.running));
      setNote(body.running
        ? 'Telegram locations listener is on. View locations will DM pins.'
        : 'Telegram locations listener is off.');
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : 'Could not update Telegram listener');
    } finally {
      setTelegramPollBusy(false);
    }
  };

  const stop = async () => {
    setAuto(false);
    window.localStorage.setItem(AUTO_KEY, 'off');
    seenRunning.current = false;
    startingRef.current = false;
    setStarting(false);
    setNote('Stopping…');
    try {
      const response = await fetch('/api/flipkart-manual-supercoins', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'stop' }),
      });
      const body = await response.json() as { error?: string; stopped?: boolean };
      if (!response.ok) throw new Error(body.error ?? 'Could not stop scan');
      setNote('Stopped. Automatic scanning is off.');
      // Force local state so the timer/button clear immediately.
      setData(current => ({
        ...current,
        status: 'stopped',
        stopped: true,
        nextRunAt: null,
        latestScan: current.latestScan
          ? { ...current.latestScan, status: current.latestScan.status === 'running' ? 'failed' : current.latestScan.status, errorMessage: 'Scan stopped.' }
          : current.latestScan,
      }));
      await load();
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : 'Could not stop scan');
    }
  };

  const add = async (event: FormEvent) => {
    event.preventDefault();
    setAdding(true);
    setNote('Checking banner…');
    try {
      const response = await fetch('/api/flipkart-manual-supercoins', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'add', label, url }),
      });
      const body = await response.json() as { added?: boolean; reason?: string; error?: string };
      if (!response.ok) throw new Error(body.reason ?? body.error ?? 'Could not add watch');
      setLabel('');
      setUrl('');
      setAddOpen(false);
      setNote('Added — banner found.');
      await load();
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : 'Could not add watch');
      setNote('');
    } finally {
      setAdding(false);
    }
  };

  const remove = async (productId: string) => {
    setAdding(true);
    try {
      const response = await fetch('/api/flipkart-manual-supercoins', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'remove', productId }),
      });
      const body = await response.json() as { error?: string };
      if (!response.ok) throw new Error(body.error ?? 'Could not remove watch');
      await load();
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : 'Could not remove watch');
    } finally {
      setAdding(false);
    }
  };

  const toggleScanNotify = async (deal: Deal) => {
    const next = deal.scanNotify === false;
    setAdding(true);
    try {
      const response = await fetch('/api/flipkart-manual-supercoins', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'set-scan-notify', productId: deal.productId, scanNotify: next }),
      });
      const body = await response.json() as { error?: string; scanNotify?: boolean };
      if (!response.ok) throw new Error(body.error ?? 'Could not update scan notify');
      setNote(next
        ? `Scan + alerts on for ${deal.label || deal.productId}.`
        : `Scan skipped + alerts muted for ${deal.label || deal.productId}. Manual Post still works.`);
      setError('');
      await load();
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : 'Could not update scan notify');
    } finally {
      setAdding(false);
    }
  };

  const toggleNotifyDebounce = async (deal: Deal) => {
    const next = deal.notifyDebounce !== true;
    setAdding(true);
    try {
      const response = await fetch('/api/flipkart-manual-supercoins', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'set-notify-debounce', productId: deal.productId, notifyDebounce: next }),
      });
      const body = await response.json() as { error?: string; notifyDebounce?: boolean };
      if (!response.ok) throw new Error(body.error ?? 'Could not update notify debounce');
      setNote(next
        ? `Debounce on for ${deal.label || deal.productId} — Telegram after 2 consecutive buyable passes.`
        : `Debounce off for ${deal.label || deal.productId} — Telegram on first buyable pass.`);
      setError('');
      await load();
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : 'Could not update notify debounce');
    } finally {
      setAdding(false);
    }
  };

  const copyBuyLink = async (deal: Deal) => {
    const link = preferredBuyLink(deal, data.affiliateProvider ?? 'earnly');
    if (!link) {
      setError('No buy link available for this watch.');
      return;
    }
    try {
      await navigator.clipboard.writeText(link.url);
      setNote(`Copied ${link.source} link for ${deal.label || deal.productId}.`);
      setError('');
    } catch {
      setError('Clipboard unavailable — copy failed.');
    }
  };

  const items = data.items ?? [];
  const coverage = data.coverage;
  const pagination = data.pagination;
  const inStockCount = coverage?.inStock ?? 0;
  const outOfStockCount = coverage?.outOfStock ?? 0;
  const withBannerCount = coverage?.withBanner ?? 0;
  const totalPages = pagination?.totalPages ?? 1;
  const currentPage = pagination?.page ?? page;
  const filteredTotal = pagination?.total ?? items.length;

  const changeStockFilter = (next: StockFilter) => {
    if (next === stockFilter) return;
    setStockFilter(next);
    setPage(1);
  };

  const goToPage = (next: number) => {
    const clamped = Math.min(totalPages, Math.max(1, next));
    if (clamped === page) return;
    setPage(clamped);
  };
  const progress = data.progress;
  const busy = scanning || waiting || startingNext;
  const progressPercent = progress?.percent ?? 0;
  const showStop = auto || scanning || waiting;
  const affiliateProvider = data.affiliateProvider ?? 'earnly';
  const timerLabel = scanning
    ? (progress ? `${progress.checked}/${progress.total}` : 'Running')
    : waiting && waitSeconds != null
      ? formatTimer(waitSeconds)
      : startingNext
        ? '…'
        : auto
          ? formatTimer(SCAN_BREAK_MS / 1000)
          : '—';
  // Live status line — never rely on sticky setNote for scan/wait (that froze at "29s").
  const statusLine = scanning
    ? (progress?.label
      ? `Scanning… ${progress.checked}/${progress.total} · ${progress.percent}%`
      : 'Scanning banners and pincode stock…')
    : data.stopped || data.status === 'stopped'
      ? 'Scanning stopped.'
      : waiting && waitSeconds != null
        ? `Scan complete. Next automatic scan in ${waitSeconds}s.`
        : waiting || startingNext
          ? 'Starting next automatic scan…'
          : data.latestScan?.status === 'failed' && data.latestScan.errorMessage
            ? data.latestScan.errorMessage
            : data.latestScan?.status === 'success'
              ? `Last scan complete · ${coverage?.withBanner ?? 0} banners · ${coverage?.inStock ?? 0} in stock`
              : null;
  const activeScans = progress?.active ?? [];
  const activeHostOrder = ['vm', 'mac', ...activeScans.map(row => row.workerId).filter(id => id !== 'vm' && id !== 'mac')];
  const activeHosts = [...new Set(activeHostOrder)].map(workerId => ({
    workerId,
    name: workerId === 'mac' ? 'Mac' : workerId === 'vm' ? 'VM' : workerId,
    rows: activeScans.filter(row => row.workerId === workerId),
  }));
  const activeByProduct = new Map(activeScans.map(row => [row.productId, row.workerId === 'mac' ? 'Mac' : row.workerId === 'vm' ? 'VM' : row.workerId]));
  const workerSplit = data.workers ?? null;
  const workerShare = workerPercents(workerSplit?.mac ?? 0, workerSplit?.vm ?? 0);
  const displayNote = statusLine ?? note;

  return <section className="fk-watch-catalogue">
    {toast && (
      <div className={`toast${toast.kind === 'bad' ? ' toast-bad' : ''}`}>
        {toast.kind === 'ok' ? <CheckCircle2 size={17}/> : <XCircle size={17}/>}
        {toast.text}
      </div>
    )}
    <header className="fk-watch-hero">
      <div className="fk-watch-icon"><Coins size={24}/></div>
      <div>
        <span>MANUAL SUPERCOINS</span>
        <h2>Hand-picked watches with yellow banners</h2>
        <p>Automatic scan every 3s after each run finishes. Checks SuperCoins banners and normal Flipkart pincode stock.</p>
      </div>
      <div className="fk-watch-actions">
        <div className="tabs" style={{ marginRight: 4 }} title="Which affiliate link Telegram Buy uses">
          <button
            type="button"
            className={affiliateProvider === 'earnly' ? 'tab active' : 'tab'}
            onClick={() => void setAffiliateProvider('earnly')}
            disabled={adding || affiliateProviderBusy}
          >
            Earnly
          </button>
          <button
            type="button"
            className={affiliateProvider === 'extrape' ? 'tab active' : 'tab'}
            onClick={() => void setAffiliateProvider('extrape')}
            disabled={adding || affiliateProviderBusy}
          >
            ExtraPe
          </button>
        </div>
        <button className="btn secondary" type="button" onClick={() => setAddOpen(open => !open)} disabled={adding}>
          <Plus size={15}/>{addOpen ? 'Close' : 'Add link'}
        </button>
        <button className="btn primary" type="button" onClick={() => void scan('user')} disabled={busy || loading || adding}>
          <RefreshCw size={15} className={scanning ? 'spin' : ''}/>
          {scanning ? 'Scanning…' : waiting && waitSeconds != null ? `Next ${formatTimer(waitSeconds)}` : startingNext ? 'Starting…' : 'Scan'}
        </button>
        {showStop && <button className="btn secondary fk-watch-stop" type="button" onClick={() => void stop()} disabled={adding}>
          {scanning ? 'Stop scan' : 'Stop auto'}
        </button>}
        <button
          className={`btn secondary${telegramPollRunning ? ' fk-watch-stop' : ''}`}
          type="button"
          onClick={() => void toggleTelegramPoll()}
          disabled={adding || telegramPollBusy}
          title="Turns the Telegram View locations DM listener on/off"
        >
          <MessageCircle size={15}/>
          {telegramPollBusy ? 'Updating…' : telegramPollRunning ? 'Telegram DM: On' : 'Telegram DM: Off'}
        </button>
        <button
          className="btn secondary"
          type="button"
          onClick={() => void resetNotify()}
          disabled={adding || resettingNotify || scanning}
          title="Clear previously_in_stock so the next scan can re-send Telegram alerts"
        >
          <RotateCcw size={15} className={resettingNotify ? 'spin' : ''}/>
          {resettingNotify ? 'Resetting…' : 'Reset alerts'}
        </button>
        <button className="btn secondary" type="button" onClick={() => void load()} disabled={loading || adding}>
          <RefreshCw size={15} className={loading && !scanning ? 'spin' : ''}/>Refresh
        </button>
      </div>
    </header>

    {addOpen && <form className="form" onSubmit={event => void add(event)} style={{ display: 'grid', gap: 12, padding: '16px 18px', border: '1px solid #e5e8f1', borderRadius: 12, background: '#fff' }}>
      <label>Label<input required value={label} onChange={event => setLabel(event.target.value)} placeholder="Titan Futurist" /></label>
      <label>Flipkart / short link<input required type="url" value={url} onChange={event => setUrl(event.target.value)} placeholder="https://fktr.in/… or Flipkart product URL" /></label>
      <div className="modal-actions">
        <button type="button" className="btn secondary" onClick={() => setAddOpen(false)}>Cancel</button>
        <button className="btn primary" type="submit" disabled={adding}>{adding ? 'Checking…' : 'Check banner & add'}</button>
      </div>
    </form>}

    <div className="fk-watch-summary">
      <div><small>With banner</small><strong>{withBannerCount}</strong></div>
      <div><small>Eligible &gt;50%</small><strong>{coverage?.eligible ?? 0}</strong></div>
      <div><small>In stock</small><strong>{inStockCount}</strong></div>
      <div><small>{scanning ? 'Scanned' : 'Next scan'}</small><strong>{timerLabel}</strong></div>
    </div>
    {scanning && progress && <div className="fk-watch-math"><span>{progress.label ?? `Checking ${progress.checked} of ${progress.total}`}</span><b>{progressPercent}%</b></div>}
    {workerSplit && <div className="fk-workers">
      <div className="fk-workers-head"><b>Worker distribution</b></div>
      <div className="fk-workers-cols">
        <div>
          <span><Laptop size={14}/>Mac</span>
          <strong>{workerShare.mac}%</strong>
          <small>{workerSplit.mac} products assigned</small>
        </div>
        <div>
          <span><Server size={14}/>VM</span>
          <strong>{workerShare.vm}%</strong>
          <small>{workerSplit.vm} products assigned</small>
        </div>
      </div>
      <div className="fk-workers-bar" aria-hidden="true">
        <i style={{ width: `${workerShare.mac}%` }}/>
        <i className="vm" style={{ width: `${workerShare.vm}%` }}/>
      </div>
      <div className="fk-workers-switch">
        <button type="button" onClick={() => void assignWorkers('vm')} disabled={assigningWorkers}>Switch all to VM</button>
        <button type="button" onClick={() => void assignWorkers('mac')} disabled={assigningWorkers}>Switch all to Mac</button>
      </div>
      <p>{workerSplit.waiting} still waiting. These buttons pin that waiting list. A product already scanning stays on the machine that claimed it.</p>
    </div>}
    {scanning && <div className="fk-scan-now">
      <b>Scanning now</b>
      {activeHosts.map(host => <div className="fk-scan-now-row" key={host.workerId}>
        <em>{host.name}</em>
        {host.rows.length
          ? host.rows.map(row => <span key={row.productId}>{row.label}</span>)
          : <span className="idle">waiting for the next product</span>}
      </div>)}
    </div>}
    {waiting && waitSeconds != null && <div className="fk-watch-math"><span>Next automatic scan</span><b>{formatTimer(waitSeconds)}</b></div>}
    {!scanning && !waiting && auto && <div className="fk-watch-math"><span>Auto scan</span><b>Every 3s</b></div>}
    <div className="feed-heading">
      <div className="tabs">
        <button type="button" className={stockFilter === 'in-stock' ? 'tab active' : 'tab'} onClick={() => changeStockFilter('in-stock')}>In stock · {inStockCount}</button>
        <button type="button" className={stockFilter === 'out-of-stock' ? 'tab active' : 'tab'} onClick={() => changeStockFilter('out-of-stock')}>Out of stock · {outOfStockCount}</button>
        <button type="button" className={stockFilter === 'all' ? 'tab active' : 'tab'} onClick={() => changeStockFilter('all')}>All · {withBannerCount}</button>
      </div>
      <span>{filteredTotal === 0 ? '0 shown' : `${(currentPage - 1) * PAGE_SIZE + 1}–${Math.min(currentPage * PAGE_SIZE, filteredTotal)} of ${filteredTotal}`}</span>
    </div>
    {displayNote && <p className="fk-watch-rescan-note">{displayNote}</p>}
    {error && <div className="gold-alert"><ShieldCheck size={17}/><span><b>Manual SuperCoins</b>{error}</span></div>}

    {loading && !items.length ? <div className="fk-watch-empty"><RefreshCw size={24} className="spin"/><b>Loading…</b></div>
      : !withBannerCount ? <div className="fk-watch-empty"><Watch size={28}/><b>No banner deals yet</b><p>Add a short link or product URL. It is saved only when the yellow SuperCoins banner is present.</p></div>
      : !items.length ? <div className="fk-watch-empty"><Watch size={28}/><b>{stockFilter === 'in-stock' ? 'No in-stock watches' : stockFilter === 'out-of-stock' ? 'No out-of-stock watches' : 'No watches'}</b><p>{stockFilter === 'in-stock' ? 'Run a scan, or switch to Out of stock / All.' : 'Try another stock filter.'}</p></div>
      : <div className="fk-watch-grid">
        {items.map(deal => {
          const scanningHost = activeByProduct.get(deal.productId);
          return <article className={scanningHost ? 'fk-watch-card fk-watch-scanning' : 'fk-watch-card'} key={deal.productId}>
          <div className="fk-watch-media">
            {deal.imageUrl
              // eslint-disable-next-line @next/next/no-img-element
              ? <img src={deal.imageUrl} alt={displayDealTitle(deal)} loading="lazy" referrerPolicy="no-referrer"/>
              : <Watch size={40}/>}
            {deal.eligible && <em className="fk-watch-eligible">SuperCoins eligible</em>}
          </div>
          <div className="fk-watch-body">
            <div className="fk-watch-kicker">
              <small>{deal.brand ?? 'FLIPKART WATCH'}</small>
              <span>
                {scanningHost && <em className="fk-watch-scanning-tag">{scanningHost}</em>}
                {deal.inStock === true && <em className="fk-watch-available">In stock</em>}
                {deal.inStock === false && <em className="fk-watch-unavailable">Out of stock</em>}
              </span>
            </div>
            <h3>{displayDealTitle(deal)}</h3>
            <div className="fk-watch-price"><strong>{deal.price != null ? money(deal.price) : '—'}</strong><span>Product price</span></div>
            <div className="fk-watch-coins">
              <Coins size={18}/>
              <div>
                <strong>{(deal.coinAmount ?? 0).toLocaleString('en-IN')} SuperCoins</strong>
                <span>{deal.bannerText ?? 'Banner present'}</span>
              </div>
            </div>
            <div className="fk-watch-math"><span>Cashback-to-price ratio</span><b>{deal.supercoinPercentage ?? 0}%</b></div>
            {deal.stockCheckedAt && <div className="fk-watch-math"><span>Pincode stock</span><b>{deal.inStock ? `${deal.stockDeliverableCount ?? 0} pins` : 'None'}</b></div>}
            {(() => {
              const link = preferredBuyLink(deal, affiliateProvider);
              return link ? (
                <div className="fk-watch-math">
                  <span>Buy link · {link.source}</span>
                  <b style={{ maxWidth: 140, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }} title={link.url}>
                    {link.url.replace(/^https?:\/\//, '')}
                  </b>
                </div>
              ) : null;
            })()}
          </div>
          <footer>
            <button type="button" className="fk-watch-availability" onClick={() => void remove(deal.productId)} disabled={busy || adding || Boolean(postingProductId)}>
              <Trash2 size={15}/>Remove
            </button>
            <button
              type="button"
              className="fk-watch-availability"
              onClick={() => void toggleScanNotify(deal)}
              disabled={busy || adding || Boolean(postingProductId)}
              title={deal.scanNotify === false
                ? 'Scan + Telegram alerts are off for this product — click to enable. Manual Post still works.'
                : 'Scan + Telegram alerts are on — click to skip this product in the scan loop (Manual Post still works)'}
            >
              {deal.scanNotify === false ? <BellOff size={15}/> : <Bell size={15}/>}
              {deal.scanNotify === false ? 'Scan alerts off' : 'Scan alerts on'}
            </button>
            <button
              type="button"
              className="fk-watch-availability"
              onClick={() => void toggleNotifyDebounce(deal)}
              disabled={busy || adding || Boolean(postingProductId)}
              title={deal.notifyDebounce
                ? 'Debounce on — Telegram after 2 consecutive buyable passes. Click to turn off.'
                : 'Debounce off — Telegram on first buyable pass. Click to require 2 consecutive passes.'}
            >
              <Timer size={15}/>
              {deal.notifyDebounce ? 'Debounce on' : 'Debounce off'}
            </button>
            <button
              type="button"
              className="fk-watch-availability"
              onClick={() => void copyBuyLink(deal)}
              disabled={adding || Boolean(postingProductId) || !preferredBuyLink(deal, affiliateProvider)}
              title="Copy the Telegram Buy link for the selected provider"
            >
              <Copy size={15}/>Copy link
            </button>
            <button
              type="button"
              className="fk-watch-availability"
              onClick={() => void postToTelegram(deal)}
              disabled={adding || Boolean(postingProductId)}
              title="Run a live pincode stock check, then post to Telegram only if in stock (ignores scan-alerts flag)"
            >
              <Send size={15}/>
              {postingProductId === deal.productId ? 'Checking…' : 'Post to Telegram'}
            </button>
            <button type="button" onClick={() => {
              const link = preferredBuyLink(deal, affiliateProvider);
              window.open(link?.url || deal.sourceShortUrl || deal.productUrl, '_blank', 'noopener,noreferrer');
            }} disabled={Boolean(postingProductId)}>
              Open link<ArrowUpRight size={16}/>
            </button>
          </footer>
        </article>;
        })}
      </div>}

    {totalPages > 1 && <div className="fk-watch-pager" role="navigation" aria-label="Catalogue pages">
      <button type="button" className="btn secondary" disabled={loading || currentPage <= 1} onClick={() => goToPage(currentPage - 1)}>
        Previous
      </button>
      <span>Page {currentPage} / {totalPages} · {PAGE_SIZE} per page</span>
      <button type="button" className="btn secondary" disabled={loading || currentPage >= totalPages} onClick={() => goToPage(currentPage + 1)}>
        Next
      </button>
    </div>}
  </section>;
}
