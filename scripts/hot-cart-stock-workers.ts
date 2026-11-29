/**
 * Dynamic Hot cart stock workers (`/api/5/cart`).
 *
 * Uses the same DB `probe_worker` shards (worker-1..N) so products stay
 * shiftable via rebalance / manual UPDATE.
 *
 * Usage:
 *   npx tsx --env-file=.env scripts/hot-cart-stock-workers.ts --workers=5
 *   npx tsx --env-file=.env scripts/hot-cart-stock-workers.ts --workers=10 --rebalance
 *   npx tsx --env-file=.env scripts/hot-cart-stock-workers.ts --workers=6 --interval-ms=1000
 *   npx tsx --env-file=.env scripts/hot-cart-stock-workers.ts --stop
 *
 * Ctrl+C / --stop → aborts every in-process worker loop (does NOT touch
 * dealradar-probe-* pm2 page_fetch processes).
 *
 * Per worker: sequential SKU pass (concurrency=1), no inter-SKU delay.
 * `--interval-ms` = pause after a full round only (default 0).
 *
 * Optional per-worker cookies: `WORKER_COOKIE_1`..`WORKER_COOKIE_N`.
 * Auth/invalid cookie → guest fallback for that worker. Logged-in OOS → best-effort CART_REMOVE.
 * Cart IN → re-read DB has_banner (+ eligible) → claim + Telegram (+ auto-buy event).
 * Cart OOS → edit live TG caption (probe flicker path) + auto-buy cancel; 429/err → skip.
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { publishExtensionAutoBuyEvent } from '../src/lib/extension-auto-buy';
import { flipkartCanonicalProductUrl } from '../src/lib/flipkart-supercoins';
import {
  classifyCartHttpResponse,
  clampHotWorkerCount,
  decideDbAlertGate,
  HOT_CART_REPORT_FILE,
  HOT_CART_WORKER_MAX,
  isHotCartWorkerProcessCommand,
  shouldAttemptHotCartOosEdit,
  shouldCartRemoveOnOos,
  shouldClearNotifyClaimOnTelegramFail,
  type HotCartReport,
  type HotCartSkuReport,
  workerIdsForCount,
} from '../src/lib/hot-cart-stock';
import { resolveWorkerCartCookie } from '../src/lib/hot-cart-stock-cookie';
import { ensureManualSupercoinAffiliate } from '../src/lib/manual-supercoin-affiliate';
import { maybeConfirmOrRetractManualSupercoinFlicker } from '../src/lib/manual-supercoin-flicker-confirm';
import {
  decideManualSupercoinStockNotify,
  formatManualSupercoinStockTelegramMessage,
  isBrillareManualSupercoinWatch,
  notifyManualSupercoinStockIfConfigured,
} from '../src/lib/manual-supercoin-notify';
import {
  claimManualSupercoinStockNotify,
  clearManualSupercoinStockNotified,
  getManualSupercoinAffiliateProvider,
  markManualSupercoinStockNotified,
  readyAffiliateBuyUrlForManualSupercoinWatch,
  setManualSupercoinTelegramMessageId,
  shouldSendManualScanTelegram,
  updateManualSupercoinStock,
} from '../src/lib/manual-supercoin-watches';
import { db } from '../src/lib/db';

type CartItem = {
  worker: string;
  productId: string;
  listingId: string;
  title: string | null;
  label: string | null;
  brand: string | null;
  seller: string | null;
  price: number | null;
  coinAmount: number | null;
  supercoinPercentage: number | null;
  imageUrl: string | null;
  telegramPhotoFileId: string | null;
  telegramPhotoSourceUrl: string | null;
  productUrl: string | null;
  sourceShortUrl: string | null;
  hasBanner: boolean;
  eligible: boolean;
  previouslyInStock: boolean;
  lastStockNotifiedAt: string | null;
  lastTelegramMessageId: number | null;
  scanNotify: boolean;
};

const CART_URL = 'https://www.flipkart.com/api/5/cart';
const CART_REMOVE_URL = 'https://2.rome.api.flipkart.com/api/1/action/view';
const UA =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';
const FKUA = `${UA} FKUA/website/42/website/Desktop`;
const PID_FILE = path.join(process.cwd(), '.dealradar', 'hot-cart-stock-workers.pid');
const REPORT_PATH = path.join(process.cwd(), HOT_CART_REPORT_FILE);
const REPORT_DIR = path.join(process.cwd(), '.dealradar');
const SKIP_LOG_COOLDOWN_MS = 60_000;

type RuntimeStats = { ok: number; oos: number; r429: number; err: number; tg: number };

type ReportState = {
  startedAt: string;
  /** Pause after each full sequential round (0 = immediate next round). */
  intervalMs: number;
  dryRun: boolean;
  workers: number;
  /** False when any worker still has a configured Flipkart cookie. */
  guest: boolean;
  stats: RuntimeStats;
  shards: Map<string, { products: number; concurrency: number; skus: Map<string, HotCartSkuReport> }>;
  skipLogAt: Map<string, number>;
};

type WorkerCookieState = {
  /** Cookie used for CART_REMOVE; cleared on guest fallback so OOS never removes with a stale session. */
  removeCookie: string | null;
  /** Cookie used for cart stock checks; null = guest. */
  checkCookie: string | null;
};

