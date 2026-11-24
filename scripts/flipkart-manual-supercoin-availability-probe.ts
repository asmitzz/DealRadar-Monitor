import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { ensureManualSupercoinAffiliate } from '../src/lib/manual-supercoin-affiliate';
import {
  availabilityProbeAlternateLidLimit,
  availabilityProbePaths,
  availabilityProbeTelegramEnabled,
  availabilityProbeWorkerId,
  collectProductListingIds,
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
  matchSuperCoinBanner,
  readProductHtmlOffer,
  readProductPageSeller,
} from '../src/lib/flipkart-supercoins';
import {
  armManualSupercoinFlickerConfirm,
  getManualSupercoinFlickerPending,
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
  buyUrlForManualSupercoinWatch,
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

/**
 * Shard only via CLI `--worker=worker-1|worker-2` (pm2 args).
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
  // Require buy-box CTAs — SuperCoins text alone is not enough (HTML fallback otherwise).
  if (!raw.includes('productActionButtonType')) {
    throw new Error('page/fetch missing buy-box signals');
  }
  return raw;
}

async function probeHtml(url: string, cookie: string): Promise<string> {
  const response = await fetch(url, {
    headers: { Accept: 'text/html', 'User-Agent': USER_AGENT, Cookie: cookie },
    redirect: 'follow',
    signal: AbortSignal.timeout(25_000),
  });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return response.text();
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
 * Prefer Flipkart page/fetch (~2–3× faster); fall back to full PDP HTML.
 * page/fetch sometimes returns a full buy-box but omits SuperCoins cashback widgets
 * (~70KB thinner). That false "no banner" was clearing stock and restock-spamming.
 * When cashback text is missing, confirm with HTML before treating as OOS.
 */
async function probeOne(
  url: string,
  cookie: string,
): Promise<{ html: string; ms: number; source: 'page_fetch' | 'html' }> {
  const started = Date.now();
  try {
    let html = await probePageFetch(url, cookie);
    if (!matchSuperCoinBanner(html)) {
      try {
        html = await probeHtml(url, cookie);
        return { html, ms: Date.now() - started, source: 'html' };
      } catch {
        return { html, ms: Date.now() - started, source: 'page_fetch' };
      }
    }
    return { html, ms: Date.now() - started, source: 'page_fetch' };
  } catch {
    const html = await probeHtml(url, cookie);
    return { html, ms: Date.now() - started, source: 'html' };
  }
}

async function fetchSellersListingIds(productId: string, cookie: string): Promise<string[]> {
  try {
    const response = await fetch(`https://www.flipkart.com/sellers?pid=${productId}`, {
      headers: {
        Accept: 'text/html',
        'User-Agent': USER_AGENT,
        Cookie: cookie,
      },
      redirect: 'follow',
      signal: AbortSignal.timeout(15_000),
    });
    if (!response.ok) return [];
    return collectProductListingIds(await response.text(), productId);
  } catch {
    return [];
  }
}

/**
 * When pid-only is buyable without high-SC banner, probe other lids this pass only.
 * Does not write listing_id — Flipkart buy-box can move next pass.
 */
async function probeAlternateListings(input: {
  productId: string;
  seedHtml: string;
  cookie: string;
  startedMs: number;
  /** DB listing_id — tried first (this pass only; not a sticky primary fetch). */
  preferredListingId?: string | null;
  /** When true, only try preferred lids (default buy-box was Notify Me / no buy CTA). */
  preferredOnly?: boolean;
}): Promise<{
  html: string;
  ms: number;
  source: 'page_fetch' | 'html';
  listingId: string;
  signals: ReturnType<typeof readAvailabilitySignals>;
} | null> {
  const preferred = normalizeWatchListingId(input.productId, input.preferredListingId);
  const limit = input.preferredOnly
    ? 1
    : availabilityProbeAlternateLidLimit();

  const tryOrdered = async (ordered: string[]) => {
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
  };

  // preferredOnly: validated stored lid only — never seed/seller leakage.
  if (input.preferredOnly) {
    if (!preferred) return null;
    return tryOrdered(orderAlternateListingIds({
      productId: input.productId,
      seedHtml: input.seedHtml,
      preferredListingIds: [preferred],
      preferredOnly: true,
    }));
  }

  // Full alt: preferred + seed first; sellers only if still under limit (lazy).
  const seedOrdered = orderAlternateListingIds({
    productId: input.productId,
    seedHtml: input.seedHtml,
    sellerLids: [],
    preferredListingIds: preferred ? [preferred] : null,
  });
  const seedHit = await tryOrdered(seedOrdered);
  if (seedHit) return seedHit;
  if (seedOrdered.length >= limit) return null;

  const sellerLids = await fetchSellersListingIds(input.productId, input.cookie);
  if (!sellerLids.length) return null;
  const exclude = primaryListingIdFromProductHtml(input.seedHtml, input.productId);
  const seen = new Set(seedOrdered);
  if (exclude) seen.add(exclude);
  const extra = sellerLids
    .map((lid) => lid.trim().toUpperCase())
    .filter((lid) => lid && !seen.has(lid));
  const remaining = limit - seedOrdered.length;
  return tryOrdered(extra.slice(0, remaining));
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
    return {
      ...watch,
      seller: row?.seller ?? watch.seller ?? null,
      listingId: row?.listingId ?? watch.listingId ?? null,
      previouslyInStock: Boolean(row?.previouslyInStock ?? watch.previouslyInStock),
      lastStockNotifiedAt: row?.lastStockNotifiedAt ?? watch.lastStockNotifiedAt ?? null,
      lastTelegramMessageId: row?.lastTelegramMessageId ?? watch.lastTelegramMessageId ?? null,
    };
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
  /** Live SuperCoins banner on the page. */
  eligible: boolean;
  /** Buy-box Notify Me — only this clears notify cadence on OOS. */
  notifyMe: boolean;
  telegramEnabled: boolean;
  /**
   * Alt-lid hit for this pass only — pin Telegram/extension buyUrl to that lid.
   * Never persist; affiliate short links stay pid-only for the normal path.
   */
  alertListingId?: string | null;
}) {
  const { watch, html, inStock, eligible, notifyMe, telegramEnabled } = input;
  const alertListingId = String(input.alertListingId || '').trim().toUpperCase() || null;
  const offer = readProductHtmlOffer(html);
  // Live buy-box seller only — never fall back to a stored seller lock (probe is pid-only).
  const seller = offer.seller || readProductPageSeller(html) || null;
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

  // Fast post → if buyable flips off within confirm window: <8s delete, else edit
  // to "False alert"; clear notify cadence so a real wave can re-alert.
  if (telegramEnabled) {
    const flicker = await maybeConfirmOrRetractManualSupercoinFlicker({
      productId: watch.productId,
      inStock,
      label: watch.title || watch.label,
    });
    if (flicker.action === 'retracted') {
      // Only mirror DB clears into in-memory watch after Telegram succeeded.
      if (flicker.ok) {
        watch.lastStockNotifiedAt = null;
        if (flicker.mode === 'deleted') watch.lastTelegramMessageId = null;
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
        event: 'availability_telegram_flicker_retracted',
        pid: watch.productId,
        messageId: flicker.messageId,
        mode: flicker.mode,
        ok: flicker.ok,
        error: flicker.error,
      }));
    } else if (flicker.action === 'confirmed') {
      console.log(JSON.stringify({
        event: 'availability_telegram_flicker_confirmed',
        pid: watch.productId,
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
  // Only Notify Me (confident not-buyable) resets cadence. Thin/no-banner OOS
  // used to clear last_stock_notified_at and restock-spam duplicate posts.
  // Debounced watches need 3 consecutive Notify Me passes before clear.
  // While flicker pending (unretracted fast post), never clear cadence or re-send.
  const flickerPending = Boolean(getManualSupercoinFlickerPending(watch.productId));
  const clearNotified = debounced.clearNotified && !flickerPending;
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
  } else if (flickerPending) {
    // Unretracted fast post still in channel — do not claim/send a second alert.
    notifyOutcome = { sent: false, reason: 'flicker_pending' };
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
        const withAffiliate = await ensureManualSupercoinAffiliate(
          watch.productId,
          manualSupercoinWatchPageUrl(watch) || watch.productUrl || watch.sourceShortUrl,
        );
        const preferred = await getManualSupercoinAffiliateProvider();
        // Alt-lid alert: lid-pinned Flipkart URL so Buy opens the high-SC seller.
        // Pid-only affiliate shorts would reopen the default buy-box (wrong seller).
        // Normal path (no alt): unchanged affiliate / pid-only buyUrl.
        buyUrl = alertListingId
          ? flipkartCanonicalProductUrl(watch.productId, alertListingId)
          : buyUrlForManualSupercoinWatch(withAffiliate ?? watch, preferred);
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
          armManualSupercoinFlickerConfirm({
            productId: watch.productId,
            messageId: result.messageId,
            label: watch.title || watch.label,
            buyUrl,
          });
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
            flickerConfirm: true,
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
    });
    // Mirror Notify Me clear into memory only after DB accepted it.
    if (stockClearNotified) {
      watch.lastStockNotifiedAt = null;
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

  const stop = async () => {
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
      await new Promise(resolve => setTimeout(resolve, 3000));
      continue;
    }
    const ids = new Set(watches.map(watch => watch.productId));
    report.rows = report.rows.filter(row => ids.has(row.productId));
    report.pass += 1;
    report.done = 0;
    report.total = watches.length;
    report.current = null;
    report.status = 'running';
    await save(report);
    console.log(
      `pass ${report.pass} probing ${watches.length} worker=${PROBE_WORKER ?? 'all'} telegram=${telegramEnabled ? 'on' : 'off'} concurrency=${CONCURRENCY}`,
    );
    const passWallStarted = Date.now();

    let cursor = 0;
    // Post-fetch DB/Telegram runs in parallel with further fetches (bounded).
    const postSem = createSemaphore(CONCURRENCY);
    const pendingPosts: Promise<void>[] = [];
    let reportChain: Promise<void> = Promise.resolve();
    const withReport = (fn: () => Promise<void>) => {
      const run = reportChain.then(fn, fn);
      reportChain = run.then(() => undefined, () => undefined);
      return run;
    };

    async function worker() {
      while (cursor < watches.length) {
        const index = cursor;
        cursor += 1;
        const watch = watches[index];
        // Always pid-only — sticky affiliate/listing lids false-OOS the default buy box
        // (f02c4b7). Probe workers must not seller-/lid-lock the PDP fetch.
        const productUrl = flipkartCanonicalProductUrl(watch.productId);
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
          report.current = watch.label;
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
          row.banner = signals.banner;
          row.bannerText = signals.bannerText;
          row.notify = signals.notify;
          row.changeAddress = signals.changeAddress;
          row.addressControl = signals.addressControl;
          row.availableSomewhere = isAvailableSomewhere(signals);
          row.seller = readProductPageSeller(html) || null;
          row.ms = probed.ms;

          // Pid-only missing high-SC buyable → try lids this pass only (never sticky-lock).
          // 1) Buy CTA + no banner → preferred listing_id first, then seed, then sellers.
          // 2) Else if DB has valid listing_id → try that lid once (default box may be Notify Me).
          const preferredListingId = normalizeWatchListingId(watch.productId, watch.listingId);
          const runFullAlt = shouldProbeAlternateListings(signals, html);
          const runPreferredOnly = Boolean(preferredListingId) && !row.availableSomewhere && !runFullAlt;
          if (runFullAlt || runPreferredOnly) {
            const alt = await probeAlternateListings({
              productId: watch.productId,
              seedHtml: html,
              cookie,
              startedMs: passStarted,
              preferredListingId,
              preferredOnly: runPreferredOnly,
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
              row.seller = readProductPageSeller(html) || null;
              row.ms = alt.ms;
              console.log(JSON.stringify({
                event: 'availability_alternate_lid_hit',
                pid: watch.productId,
                listingId: alt.listingId,
                seller: row.seller,
                banner: row.banner,
                preferred: preferredListingId === alt.listingId,
                preferredOnly: runPreferredOnly,
              }));
            }
          }
        } catch (error) {
          row.error = error instanceof Error ? error.message : 'probe failed';
        }

        // Reserve a post slot before releasing this fetch worker to the next product
        // (bounds in-flight HTML + DB/Telegram work to ~2× CONCURRENCY).
        await postSem.acquire();
        const capturedHtml = html;
        const capturedSource = probeSource;
        const capturedAlertListingId = alertListingId;
        const post = (async () => {
          try {
            if (!row.error && capturedHtml) {
              try {
                const notifyResult = await applyProbeStockAndMaybeNotify({
                  watch,
                  html: capturedHtml,
                  inStock: row.availableSomewhere,
                  eligible: row.banner,
                  notifyMe: row.notify,
                  telegramEnabled,
                  alertListingId: capturedAlertListingId,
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

            await withReport(async () => {
              const existing = report.rows.findIndex(item => item.productId === row.productId);
              if (existing >= 0) report.rows[existing] = row;
              else report.rows.push(row);
              report.done += 1;
              if (report.current === watch.label) report.current = null;
              await save(report);
              console.log(
                `pass ${report.pass} ${report.done}/${report.total} ${watch.productId} banner=${row.banner} notify=${row.notify} change=${row.changeAddress} src=${capturedSource ?? 'err'} ms=${row.ms ?? '-'}`,
              );
            });
          } finally {
            postSem.release();
          }
        })();
        pendingPosts.push(post);
      }
    }

    const workers = Math.min(CONCURRENCY, Math.max(watches.length, 1));
    await Promise.all(Array.from({ length: workers }, () => worker()));
    await Promise.all(pendingPosts);
    await withReport(async () => {
      report.current = null;
      await save(report);
    });
    const somewhere = report.rows.filter(row => row.availableSomewhere).length;
    console.log(
      `pass ${report.pass} done somewhere=${somewhere} ms=${Date.now() - passWallStarted}`,
    );
  }
}

void main();
