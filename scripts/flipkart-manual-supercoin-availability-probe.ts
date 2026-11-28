import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { ensureManualSupercoinAffiliate } from '../src/lib/manual-supercoin-affiliate';
import {
  availabilityProbeAlternateLidLimit,
  availabilityProbeHotCartStockEnabled,
  availabilityProbePaths,
  availabilityProbeTelegramEnabled,
  availabilityProbeWorkerId,
  hasBuyBoxPurchaseCta,
  isAvailableSomewhere,
  orderAlternateListingIds,
  primaryListingIdFromProductHtml,
  readAvailabilitySignals,
  normalizeWatchListingId,
  shouldProbeAlternateListings,
  type AvailabilityProbeReport,
  type AvailabilityProbeRow,
} from '../src/lib/manual-supercoin-availability-probe';
import {
  flipkartCanonicalProductUrl,
  readProductHtmlOffer,
  readProductPageSeller,
} from '../src/lib/flipkart-supercoins';
import { buildAvailabilityProbeOfferSync } from '../src/lib/manual-supercoin-offer-sync';
import {
  maybeConfirmOrRetractManualSupercoinFlicker,
} from '../src/lib/manual-supercoin-flicker-confirm';
import {
  applyManualSupercoinNotifyDebounce,
  decideManualSupercoinStockNotify,
  detectManualSupercoinPriceChange,
  formatManualSupercoinStockTelegramMessage,
  isBrillareManualSupercoinWatch,
  manualSupercoinReminderIntervalMs,
  notifyManualSupercoinStockIfConfigured,
  previouslyInStockAfterProbe,
  type ManualSupercoinNotifyDebounceStreak,
  type ManualSupercoinPriceChange,
} from '../src/lib/manual-supercoin-notify';
import {
  readyAffiliateBuyUrlForManualSupercoinWatch,
  claimManualSupercoinStockNotify,
  clearManualSupercoinStockNotified,
  flipkartCookieHeader,
  getManualSupercoinAffiliateProvider,
  listManualSupercoinWatches,
  manualSupercoinWatchPageUrl,
  markManualSupercoinStockNotified,
  setManualSupercoinTelegramMessageId,
  shouldSendManualScanTelegram,
  updateManualSupercoinStock,
  type ManualSupercoinWatch,
} from '../src/lib/manual-supercoin-watches';
import { query } from '../src/lib/db';
import { publishExtensionAutoBuyEvent } from '../src/lib/extension-auto-buy';
import { createNotifyCadenceStore } from '../src/lib/manual-supercoin-notify-cadence';

/**
 * Shard only via CLI `--worker=worker-1|…|worker-19` (pm2 args).
 * Shared `.env` AVAILABILITY_PROBE_WORKER is ignored so a legacy single probe
 * cannot accidentally filter to half the catalogue.
 */
function probeWorkerFromArgv(argv: string[] = process.argv): string | undefined {
  for (const arg of argv) {
    if (arg.startsWith('--worker=')) return arg.slice('--worker='.length);
    if (arg === '--worker') {
      const idx = argv.indexOf(arg);
      if (idx >= 0 && argv[idx + 1]) return argv[idx + 1];
    }
  }
  return undefined;
}

const workerArg = probeWorkerFromArgv();
if (workerArg) process.env.AVAILABILITY_PROBE_WORKER = workerArg;
else delete process.env.AVAILABILITY_PROBE_WORKER;
const PROBE_WORKER = availabilityProbeWorkerId();

/** Parallel PDP fetches. Sharded processes default to half of AVAILABILITY_PROBE_CONCURRENCY. */
function probeConcurrency(env: NodeJS.ProcessEnv = process.env) {
  const shardRaw = Number(env.AVAILABILITY_PROBE_SHARD_CONCURRENCY || '');
  if (PROBE_WORKER && Number.isFinite(shardRaw) && shardRaw > 0) {
    return Math.max(1, Math.min(64, Math.trunc(shardRaw)));
  }
  const raw = Number(env.AVAILABILITY_PROBE_CONCURRENCY || '16');
  const base = Number.isFinite(raw) ? Math.max(1, Math.min(64, Math.trunc(raw))) : 16;
  // Two shards × full concurrency ≈ double Flipkart load; default to half each.
  if (PROBE_WORKER) return Math.max(1, Math.ceil(base / 2));
  return base;
}

const CONCURRENCY = probeConcurrency();
const USER_AGENT = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const PAGE_FETCH_URL = 'https://www.flipkart.com/api/4/page/fetch';

const probePaths = availabilityProbePaths(PROBE_WORKER);
const reportPath = path.join(process.cwd(), probePaths.reportFile);
const pidPath = path.join(process.cwd(), probePaths.pidFile);

/** In-memory N-pass streaks for notify_debounce watches (lost on restart — OK). Default N=2. */
const notifyDebounceStreaks = new Map<string, ManualSupercoinNotifyDebounceStreak>();

/**
 * Cross-pass notify cadence for overlapping fetch/post (hot 1-SKU).
 * Pass N+1 may load watches before pass N's post stamps DB; per-PID post
 * serialization + this store keeps flicker OOS edits from seeing stale nulls.
 */
const notifyCadence = createNotifyCadenceStore();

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
      'User-Agent': USER_AGENT,
      'X-User-Agent': `${USER_AGENT} FKUA/website/42/website/Desktop`,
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
  // Require buy-box CTAs — empty/shell page/fetch is treated as probe failure this pass.
  if (!raw.includes('productActionButtonType')) {
    throw new Error('page/fetch missing buy-box signals');
  }
  return raw;
}

type CartStockOk = {
  ok: true;
  inStock: boolean;
  errorCode: string | null;
  errorMessage: string | null;
  ms: number;
  dc: string;
};

type CartStockErr = {
  ok: false;
  reason: 'rate_limited' | 'server_error' | 'auth_error' | 'missing_entry' | 'fetch_failed';
  ms: number;
  dc: string;
  statusCode: number | null;
  detail?: string;
};

type CartStockProbe = CartStockOk | CartStockErr;

/**
 * Hot-path stock via Rome `/api/5/cart` for a known LST lid.
 * inStock = presentInCart without fatal OOS (ERR_CO_007). Soft codes (1000 / ERR_CO_008) still count as stocked.
 * While in stock the lid stays in cart (no per-pass remove). Best-effort CART_REMOVE only on OOS.
 * 429 / 5xx / missing entry → ok:false. Caller: 429 → page/fetch alert fallback;
 * other errors → skip pass. Never REMOVE on those.
 */