function ensureSku(
  state: ReportState,
  worker: string,
  item: Pick<CartItem, 'productId' | 'listingId' | 'title'>,
): HotCartSkuReport {
  const shard = state.shards.get(worker);
  if (!shard) {
    throw new Error(`missing shard ${worker}`);
  }
  let sku = shard.skus.get(item.productId);
  if (!sku) {
    sku = {
      productId: item.productId,
      listingId: item.listingId,
      title: item.title,
      lastOutcome: 'unknown',
      lastMs: null,
      lastAt: null,
      inCount: 0,
      oosCount: 0,
      r429Count: 0,
      errCount: 0,
      lastSkipReason: null,
    };
    shard.skus.set(item.productId, sku);
  }
  return sku;
}

function writeReport(state: ReportState, status: HotCartReport['status']): void {
  const report: HotCartReport = {
    status,
    updatedAt: new Date().toISOString(),
    startedAt: state.startedAt,
    intervalMs: state.intervalMs,
    guest: state.guest,
    dryRun: state.dryRun,
    workers: state.workers,
    pid: process.pid,
    stats: { ...state.stats },
    shards: [...state.shards.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([worker, shard]) => ({
        worker,
        products: shard.products,
        concurrency: shard.concurrency,
        skus: [...shard.skus.values()].sort((a, b) => a.productId.localeCompare(b.productId)),
      })),
  };
  fs.mkdirSync(REPORT_DIR, { recursive: true });
  fs.writeFileSync(REPORT_PATH, `${JSON.stringify(report, null, 2)}\n`);
}

function shouldLogSkip(state: ReportState, productId: string, reason: string): boolean {
  const key = `${productId}:${reason}`;
  const now = Date.now();
  const prev = state.skipLogAt.get(key) || 0;
  if (now - prev < SKIP_LOG_COOLDOWN_MS) return false;
  state.skipLogAt.set(key, now);
  return true;
}

function argNum(name: string, fallback: number): number {
  const hit = process.argv.find(a => a.startsWith(`--${name}=`));
  if (!hit) return fallback;
  const n = Number(hit.slice(name.length + 3));
  return Number.isFinite(n) ? n : fallback;
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(new DOMException('aborted', 'AbortError'));
      return;
    }
    const onAbort = () => {
      clearTimeout(t);
      reject(new DOMException('aborted', 'AbortError'));
    };
    const t = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

function readProcessCommand(pid: number): string | null {
  try {
    return execFileSync('ps', ['-p', String(pid), '-o', 'command='], {
      encoding: 'utf8',
      timeout: 3_000,
    }).trim();
  } catch {
    return null;
  }
}

async function stopExisting(): Promise<void> {
  if (!fs.existsSync(PID_FILE)) {
    console.log(JSON.stringify({ event: 'hot_cart_workers_stop', ok: true, reason: 'no_pid_file' }));
    return;
  }
  const raw = fs.readFileSync(PID_FILE, 'utf8').trim();
  const pid = Number(raw);
  if (!Number.isFinite(pid) || pid <= 0) {
    fs.unlinkSync(PID_FILE);
    console.log(JSON.stringify({ event: 'hot_cart_workers_stop', ok: true, reason: 'bad_pid' }));
    return;
  }
  const cmd = readProcessCommand(pid);
  if (!isHotCartWorkerProcessCommand(cmd)) {
    try {
      fs.unlinkSync(PID_FILE);
    } catch {
      /* ignore */
    }
    console.log(JSON.stringify({
      event: 'hot_cart_workers_stop',
      ok: true,
      reason: 'pid_not_hot_cart_worker',
      pid,
      command: cmd?.slice(0, 160) ?? null,
    }));
    return;
  }
  try {
    process.kill(pid, 'SIGTERM');
    console.log(JSON.stringify({ event: 'hot_cart_workers_stop', ok: true, pid, signal: 'SIGTERM' }));
  } catch (e: any) {
    console.log(JSON.stringify({
      event: 'hot_cart_workers_stop',
      ok: false,
      pid,
      error: String(e?.message || e).slice(0, 200),
    }));
  }
  try {
    fs.unlinkSync(PID_FILE);
  } catch {
    /* ignore */
  }
}

/** Spread Hot-band watches (worker-1..15) evenly onto worker-1..N. Rest 16-19 untouched. */
async function rebalanceHotToN(n: number): Promise<void> {
  const targets = workerIdsForCount(n);
  const { rows } = await db.query<{ product_id: string }>(
    `SELECT product_id
     FROM flipkart_manual_supercoin_watches
     WHERE probe_worker IS NOT NULL
       AND probe_worker ~ '^worker-([1-9]|1[0-5])$'
     ORDER BY product_id`,
  );
  if (!rows.length) {
    console.log(JSON.stringify({ event: 'hot_cart_rebalance', moved: 0, workers: n }));
    return;
  }
  const client = await db.connect();
  try {
    await client.query('BEGIN');
    for (let i = 0; i < rows.length; i++) {
      const w = targets[i % targets.length]!;
      await client.query(
        `UPDATE flipkart_manual_supercoin_watches
         SET probe_worker = $2, updated_at = now()
         WHERE product_id = $1`,
        [rows[i]!.product_id, w],
      );
    }
    await client.query('COMMIT');
  } catch (e) {
    await client.query('ROLLBACK');
    throw e;
  } finally {
    client.release();
  }
  const counts = await db.query<{ probe_worker: string; n: string }>(
    `SELECT probe_worker, COUNT(*)::text AS n
     FROM flipkart_manual_supercoin_watches
     WHERE probe_worker = ANY($1::text[])
     GROUP BY 1 ORDER BY 1`,
    [targets],
  );
  console.log(JSON.stringify({
    event: 'hot_cart_rebalance',
    moved: rows.length,
    workers: n,
    counts: counts.rows,
  }));
}

