import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { ensureManualSupercoinAffiliate } from '../src/lib/manual-supercoin-affiliate';
import {
  AVAILABILITY_PROBE_HOT_WORKERS,
  availabilityProbeAlternateLidLimit,
  availabilityProbePaths,
  availabilityProbeTelegramEnabled,
  availabilityProbeWorkerId,
  filterHotWatchesForRestShare,
  isAvailabilityProbeHotWorker,
  isAvailabilityProbeRestWorker,
  isAvailableSomewhere,
  mergeProbeWatchListsByProductId,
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
import { buildAvailabilityProbeOfferSync, nextHotBannerClear } from '../src/lib/manual-supercoin-offer-sync';
import {
  maybeConfirmOrRetractManualSupercoinFlicker,
} from '../src/lib/manual-supercoin-flicker-confirm';
import {
  applyManualSupercoinNotifyDebounce,
  MANUAL_SUPERCOIN_OOS_DEBOUNCE_PASSES,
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
  updateManualSupercoinBannerFields,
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
/** Consecutive non-buyable passes for notify_debounce watches that were in stock. Lost on restart — OK. */
const oosDebounceStreaks = new Map<string, number>();
/** Hot Rest banner misses. Cleared when a pass sees the banner. Lost on restart — OK. */
const hotBannerMissStreaks = new Map<string, number>();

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
  const owned = (await listManualSupercoinWatches({
    activeOnly: true,
    includeStockPins: false,
    probeWorker: PROBE_WORKER,
  }))
    .filter(watch => watch.scanNotify !== false);

  // Rest shards also page_fetch a hash-share of Hot-band SKUs (probe_worker stays
  // Hot for cart). Banner, price, and coins only — cart owns stock, TG, OOS edit, and events.
  let base = owned;
  if (isAvailabilityProbeRestWorker(PROBE_WORKER)) {
    const hotBand = (await listManualSupercoinWatches({
      activeOnly: true,
      includeStockPins: false,
      probeWorkers: AVAILABILITY_PROBE_HOT_WORKERS,
    }))
      .filter(watch => watch.scanNotify !== false);
    const hotShare = filterHotWatchesForRestShare(hotBand, PROBE_WORKER);
    base = mergeProbeWatchListsByProductId(owned, hotShare);
  }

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
  /** From app_settings `manual_supercoin_affiliate_provider` (pass-scoped). */
  preferredAffiliate: 'earnly' | 'extrape';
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

  // Hot-band: cart owns stock, in-stock TG, OOS edit, and buy/cancel.
  // Rest writes banner, price, and coins only.
  const hotBandOwnedByCart = isAvailabilityProbeHotWorker(watch.probeWorker);
  if (hotBandOwnedByCart) {
    const offerSync = buildAvailabilityProbeOfferSync({
      liveHighScBanner,
      offer,
      watch,
    });
    const sawBanner = offerSync.hasBanner === true;
    const bannerClear = nextHotBannerClear({
      sawBanner,
      streak: hotBannerMissStreaks.get(watch.productId) ?? 0,
    });
    if (bannerClear.streak === 0) hotBannerMissStreaks.delete(watch.productId);
    else hotBannerMissStreaks.set(watch.productId, bannerClear.streak);
    const writeBanner = sawBanner || bannerClear.clearBanner;
    await updateManualSupercoinBannerFields({
      productId: watch.productId,
      hasBanner: writeBanner ? offerSync.hasBanner : null,
      eligible: writeBanner ? offerSync.eligible : null,
      writeBannerText: writeBanner && offerSync.writeBannerText,
      bannerText: offerSync.bannerText,
      price: offerSync.price,
      coinAmount: offerSync.coinAmount,
      supercoinPercentage: offerSync.supercoinPercentage,
    });
    if (writeBanner && offerSync.hasBanner != null) watch.hasBanner = offerSync.hasBanner;
    if (writeBanner && offerSync.eligible != null) watch.eligible = offerSync.eligible;
    if (offerSync.price != null) watch.price = offerSync.price;
    if (offerSync.coinAmount != null) watch.coinAmount = offerSync.coinAmount;
    if (offerSync.supercoinPercentage != null) watch.supercoinPercentage = offerSync.supercoinPercentage;
    return { sent: false, reason: 'hot_cart_owns_notify' };
  }

  // Debounced watches: a single non-buyable pass (e.g. SC banner missing on one fetch)
  // must not write OOS, edit the alert or re-arm first-stock. Hold state until N in a row.
  // 429 / fetch-error passes never reach here, so they neither count nor reset the streak.
  if (watch.notifyDebounce === true && !skipOosSideEffects) {
    if (inStock) {
      oosDebounceStreaks.delete(watch.productId);
    } else if (wasInStock || watch.lastStockNotifiedAt) {
      const misses = (oosDebounceStreaks.get(watch.productId) ?? 0) + 1;
      if (misses < MANUAL_SUPERCOIN_OOS_DEBOUNCE_PASSES) {
        oosDebounceStreaks.set(watch.productId, misses);
        console.log(JSON.stringify({
          event: 'availability_oos_debounced',
          pid: watch.productId,
          misses,
          required: MANUAL_SUPERCOIN_OOS_DEBOUNCE_PASSES,
          notifyMe,
        }));
        return { sent: false, reason: 'oos_debounced' };
      }
      oosDebounceStreaks.delete(watch.productId);
    }
  }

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
      buyUrl: readyAffiliateBuyUrlForManualSupercoinWatch(watch, input.preferredAffiliate),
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
  // Only Notify Me (confident not-buyable) resets cadence — never for Hot-band
  // (would wipe cart's in-flight claim / double-TG lock).
  const clearNotified = hotBandOwnedByCart ? false : debounced.clearNotified;
  const notifyInStock = debounced.notifyInStock;

  // Spec: stock/banner DB before claim/TG so cart gate sees fresh columns.
  const earlyOfferSync = buildAvailabilityProbeOfferSync({
    liveHighScBanner,
    offer,
    watch,
  });
  await updateManualSupercoinStock({
    productId: watch.productId,
    inStock,
    deliverableCount,
    checked: Math.max(1, Number(watch.stockChecked ?? 0) || 1),
    seller: eligible ? seller : null,
    previouslyInStock,
    markNotified: false,
    clearNotified: Boolean(clearNotified && !inStock),
    error: null,
    offerSync: earlyOfferSync,
  });
  if (clearNotified && !inStock) {
    watch.lastStockNotifiedAt = null;
  }
  if (earlyOfferSync.hasBanner != null) watch.hasBanner = earlyOfferSync.hasBanner;
  if (earlyOfferSync.eligible != null) watch.eligible = earlyOfferSync.eligible;
  if (earlyOfferSync.price != null) watch.price = earlyOfferSync.price;
  if (earlyOfferSync.coinAmount != null) watch.coinAmount = earlyOfferSync.coinAmount;
  if (earlyOfferSync.supercoinPercentage != null) {
    watch.supercoinPercentage = earlyOfferSync.supercoinPercentage;
  }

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
  } else if (hotBandOwnedByCart) {
    notifyOutcome = { sent: false, reason: 'hot_cart_owns_notify' };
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
      // Claim nulled DB message id — keep prior id only for previousMessageId / rollback.
      const previousTelegramMessageId = claimed.lastTelegramMessageId;
      watch.lastTelegramMessageId = null;
      const rollbackNotified = async () => {
        let cleared = false;
        let lastError: string | undefined;
        for (let attempt = 0; attempt < 3; attempt += 1) {
          try {
            await clearManualSupercoinStockNotified(watch.productId, {
              restoreTelegramMessageId: previousTelegramMessageId,
            });
            cleared = true;
            break;
          } catch (error) {
            lastError = error instanceof Error ? error.message : String(error);
          }
        }
        if (cleared) {
          watch.lastStockNotifiedAt = null;
          watch.lastTelegramMessageId = previousTelegramMessageId;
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
        const preferred = input.preferredAffiliate;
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
        // Rest-owned: auto-buy after claim. Hot-band: cart owns buy events —
        // skip second buy when Rest is only TG backup.
        if (!hotBandOwnedByCart) {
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
          telegramPhotoFileId: watch.telegramPhotoFileId,
          telegramPhotoSourceUrl: watch.telegramPhotoSourceUrl,
          previousMessageId: previousTelegramMessageId,
        });
        if (result.sent) {
          telegramMessageId = result.messageId ?? null;
          // Write new message id BEFORE stamp refresh — OOS claim needs both and
          // must not edit a prior alert id while this post is in flight.
          if (result.messageId != null) {
            await setManualSupercoinTelegramMessageId(watch.productId, result.messageId).catch(() => undefined);
            watch.lastTelegramMessageId = result.messageId;
          }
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

  // Early write already persisted stock/banner. Final write: claim/TG cadence + lid pin.
  // Never clearNotified after a winning claim (would undo the double-TG lock).
  const stockClearNotified = false;
  const alertWent = notifyOutcome.sent || claimedForNotify;
  const liveListingId = alertWent && inStock && eligible
    ? normalizeWatchListingId(
      watch.productId,
      alertListingId
        || primaryListingIdFromProductHtml(html, watch.productId)
        || watch.listingId,
    )
    : null;
  try {
    if (notifyOutcome.sent || claimedForNotify || liveListingId) {
      await updateManualSupercoinStock({
        productId: watch.productId,
        inStock,
        deliverableCount,
        checked: Math.max(1, Number(watch.stockChecked ?? 0) || 1),
        seller: eligible ? seller : null,
        previouslyInStock,
        markNotified: notifyOutcome.sent || claimedForNotify,
        clearNotified: stockClearNotified,
        error: null,
        listingId: liveListingId,
      });
    }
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
  console.log(
    `availability probe loop pid ${process.pid} worker=${PROBE_WORKER ?? 'all'} telegram=${telegramEnabled ? 'on' : 'off'} concurrency=${CONCURRENCY}`,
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

  /** Banner eligibility differs per account; a primary miss can be a fallback hit. */
  const FALLBACK_RETRY_MS = 60_000;
  const fallbackTriedAt = new Map<string, number>();
  const fallbackWins = new Set<string>();
  /** Consecutive fallback misses while in fallbackWins. Drop to cooldown only after this many. */
  const FALLBACK_MISS_LIMIT = 5;
  const fallbackMisses = new Map<string, number>();

  while (true) {
    const cookie = await flipkartCookieHeader();
    const fallbackCookie = String(process.env.FLIPKART_COOKIE_FALLBACK || '').trim();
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
    const preferredAffiliate = telegramEnabled
      ? await getManualSupercoinAffiliateProvider()
      : 'extrape';
    console.log(
      `pass ${passNo} probing ${watches.length} worker=${PROBE_WORKER ?? 'all'} telegram=${telegramEnabled ? 'on' : 'off'} affiliate=${preferredAffiliate} concurrency=${CONCURRENCY}`,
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
        let probeSource: 'page_fetch' | 'html' | null = null;
        /** Alt-lid win this pass only — never written to DB listing_id. */
        let alertListingId: string | null = null;
        try {
          const passStarted = Date.now();
          const probed = await probeOne(productUrl, cookie);
          html = probed.html;
          probeSource = probed.source;
          let signals = readAvailabilitySignals(html);
          const fallbackDue = fallbackWins.has(watch.productId)
            || Date.now() - (fallbackTriedAt.get(watch.productId) ?? 0) >= FALLBACK_RETRY_MS;
          if (!signals.banner && fallbackCookie && fallbackDue) {
            fallbackTriedAt.set(watch.productId, Date.now());
            try {
              const fbProbed = await probeOne(productUrl, fallbackCookie);
              const fbSignals = readAvailabilitySignals(fbProbed.html);
              if (fbSignals.banner) {
                fallbackWins.add(watch.productId);
                fallbackMisses.delete(watch.productId);
                html = fbProbed.html;
                probeSource = fbProbed.source;
                signals = fbSignals;
              } else if (fallbackWins.has(watch.productId)) {
                // One fallback miss is a blip, not a lost banner. Keep the win (and keep
                // checking fallback every pass) until FALLBACK_MISS_LIMIT misses in a row.
                const misses = (fallbackMisses.get(watch.productId) ?? 0) + 1;
                if (misses >= FALLBACK_MISS_LIMIT) {
                  fallbackWins.delete(watch.productId);
                  fallbackMisses.delete(watch.productId);
                } else {
                  fallbackMisses.set(watch.productId, misses);
                }
              } else {
                fallbackWins.delete(watch.productId);
                fallbackMisses.delete(watch.productId);
              }
            } catch { /* keep primary result */ }
          }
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
        // Acquire inside the post task (not on the fetch worker) so the next pass
        // can start fetching while DB/Telegram from this pass still drains.
        const runPost = async () => {
          await postSem.acquire();
          try {
            if (!row.error && capturedHtml) {
              try {
                const notifyResult = await applyProbeStockAndMaybeNotify({
                  watch,
                  html: capturedHtml,
                  inStock: row.availableSomewhere,
                  eligible: Boolean(row.banner && (row.seller || watch.seller)),
                  liveHighScBanner: row.banner,
                  notifyMe: row.notify,
                  telegramEnabled,
                  alertListingId: capturedAlertListingId,
                  sellerOverride: row.seller || watch.seller || null,
                  preferredAffiliate,
                });
                if (
                  telegramEnabled
                  && !notifyResult.sent
                  && notifyResult.reason !== 'already_alerted'
                  && notifyResult.reason !== 'not_in_stock'
                  && notifyResult.reason !== 'not_eligible'
                  && notifyResult.reason !== 'notify_debounced'
                  && notifyResult.reason !== 'oos_debounced'
                  && notifyResult.reason !== 'flicker_pending'
                  && notifyResult.reason !== 'hot_cart_owns_notify'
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
