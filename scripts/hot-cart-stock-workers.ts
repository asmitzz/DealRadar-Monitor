/**
 * Dynamic Hot cart stock workers (guest `/api/5/cart`).
 *
 * Uses the same DB `probe_worker` shards (worker-1..N) so products stay
 * shiftable via rebalance / manual UPDATE.
 *
 * Usage:
 *   npx tsx --env-file=.env scripts/hot-cart-stock-workers.ts --workers=5
 *   npx tsx --env-file=.env scripts/hot-cart-stock-workers.ts --workers=10 --rebalance
 *   npx tsx --env-file=.env scripts/hot-cart-stock-workers.ts --workers=5 --interval-ms=2000
 *   npx tsx --env-file=.env scripts/hot-cart-stock-workers.ts --stop
 *
 * Ctrl+C / --stop → aborts every in-process worker loop (does NOT touch
 * dealradar-probe-* pm2 page_fetch processes).
 *
 * Guest only (no Flipkart login cookie). Cart add on IN is fine — ephemeral guest cart.
 * Cart IN → re-read DB has_banner (+ eligible) → claim + Telegram (+ auto-buy event).
 * Cart OOS / 429 / err → skip (no CART_REMOVE; guest leftover irrelevant).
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
  HOT_CART_WORKER_MAX,
  isHotCartWorkerProcessCommand,
  shouldClearNotifyClaimOnTelegramFail,
  workerIdsForCount,
} from '../src/lib/hot-cart-stock';
import { ensureManualSupercoinAffiliate } from '../src/lib/manual-supercoin-affiliate';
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
const UA =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';
const FKUA = `${UA} FKUA/website/42/website/Desktop`;
const PID_FILE = path.join(process.cwd(), '.dealradar', 'hot-cart-stock-workers.pid');
const REPORT_DIR = path.join(process.cwd(), '.dealradar');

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
    const t = setTimeout(resolve, ms);
    const onAbort = () => {
      clearTimeout(t);
      reject(new DOMException('aborted', 'AbortError'));
    };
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
  | { kind: 'in'; ms: number }
  | { kind: 'oos'; ms: number; errorCode: string | null }
  | { kind: '429'; ms: number }
  | { kind: 'err'; ms: number; detail: string };

async function cartCheck(item: CartItem, signal: AbortSignal): Promise<CartResult> {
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

  try {
    const res = await fetch(CART_URL, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      signal,
    });
    const ms = Date.now() - started;
    const text = await res.text();
    let data: unknown = null;
    let parseOk = false;
    try {
      data = JSON.parse(text);
      parseOk = true;
    } catch {
      data = null;
    }
    const classified = classifyCartHttpResponse({
      httpStatus: res.status,
      body: parseOk ? data : null,
      listingId: item.listingId,
    });
    if (classified.outcome === 'in') return { kind: 'in', ms };
    if (classified.outcome === 'oos') {
      return { kind: 'oos', ms, errorCode: classified.errorCode };
    }
    if (classified.outcome === 'http_429' || classified.outcome === 'status_429') {
      return { kind: '429', ms };
    }
    return {
      kind: 'err',
      ms,
      detail: classified.outcome === 'parse_err'
        ? `parse:${text.slice(0, 120)}`
        : classified.outcome,
    };
  } catch (e: any) {
    if (e?.name === 'AbortError') throw e;
    return { kind: 'err', ms: Date.now() - started, detail: String(e?.message || e).slice(0, 160) };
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
            image_url, product_url, source_short_url, listing_id,
            COALESCE(scan_notify, true) AS scan_notify
     FROM flipkart_manual_supercoin_watches
     WHERE product_id = $1`,
    [productId],
  );
  const r = rows[0];
  if (!r) return null;
  return {
    hasBanner: r.has_banner,
    eligible: r.eligible,
    seller: r.seller,
    previouslyInStock: r.previously_in_stock,
    lastStockNotifiedAt: r.last_stock_notified_at,
    lastTelegramMessageId: r.last_telegram_message_id,
    price: r.price,
    coinAmount: r.coin_amount,
    supercoinPercentage: r.supercoin_percentage,
    title: r.title,
    label: r.label,
    brand: r.brand,
    imageUrl: r.image_url,
    productUrl: r.product_url,
    sourceShortUrl: r.source_short_url,
    listingId: r.listing_id,
    scanNotify: r.scan_notify !== false,
  };
}

async function maybeTelegramOnCartIn(item: CartItem, dryRun: boolean): Promise<void> {
  const live = await refreshBannerGate(item.productId);
  if (!live) {
    console.log(JSON.stringify({ event: 'hot_cart_skip', pid: item.productId, reason: 'missing_watch' }));
    return;
  }
  const seller = (live.seller || item.seller || '').trim();
  const gate = decideDbAlertGate({
    hasBanner: live.hasBanner,
    eligible: live.eligible,
    scanNotify: live.scanNotify && shouldSendManualScanTelegram({ scanNotify: live.scanNotify }),
    seller,
    isBrillare: isBrillareManualSupercoinWatch({
      productId: item.productId,
      title: live.title,
      label: live.label,
    }),
  });
  if (!gate.ok) {
    console.log(JSON.stringify({
      event: gate.reason === 'no_banner' ? 'hot_cart_in_no_banner' : 'hot_cart_skip',
      pid: item.productId,
      worker: item.worker,
      reason: gate.reason,
    }));
    return;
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
    console.log(JSON.stringify({
      event: 'hot_cart_skip',
      pid: item.productId,
      reason: 'already_alerted',
    }));
    // Still mark in_stock so UI catches up without spamming TG.
    await updateManualSupercoinStock({
      productId: item.productId,
      inStock: true,
      deliverableCount: 0,
      checked: 0,
      seller,
      previouslyInStock: true,
    }).catch(() => undefined);
    return;
  }

  if (dryRun) {
    console.log(JSON.stringify({
      event: 'hot_cart_would_telegram',
      pid: item.productId,
      worker: item.worker,
      kind: decision.kind,
      seller,
    }));
    return;
  }

  const claimed = await claimManualSupercoinStockNotify({
    productId: item.productId,
    intervalMs: 0,
    allowRestock: decision.shouldNotifyNewStock,
  });
  if (!claimed) {
    console.log(JSON.stringify({ event: 'hot_cart_skip', pid: item.productId, reason: 'claim_lost' }));
    return;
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
      return;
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
      label: live.label,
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
      previousMessageId: live.lastTelegramMessageId ?? claimed.lastTelegramMessageId,
    });
    if (!result.sent) {
      await maybeRollback();
      console.log(JSON.stringify({
        event: 'hot_cart_telegram_skipped',
        pid: item.productId,
        reason: 'reason' in result ? result.reason : 'telegram_skipped',
      }));
      return;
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
  } catch (error) {
    await maybeRollback();
    console.log(JSON.stringify({
      event: 'hot_cart_telegram_failed',
      pid: item.productId,
      error: (error instanceof Error ? error.message : String(error)).slice(0, 300),
    }));
  }
}

async function runShard(
  worker: string,
  intervalMs: number,
  dryRun: boolean,
  signal: AbortSignal,
  stats: { ok: number; oos: number; r429: number; err: number; tg: number },
): Promise<void> {
  let items = await loadWorkerItems(worker);
  console.log(JSON.stringify({
    event: 'hot_cart_shard_start',
    worker,
    products: items.length,
    concurrency: items.length,
    intervalMs,
  }));
  if (!items.length) return;

  let reloadAt = Date.now() + 60_000;

  await Promise.all(
    items.map(async (seed) => {
      let item = seed;
      while (!signal.aborted) {
        const loopStarted = Date.now();
        if (Date.now() >= reloadAt) {
          const fresh = await loadWorkerItems(worker);
          const map = new Map(fresh.map(f => [f.productId, f]));
          const next = map.get(item.productId);
          if (!next) {
            console.log(JSON.stringify({
              event: 'hot_cart_sku_removed',
              worker,
              pid: item.productId,
            }));
            return;
          }
          item = next;
          items = fresh;
          reloadAt = Date.now() + 60_000;
        }

        try {
          const result = await cartCheck(item, signal);
          if (result.kind === 'in') {
            stats.ok += 1;
            console.log(JSON.stringify({
              event: 'hot_cart_in',
              worker,
              pid: item.productId,
              lid: item.listingId,
              ms: result.ms,
            }));
            await maybeTelegramOnCartIn(item, dryRun);
            stats.tg += 1;
          } else if (result.kind === 'oos') {
            stats.oos += 1;
          } else if (result.kind === '429') {
            stats.r429 += 1;
            console.log(JSON.stringify({
              event: 'hot_cart_429',
              worker,
              pid: item.productId,
              ms: result.ms,
            }));
          } else {
            stats.err += 1;
          }
        } catch (e: any) {
          if (e?.name === 'AbortError') return;
          stats.err += 1;
        }

        const remain = intervalMs - (Date.now() - loopStarted);
        if (remain > 0 && !signal.aborted) {
          try {
            await sleep(remain, signal);
          } catch {
            return;
          }
        }
      }
    }),
  );
}

async function main() {
  if (process.argv.includes('--stop')) {
    await stopExisting();
    return;
  }

  const n = clampHotWorkerCount(argNum('workers', 5), HOT_CART_WORKER_MAX);
  const intervalMs = Math.max(200, Math.trunc(argNum('interval-ms', 2000)));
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

  const ac = new AbortController();
  const shutdown = (sig: string) => {
    console.log(JSON.stringify({ event: 'hot_cart_workers_shutdown', signal: sig, pid: process.pid }));
    ac.abort();
  };
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));

  const stats = { ok: 0, oos: 0, r429: 0, err: 0, tg: 0 };
  console.log(JSON.stringify({
    event: 'hot_cart_workers_start',
    pid: process.pid,
    workers: n,
    workerIds: ids,
    intervalMs,
    guest: true,
    dryRun,
    rebalance,
    shards: loaded,
    note: 'Ctrl+C or --stop ends all in-process shards; does not stop dealradar-probe-*',
  }));

  const heartbeat = setInterval(() => {
    console.log(JSON.stringify({ event: 'hot_cart_workers_heartbeat', ...stats }));
  }, 30_000);

  try {
    await Promise.all(
      ids.map(w => runShard(w, intervalMs, dryRun, ac.signal, stats)),
    );
  } finally {
    clearInterval(heartbeat);
    try {
      if (fs.existsSync(PID_FILE) && fs.readFileSync(PID_FILE, 'utf8').trim() === String(process.pid)) {
        fs.unlinkSync(PID_FILE);
      }
    } catch {
      /* ignore */
    }
    console.log(JSON.stringify({ event: 'hot_cart_workers_exit', ...stats }));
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