async function probeCartStock(input: {
  productId: string;
  listingId: string;
  cookie: string;
  refererUrl: string;
}): Promise<CartStockProbe> {
  const started = Date.now();
  const listingId = input.listingId.trim().toUpperCase();
  const productId = input.productId.trim().toUpperCase();
  let dc = '2';

  async function postCart(dcId: string, hops: number): Promise<{
    httpStatus: number;
    body: Record<string, unknown>;
  }> {
    const response = await fetch(`https://${dcId}.rome.api.flipkart.com/api/5/cart`, {
      method: 'POST',
      headers: {
        Accept: '*/*',
        'Content-Type': 'application/json',
        'User-Agent': USER_AGENT,
        'X-User-Agent': `${USER_AGENT} FKUA/website/42/website/Desktop`,
        Origin: 'https://www.flipkart.com',
        Referer: input.refererUrl,
        Cookie: input.cookie,
      },
      body: JSON.stringify({
        cartContext: {
          [listingId]: {
            productId,
            quantity: 1,
            cashifyDiscountApplied: false,
            vulcanDiscountApplied: false,
          },
        },
      }),
      signal: AbortSignal.timeout(12_000),
    });
    const body = await response.json().catch(() => ({})) as Record<string, unknown>;
    const statusCode = Number(body.STATUS_CODE ?? response.status);
    const errorCode = Number(body.ERROR_CODE ?? 0);
    if ((statusCode === 406 || errorCode === 2000) && hops < 3) {
      const meta = body.META_INFO as { dcInfo?: { id?: string | number } } | undefined;
      const next = meta?.dcInfo?.id != null ? String(meta.dcInfo.id) : '';
      if (next) {
        dc = next;
        return postCart(next, hops + 1);
      }
    }
    return { httpStatus: response.status, body };
  }

  async function cartRemoveBestEffort() {
    try {
      await fetch(`https://${dc}.rome.api.flipkart.com/api/1/action/view`, {
        method: 'POST',
        headers: {
          Accept: '*/*',
          'Content-Type': 'application/json',
          'User-Agent': USER_AGENT,
          'X-User-Agent': `${USER_AGENT} FKUA/website/42/website/Desktop`,
          Origin: 'https://www.flipkart.com',
          Referer: 'https://www.flipkart.com/viewcart',
          Cookie: input.cookie,
        },
        body: JSON.stringify({
          actionRequestContext: {
            pageUri: '/viewcart?exploreMode=true&marketplace=FLIPKART',
            type: 'CART_REMOVE',
            pageNumber: 1,
            items: [{ listingId, productId }],
          },
        }),
        signal: AbortSignal.timeout(8_000),
      });
    } catch {
      /* ignore */
    }
  }

  try {
    const { httpStatus, body } = await postCart(dc, 0);
    const bodyStatus = body.STATUS_CODE != null ? Number(body.STATUS_CODE) : NaN;
    const statusCode = Number.isFinite(bodyStatus) ? bodyStatus : httpStatus;
    // Fail closed before interpreting cart entry / REMOVE — 429/auth must not look like OOS.
    if (statusCode === 429 || httpStatus === 429) {
      return {
        ok: false,
        reason: 'rate_limited',
        ms: Date.now() - started,
        dc,
        statusCode: 429,
      };
    }
    if (statusCode === 401 || statusCode === 403 || httpStatus === 401 || httpStatus === 403) {
      return {
        ok: false,
        reason: 'auth_error',
        ms: Date.now() - started,
        dc,
        statusCode: Number.isFinite(statusCode) ? statusCode : httpStatus,
      };
    }
    if (statusCode >= 500 || httpStatus >= 500) {
      return {
        ok: false,
        reason: 'server_error',
        ms: Date.now() - started,
        dc,
        statusCode: Number.isFinite(statusCode) ? statusCode : httpStatus,
      };
    }

    const response = (body.RESPONSE && typeof body.RESPONSE === 'object')
      ? body.RESPONSE as Record<string, unknown>
      : {};
    const cartResponse = (response.cartResponse && typeof response.cartResponse === 'object')
      ? response.cartResponse as Record<string, Record<string, unknown>>
      : {};
    const entry = cartResponse[listingId] || {};
    if (!entry || Object.keys(entry).length === 0) {
      return {
        ok: false,
        reason: 'missing_entry',
        ms: Date.now() - started,
        dc,
        statusCode: Number.isFinite(statusCode) ? statusCode : null,
      };
    }

    const present = entry.presentInCart === true;
    const errorCode = entry.errorCode != null ? String(entry.errorCode) : null;
    const errorMessage = entry.errorMessage != null ? String(entry.errorMessage) : null;

    // Confirmed OOS only — REMOVE. Soft/ambiguous add failures fall back to page/fetch.
    if (errorCode === 'ERR_CO_007') {
      await cartRemoveBestEffort();
      return {
        ok: true,
        inStock: false,
        errorCode,
        errorMessage,
        ms: Date.now() - started,
        dc,
      };
    }
    if (!present) {
      return {
        ok: false,
        reason: 'missing_entry',
        ms: Date.now() - started,
        dc,
        statusCode: Number.isFinite(statusCode) ? statusCode : null,
        detail: errorCode ? `presentInCart=false code=${errorCode}` : 'presentInCart=false',
      };
    }
    // Soft cart notices (1000 / ERR_CO_008) still count as stocked.
    const softOk = errorCode == null || errorCode === '1000' || errorCode === 'ERR_CO_008';
    if (!softOk) {
      return {
        ok: false,
        reason: 'missing_entry',
        ms: Date.now() - started,
        dc,
        statusCode: Number.isFinite(statusCode) ? statusCode : null,
        detail: `unexpected cart code=${errorCode}`,
      };
    }

    return {
      ok: true,
      inStock: true,
      errorCode,
      errorMessage,
      ms: Date.now() - started,
      dc,
    };
  } catch (error) {
    return {
      ok: false,
      reason: 'fetch_failed',
      ms: Date.now() - started,
      dc,
      statusCode: null,
      detail: error instanceof Error ? error.message : String(error),
    };
  }
}

function sleepMs(ms: number) {
  return new Promise<void>((resolve) => setTimeout(resolve, ms));
}

type ProbeWatch = ManualSupercoinWatch & {
  previouslyInStock: boolean;
  lastStockNotifiedAt: string | null;
  lastTelegramMessageId: number | null;
  seller: string | null;
  listingId: string | null;
};

let writing: Promise<void> = Promise.resolve();

async function save(report: AvailabilityProbeReport) {
  report.updatedAt = new Date().toISOString();
  const payload = JSON.stringify(report);
  // Atomic replace — UI/SSH readers were catching truncated mid-write JSON and
  // flashing incomplete_shards warnings for the worker being written.
  writing = writing.then(async () => {
    const tmpPath = `${reportPath}.${process.pid}.tmp`;
    await writeFile(tmpPath, payload);
    await rename(tmpPath, reportPath);
  }).catch(error => {
    console.error(error instanceof Error ? error.message : 'could not save probe report');
  });
  await writing;
}

