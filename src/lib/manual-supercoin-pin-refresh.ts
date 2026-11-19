import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  isAvailableSomewhere,
  readAvailabilitySignals,
} from './manual-supercoin-availability-probe';
import {
  matchSuperCoinBanner,
  readProductHtmlOffer,
  readProductPageSeller,
} from './flipkart-supercoins';
import {
  decideManualSupercoinViewPins,
  resolveManualSupercoinSeller,
  type StockPin,
} from './manual-supercoin-notify';
import {
  flipkartCookieHeader,
  getManualSupercoinWatch,
  manualSupercoinWatchPageUrl,
  updateManualSupercoinStockPinsOnly,
} from './manual-supercoin-watches';

const PDP_USER_AGENT = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const PAGE_FETCH_URL = 'https://www.flipkart.com/api/4/page/fetch';

function pageUriFromProductUrl(url: string): string | null {
  try {
    const parsed = new URL(url);
    const uri = `${parsed.pathname}${parsed.search}`;
    return uri.length > 1 ? uri : null;
  } catch {
    return null;
  }
}

async function probePageFetch(url: string, cookie: string): Promise<string> {
  const pageUri = pageUriFromProductUrl(url);
  if (!pageUri) throw new Error('bad pageUri');
  const response = await fetch(PAGE_FETCH_URL, {
    method: 'POST',
    headers: {
      Accept: '*/*',
      'Content-Type': 'application/json',
      'User-Agent': PDP_USER_AGENT,
      'X-User-Agent': `${PDP_USER_AGENT} FKUA/website/42/website/Desktop`,
      Origin: 'https://www.flipkart.com',
      Referer: url,
      Cookie: cookie,
    },
    body: JSON.stringify({
      pageUri,
      pageContext: { trackingContext: { context: {} }, networkSpeed: 10000 },
    }),
    signal: AbortSignal.timeout(25_000),
  });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  const payload = await response.json() as unknown;
  if (!payload || typeof payload !== 'object') throw new Error('empty page/fetch');
  const raw = JSON.stringify(payload);
  // Require buy-box CTAs — SuperCoins text alone is not enough (HTML fallback otherwise).
  if (!raw.includes('productActionButtonType')) {
    throw new Error('page/fetch missing buy-box signals');
  }
  return raw;
}

async function probeHtml(url: string, cookie: string): Promise<string> {
  const response = await fetch(url, {
    headers: { Accept: 'text/html', 'User-Agent': PDP_USER_AGENT, Cookie: cookie },
    redirect: 'follow',
    signal: AbortSignal.timeout(25_000),
  });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return response.text();
}

const SCRIPT = path.join(process.cwd(), 'scripts', 'flipkart-pincode-stock.py');
/** City-pin stock pass budget (was 25s — too tight under Flipkart lag). */
const STOCK_TIMEOUT_MS = Math.max(
  30_000,
  // page/fetch fallback (sellers empty stub) needs more headroom than sellers-only.
  Number(process.env.MANUAL_SUPERCOIN_STOCK_TIMEOUT_MS || '120000') || 120_000,
);

/** In-process dedupe so rapid View locations clicks don't stack stock workers. */
const refreshing = new Set<string>();
/** Shared promise so every View locations click gets the same finished result. */
const inFlight = new Map<string, Promise<ManualSupercoinPinRefreshResult>>();

type StockReport = {
  deliverableCount?: number;
  checked?: number;
  errorCount?: number;
  seller?: string | null;
  pageSeller?: string | null;
  hasBanner?: boolean | null;
  error?: string;
  complete?: boolean;
  earlyExit?: boolean;
  pinsPartial?: boolean;
  deliverable?: Array<{
    pincode?: string;
    place?: string;
    seller?: string | null;
    price?: number | null;
    delivery?: string | null;
  }>;
};

function stockPinsFromReport(report: StockReport): StockPin[] {
  return (report.deliverable ?? [])
    .filter(row => typeof row.pincode === 'string' && row.pincode.trim())
    .map(row => ({
      pincode: String(row.pincode),
      place: String(row.place || ''),
      seller: typeof row.seller === 'string' ? row.seller : null,
      price: typeof row.price === 'number' ? row.price : null,
      delivery: typeof row.delivery === 'string' ? row.delivery : null,
    }));
}

