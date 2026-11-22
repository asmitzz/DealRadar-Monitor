import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { ensureManualSupercoinAffiliate } from '../src/lib/manual-supercoin-affiliate';
import {
  availabilityProbePaths,
  availabilityProbeTelegramEnabled,
  availabilityProbeWorkerId,
  isAvailableSomewhere,
  readAvailabilitySignals,
  type AvailabilityProbeReport,
  type AvailabilityProbeRow,
} from '../src/lib/manual-supercoin-availability-probe';
import {
  matchSuperCoinBanner,
  readProductHtmlOffer,
  readProductPageSeller,
} from '../src/lib/flipkart-supercoins';
import {
  armManualSupercoinFlickerConfirm,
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
  setManualSupercoinTelegramMessageId,
  shouldSendManualScanTelegram,
  updateManualSupercoinStock,
  type ManualSupercoinWatch,
} from '../src/lib/manual-supercoin-watches';
import { query } from '../src/lib/db';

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
 * Mirror Manual SuperCoins scan cadence:
 * 1) write stock fields to DB
 * 2) then Telegram (only when AVAILABILITY_PROBE_TELEGRAM is on)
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
}) {
  const { watch, html, inStock, eligible, notifyMe, telegramEnabled } = input;
  const offer = readProductHtmlOffer(html);
  const seller = offer.seller || readProductPageSeller(html) || watch.seller?.trim() || null;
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
  const clearNotified = debounced.clearNotified;
  const notifyInStock = debounced.notifyInStock;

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

  // DB first — stock fields always (raw inStock). Telegram claim is separate.
  await updateManualSupercoinStock({
    productId: watch.productId,
    inStock,
    deliverableCount,
    // Keep a real View-locations pin-pass count when still OOS / still in stock.
    checked: Math.max(1, Number(watch.stockChecked ?? 0) || 1),
    seller,
    previouslyInStock,
    markNotified: false,
    clearNotified,
    error: null,
  });
  watch.previouslyInStock = previouslyInStock;
  watch.inStock = inStock;
  if (seller) watch.seller = seller;
  watch.stockDeliverableCount = deliverableCount;
  if (clearNotified) {
    watch.lastStockNotifiedAt = null;
  }

  if (!telegramEnabled) {
    return { sent: false as const, reason: 'telegram_flag_off' };
  }
  if (!shouldSendManualScanTelegram(watch)) {
    return { sent: false as const, reason: 'scan_notify_disabled' };
  }
  if (isBrillareManualSupercoinWatch(watch)) {
    return { sent: false as const, reason: 'brillare_digest_group' };
  }
  if (!eligible) {
    return { sent: false as const, reason: 'not_eligible' };
  }
  if (!inStock) {
    return { sent: false as const, reason: 'not_in_stock' };
  }
  if (watch.notifyDebounce === true && !notifyInStock) {
    return { sent: false as const, reason: 'notify_debounced' };
  }
  if (!seller) {
    return { sent: false as const, reason: 'no_seller' };
  }
  if (!wantNotify || !decision.kind) {
    return { sent: false as const, reason: 'already_alerted' };
  }

  const kind = decision.kind;
  // Atomic claim — only one pass posts. Soft-fail / throw rolls back for retry.
  // Restock (wasInStock false → in stock) must beat a stale last_stock_notified_at:
  // thin/no-banner OOS no longer clears cadence, so intervalMs=0 alone would miss
  // the next buyable wave (Casio 3:32-style regression).
  const claimed = await claimManualSupercoinStockNotify({
    productId: watch.productId,
    intervalMs: decision.shouldNotifyReminder || decision.shouldNotifyPriceChange
      ? manualSupercoinReminderIntervalMs()
      : 0,
    allowRestock: decision.shouldNotifyNewStock,
  });
  if (!claimed) {
    return { sent: false as const, reason: 'already_alerted' };
  }
  watch.lastStockNotifiedAt = new Date().toISOString();
  if (claimed.lastTelegramMessageId != null) {
    watch.lastTelegramMessageId = claimed.lastTelegramMessageId;
  }
  const rollbackNotified = async () => {
    await clearManualSupercoinStockNotified(watch.productId).catch(() => undefined);
    watch.lastStockNotifiedAt = null;
  };

  let buyUrl: string | null = null;
  try {
    const withAffiliate = await ensureManualSupercoinAffiliate(
      watch.productId,
      manualSupercoinWatchPageUrl(watch) || watch.productUrl || watch.sourceShortUrl,
    );
    const preferred = await getManualSupercoinAffiliateProvider();
    buyUrl = buyUrlForManualSupercoinWatch(withAffiliate ?? watch, preferred);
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
    const result = await notifyManualSupercoinStockIfConfigured({
      text,
      buyUrl,
      productId: watch.productId,
      imageUrl: offer.imageUrl ?? watch.imageUrl,
      previousMessageId: watch.lastTelegramMessageId,
    });
    if (result.sent) {
      if (result.messageId != null) {
        await setManualSupercoinTelegramMessageId(watch.productId, result.messageId).catch(() => undefined);
      }
      watch.lastTelegramMessageId = result.messageId;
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
      return { sent: true as const, kind, messageId: result.messageId };
    }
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
    return {
      sent: false as const,
      reason: 'reason' in result ? result.reason ?? 'telegram_skipped' : 'telegram_skipped',
    };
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
    return { sent: false as const, reason: 'telegram_throw' };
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
        const productUrl = manualSupercoinWatchPageUrl(watch) || watch.productUrl;
        const row: AvailabilityProbeRow = {
          productId: watch.productId,
          label: watch.label,
          title: watch.title,
          productUrl,
          extrapeUrl: watch.affiliateStatus === 'ready' ? watch.affiliateUrl : null,
          earnlyUrl: watch.earnlyAffiliateStatus === 'ready' ? watch.earnlyAffiliateUrl : null,
          seller: watch.seller,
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
        try {
          const probed = await probeOne(productUrl, cookie);
          html = probed.html;
          probeSource = probed.source;
          const signals = readAvailabilitySignals(html);
          row.banner = signals.banner;
          row.bannerText = signals.bannerText;
          row.notify = signals.notify;
          row.changeAddress = signals.changeAddress;
          row.addressControl = signals.addressControl;
          row.availableSomewhere = isAvailableSomewhere(signals);
          row.seller = readProductPageSeller(html) || watch.seller || null;
          row.ms = probed.ms;
        } catch (error) {
          row.error = error instanceof Error ? error.message : 'probe failed';
        }

        // Reserve a post slot before releasing this fetch worker to the next product
        // (bounds in-flight HTML + DB/Telegram work to ~2× CONCURRENCY).
        await postSem.acquire();
        const capturedHtml = html;
        const capturedSource = probeSource;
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
                });
                if (
                  telegramEnabled
                  && !notifyResult.sent
                  && notifyResult.reason !== 'already_alerted'
                  && notifyResult.reason !== 'not_in_stock'
                  && notifyResult.reason !== 'not_eligible'
                  && notifyResult.reason !== 'notify_debounced'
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
    console.log(`pass ${report.pass} done somewhere=${somewhere}`);
  }
}

void main();