async function loadWorkerItems(worker: string): Promise<CartItem[]> {
  const { rows } = await db.query<{
    product_id: string;
    listing_id: string;
    title: string | null;
    label: string | null;
    brand: string | null;
    seller: string | null;
    price: number | null;
    coin_amount: number | null;
    supercoin_percentage: number | null;
    image_url: string | null;
    telegram_photo_file_id: string | null;
    telegram_photo_source_url: string | null;
    product_url: string | null;
    source_short_url: string | null;
    has_banner: boolean;
    eligible: boolean;
    previously_in_stock: boolean;
    last_stock_notified_at: string | null;
    last_telegram_message_id: number | null;
    scan_notify: boolean | null;
  }>(
    `SELECT product_id, listing_id, title, label, brand, seller, price, coin_amount,
            supercoin_percentage, image_url, product_url, source_short_url,
            telegram_photo_file_id, telegram_photo_source_url,
            COALESCE(has_banner, false) AS has_banner,
            COALESCE(eligible, false) AS eligible,
            COALESCE(previously_in_stock, false) AS previously_in_stock,
            last_stock_notified_at, last_telegram_message_id,
            COALESCE(scan_notify, true) AS scan_notify
     FROM flipkart_manual_supercoin_watches
     WHERE probe_worker = $1
       AND COALESCE(active, true) = true
       AND COALESCE(scan_notify, true) = true
       AND listing_id IS NOT NULL
       AND listing_id <> ''
     ORDER BY product_id`,
    [worker],
  );
  return rows.map(r => ({
    worker,
    productId: r.product_id,
    listingId: r.listing_id,
    title: r.title,
    label: r.label,
    brand: r.brand,
    seller: r.seller,
    price: r.price,
    coinAmount: r.coin_amount,
    supercoinPercentage: r.supercoin_percentage,
    imageUrl: r.image_url,
    telegramPhotoFileId: r.telegram_photo_file_id,
    telegramPhotoSourceUrl: r.telegram_photo_source_url,
    productUrl: r.product_url,
    sourceShortUrl: r.source_short_url,
    hasBanner: r.has_banner,
    eligible: r.eligible,
    previouslyInStock: r.previously_in_stock,
    lastStockNotifiedAt: r.last_stock_notified_at,
    lastTelegramMessageId: r.last_telegram_message_id,
    scanNotify: r.scan_notify !== false,
  }));
}

type CartResult =
  | { kind: 'in'; ms: number; usedCookie: boolean; authFailed?: boolean }
  | { kind: 'oos'; ms: number; errorCode: string | null; usedCookie: boolean; authFailed?: boolean }
  | { kind: '429'; ms: number; usedCookie: boolean; authFailed?: boolean }
  | { kind: 'err'; ms: number; detail: string; usedCookie: boolean; authFailed?: boolean };

async function cartCheckOnce(
  item: CartItem,
  signal: AbortSignal,
  cookie: string | null,
): Promise<CartResult> {
  const started = Date.now();
  const body = {
    cartContext: {
      [item.listingId]: {
        productId: item.productId,
        quantity: 1,
        cashifyDiscountApplied: false,
        vulcanDiscountApplied: false,
        payWithEMISelected: false,
      },
    },
    pageType: 'ProductPage',
  };
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    Accept: '*/*',
    'User-Agent': UA,
    'X-User-Agent': FKUA,
    Origin: 'https://www.flipkart.com',
    Referer: `https://www.flipkart.com/?pid=${item.productId}&lid=${item.listingId}`,
  };
  if (cookie) headers.Cookie = cookie;

  try {
    const res = await fetch(CART_URL, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      signal,
    });
    const ms = Date.now() - started;
    if (res.status === 401 || res.status === 403) {
      return {
        kind: 'err',
        ms,
        detail: `auth_http_${res.status}`,
        usedCookie: Boolean(cookie),
        authFailed: true,
      };
    }
    const text = await res.text();
    let data: unknown = null;
    let parseOk = false;
    try {
      data = JSON.parse(text);
      parseOk = true;
    } catch {
      data = null;
    }
    if (parseOk && data && typeof data === 'object') {
      const status = Number((data as Record<string, unknown>).STATUS_CODE);
      if (status === 401 || status === 403) {
        return {
          kind: 'err',
          ms,
          detail: `auth_status_${status}`,
          usedCookie: Boolean(cookie),
          authFailed: true,
        };
      }
    }
    const classified = classifyCartHttpResponse({
      httpStatus: res.status,
      body: parseOk ? data : null,
      listingId: item.listingId,
    });
    if (classified.outcome === 'in') return { kind: 'in', ms, usedCookie: Boolean(cookie) };
    if (classified.outcome === 'oos') {
      return { kind: 'oos', ms, errorCode: classified.errorCode, usedCookie: Boolean(cookie) };
    }
    if (classified.outcome === 'http_429' || classified.outcome === 'status_429') {
      return { kind: '429', ms, usedCookie: Boolean(cookie) };
    }
    return {
      kind: 'err',
      ms,
      detail: classified.outcome === 'parse_err'
        ? `parse:${text.slice(0, 120)}`
        : classified.outcome,
      usedCookie: Boolean(cookie),
    };
  } catch (e: any) {
    if (e?.name === 'AbortError') throw e;
    return {
      kind: 'err',
      ms: Date.now() - started,
      detail: String(e?.message || e).slice(0, 160),
      usedCookie: Boolean(cookie),
    };
  }
}