function killChildTree(child: ChildProcess | null) {
  if (!child?.pid || child.killed || child.exitCode != null) return;
  try { process.kill(child.pid, 'SIGTERM'); } catch { /* gone */ }
  try { process.kill(-child.pid, 'SIGTERM'); } catch { /* not group leader */ }
}

async function runNormalPincodeStock(url: string, output: string) {
  const workers = Math.max(1, Math.min(32, Number(process.env.MANUAL_SUPERCOIN_STOCK_WORKERS || '4') || 4));
  const cookie = await flipkartCookieHeader().catch(() => '');
  const env = cookie
    ? { ...process.env, FLIPKART_COOKIE: cookie }
    : { ...process.env };
  // Python stops gracefully and writes a partial report; Node kill is only a safety net.
  const maxSeconds = Math.max(20, Math.floor((STOCK_TIMEOUT_MS - 15_000) / 1000));
  return new Promise<'ok' | 'timeout'>((resolve, reject) => {
    const child = spawn('python3', [
      SCRIPT,
      url,
      '--workers', String(workers),
      '--channel', 'flipkart',
      '--output', output,
      '--max-seconds', String(maxSeconds),
    ], { cwd: process.cwd(), env });
    let stderr = '';
    let settled = false;
    let timedOut = false;
    const finish = (error?: Error, outcome: 'ok' | 'timeout' = 'ok') => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error) reject(error);
      else resolve(outcome);
    };
    const timer = setTimeout(() => {
      timedOut = true;
      killChildTree(child);
      // Prefer reading a partial report.json if Python flushed one before kill.
      finish(undefined, 'timeout');
    }, STOCK_TIMEOUT_MS);
    child.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString();
    });
    child.on('error', error => {
      finish(error);
    });
    child.on('close', code => {
      if (timedOut) {
        finish(undefined, 'timeout');
        return;
      }
      if (code === 0) {
        finish();
        return;
      }
      const message = stderr.trim().split('\n').filter(Boolean).at(-1) ?? 'Flipkart stock check failed.';
      finish(new Error(message.startsWith('Traceback') ? 'Flipkart stock check failed.' : message));
    });
  });
}

async function readStockReportIfPresent(output: string): Promise<StockReport | null> {
  try {
    return JSON.parse(await readFile(output, 'utf8')) as StockReport;
  } catch {
    return null;
  }
}

async function checkStock(url: string): Promise<StockReport> {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'manual-supercoin-pin-refresh-'));
  const output = path.join(directory, 'report.json');
  try {
    const outcome = await runNormalPincodeStock(url, output);
    const report = await readStockReportIfPresent(output);
    if (report) {
      if (outcome === 'timeout' && report.complete !== false) {
        report.complete = false;
        report.pinsPartial = true;
      }
      return report;
    }
    if (outcome === 'timeout') {
      throw new Error('Flipkart stock check took too long.');
    }
    throw new Error('Flipkart stock check failed.');
  } finally {
    await rm(directory, { recursive: true, force: true }).catch(() => undefined);
  }
}

export type ManualSupercoinPinRefreshResult =
  | {
      ok: true;
      productId: string;
      skipped?: false;
      inStock: boolean;
      pins: StockPin[];
      seller: string | null;
      checked: number;
      confidentOutOfStock: boolean;
    }
  | {
      ok: true;
      productId: string;
      skipped: true;
      reason: 'already_refreshing' | 'missing_watch' | 'missing_url';
    }
  | {
      ok: false;
      productId: string;
      error: string;
    };

/**
 * View locations / Post pin refresh:
 * 1) Caller shows cached pins (or Fetching / OOS) immediately.
 * 2) This pass probes PDP via page/fetch (+ HTML confirm) same as availability probe.
 * 3) Notify Me OR ineligible banner (text present but SuperCoins ≤50%) → stock_pins=[]
 *    (confident OOS). No banner text at all → still try 144 (thin PDP can miss widgets).
 * Never uses scan early-exit. Does not fire channel restock notifies.
 *
 * Concurrent callers share one in-flight promise.
 */