/** Bound in-flight async work (fetch stays free while DB/Telegram drains). */
function createSemaphore(permits: number) {
  let available = Math.max(1, permits);
  const waiters: Array<() => void> = [];
  return {
    async acquire() {
      if (available > 0) {
        available -= 1;
        return;
      }
      await new Promise<void>(resolve => {
        waiters.push(resolve);
      });
    },
    release() {
      const next = waiters.shift();
      if (next) next();
      else available += 1;
    },
  };
}

/**
 * Flipkart page/fetch only — no full-PDP HTML fallback.
 * Missing SuperCoin text on page/fetch used to force HTML confirm; for OOS / no-loot
 * SKUs that doubled latency every pass with the same banner=false result. Next pass retries.
 */
async function probeOne(
  url: string,
  cookie: string,
): Promise<{ html: string; ms: number; source: 'page_fetch' | 'html' }> {
  const started = Date.now();
  const html = await probePageFetch(url, cookie);
  return { html, ms: Date.now() - started, source: 'page_fetch' };
}

/**
 * Seed buy-box buyable without high-SC → try other lids this pass only.
 * Sources: DB listing_id (if not already seed) + lids embedded in seed page/fetch.
 * No /sellers?pid= fetch — Flipkart returns a generic shell (cart noise), not seller lids.
 */
async function probeAlternateListings(input: {
  productId: string;
  seedHtml: string;
  cookie: string;
  startedMs: number;
  /** DB listing_id — tried first when not already the seed buy-box. */
  preferredListingId?: string | null;
}): Promise<{
  html: string;
  ms: number;
  source: 'page_fetch' | 'html';
  listingId: string;
  signals: ReturnType<typeof readAvailabilitySignals>;
} | null> {
  const preferred = normalizeWatchListingId(input.productId, input.preferredListingId);
  const limit = availabilityProbeAlternateLidLimit();
  const ordered = orderAlternateListingIds({
    productId: input.productId,
    seedHtml: input.seedHtml,
    preferredListingIds: preferred ? [preferred] : null,
  });

  for (const listingId of ordered.slice(0, limit)) {
    const url = flipkartCanonicalProductUrl(input.productId, listingId);
    try {
      const probed = await probeOne(url, input.cookie);
      const signals = readAvailabilitySignals(probed.html);
      if (!isAvailableSomewhere(signals)) continue;
      return {
        html: probed.html,
        ms: Date.now() - input.startedMs,
        source: probed.source,
        listingId,
        signals,
      };
    } catch {
      // try next lid
    }
  }
  return null;
}

async function loadReport(): Promise<AvailabilityProbeReport> {
  try {
    const parsed = JSON.parse(await readFile(reportPath, 'utf8')) as AvailabilityProbeReport;
    if (!parsed || !Array.isArray(parsed.rows)) throw new Error('empty');
    return {
      ...parsed,
      pass: parsed.pass ?? 0,
      current: parsed.current ?? null,
      worker: PROBE_WORKER,
    };
  } catch {
    return {
      status: 'idle',
      startedAt: null,
      finishedAt: null,
      pass: 0,
      done: 0,
      total: 0,
      current: null,
      error: null,
      rows: [],
      worker: PROBE_WORKER,
    };
  }
}

async function claimPid() {
  try {
    const existing = Number((await readFile(pidPath, 'utf8')).trim());
    if (existing > 0 && existing !== process.pid) {
      try {
        process.kill(existing, 0);
        console.log(`already running ${existing}`);
        process.exit(0);
      } catch {
        // stale pid file
      }
    }
  } catch {
    // no pid file yet
  }
  await writeFile(pidPath, String(process.pid));
}

async function loadProbeWatches(): Promise<ProbeWatch[]> {
  const base = (await listManualSupercoinWatches({
    activeOnly: true,
    includeStockPins: false,
    probeWorker: PROBE_WORKER,
  }))
    .filter(watch => watch.scanNotify !== false);
  if (!base.length) return [];
  const extra = await query<{
    productId: string;
    seller: string | null;
    listingId: string | null;
    previouslyInStock: boolean;
    lastStockNotifiedAt: string | null;
    lastTelegramMessageId: number | null;
  }>(
    `SELECT product_id AS "productId",
            seller,
            listing_id AS "listingId",
            previously_in_stock AS "previouslyInStock",
            last_stock_notified_at AS "lastStockNotifiedAt",
            last_telegram_message_id AS "lastTelegramMessageId"
     FROM flipkart_manual_supercoin_watches
     WHERE product_id = ANY($1::text[])`,
    [base.map(watch => watch.productId)],
  );
  const byId = new Map(extra.rows.map(row => [row.productId, row]));
  return base.map(watch => {
    const row = byId.get(watch.productId);
    const merged: ProbeWatch = {
      ...watch,
      seller: row?.seller ?? watch.seller ?? null,
      listingId: row?.listingId ?? watch.listingId ?? null,
      previouslyInStock: Boolean(row?.previouslyInStock ?? watch.previouslyInStock),
      lastStockNotifiedAt: row?.lastStockNotifiedAt ?? watch.lastStockNotifiedAt ?? null,
      lastTelegramMessageId: row?.lastTelegramMessageId ?? watch.lastTelegramMessageId ?? null,
    };
    // Seed store from DB on first sight; if a trailing post already wrote newer
    // cadence, overlay that onto this pass's closed-over watch object.
    notifyCadence.mergeFromLoad(merged);
    return merged;
  });
}

/**
 * Probe notify path (zero-regression vs pre-reorder):
 * 1) atomic claim (cross-process / restock 5s dedupe) — cadence only, not stock fields
 * 2) Telegram send
 * 3) unconditional cadence re-stamp (survives stock-write failure / crash window)
 * 4) stock-field DB write last (never before Telegram)
 */