async function cartCheck(
  item: CartItem,
  signal: AbortSignal,
  cookieState: WorkerCookieState,
): Promise<CartResult> {
  const cookie = cookieState.checkCookie;
  const first = await cartCheckOnce(item, signal, cookie);
  if (!first.authFailed || !cookie) return first;
  // Invalid/expired logged-in cookie → disable for checks/remove and retry as guest.
  cookieState.checkCookie = null;
  cookieState.removeCookie = null;
  console.log(JSON.stringify({
    event: 'hot_cart_cookie_fallback_guest',
    worker: item.worker,
    pid: item.productId,
    detail: first.kind === 'err' ? first.detail : 'auth_failed',
  }));
  const guest = await cartCheckOnce(item, signal, null);
  return { ...guest, authFailed: true, usedCookie: false };
}

/** Best-effort remove after logged-in OOS so account carts stay clean. */
async function cartRemoveBestEffort(
  item: CartItem,
  cookie: string,
  signal: AbortSignal,
): Promise<void> {
  try {
    await fetch(CART_REMOVE_URL, {
      method: 'POST',
      headers: {
        Accept: '*/*',
        'Content-Type': 'application/json',
        'User-Agent': UA,
        'X-User-Agent': FKUA,
        Origin: 'https://www.flipkart.com',
        Referer: 'https://www.flipkart.com/viewcart',
        Cookie: cookie,
      },
      body: JSON.stringify({
        actionRequestContext: {
          pageUri: '/viewcart?exploreMode=true&marketplace=FLIPKART',
          type: 'CART_REMOVE',
          pageNumber: 1,
          items: [{ listingId: item.listingId, productId: item.productId }],
        },
      }),
      signal,
    });
  } catch (e: any) {
    if (e?.name === 'AbortError') throw e;
    console.log(JSON.stringify({
      event: 'hot_cart_remove_failed',
      worker: item.worker,
      pid: item.productId,
      error: String(e?.message || e).slice(0, 160),
    }));
  }
}

async function refreshBannerGate(productId: string): Promise<{
  hasBanner: boolean;
  eligible: boolean;
  seller: string | null;
  previouslyInStock: boolean;
  lastStockNotifiedAt: string | null;
  lastTelegramMessageId: number | null;
  price: number | null;
  coinAmount: number | null;
  supercoinPercentage: number | null;
  title: string | null;
  label: string | null;
  brand: string | null;
  imageUrl: string | null;
  telegramPhotoFileId: string | null;
  telegramPhotoSourceUrl: string | null;
  productUrl: string | null;
  sourceShortUrl: string | null;
  listingId: string | null;
  scanNotify: boolean;
} | null> {
  const { rows } = await db.query<{
    has_banner: boolean;
    eligible: boolean;
    seller: string | null;
    previously_in_stock: boolean;
    last_stock_notified_at: string | null;
    last_telegram_message_id: number | null;
    price: number | null;
    coin_amount: number | null;
    supercoin_percentage: number | null;
    title: string | null;
    label: string | null;
    brand: string | null;
    image_url: string | null;
    telegram_photo_file_id: string | null;
    telegram_photo_source_url: string | null;
    product_url: string | null;
    source_short_url: string | null;
    listing_id: string | null;
    scan_notify: boolean | null;
  }>(
    `SELECT COALESCE(has_banner, false) AS has_banner,
            COALESCE(eligible, false) AS eligible,
            seller, COALESCE(previously_in_stock, false) AS previously_in_stock,
            last_stock_notified_at, last_telegram_message_id,
            price, coin_amount, supercoin_percentage, title, label, brand,
            image_url, telegram_photo_file_id, telegram_photo_source_url,
            product_url, source_short_url, listing_id,
            COALESCE(scan_notify, true) AS scan_notify
     FROM flipkart_manual_supercoin_watches
     WHERE product_id = $1`,
    [productId],
  );
  const r = rows[0];
  if (!r) return null;
  const num = (v: unknown): number | null => {
    if (v == null || v === '') return null;
    const n = typeof v === 'number' ? v : Number(v);
    return Number.isFinite(n) ? n : null;
  };
  return {
    hasBanner: r.has_banner,
    eligible: r.eligible,
    seller: r.seller,
    previouslyInStock: r.previously_in_stock,
    lastStockNotifiedAt: r.last_stock_notified_at,
    lastTelegramMessageId: r.last_telegram_message_id,
    price: num(r.price),
    coinAmount: num(r.coin_amount),
    supercoinPercentage: num(r.supercoin_percentage),
    title: r.title,
    label: r.label,
    brand: r.brand,
    imageUrl: r.image_url,
    telegramPhotoFileId: r.telegram_photo_file_id,
    telegramPhotoSourceUrl: r.telegram_photo_source_url,
    productUrl: r.product_url,
    sourceShortUrl: r.source_short_url,
    listingId: r.listing_id,
    scanNotify: r.scan_notify !== false,
  };
}