export async function refreshManualSupercoinPins(productId: string): Promise<ManualSupercoinPinRefreshResult> {
  return manualSupercoinPinRefreshPromise(productId);
}

/**
 * Prefer Flipkart page/fetch (same as availability probe); HTML can miss SuperCoins
 * widgets and falsely look OOS while Buy still works for a pin (e.g. 492001).
 * When page/fetch omits cashback text, confirm with HTML before deciding.
 */
async function probeViewLocationsAvailability(url: string, cookie: string) {
  let html = '';
  let source: 'page_fetch' | 'html' = 'page_fetch';
  try {
    html = await probePageFetch(url, cookie);
    if (!matchSuperCoinBanner(html)) {
      try {
        html = await probeHtml(url, cookie);
        source = 'html';
      } catch {
        source = 'page_fetch';
      }
    }
  } catch {
    html = await probeHtml(url, cookie);
    source = 'html';
  }
  // hasBanner / availableSomewhere come from readAvailabilitySignals (loot|Plus AND % > 50).
  const signals = readAvailabilitySignals(html);
  const offer = readProductHtmlOffer(html);
  const seller = readProductPageSeller(html) || offer.seller || null;
  return {
    availableSomewhere: isAvailableSomewhere(signals),
    hasBanner: signals.banner,
    /** Raw loot/Plus cashback text — may be ≤50% (not eligible). */
    bannerPresent: Boolean(matchSuperCoinBanner(html)),
    seller,
    notify: signals.notify,
    changeAddress: signals.changeAddress,
    source,
  };
}