async function applyProbeStockAndMaybeNotify(input: {
  watch: ProbeWatch;
  html: string;
  /** Banner on + Notify off + Change off. */
  inStock: boolean;
  /** Live SuperCoins banner on the page — required for Telegram alert. */
  eligible: boolean;
  /**
   * When false, do not promote catalogue has_banner/eligible from this pass.
   * Default = eligible.
   */
  liveHighScBanner?: boolean;
  /** Buy-box Notify Me — only this clears notify cadence on OOS. */
  notifyMe: boolean;
  telegramEnabled: boolean;
  /**
   * Alt-lid / preferred-lid for this pass — used to convert/ensure affiliate from
   * that seller URL. buyUrl still prefers Earnly/ExtraPe shorts when ready.
   */
  alertListingId?: string | null;
  /** Override seller when page HTML is absent (cart OOS fast-path). */
  sellerOverride?: string | null;
  /**
   * Transient uncertainty (e.g. cart IN but page/fetch failed): write stock fields
   * but skip flicker retract + Notify-Me cadence clear so we don't fake a real OOS.
   */
  skipOosSideEffects?: boolean;
}) {
  const { watch, html, inStock, eligible, telegramEnabled } = input;
  const skipOosSideEffects = input.skipOosSideEffects === true;
  const notifyMe = skipOosSideEffects ? false : input.notifyMe;
  const liveHighScBanner = input.liveHighScBanner ?? eligible;
  // Prefer in-process cadence from a prior trailing post over this pass's watch snapshot.
  notifyCadence.hydrate(watch);
  try {
  const alertListingId = String(input.alertListingId || '').trim().toUpperCase() || null;
  const offer = readProductHtmlOffer(html);
  // Live buy-box seller preferred; cart-hot may pass sellerOverride / DB seller.
  const seller = offer.seller
    || readProductPageSeller(html)
    || (input.sellerOverride ? String(input.sellerOverride).trim() || null : null)
    || (watch.seller ? String(watch.seller).trim() || null : null)
    || null;
  const hasSeller = Boolean(seller);
  const previousPrice = watch.price;
  const nextPrice = offer.price ?? watch.price;
  const wasInStock = Boolean(watch.previouslyInStock);
  const priceChange = wasInStock && inStock
    ? detectManualSupercoinPriceChange(previousPrice, nextPrice)
    : null;
  const previouslyInStock = previouslyInStockAfterProbe({ inStock, hasSeller, wasInStock });

  const deliverableCount = inStock
    ? Math.max(1, Number(watch.stockDeliverableCount ?? 0) || 1)
    : 0;

  // Stock alert already posted → if buyable flips off: edit that caption to
  // stock body + ⏱️ Went out of stock in … (never delete). No confirm window.
  if (telegramEnabled && !skipOosSideEffects) {
    const liveAtMs = watch.lastStockNotifiedAt
      ? Date.parse(watch.lastStockNotifiedAt)
      : NaN;
    const flicker = await maybeConfirmOrRetractManualSupercoinFlicker({
      productId: watch.productId,
      inStock,
      label: watch.title || watch.label,
      buyUrl: readyAffiliateBuyUrlForManualSupercoinWatch(watch),
      price: nextPrice,
      coinAmount: offer.coinAmount ?? watch.coinAmount,
      supercoinPercentage: watch.supercoinPercentage,
      seller: seller ?? watch.seller,
      fallbackMessageId: inStock ? null : watch.lastTelegramMessageId,
      fallbackLiveAtMs: Number.isFinite(liveAtMs) ? liveAtMs : null,
    });
    if (flicker.action === 'retracted') {
      if (flicker.ok) {
        watch.lastStockNotifiedAt = null;
        watch.lastTelegramMessageId = flicker.messageId;
        try {
          await publishExtensionAutoBuyEvent({
            action: 'cancel',
            productId: watch.productId,
            messageId: flicker.messageId,
            label: watch.title || watch.label,
          });
        } catch (error) {
          console.log(JSON.stringify({
            event: 'extension_auto_buy_cancel_failed',
            pid: watch.productId,
            messageId: flicker.messageId,
            error: error instanceof Error ? error.message : String(error),
          }));
        }
      }
      console.log(JSON.stringify({
        event: 'availability_telegram_oos_edited',
        pid: watch.productId,
        messageId: flicker.messageId,
        mode: flicker.mode,
        ok: flicker.ok,
        blinkedMs: flicker.blinkedMs,
        error: flicker.error,
      }));
    }
  }

  const debounced = applyManualSupercoinNotifyDebounce({
    notifyDebounce: watch.notifyDebounce === true,
    inStock,
    notifyMe,
    streak: notifyDebounceStreaks.get(watch.productId),
  });
  notifyDebounceStreaks.set(watch.productId, debounced.streak);
  // Only Notify Me (confident not-buyable) resets cadence.
  const clearNotified = debounced.clearNotified;
  const notifyInStock = debounced.notifyInStock;
  // In-memory cadence clear only after a successful DB stock write (below).

  const canTelegram = Boolean(
    telegramEnabled
    && shouldSendManualScanTelegram(watch)
    && !isBrillareManualSupercoinWatch(watch)
    && eligible
    && notifyInStock
    && hasSeller,
  );
  const decision = decideManualSupercoinStockNotify({
    eligible,
    inStock: notifyInStock,
    wasInStock,
    hasSeller,
    priceChange,
    lastStockNotifiedAt: watch.lastStockNotifiedAt,
  });
  const wantNotify = canTelegram && decision.shouldNotify;

  let notifyOutcome:
    | { sent: true; kind: NonNullable<typeof decision.kind>; messageId: number | null }
    | { sent: false; reason: string } = { sent: false, reason: 'already_alerted' };
  /** True after a winning claim — stock write must not clear cadence. */
  let claimedForNotify = false;

  if (!telegramEnabled) {
    notifyOutcome = { sent: false, reason: 'telegram_flag_off' };
  } else if (!shouldSendManualScanTelegram(watch)) {
    notifyOutcome = { sent: false, reason: 'scan_notify_disabled' };
  } else if (isBrillareManualSupercoinWatch(watch)) {
    notifyOutcome = { sent: false, reason: 'brillare_digest_group' };
  } else if (!eligible) {
    notifyOutcome = { sent: false, reason: 'not_eligible' };
  } else if (!inStock) {
    notifyOutcome = { sent: false, reason: 'not_in_stock' };
  } else if (watch.notifyDebounce === true && !notifyInStock) {
    notifyOutcome = { sent: false, reason: 'notify_debounced' };
  } else if (!seller) {
    notifyOutcome = { sent: false, reason: 'no_seller' };
  } else if (!wantNotify || !decision.kind) {
    notifyOutcome = { sent: false, reason: 'already_alerted' };
  } else {
    const kind = decision.kind;
    // Atomic claim before send — cross-process / restock 5s dedupe (zero regression).
    const claimed = await claimManualSupercoinStockNotify({
      productId: watch.productId,
      intervalMs: decision.shouldNotifyReminder || decision.shouldNotifyPriceChange
        ? manualSupercoinReminderIntervalMs()
        : 0,
      allowRestock: decision.shouldNotifyNewStock,
    });
    if (!claimed) {
      notifyOutcome = { sent: false, reason: 'already_alerted' };
    } else {
      claimedForNotify = true;
      watch.lastStockNotifiedAt = new Date().toISOString();
      if (claimed.lastTelegramMessageId != null) {
        watch.lastTelegramMessageId = claimed.lastTelegramMessageId;
      }
      const rollbackNotified = async () => {
        let cleared = false;
        let lastError: string | undefined;
        for (let attempt = 0; attempt < 3; attempt += 1) {
          try {
            await clearManualSupercoinStockNotified(watch.productId);
            cleared = true;
            break;
          } catch (error) {
            lastError = error instanceof Error ? error.message : String(error);
          }
        }
        if (cleared) {
          watch.lastStockNotifiedAt = null;
          claimedForNotify = false;
        } else {
          // Keep claim stamp in DB + memory so this pass cannot look "unsent".
          console.log(JSON.stringify({
            event: 'availability_telegram_rollback_failed',
            pid: watch.productId,
            error: lastError?.slice(0, 300),
          }));
        }
      };

      let buyUrl: string | null = null;
      let telegramMessageId: number | null = null;
      try {
        // Conversion source may be lid-pinned Flipkart, but the posted buyUrl must
        // always be a ready Earnly/ExtraPe short — never flipkart.com.
        const affiliateSource = alertListingId
          ? flipkartCanonicalProductUrl(watch.productId, alertListingId)
          : (manualSupercoinWatchPageUrl(watch) || watch.productUrl || watch.sourceShortUrl);
        const withAffiliate = await ensureManualSupercoinAffiliate(
          watch.productId,
          affiliateSource,
          { convertEarnly: true },
        );
        const preferred = await getManualSupercoinAffiliateProvider();
        buyUrl = readyAffiliateBuyUrlForManualSupercoinWatch(withAffiliate ?? watch, preferred);
        if (!buyUrl) {
          await rollbackNotified();
          console.log(JSON.stringify({
            event: 'availability_telegram_skipped',
            pid: watch.productId,
            seller,
            kind,
            reason: 'affiliate_not_ready',
          }));
          notifyOutcome = { sent: false, reason: 'affiliate_not_ready' };
        } else {
        // Buy on Alert is independent of Telegram — publish first; TG fail must
        // not cancel/retract the extension event (only real flicker OOS does).
        try {
          await publishExtensionAutoBuyEvent({
            action: 'buy',
            productId: watch.productId,
            messageId: null,
            buyUrl,
            label: watch.title || watch.label,
          });
        } catch (error) {
          console.log(JSON.stringify({
            event: 'extension_auto_buy_publish_failed',
            pid: watch.productId,
            error: error instanceof Error ? error.message : String(error),
          }));
        }
        const text = formatManualSupercoinStockTelegramMessage({
          label: watch.label,
          title: watch.title,
          brand: watch.brand,
          productId: watch.productId,
          price: nextPrice,
          previousPrice: decision.shouldNotifyPriceChange ? previousPrice : null,
          coinAmount: offer.coinAmount ?? watch.coinAmount,
          supercoinPercentage: watch.supercoinPercentage,
          seller,
          locationCount: deliverableCount,
          buyUrl,
          isRestock: kind === 'restock',
          priceChange: decision.shouldNotifyPriceChange ? priceChange as ManualSupercoinPriceChange : null,
        });
        // Stock fields still wait until after Telegram.
        const result = await notifyManualSupercoinStockIfConfigured({
          text,
          buyUrl,
          productId: watch.productId,
          imageUrl: offer.imageUrl ?? watch.imageUrl,
          previousMessageId: watch.lastTelegramMessageId,
        });
        if (result.sent) {
          telegramMessageId = result.messageId ?? null;
          // Unconditional re-stamp ASAP so a later stock-write failure cannot re-alert.
          await markManualSupercoinStockNotified(watch.productId).catch(() => undefined);
          watch.lastStockNotifiedAt = new Date().toISOString();
          console.log(JSON.stringify({
            event: 'availability_telegram_notified',
            pid: watch.productId,
            seller,
            buyUrl,
            kind,
            priceChange,
            previousPrice,
            price: nextPrice,
            messageId: result.messageId ?? undefined,
          }));
          notifyOutcome = { sent: true, kind, messageId: result.messageId };
        } else {
          await rollbackNotified();
          console.log(JSON.stringify({
            event: 'availability_telegram_skipped',
            pid: watch.productId,
            seller,
            buyUrl,
            kind,
            priceChange,
            previousPrice,
            price: nextPrice,
            reason: 'reason' in result ? result.reason : undefined,
          }));
          notifyOutcome = {
            sent: false,
            reason: 'reason' in result ? result.reason ?? 'telegram_skipped' : 'telegram_skipped',
          };
        }
        }
      } catch (error) {
        await rollbackNotified();
        const message = error instanceof Error ? error.message : String(error);
        console.log(JSON.stringify({
          event: 'availability_telegram_failed',
          pid: watch.productId,
          seller,
          buyUrl,
          kind,
          priceChange,
          previousPrice,
          price: nextPrice,
          error: message.slice(0, 300),
        }));
        notifyOutcome = { sent: false, reason: 'telegram_throw' };
      }
    }
  }

  // Stock fields always after the Telegram attempt (never before).
  // Cadence already claimed/re-stamped on success — do not clearNotified over it.
  const stockClearNotified = (notifyOutcome.sent || claimedForNotify) ? false : clearNotified;
  // After a live high-SC + Buy Now alert (or claim), pin listing_id to that buy-box
  // so the next seed fetch stays on the seller that actually had the deal.
  const alertWent = notifyOutcome.sent || claimedForNotify;
  const liveListingId = alertWent && inStock && eligible
    ? normalizeWatchListingId(
      watch.productId,
      alertListingId
        || primaryListingIdFromProductHtml(html, watch.productId)
        || watch.listingId,
    )
    : null;
  // Catalogue eligible/has_banner: promote only on confident high-SC banner;
  // thin page/fetch leaves columns unchanged (null sentinels).
  const offerSync = buildAvailabilityProbeOfferSync({
    liveHighScBanner,
    offer,
    watch,
  });
  try {
    await updateManualSupercoinStock({
      productId: watch.productId,
      inStock,
      deliverableCount,
      // Keep a real View-locations pin-pass count when still OOS / still in stock.
      checked: Math.max(1, Number(watch.stockChecked ?? 0) || 1),
      // Only persist seller when the SuperCoins banner is on — otherwise Titan/no-banner
      // buy-box would overwrite the catalogue seller (probe must not seller-lock).
      seller: eligible ? seller : null,
      previouslyInStock,
      markNotified: notifyOutcome.sent || claimedForNotify,
      clearNotified: stockClearNotified,
      error: null,
      listingId: liveListingId,
      offerSync,
    });
    // Mirror Notify Me clear into memory only after DB accepted it.
    if (stockClearNotified) {
      watch.lastStockNotifiedAt = null;
    }
    if (offerSync.hasBanner === true) watch.hasBanner = true;
    if (offerSync.eligible === true) watch.eligible = true;
    if (offerSync.price != null) watch.price = offerSync.price;
    if (offerSync.coinAmount != null) watch.coinAmount = offerSync.coinAmount;
    if (offerSync.supercoinPercentage != null) watch.supercoinPercentage = offerSync.supercoinPercentage;
    if (liveListingId) {
      watch.listingId = liveListingId;
      console.log(JSON.stringify({
        event: 'availability_listing_id_persisted',
        pid: watch.productId,
        listingId: liveListingId,
        fromAlt: Boolean(alertListingId),
      }));
    }
  } catch (stockError) {
    if (notifyOutcome.sent) {
      // Cadence stamp must survive stock-write failure (Bugbot High).
      await markManualSupercoinStockNotified(watch.productId).catch(() => undefined);
      console.log(JSON.stringify({
        event: 'availability_stock_write_failed_after_telegram',
        pid: watch.productId,
        error: stockError instanceof Error ? stockError.message : String(stockError),
      }));
    } else {
      throw stockError;
    }
  }
  watch.previouslyInStock = previouslyInStock;
  watch.inStock = inStock;
  if (eligible && seller) watch.seller = seller;
  watch.stockDeliverableCount = deliverableCount;
  if (notifyOutcome.sent) {
    watch.lastStockNotifiedAt = new Date().toISOString();
    if (notifyOutcome.messageId != null) {
      await setManualSupercoinTelegramMessageId(watch.productId, notifyOutcome.messageId).catch(() => undefined);
      watch.lastTelegramMessageId = notifyOutcome.messageId;
    }
  }

  return notifyOutcome;
  } finally {
    notifyCadence.remember(watch);
  }
}