async function maybeOosEditOnCartOut(
  item: CartItem,
  dryRun: boolean,
  state: ReportState,
): Promise<void> {
  // Prefer in-memory stamp (updated after TG notify); fall back to DB only when
  // we might still have a live alert (previously in stock / known message id).
  if (!shouldAttemptHotCartOosEdit(item)) {
    if (!item.previouslyInStock && item.lastTelegramMessageId == null && !item.lastStockNotifiedAt) {
      return;
    }
    const live = await refreshBannerGate(item.productId);
    if (!live) return;
    item.lastTelegramMessageId = live.lastTelegramMessageId;
    item.lastStockNotifiedAt = live.lastStockNotifiedAt;
    item.previouslyInStock = live.previouslyInStock;
    item.price = live.price ?? item.price;
    item.coinAmount = live.coinAmount ?? item.coinAmount;
    item.supercoinPercentage = live.supercoinPercentage ?? item.supercoinPercentage;
    item.seller = live.seller ?? item.seller;
    item.title = live.title ?? item.title;
    item.label = live.label ?? item.label;
  }
  if (!shouldAttemptHotCartOosEdit(item)) {
    if (item.previouslyInStock) {
      item.previouslyInStock = false;
      await updateManualSupercoinStock({
        productId: item.productId,
        inStock: false,
        deliverableCount: 0,
        checked: 0,
        seller: item.seller,
        previouslyInStock: false,
        listingId: item.listingId,
      }).catch(() => undefined);
    }
    return;
  }

  const liveAtMs = Date.parse(String(item.lastStockNotifiedAt));
  if (!Number.isFinite(liveAtMs)) return;

  if (dryRun) {
    console.log(JSON.stringify({
      event: 'hot_cart_would_oos_edit',
      pid: item.productId,
      worker: item.worker,
      messageId: item.lastTelegramMessageId,
    }));
    return;
  }

  let buyUrl: string | null = null;
  try {
    const lid = item.listingId;
    const affiliateSource = flipkartCanonicalProductUrl(item.productId, lid);
    const withAffiliate = await ensureManualSupercoinAffiliate(item.productId, affiliateSource, {
      convertEarnly: true,
    });
    const preferred = await getManualSupercoinAffiliateProvider();
    buyUrl = readyAffiliateBuyUrlForManualSupercoinWatch(
      withAffiliate ?? (item as any),
      preferred,
    );
  } catch {
    /* edit still works without buyUrl */
  }

  const flicker = await maybeConfirmOrRetractManualSupercoinFlicker({
    productId: item.productId,
    inStock: false,
    label: item.title || item.label,
    buyUrl,
    price: item.price,
    coinAmount: item.coinAmount,
    supercoinPercentage: item.supercoinPercentage,
    seller: item.seller,
    fallbackMessageId: item.lastTelegramMessageId,
    fallbackLiveAtMs: liveAtMs,
  });

  if (flicker.action !== 'retracted') return;

  if (flicker.ok) {
    item.lastStockNotifiedAt = null;
    item.previouslyInStock = false;
    item.lastTelegramMessageId = flicker.messageId;
    try {
      await publishExtensionAutoBuyEvent({
        action: 'cancel',
        productId: item.productId,
        messageId: flicker.messageId,
        label: item.title || item.label,
      });
    } catch (error) {
      console.log(JSON.stringify({
        event: 'hot_cart_auto_buy_cancel_failed',
        pid: item.productId,
        messageId: flicker.messageId,
        error: error instanceof Error ? error.message : String(error),
      }));
    }
    await updateManualSupercoinStock({
      productId: item.productId,
      inStock: false,
      deliverableCount: 0,
      checked: 0,
      seller: item.seller,
      previouslyInStock: false,
      listingId: item.listingId,
    }).catch(() => undefined);
  }

  console.log(JSON.stringify({
    event: 'hot_cart_telegram_oos_edited',
    pid: item.productId,
    worker: item.worker,
    messageId: flicker.messageId,
    mode: flicker.mode,
    ok: flicker.ok,
    blinkedMs: flicker.blinkedMs,
    error: flicker.error,
  }));
  if (flicker.ok) {
    const sku = ensureSku(state, item.worker, item);
    sku.lastSkipReason = 'oos_edited';
  }
}