async function runManualSupercoinPinRefresh(productId: string): Promise<ManualSupercoinPinRefreshResult> {
  refreshing.add(productId);
  try {
    const watch = await getManualSupercoinWatch(productId);
    if (!watch) {
      return { ok: true, productId, skipped: true, reason: 'missing_watch' };
    }
    const url = manualSupercoinWatchPageUrl(watch);
    if (!url) {
      return { ok: true, productId, skipped: true, reason: 'missing_url' };
    }

    try {
      let hasBanner = watch.hasBanner;
      let bannerSeller = watch.seller;
      let availableSomewhere: boolean | null = null;
      let bannerPresent = false;

      let notifyMe = false;
      try {
        const cookie = await flipkartCookieHeader();
        const probe = await probeViewLocationsAvailability(url, cookie);
        availableSomewhere = probe.availableSomewhere;
        hasBanner = probe.hasBanner;
        bannerPresent = probe.bannerPresent;
        bannerSeller = probe.seller ?? watch.seller;
        notifyMe = probe.notify;
        console.log(JSON.stringify({
          event: 'manual_supercoin_pin_refresh_probe',
          productId,
          availableSomewhere,
          hasBanner: probe.hasBanner,
          bannerPresent: probe.bannerPresent,
          notify: probe.notify,
          changeAddress: probe.changeAddress,
          source: probe.source,
        }));
      } catch (probeError) {
        // Keep stored banner/seller; still attempt the pin walk.
        console.log(JSON.stringify({
          event: 'manual_supercoin_pin_refresh_probe_failed',
          productId,
          error: probeError instanceof Error ? probeError.message : String(probeError),
        }));
      }

      // Confident not-buyable: Notify Me, or cashback text present but ≤50% (Tommy-style).
      // No banner text at all → still try 144 (thin PDP can omit widgets while Buy works).
      if (availableSomewhere === false && (notifyMe || bannerPresent)) {
        await updateManualSupercoinStockPinsOnly({
          productId,
          pins: [],
          pinsPartial: false,
          seller: bannerSeller ?? null,
        });
        return {
          ok: true,
          productId,
          inStock: false,
          pins: [],
          seller: bannerSeller ?? null,
          checked: 0,
          confidentOutOfStock: true,
        };
      }

      // Buyable (or probe failed / no banner text): full 144-pin pass.
      const stock = await checkStock(url);
      const allPins = stockPinsFromReport(stock);
      // Prefer >50% probe; Python stock.hasBanner is also >50% after the same gate.
      const stockHasBanner = Boolean(stock.hasBanner);
      const liveBanner = Boolean(hasBanner) || (availableSomewhere !== false && stockHasBanner);
      const liveBannerSeller = (stockHasBanner && stock.pageSeller)
        ? stock.pageSeller
        : (bannerSeller ?? watch.seller ?? stock.pageSeller ?? null);
      const seller = resolveManualSupercoinSeller({
        hasBanner: liveBanner,
        bannerSeller: liveBannerSeller,
        candidates: [liveBannerSeller, bannerSeller, watch.seller, stock.pageSeller, stock.seller, ...allPins.map(pin => pin.seller)],
      });
      const previousPins = stockPinsFromReport({ deliverable: Array.isArray(watch.stockPins) ? watch.stockPins : [] });
      const decision = decideManualSupercoinViewPins({
        previousPins,
        previousSeller: watch.seller,
        allPins,
        seller,
        pageSeller: typeof stock.pageSeller === 'string' ? stock.pageSeller : null,
        hasBanner: liveBanner,
        complete: stock.complete === true,
        checked: Number(stock.checked ?? 0),
        errors: Number(stock.errorCount ?? 0),
      });
      const checked = Number(stock.checked ?? 0);

      // PDP buyable (banner >50%, no Notify Me) but sellers/144 returned 0 pins —
      // never treat as confident OOS. That deleted the "Fetching…" DM while Buy still
      // worked (Fossil Fenmore RetailNet: availableSomewhere=true, pins=0).
      let pins = decision.pins;
      let inStock = decision.inStock;
      let persist = decision.persist;
      let confidentOutOfStock = decision.confidentOutOfStock;
      let decisionSeller = decision.seller;
      if (availableSomewhere === true && pins.length === 0) {
        confidentOutOfStock = false;
        persist = false;
        if (previousPins.length > 0) {
          pins = previousPins;
          inStock = true;
          decisionSeller = watch.seller ?? decision.seller;
        } else {
          inStock = false;
        }
        console.log(JSON.stringify({
          event: 'manual_supercoin_pin_refresh_buyable_empty_pins',
          productId,
          allPins: allPins.length,
          checked,
          seller: decisionSeller,
        }));
      }

      // View locations: persist ONLY when decideManualSupercoinViewPins says so.
      // keepPrevious (persist:false) must not re-save — that would bump
      // last_stock_available_pins_at even when the list did not change.
      if (persist) {
        await updateManualSupercoinStockPinsOnly({
          productId,
          pins,
          pinsPartial: stock.complete === false || stock.pinsPartial === true,
          seller: decisionSeller,
        });
      }

      return {
        ok: true,
        productId,
        inStock,
        pins,
        seller: decisionSeller,
        checked,
        confidentOutOfStock,
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      // Do not write stock/error columns on View locations failure.
      return { ok: false, productId, error: message };
    }
  } finally {
    refreshing.delete(productId);
  }
}

/** True while a View locations / pin refresh is already running for this product. */
export function isManualSupercoinPinRefreshInFlight(productId: string) {
  return inFlight.has(productId);
}

/** Shared in-flight refresh — View locations / Post join this instead of racing. */
export function manualSupercoinPinRefreshPromise(productId: string) {
  let pending = inFlight.get(productId);
  if (!pending) {
    pending = runManualSupercoinPinRefresh(productId).finally(() => {
      inFlight.delete(productId);
    });
    inFlight.set(productId, pending);
  }
  return pending;
}

export function scheduleManualSupercoinPinRefresh(
  productId: string,
  onDone?: (result: ManualSupercoinPinRefreshResult) => void | Promise<void>,
) {
  void manualSupercoinPinRefreshPromise(productId)
    .then(async result => {
      if (onDone) await onDone(result);
    })
    .catch(error => {
      console.error(JSON.stringify({
        event: 'manual_supercoin_pin_refresh_failed',
        productId,
        error: error instanceof Error ? error.message : String(error),
      }));
    });
}