async function main() {
  await mkdir(path.dirname(reportPath), { recursive: true });
  await claimPid();
  const report = await loadReport();
  report.worker = PROBE_WORKER;
  report.status = 'running';
  report.startedAt = report.startedAt ?? new Date().toISOString();
  report.finishedAt = null;
  report.error = null;
  await save(report);
  const telegramEnabled = availabilityProbeTelegramEnabled();
  const hotCartStock = availabilityProbeHotCartStockEnabled();
  console.log(
    `availability probe loop pid ${process.pid} worker=${PROBE_WORKER ?? 'all'} telegram=${telegramEnabled ? 'on' : 'off'} concurrency=${CONCURRENCY} hotCart=${hotCartStock ? 'on' : 'off'}`,
  );

  // Post-work (DB/Telegram) trails the fetch pass so the next pass can start
  // immediately after Flipkart fetches finish (~200–400ms saved on hot 1-SKU).
  const postSem = createSemaphore(CONCURRENCY);
  const postByProduct = new Map<string, Promise<void>>();
  let postsTail: Promise<void> = Promise.resolve();
  let postsInflight = 0;
  let reportChain: Promise<void> = Promise.resolve();
  const withReport = (fn: () => Promise<void>) => {
    const run = reportChain.then(fn, fn);
    reportChain = run.then(() => undefined, () => undefined);
    return run;
  };

  const stop = async () => {
    await postsTail.catch(() => undefined);
    report.status = 'idle';
    report.current = null;
    report.finishedAt = new Date().toISOString();
    await save(report);
    process.exit(0);
  };
  process.on('SIGTERM', () => void stop());
  process.on('SIGINT', () => void stop());

  while (true) {
    const cookie = await flipkartCookieHeader();
    const watches = await loadProbeWatches();
    if (!watches.length) {
      // Keep shard heartbeat alive so empty workers (e.g. standby w4) stay "running".
      report.status = 'running';
      report.total = 0;
      report.done = 0;
      report.current = null;
      report.error = null;
      await save(report);
      console.log(
        `pass ${report.pass} idle empty worker=${PROBE_WORKER ?? 'all'} telegram=${telegramEnabled ? 'on' : 'off'}`,
      );
      await new Promise(resolve => setTimeout(resolve, 3000));
      continue;
    }
    const ids = new Set(watches.map(watch => watch.productId));
    report.rows = report.rows.filter(row => ids.has(row.productId));
    report.pass += 1;
    const passNo = report.pass;
    report.done = 0;
    report.total = watches.length;
    report.current = null;
    report.status = 'running';
    await save(report);
    console.log(
      `pass ${passNo} probing ${watches.length} worker=${PROBE_WORKER ?? 'all'} telegram=${telegramEnabled ? 'on' : 'off'} concurrency=${CONCURRENCY}`,
    );
    const passWallStarted = Date.now();

    let cursor = 0;
    const pendingPosts: Promise<void>[] = [];
    const passRows: AvailabilityProbeRow[] = [];

    async function worker() {
      while (cursor < watches.length) {
        const index = cursor;
        cursor += 1;
        const watch = watches[index];
        // Prefer DB listing_id when valid (`LST{pid}…`); else pid-only.
        const preferredListingId = normalizeWatchListingId(watch.productId, watch.listingId);
        const productUrl = flipkartCanonicalProductUrl(watch.productId, preferredListingId);
        const row: AvailabilityProbeRow = {
          productId: watch.productId,
          label: watch.label,
          title: watch.title,
          productUrl,
          extrapeUrl: watch.affiliateStatus === 'ready' ? watch.affiliateUrl : null,
          earnlyUrl: watch.earnlyAffiliateStatus === 'ready' ? watch.earnlyAffiliateUrl : null,
          seller: null,
          banner: false,
          bannerText: null,
          notify: false,
          changeAddress: false,
          addressControl: null,
          availableSomewhere: false,
          ms: null,
          error: null,
        };
        await withReport(async () => {
          if (report.pass === passNo) report.current = watch.label;
        });
        let html = '';
        let probeSource: 'page_fetch' | 'html' | 'cart' | 'cart_page' | null = null;
        /** Alt-lid win this pass only — never written to DB listing_id. */
        let alertListingId: string | null = null;
        /** Cart OOS / soft write: post stock update without (or with empty) page HTML. */
        let cartOosFast = false;
        /** Hybrid path used — allow sellerOverride from row/DB for Telegram. */
        let usedHybridCart = false;
        /** Cart IN but page failed: write in_stock=false without flicker/cadence clear. */
        let skipOosSideEffects = false;
        /** Cart error + classic page fail: leave DB untouched (better than false OOS). */
        let uncertainSkipPost = false;
        try {
          const passStarted = Date.now();
          const useCart = hotCartStock && Boolean(preferredListingId);

          const resolveSeller = async (
            pageBlob: string,
            pageUrl: string,
          ): Promise<string | null> => {
            let seller = readProductPageSeller(pageBlob) || watch.seller || null;
            if (seller) return seller;
            // Banner path needs a seller for Telegram — try full PDP HTML once.
            try {
              const response = await fetch(pageUrl, {
                headers: {
                  Accept: 'text/html',
                  'User-Agent': USER_AGENT,
                  Cookie: cookie,
                },
                redirect: 'follow',
                signal: AbortSignal.timeout(12_000),
              });
              if (response.ok) {
                const doc = await response.text();
                seller = readProductPageSeller(doc) || watch.seller || null;
              }
            } catch {
              /* ignore */
            }
            return seller;
          };

          const runClassicPageProbe = async (fallbackReason: string | null) => {
            if (fallbackReason) {
              console.log(JSON.stringify({
                event: 'availability_cart_fallback_page_fetch',
                pid: watch.productId,
                reason: fallbackReason,
              }));
            }
            const probed = await probeOne(productUrl, cookie);
            html = probed.html;
            probeSource = probed.source;
            let signals = readAvailabilitySignals(html);
            row.banner = signals.banner;
            row.bannerText = signals.bannerText;
            row.notify = signals.notify;
            row.changeAddress = signals.changeAddress;
            row.addressControl = signals.addressControl;
            row.availableSomewhere = isAvailableSomewhere(signals);
            row.seller = readProductPageSeller(html) || watch.seller || null;
            row.ms = probed.ms;

            // Seed already used DB lid when present. Full alt only when that buy-box is
            // purchaseable but missing high-SC (other lids from seed HTML / DB; no /sellers).
            const runFullAlt = shouldProbeAlternateListings(signals, html);
            if (runFullAlt) {
              const alt = await probeAlternateListings({
                productId: watch.productId,
                seedHtml: html,
                cookie,
                startedMs: passStarted,
                preferredListingId,
              });
              if (alt) {
                html = alt.html;
                probeSource = alt.source;
                signals = alt.signals;
                alertListingId = alt.listingId;
                row.productUrl = flipkartCanonicalProductUrl(watch.productId, alt.listingId);
                row.banner = signals.banner;
                row.bannerText = signals.bannerText;
                row.notify = signals.notify;
                row.changeAddress = signals.changeAddress;
                row.addressControl = signals.addressControl;
                row.availableSomewhere = isAvailableSomewhere(signals);
                row.seller = readProductPageSeller(html) || watch.seller || null;
                row.ms = alt.ms;
                console.log(JSON.stringify({
                  event: 'availability_alternate_lid_hit',
                  pid: watch.productId,
                  listingId: alt.listingId,
                  seller: row.seller,
                  banner: row.banner,
                  preferred: preferredListingId === alt.listingId,
                }));
              }
            }
          };

          const applyCartInBannerPage = async (cartMs: number) => {
            const probed = await probeOne(productUrl, cookie);
            html = probed.html;
            probeSource = 'cart_page';
            alertListingId = preferredListingId;
            let signals = readAvailabilitySignals(html);
            row.banner = signals.banner;
            row.bannerText = signals.bannerText;
            row.changeAddress = signals.changeAddress;
            row.addressControl = signals.addressControl;
            row.seller = await resolveSeller(html, productUrl);
            row.ms = cartMs + probed.ms;

            // Cart confirmed preferred lid; still try alt lids if this page lacks high-SC.
            // Ignore Notify Me for the gate (cart already proved addable on preferred).
            if (!signals.banner && hasBuyBoxPurchaseCta(html)) {
              const alt = await probeAlternateListings({
                productId: watch.productId,
                seedHtml: html,
                cookie,
                startedMs: passStarted,
                preferredListingId,
              });
              if (alt) {
                html = alt.html;
                probeSource = 'cart_page';
                signals = alt.signals;
                alertListingId = alt.listingId;
                const altUrl = flipkartCanonicalProductUrl(watch.productId, alt.listingId);
                row.productUrl = altUrl;
                row.banner = signals.banner;
                row.bannerText = signals.bannerText;
                row.changeAddress = signals.changeAddress;
                row.addressControl = signals.addressControl;
                row.seller = await resolveSeller(html, altUrl);
                row.ms = alt.ms;
                console.log(JSON.stringify({
                  event: 'availability_cart_alternate_lid_hit',
                  pid: watch.productId,
                  listingId: alt.listingId,
                  seller: row.seller,
                  banner: row.banner,
                  preferred: preferredListingId === alt.listingId,
                }));
              }
            }

            // Alert / DB in_stock only with banner ∧ seller (TG needs seller).
            row.availableSomewhere = Boolean(row.banner && row.seller);
            if (row.banner && !row.seller) {
              // Cart+banner live but seller parse failed — do NOT Notify-Me / flicker OOS.
              row.notify = false;
              skipOosSideEffects = true;
              console.log(JSON.stringify({
                event: 'availability_cart_banner_no_seller',
                pid: watch.productId,
                listingId: preferredListingId,
              }));
            } else if (!row.banner) {
              // Cart IN but no high-SC → confident non-alert; clear cadence like OOS.
              row.notify = true;
            } else {
              row.notify = false;
            }
            console.log(JSON.stringify({
              event: 'availability_cart_page_banner',
              pid: watch.productId,
              listingId: preferredListingId,
              banner: row.banner,
              seller: row.seller,
              hybridInStock: row.availableSomewhere,
              cartMs,
              pageMs: probed.ms,
            }));
          };

          if (useCart && preferredListingId) {
            usedHybridCart = true;
            const cart = await probeCartStock({
              productId: watch.productId,
              listingId: preferredListingId,
              cookie,
              refererUrl: productUrl,
            });

            if (!cart.ok) {
              console.log(JSON.stringify({
                event: 'availability_cart_skip',
                pid: watch.productId,
                listingId: preferredListingId,
                reason: cart.reason,
                statusCode: cart.statusCode,
                detail: cart.detail ?? null,
                ms: cart.ms,
                dc: cart.dc,
              }));
              if (cart.reason === 'rate_limited') {
                // 429 is not cart OOS. Fall back to page/fetch for alerts/DB until
                // cart quota recovers; never write OOS from the throttled cart call.
                await sleepMs(200 + Math.floor(Math.random() * 300));
                usedHybridCart = false;
                console.log(JSON.stringify({
                  event: 'availability_cart_429_page_fetch_fallback',
                  pid: watch.productId,
                  listingId: preferredListingId,
                  ms: cart.ms,
                }));
                await runClassicPageProbe('cart_rate_limited');
              } else {
                // 5xx/auth/missing/fetch → skip this pass (no DB write). Next loop retries.
                uncertainSkipPost = true;
                row.ms = cart.ms;
                row.error = null;
              }
            } else {
              console.log(JSON.stringify({
                event: 'availability_cart_stock',
                pid: watch.productId,
                listingId: preferredListingId,
                inStock: cart.inStock,
                errorCode: cart.errorCode,
                errorMessage: cart.errorMessage,
                ms: cart.ms,
                dc: cart.dc,
              }));

              if (!cart.inStock) {
                // 1) Cart OOS → skip page/fetch
                cartOosFast = true;
                probeSource = 'cart';
                row.ms = cart.ms;
                row.availableSomewhere = false;
                row.notify = true;
                row.banner = false;
                row.bannerText = null;
                row.changeAddress = false;
                row.addressControl = null;
                row.seller = watch.seller || 'cart';
              } else {
                // 2) Cart IN → page/fetch banner (+ alt lids). Retry once on page fail.
                try {
                  await applyCartInBannerPage(cart.ms);
                } catch (pageError) {
                  const pageMsg = pageError instanceof Error ? pageError.message : String(pageError);
                  console.log(JSON.stringify({
                    event: 'availability_cart_page_retry',
                    pid: watch.productId,
                    error: pageMsg.slice(0, 200),
                  }));
                  await sleepMs(400);
                  try {
                    await applyCartInBannerPage(cart.ms);
                  } catch (pageError2) {
                    const msg2 = pageError2 instanceof Error ? pageError2.message : String(pageError2);
                    console.log(JSON.stringify({
                      event: 'availability_cart_page_failed',
                      pid: watch.productId,
                      error: msg2.slice(0, 200),
                    }));
                    // Soft write: in_stock=false without flicker/cadence clear; leave cart.
                    html = '';
                    cartOosFast = true;
                    skipOosSideEffects = true;
                    probeSource = 'cart';
                    row.ms = cart.ms;
                    row.availableSomewhere = false;
                    row.notify = false;
                    row.banner = false;
                    row.bannerText = null;
                    row.changeAddress = false;
                    row.addressControl = null;
                    row.seller = watch.seller || 'cart';
                    row.error = null;
                  }
                }
              }
            }
          } else {
            if (hotCartStock && !preferredListingId) {
              await runClassicPageProbe('missing_listing_id');
            } else {
              await runClassicPageProbe(null);
            }
          }
        } catch (error) {
          row.error = error instanceof Error ? error.message : 'probe failed';
        }

        passRows.push(row);
        // Progress = fetch complete (not trailing DB/Telegram), so overlapping
        // posts cannot leave done stuck at 0 after the next pass resets.
        await withReport(async () => {
          const existing = report.rows.findIndex(item => item.productId === row.productId);
          if (existing >= 0) report.rows[existing] = row;
          else report.rows.push(row);
          if (report.pass === passNo) {
            report.done += 1;
            if (report.current === watch.label) report.current = null;
          }
          await save(report);
          console.log(
            `pass ${passNo} ${report.pass === passNo ? `${report.done}/${report.total}` : 'fetched'} ${watch.productId} banner=${row.banner} notify=${row.notify} change=${row.changeAddress} src=${probeSource ?? 'err'} ms=${row.ms ?? '-'}`,
          );
        });
        const capturedHtml = html;
        const capturedAlertListingId = alertListingId;
        const capturedCartOosFast = cartOosFast;
        const capturedHybridCart = usedHybridCart;
        const capturedSkipOosSideEffects = skipOosSideEffects;
        const capturedUncertainSkipPost = uncertainSkipPost;
        // Acquire inside the post task (not on the fetch worker) so the next pass
        // can start fetching while DB/Telegram from this pass still drains.
        const runPost = async () => {
          await postSem.acquire();
          try {
            if (
              !row.error
              && !capturedUncertainSkipPost
              && (capturedHtml || capturedCartOosFast)
            ) {
              try {
                const notifyResult = await applyProbeStockAndMaybeNotify({
                  watch,
                  html: capturedHtml,
                  inStock: row.availableSomewhere,
                  // Alert only with live high-SC banner + seller (cart OOS → banner false).
                  eligible: Boolean(row.banner && (row.seller || watch.seller)),
                  liveHighScBanner: row.banner,
                  notifyMe: row.notify,
                  telegramEnabled,
                  alertListingId: capturedAlertListingId
                    ?? (capturedCartOosFast ? preferredListingId : null),
                  sellerOverride: capturedHybridCart
                    ? (row.seller || watch.seller || (capturedCartOosFast ? 'cart' : null))
                    : (row.seller || watch.seller || null),
                  skipOosSideEffects: capturedSkipOosSideEffects,
                });
                if (
                  telegramEnabled
                  && !notifyResult.sent
                  && notifyResult.reason !== 'already_alerted'
                  && notifyResult.reason !== 'not_in_stock'
                  && notifyResult.reason !== 'not_eligible'
                  && notifyResult.reason !== 'notify_debounced'
                  && notifyResult.reason !== 'flicker_pending'
                ) {
                  console.log(JSON.stringify({
                    event: 'availability_telegram_skipped',
                    pid: watch.productId,
                    reason: notifyResult.reason,
                  }));
                }
              } catch (notifyError) {
                console.log(JSON.stringify({
                  event: 'availability_stock_or_telegram_failed',
                  pid: watch.productId,
                  error: notifyError instanceof Error ? notifyError.message : String(notifyError),
                }));
              }
            }
          } finally {
            postSem.release();
          }
        };
        const prevPost = postByProduct.get(watch.productId) ?? Promise.resolve();
        postsInflight += 1;
        const post = prevPost.then(runPost, runPost).finally(() => {
          postsInflight -= 1;
          if (postByProduct.get(watch.productId) === post) postByProduct.delete(watch.productId);
        });
        postByProduct.set(watch.productId, post);
        pendingPosts.push(post.then(() => undefined, () => undefined));
      }
    }

    const workers = Math.min(CONCURRENCY, Math.max(watches.length, 1));
    await Promise.all(Array.from({ length: workers }, () => worker()));
    // Do not await pendingPosts here — next pass fetches immediately.
    postsTail = Promise.all([postsTail, ...pendingPosts]).then(() => undefined, () => undefined);
    await withReport(async () => {
      if (report.pass === passNo) {
        report.current = null;
        await save(report);
      }
    });
    const somewhere = passRows.filter(row => row.availableSomewhere).length;
    console.log(
      `pass ${passNo} done somewhere=${somewhere} ms=${Date.now() - passWallStarted}`,
    );
    // Backpressure: don't let trailing posts/HTML pile up across passes.
    if (postsInflight > CONCURRENCY * 2) {
      await postsTail.catch(() => undefined);
    }
  }
}

void main();