async function maybeTelegramOnCartIn(
  item: CartItem,
  dryRun: boolean,
  state: ReportState,
): Promise<{ notified: boolean; skipReason: string | null; messageId?: number | null }> {
  const live = await refreshBannerGate(item.productId);
  if (!live) {
    if (shouldLogSkip(state, item.productId, 'missing_watch')) {
      console.log(JSON.stringify({ event: 'hot_cart_skip', pid: item.productId, reason: 'missing_watch' }));
    }
    return { notified: false, skipReason: 'missing_watch' };
  }
  const seller = (live.seller || item.seller || '').trim();
  const gate = decideDbAlertGate({
    hasBanner: live.hasBanner,
    eligible: live.eligible,
    scanNotify: live.scanNotify && shouldSendManualScanTelegram({ scanNotify: live.scanNotify }),
    seller,
    isBrillare: isBrillareManualSupercoinWatch({
      title: live.title,
      label: live.label,
    }),
  });
  if (!gate.ok) {
    const event = gate.reason === 'no_banner' ? 'hot_cart_in_no_banner' : 'hot_cart_skip';
    if (shouldLogSkip(state, item.productId, gate.reason)) {
      console.log(JSON.stringify({
        event,
        pid: item.productId,
        worker: item.worker,
        reason: gate.reason,
      }));
    }
    return { notified: false, skipReason: gate.reason };
  }

  const decision = decideManualSupercoinStockNotify({
    eligible: true,
    inStock: true,
    wasInStock: live.previouslyInStock,
    hasSeller: true,
    priceChange: null,
    lastStockNotifiedAt: live.lastStockNotifiedAt,
  });
  if (!decision.shouldNotify || !decision.kind) {
    if (shouldLogSkip(state, item.productId, 'already_alerted')) {
      console.log(JSON.stringify({
        event: 'hot_cart_skip',
        pid: item.productId,
        reason: 'already_alerted',
      }));
    }
    // Still mark in_stock so UI catches up without spamming TG.
    await updateManualSupercoinStock({
      productId: item.productId,
      inStock: true,
      deliverableCount: 0,
      checked: 0,
      seller,
      previouslyInStock: true,
    }).catch(() => undefined);
    return { notified: false, skipReason: 'already_alerted' };
  }

  if (dryRun) {
    console.log(JSON.stringify({
      event: 'hot_cart_would_telegram',
      pid: item.productId,
      worker: item.worker,
      kind: decision.kind,
      seller,
    }));
    return { notified: false, skipReason: 'dry_run' };
  }

  const claimed = await claimManualSupercoinStockNotify({
    productId: item.productId,
    intervalMs: 0,
    allowRestock: decision.shouldNotifyNewStock,
  });
  if (!claimed) {
    if (shouldLogSkip(state, item.productId, 'claim_lost')) {
      console.log(JSON.stringify({ event: 'hot_cart_skip', pid: item.productId, reason: 'claim_lost' }));
    }
    return { notified: false, skipReason: 'claim_lost' };
  }

  let autoBuyPublished = false;
  const maybeRollback = async () => {
    if (!shouldClearNotifyClaimOnTelegramFail(autoBuyPublished)) {
      console.log(JSON.stringify({
        event: 'hot_cart_claim_kept_after_auto_buy',
        pid: item.productId,
        note: 'TG failed but auto-buy already published — keep claim to avoid re-spam',
      }));
      return;
    }
    try {
      await clearManualSupercoinStockNotified(item.productId);
    } catch {
      /* ignore */
    }
  };

  try {
    const lid = live.listingId || item.listingId;
    const affiliateSource = flipkartCanonicalProductUrl(item.productId, lid);
    const withAffiliate = await ensureManualSupercoinAffiliate(item.productId, affiliateSource, {
      convertEarnly: true,
    });
    const preferred = await getManualSupercoinAffiliateProvider();
    const buyUrl = readyAffiliateBuyUrlForManualSupercoinWatch(
      withAffiliate ?? {
        ...item,
        ...live,
        productId: item.productId,
      } as any,
      preferred,
    );
    if (!buyUrl) {
      await maybeRollback();
      console.log(JSON.stringify({
        event: 'hot_cart_skip',
        pid: item.productId,
        reason: 'affiliate_not_ready',
      }));
      return { notified: false, skipReason: 'affiliate_not_ready' };
    }

    try {
      await publishExtensionAutoBuyEvent({
        action: 'buy',
        productId: item.productId,
        messageId: null,
        buyUrl,
        label: live.title || live.label,
      });
      autoBuyPublished = true;
    } catch (error) {
      console.log(JSON.stringify({
        event: 'hot_cart_auto_buy_publish_failed',
        pid: item.productId,
        error: error instanceof Error ? error.message : String(error),
      }));
    }

    const text = formatManualSupercoinStockTelegramMessage({
      label: live.label || live.title || item.productId,
      title: live.title,
      brand: live.brand,
      productId: item.productId,
      price: live.price,
      previousPrice: null,
      coinAmount: live.coinAmount,
      supercoinPercentage: live.supercoinPercentage,
      seller,
      locationCount: 0,
      buyUrl,
      isRestock: decision.kind === 'restock',
      priceChange: null,
    });
    const result = await notifyManualSupercoinStockIfConfigured({
      text,
      buyUrl,
      productId: item.productId,
      imageUrl: live.imageUrl,
      telegramPhotoFileId: live.telegramPhotoFileId,
      telegramPhotoSourceUrl: live.telegramPhotoSourceUrl,
      previousMessageId: live.lastTelegramMessageId ?? claimed.lastTelegramMessageId,
    });
    if (!result.sent) {
      await maybeRollback();
      const reason = 'reason' in result ? String(result.reason || 'telegram_skipped') : 'telegram_skipped';
      console.log(JSON.stringify({
        event: 'hot_cart_telegram_skipped',
        pid: item.productId,
        reason,
      }));
      return { notified: false, skipReason: reason };
    }

    await markManualSupercoinStockNotified(item.productId).catch(() => undefined);
    if (result.messageId != null) {
      await setManualSupercoinTelegramMessageId(item.productId, result.messageId).catch(() => undefined);
    }
    await updateManualSupercoinStock({
      productId: item.productId,
      inStock: true,
      deliverableCount: 0,
      checked: 0,
      seller,
      previouslyInStock: true,
      markNotified: true,
      listingId: lid,
    }).catch(() => undefined);

    console.log(JSON.stringify({
      event: 'hot_cart_telegram_notified',
      pid: item.productId,
      worker: item.worker,
      kind: decision.kind,
      seller,
      buyUrl,
      messageId: result.messageId ?? undefined,
    }));
    return { notified: true, skipReason: null, messageId: result.messageId ?? null };
  } catch (error) {
    await maybeRollback();
    console.log(JSON.stringify({
      event: 'hot_cart_telegram_failed',
      pid: item.productId,
      error: (error instanceof Error ? error.message : String(error)).slice(0, 300),
    }));
    return { notified: false, skipReason: 'telegram_throw' };
  }
}

async function runShard(
  worker: string,
  intervalMs: number,
  dryRun: boolean,
  signal: AbortSignal,
  state: ReportState,
  cookieState: WorkerCookieState,
  cookieStates: Map<string, WorkerCookieState>,
): Promise<void> {
  let items = await loadWorkerItems(worker);
  state.shards.set(worker, {
    products: items.length,
    concurrency: 1,
    skus: new Map(),
  });
  for (const it of items) ensureSku(state, worker, it);
  writeReport(state, 'running');
  console.log(JSON.stringify({
    event: 'hot_cart_shard_start',
    worker,
    products: items.length,
    concurrency: 1,
    mode: 'sequential',
    roundPauseMs: intervalMs,
    cookie: Boolean(cookieState.checkCookie),
  }));
  if (!items.length) return;

  let reloadAt = Date.now() + 60_000;

  while (!signal.aborted) {
    if (Date.now() >= reloadAt) {
      const fresh = await loadWorkerItems(worker);
      const prevIds = new Set(items.map(it => it.productId));
      for (const pid of prevIds) {
        if (!fresh.some(it => it.productId === pid)) {
          console.log(JSON.stringify({
            event: 'hot_cart_sku_removed',
            worker,
            pid,
          }));
        }
      }
      items = fresh;
      const shard = state.shards.get(worker);
      if (shard) {
        shard.products = fresh.length;
        shard.concurrency = 1;
        for (const it of fresh) ensureSku(state, worker, it);
      }
      reloadAt = Date.now() + 60_000;
      if (!items.length) return;
    }

    for (const item of items) {
      if (signal.aborted) return;
      try {
        const result = await cartCheck(item, signal, cookieState);
        state.guest = ![...cookieStates.values()].some((c) => Boolean(c.checkCookie));
        const sku = ensureSku(state, worker, item);
        sku.lastAt = new Date().toISOString();
        sku.lastMs = result.ms;
        if (result.kind === 'in') {
          state.stats.ok += 1;
          sku.inCount += 1;
          sku.lastOutcome = 'in';
          console.log(JSON.stringify({
            event: 'hot_cart_in',
            worker,
            pid: item.productId,
            lid: item.listingId,
            ms: result.ms,
            cookie: result.usedCookie,
          }));
          // Fire-and-forget so sequential cart polling is not blocked by TG/affiliate latency.
          void maybeTelegramOnCartIn(item, dryRun, state)
            .then((tg) => {
              sku.lastSkipReason = tg.skipReason;
              if (tg.notified) {
                state.stats.tg += 1;
                item.lastStockNotifiedAt = new Date().toISOString();
                item.previouslyInStock = true;
                if (tg.messageId != null) item.lastTelegramMessageId = tg.messageId;
              }
            })
            .catch((error) => {
              console.log(JSON.stringify({
                event: 'hot_cart_telegram_throw',
                pid: item.productId,
                worker: item.worker,
                error: (error instanceof Error ? error.message : String(error)).slice(0, 300),
              }));
            });
        } else if (result.kind === 'oos') {
          state.stats.oos += 1;
          sku.oosCount += 1;
          sku.lastOutcome = 'oos';
          sku.lastSkipReason = null;
          // Gate on the cookie that actually served this check — not a stale removeCookie
          // left over after auth → guest fallback.
          if (shouldCartRemoveOnOos(result.usedCookie) && cookieState.removeCookie) {
            const removeCookie = cookieState.removeCookie;
            void cartRemoveBestEffort(item, removeCookie, signal).catch((error) => {
              if (error?.name === 'AbortError') return;
              console.log(JSON.stringify({
                event: 'hot_cart_remove_throw',
                pid: item.productId,
                worker: item.worker,
                error: (error instanceof Error ? error.message : String(error)).slice(0, 300),
              }));
            });
          }
          // Fire-and-forget so OOS caption edit does not stall the next SKU checks.
          void maybeOosEditOnCartOut(item, dryRun, state).catch((error) => {
            console.log(JSON.stringify({
              event: 'hot_cart_oos_edit_throw',
              pid: item.productId,
              worker: item.worker,
              error: (error instanceof Error ? error.message : String(error)).slice(0, 300),
            }));
          });
        } else if (result.kind === '429') {
          state.stats.r429 += 1;
          sku.r429Count += 1;
          sku.lastOutcome = '429';
          if (shouldLogSkip(state, item.productId, '429')) {
            console.log(JSON.stringify({
              event: 'hot_cart_429',
              worker,
              pid: item.productId,
              ms: result.ms,
              cookie: result.usedCookie,
            }));
          }
        } else {
          state.stats.err += 1;
          sku.errCount += 1;
          sku.lastOutcome = 'err';
        }
      } catch (e: any) {
        if (e?.name === 'AbortError') return;
        state.stats.err += 1;
        const sku = ensureSku(state, worker, item);
        sku.errCount += 1;
        sku.lastOutcome = 'err';
      }
    }

    if (intervalMs > 0 && !signal.aborted) {
      try {
        await sleep(intervalMs, signal);
      } catch {
        return;
      }
    }
  }
}

async function main() {
  if (process.argv.includes('--stop')) {
    await stopExisting();
    return;
  }

  const n = clampHotWorkerCount(argNum('workers', 5), HOT_CART_WORKER_MAX);
  // Round pause only (sequential within worker; default 0 = no delay between rounds).
  const intervalMs = Math.max(0, Math.trunc(argNum('interval-ms', 0)));
  const rebalance = process.argv.includes('--rebalance');
  const dryRun = process.argv.includes('--dry-run');

  if (rebalance) {
    await rebalanceHotToN(n);
  }

  const ids = workerIdsForCount(n);
  const loaded = await Promise.all(ids.map(async w => ({ worker: w, n: (await loadWorkerItems(w)).length })));
  const empty = loaded.filter(x => x.n === 0).map(x => x.worker);
  if (empty.length) {
    console.log(JSON.stringify({
      event: 'hot_cart_empty_shards',
      empty,
      hint: 'Pass --rebalance to spread Hot worker-1..15 products onto worker-1..N',
    }));
  }

  fs.mkdirSync(REPORT_DIR, { recursive: true });
  fs.writeFileSync(PID_FILE, `${process.pid}\n`);

  const cookieStates = new Map<string, WorkerCookieState>();
  for (const worker of ids) {
    const cookie = resolveWorkerCartCookie(worker);
    cookieStates.set(worker, {
      removeCookie: cookie,
      checkCookie: cookie,
    });
  }
  const cookieWorkers = ids.filter(w => Boolean(cookieStates.get(w)?.checkCookie));

  const state: ReportState = {
    startedAt: new Date().toISOString(),
    intervalMs,
    dryRun,
    workers: n,
    guest: cookieWorkers.length === 0,
    stats: { ok: 0, oos: 0, r429: 0, err: 0, tg: 0 },
    shards: new Map(),
    skipLogAt: new Map(),
  };
  writeReport(state, 'running');

  const ac = new AbortController();
  const shutdown = (sig: string) => {
    console.log(JSON.stringify({ event: 'hot_cart_workers_shutdown', signal: sig, pid: process.pid }));
    writeReport(state, 'stopped');
    ac.abort();
  };
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));

  console.log(JSON.stringify({
    event: 'hot_cart_workers_start',
    pid: process.pid,
    workers: n,
    workerIds: ids,
    mode: 'sequential',
    concurrencyPerWorker: 1,
    roundPauseMs: intervalMs,
    guest: state.guest,
    cookieWorkers,
    dryRun,
    rebalance,
    shards: loaded,
    report: HOT_CART_REPORT_FILE,
    note: 'Ctrl+C or --stop ends all in-process shards; does not stop dealradar-probe-*',
  }));

  const heartbeat = setInterval(() => {
    state.guest = ![...cookieStates.values()].some((c) => Boolean(c.checkCookie));
    writeReport(state, 'running');
    console.log(JSON.stringify({ event: 'hot_cart_workers_heartbeat', ...state.stats }));
  }, 5_000);

  try {
    await Promise.all(
      ids.map(w => runShard(
        w,
        intervalMs,
        dryRun,
        ac.signal,
        state,
        cookieStates.get(w)!,
        cookieStates,
      )),
    );
  } finally {
    clearInterval(heartbeat);
    writeReport(state, 'stopped');
    try {
      if (fs.existsSync(PID_FILE) && fs.readFileSync(PID_FILE, 'utf8').trim() === String(process.pid)) {
        fs.unlinkSync(PID_FILE);
      }
    } catch {
      /* ignore */
    }
    console.log(JSON.stringify({ event: 'hot_cart_workers_exit', ...state.stats }));
  }
}

main().catch(err => {
  console.error(err);
  try {
    if (fs.existsSync(PID_FILE) && fs.readFileSync(PID_FILE, 'utf8').trim() === String(process.pid)) {
      fs.unlinkSync(PID_FILE);
    }
  } catch {
    /* ignore */
  }
  process.exit(1);
});
