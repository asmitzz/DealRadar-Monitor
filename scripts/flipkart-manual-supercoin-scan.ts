import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  buyUrlForManualSupercoinWatch,
  checkManualSupercoinUrl,
  finishManualSupercoinScanRun,
  flipkartCookieHeader,
  getManualSupercoinAffiliateProvider,
  listManualSupercoinWatches,
  manualSupercoinStockStopAfterMatched,
  manualSupercoinWatchPageUrl,
  markManualSupercoinWatchError,
  setManualSupercoinTelegramMessageId,
  shouldSendManualScanTelegram,
  startManualSupercoinScanRun,
  updateManualSupercoinScanProgress,
  updateManualSupercoinStock,
  upsertManualSupercoinWatch,
  type ManualSupercoinCheck,
  type ManualSupercoinWatch,
} from '../src/lib/manual-supercoin-watches';
import {
  detectManualSupercoinPriceChange,
  formatManualSupercoinStockTelegramMessage,
  isBrillareManualSupercoinWatch,
  manualSupercoinReminderIntervalMs,
  notifyManualSupercoinStockIfConfigured,
  pinsMatchingSeller,
  resolveManualSupercoinSeller,
  shouldRemindManualSupercoinStock,
  shouldRunManualSupercoinProductScan,
  type ManualSupercoinPriceChange,
  type StockPin,
} from '../src/lib/manual-supercoin-notify';
import {
  buildManualSupercoinNotifyEventKey,
  enqueueManualSupercoinNotifyOutbox,
  type ManualSupercoinNotifyKind,
} from '../src/lib/manual-supercoin-notify-outbox';
import {
  isManualSupercoinScanLeaseLost,
  manualSupercoinScanLeaseStore,
} from '../src/lib/manual-supercoin-scan-lease';
import { renewManualSupercoinScanJobLease } from '../src/lib/manual-supercoin-scan-queue';
import { maybeFlushBrillareDigest } from '../src/lib/manual-supercoin-brillare-digest';
import { ensureManualSupercoinAffiliate } from '../src/lib/manual-supercoin-affiliate';
import {
  clearManualSupercoinScanPid,
  manualSupercoinStopRequested,
  writeManualSupercoinScanPid,
} from '../src/lib/manual-supercoin-scan-process';
import {
  manualSupercoinQueueModeEnabled,
  parseManualSupercoinScanProductIds,
} from '../src/lib/manual-supercoin-scan-queue';
import { db } from '../src/lib/db';

const SCRIPT = path.join(process.cwd(), 'scripts', 'flipkart-pincode-stock.py');

let stopSignal = false;
process.on('SIGTERM', () => { stopSignal = true; });
process.on('SIGINT', () => { stopSignal = true; });

function stopRequested() {
  return stopSignal || manualSupercoinStopRequested();
}

function isStopError(error: unknown) {
  return error instanceof Error && error.message === 'Scan stopped.';
}

type StockReport = {
  deliverableCount?: number;
  checked?: number;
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

function runNormalPincodeStock(url: string, output: string, opts?: { stopAfterMatched?: number; pageSeller?: string | null }) {
  return new Promise<void>((resolve, reject) => {
    if (stopRequested()) {
      reject(new Error('Scan stopped.'));
      return;
    }
    const workers = Math.max(1, Math.min(16, Number(process.env.MANUAL_SUPERCOIN_STOCK_WORKERS || '4') || 4));
    const args = [
      SCRIPT,
      url,
      '--workers', String(workers),
      '--channel', 'flipkart',
      '--output', output,
    ];
    const stopAfter = opts?.stopAfterMatched ?? 0;
    if (stopAfter > 0) {
      args.push('--stop-after-matched', String(stopAfter));
    }
    if (opts?.pageSeller?.trim()) {
      args.push('--page-seller', opts.pageSeller.trim());
    }
    const child = spawn('python3', args, { cwd: process.cwd() });
    let stderr = '';
    let settled = false;
    const finish = (error?: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearInterval(stopPoll);
      if (error) reject(error);
      else resolve();
    };
    // City-pin pass (~144 pins) usually finishes in a few seconds; under Flipkart
    // lag / low workers it can exceed the old 25s kill and falsely look like OOS.
    const timeoutMs = Math.max(
      30_000,
      Number(process.env.MANUAL_SUPERCOIN_STOCK_TIMEOUT_MS || '60000') || 60_000,
    );
    const timer = setTimeout(() => {
      killChildTree(child);
      finish(new Error('Flipkart stock check took too long.'));
    }, timeoutMs);
    const stopPoll = setInterval(() => {
      if (!stopRequested()) return;
      killChildTree(child);
      finish(new Error('Scan stopped.'));
    }, 500);
    child.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString();
    });
    child.on('error', error => {
      finish(error);
    });
    child.on('close', code => {
      if (stopRequested()) {
        finish(new Error('Scan stopped.'));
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

async function checkStock(url: string, pageSeller?: string | null): Promise<StockReport> {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'manual-supercoin-stock-'));
  const output = path.join(directory, 'report.json');
  try {
    await runNormalPincodeStock(url, output, {
      stopAfterMatched: manualSupercoinStockStopAfterMatched(),
      pageSeller,
    });
    const report = JSON.parse(await readFile(output, 'utf8')) as StockReport;
    return report;
  } finally {
    await rm(directory, { recursive: true, force: true }).catch(() => undefined);
  }
}

function stockPinsPartialFromReport(report: StockReport) {
  if (typeof report.pinsPartial === 'boolean') return report.pinsPartial;
  if (typeof report.earlyExit === 'boolean' && report.earlyExit) return true;
  if (typeof report.complete === 'boolean') return !report.complete;
  return false;
}

function sortWatchesEligibleFirst(watches: ManualSupercoinWatch[]) {
  return [...watches].sort((left, right) => {
    if (left.eligible !== right.eligible) return left.eligible ? -1 : 1;
    if (left.hasBanner !== right.hasBanner) return left.hasBanner ? -1 : 1;
    const leftPct = left.supercoinPercentage ?? -1;
    const rightPct = right.supercoinPercentage ?? -1;
    if (leftPct !== rightPct) return rightPct - leftPct;
    const leftAt = new Date(left.updatedAt as string | Date).getTime() || 0;
    const rightAt = new Date(right.updatedAt as string | Date).getTime() || 0;
    return rightAt - leftAt;
  });
}

type PendingStockWork = {
  watch: ManualSupercoinWatch;
  check: ManualSupercoinCheck;
  previousPrice: number | null;
  wasInStock: boolean;
};

/** Eligibility probes are lightweight PDP reads; keep them independent from stock workers. */
function eligibilityWorkerCount() {
  return Math.max(1, Math.min(16, Number(process.env.MANUAL_SUPERCOIN_ELIGIBILITY_WORKERS || '8') || 8));
}

/** Stock workers spawn Python pincode scans; keep this separately configurable. */
function productWorkerCount() {
  return Math.max(1, Math.min(8, Number(process.env.MANUAL_SUPERCOIN_PRODUCT_WORKERS || '1') || 1));
}

async function mapPool<T>(items: T[], concurrency: number, worker: (item: T) => Promise<void>) {
  if (!items.length) return;
  let next = 0;
  const limit = Math.max(1, Math.min(concurrency, items.length));
  await Promise.all(Array.from({ length: limit }, async () => {
    for (;;) {
      if (stopRequested()) throw new Error('Scan stopped.');
      const index = next;
      next += 1;
      if (index >= items.length) return;
      await worker(items[index]!);
    }
  }));
}

export type ManualSupercoinQueuedScanClaim = {
  jobId: number;
  claimToken: string;
  workerId: string;
};

export type ManualSupercoinScanProductOutcome = 'ok' | 'failed' | 'lease_lost';

export async function runManualSupercoinScan(options?: {
  productIds?: string[];
  claimByProductId?: Record<string, ManualSupercoinQueuedScanClaim>;
  skipBrillareDigest?: boolean;
  closeDb?: boolean;
}): Promise<{ code: number; outcomes: Record<string, ManualSupercoinScanProductOutcome> }> {
  writeManualSupercoinScanPid(process.pid);
  const productOutcomes = new Map<string, ManualSupercoinScanProductOutcome>();
  const markOutcome = (productId: string, status: ManualSupercoinScanProductOutcome) => {
    const key = productId.toUpperCase();
    const prev = productOutcomes.get(key);
    if (prev === 'lease_lost') return;
    if (prev === 'failed' && status === 'ok') return;
    productOutcomes.set(key, status);
  };
  const claimFor = (productId: string) => {
    const map = options?.claimByProductId;
    if (!map) return null;
    return map[productId] ?? map[productId.toUpperCase()] ?? null;
  };
  const productIdFilter = new Set([
    ...parseManualSupercoinScanProductIds(),
    ...(options?.productIds ?? []).map(id => id.trim().toUpperCase()).filter(Boolean),
  ]);
  const listed = await listManualSupercoinWatches({ activeOnly: true });
  const scoped = productIdFilter.size
    ? listed.filter(watch => productIdFilter.has(watch.productId.toUpperCase()))
    : listed;
  const allWatches = sortWatchesEligibleFirst(scoped);
  if (!allWatches.length) {
    console.log(JSON.stringify({
      event: 'empty',
      productIdFilter: productIdFilter.size ? [...productIdFilter] : undefined,
    }));
    if (options?.closeDb !== false) await db.end();
    return { code: 0, outcomes: {} };
  }

  const skippedWatches = allWatches.filter(watch => !shouldRunManualSupercoinProductScan(watch));
  const watches = allWatches.filter(watch => shouldRunManualSupercoinProductScan(watch));
  const skippedScanNotify = skippedWatches.filter(watch => watch.scanNotify === false).length;
  const skippedBrillare = skippedWatches.filter(watch => isBrillareManualSupercoinWatch(watch)).length;
  const queueNotify = manualSupercoinQueueModeEnabled();
  // Queue mode: Brillare digest runs from the VM sender, not from each product scan.
  const skipBrillareDigest = Boolean(options?.skipBrillareDigest)
    || queueNotify
    || productIdFilter.size > 0
    || ['1', 'true', 'yes', 'on'].includes(
      (process.env.MANUAL_SUPERCOIN_SKIP_BRILLARE_DIGEST || '').trim().toLowerCase(),
    );

  if (!watches.length) {
    console.log(JSON.stringify({
      event: 'empty_after_skip',
      active: allWatches.length,
      skipped: skippedWatches.length,
      skippedScanNotify,
      skippedBrillare,
      productIdFilter: productIdFilter.size ? [...productIdFilter] : undefined,
    }));
    // Still allow Brillare digest on an empty stock pass (uses last DB stock).
    if (!skipBrillareDigest) {
      try {
        const digest = await maybeFlushBrillareDigest();
        console.log(JSON.stringify({ event: 'brillare_digest', ...digest }));
      } catch (digestError) {
        console.log(JSON.stringify({
          event: 'brillare_digest_failed',
          error: digestError instanceof Error ? digestError.message : String(digestError),
        }));
      }
    }
    if (options?.closeDb !== false) await db.end();
    return { code: 0, outcomes: Object.fromEntries(productOutcomes) };
  }

  // A queue wave is a few claimed products. Catalogue progress lives on the job
  // table so the panel can show one Mac+VM bar instead of this wave's 1/3.
  const trackCatalogueRun = !(options?.productIds?.length);
  const runId = trackCatalogueRun
    ? (process.env.MANUAL_SUPERCOIN_SCAN_RUN_ID || await startManualSupercoinScanRun(watches.length))
    : '';
  if (runId) {
    await updateManualSupercoinScanProgress({
      id: runId,
      checked: 0,
      total: watches.length,
      withBanner: 0,
      eligible: 0,
      failed: 0,
      label: 'Starting…',
    });
  }
  const priorEligible = watches.filter(watch => watch.eligible).length;
  const eligibilityWorkers = eligibilityWorkerCount();
  const productWorkers = productWorkerCount();
  const stockWorkers = Math.max(1, Math.min(16, Number(process.env.MANUAL_SUPERCOIN_STOCK_WORKERS || '4') || 4));
  const stopAfterMatched = manualSupercoinStockStopAfterMatched();
  console.log(JSON.stringify({
    event: 'scan_started',
    runId,
    products: watches.length,
    active: allWatches.length,
    skipped: skippedWatches.length,
    skippedScanNotify,
    skippedBrillare,
    priorEligible,
    priorNonEligible: watches.length - priorEligible,
    order: 'eligible_first',
    eligibilityWorkers,
    productWorkers,
    stockWorkers,
    stopAfterMatched,
    queueNotify,
    productIdFilter: productIdFilter.size ? [...productIdFilter] : undefined,
  }));
  const cookie = await flipkartCookieHeader();
  let checked = 0;
  let withBanner = 0;
  let eligible = 0;
  let failed = 0;
  let stockDone = 0;
  const eligibleStock: PendingStockWork[] = [];
  const stockQueue: PendingStockWork[] = [];
  const stockQueueWaiters: Array<() => void> = [];
  let stockQueueClosed = false;
  let stockWorkerError: unknown = null;

  const processStock = async (item: PendingStockWork) => {
    const phase = 'eligible' as const;
    const claim = claimFor(item.watch.productId);
    const held = manualSupercoinScanLeaseStore.getStore();
    if (claim) {
      const owned = await renewManualSupercoinScanJobLease({
        jobId: claim.jobId,
        claimToken: claim.claimToken,
        workerId: claim.workerId,
      });
      if (!owned) {
        markOutcome(item.watch.productId, 'lease_lost');
        console.log(JSON.stringify({
          event: 'scan_lease_lost',
          pid: item.watch.productId,
          jobId: claim.jobId,
          phase,
        }));
        return;
      }
      if (held?.claimToken !== claim.claimToken) {
        await manualSupercoinScanLeaseStore.run(
          { claimToken: claim.claimToken, workerId: claim.workerId },
          () => processStock(item),
        );
        return;
      }
    }
    const { watch, check, previousPrice, wasInStock } = item;
    stockDone += 1;
    try {
      const stock = await checkStock(check.productUrl, check.seller);
      const allPins = stockPinsFromReport(stock);
      // Trust stock.pageSeller only when THAT pid-only PDP has the yellow banner.
      // Else fall back to eligibility banner seller — never majority pin seller
      // (Tommy: Titan stock without banner was wrongly notified as restock).
      const stockHasBanner = Boolean(stock.hasBanner);
      const liveBanner = stockHasBanner || Boolean(check.hasBanner);
      const liveBannerSeller = (stockHasBanner && stock.pageSeller)
        ? stock.pageSeller
        : (check.seller ?? watch.seller ?? stock.pageSeller ?? null);
      const seller = resolveManualSupercoinSeller({
        hasBanner: liveBanner,
        bannerSeller: liveBannerSeller,
        candidates: [liveBannerSeller, check.seller, watch.seller, stock.pageSeller, stock.seller, ...allPins.map(pin => pin.seller)],
      });
      const matchedPins = pinsMatchingSeller(allPins, seller);
      const inStock = matchedPins.length > 0;
      const stockChecked = Number(stock.checked ?? 0);
      const pinsPartial = stockPinsPartialFromReport(stock);
      const priceChange = wasInStock && inStock
        ? detectManualSupercoinPriceChange(previousPrice, check.price)
        : null;
      const shouldNotifyNewStock = Boolean(check.eligible && inStock && !wasInStock && seller);
      const shouldNotifyPriceChange = Boolean(check.eligible && inStock && wasInStock && seller && priceChange);
      // Still eligible + stocked at same price: re-post normal template every N hours.
      const shouldNotifyReminder = Boolean(
        check.eligible
        && inStock
        && wasInStock
        && seller
        && !priceChange
        && shouldRemindManualSupercoinStock({ lastStockNotifiedAt: watch.lastStockNotifiedAt }),
      );
      // Queue only: a failed first alert leaves previously_in_stock set and last_stock_notified_at null.
      const shouldNotifyUnsentFirst = Boolean(
        queueNotify
        && check.eligible
        && inStock
        && wasInStock
        && seller
        && !priceChange
        && !watch.lastStockNotifiedAt,
      );
      let notified = false;

      if (shouldNotifyNewStock || shouldNotifyPriceChange || shouldNotifyReminder || shouldNotifyUnsentFirst) {
        const notifyKind = shouldNotifyPriceChange
          ? 'price_change'
          : shouldNotifyReminder
            ? 'reminder'
            : (watch.lastStockNotifiedAt ? 'restock' : 'first_stock');
        // Safety net: Brillare / scan_notify=false are filtered before processStock.
        // Brillare → end-of-scan digest only (never per-product spam).
        if (isBrillareManualSupercoinWatch(watch) || isBrillareManualSupercoinWatch(check)) {
          console.log(JSON.stringify({
            event: 'telegram_skipped',
            pid: check.productId,
            seller,
            pins: matchedPins.length,
            reason: 'brillare_digest_group',
            kind: notifyKind,
            priceChange,
            previousPrice,
            price: check.price,
          }));
        } else if (!shouldSendManualScanTelegram(watch)) {
          console.log(JSON.stringify({
            event: 'telegram_skipped',
            pid: check.productId,
            seller,
            pins: matchedPins.length,
            reason: 'scan_notify_disabled',
            kind: notifyKind,
            priceChange,
            previousPrice,
            price: check.price,
          }));
        } else {
          try {
            const withAffiliate = await ensureManualSupercoinAffiliate(
              check.productId,
              check.productUrl || check.sourceShortUrl || watch.sourceShortUrl,
            );
            const preferred = await getManualSupercoinAffiliateProvider();
            const buyUrl = buyUrlForManualSupercoinWatch(withAffiliate ?? {
              affiliateUrl: null,
              affiliateStatus: 'pending' as const,
              earnlyAffiliateUrl: null,
              earnlyAffiliateStatus: 'skipped' as const,
              productUrl: check.productUrl,
              sourceShortUrl: check.sourceShortUrl ?? watch.sourceShortUrl,
              listingId: check.listingId ?? watch.listingId,
              productId: check.productId,
            }, preferred);
            const message = formatManualSupercoinStockTelegramMessage({
              label: check.label,
              title: check.title,
              brand: check.brand,
              productId: check.productId,
              price: check.price,
              previousPrice: shouldNotifyPriceChange ? previousPrice : null,
              coinAmount: check.coinAmount,
              supercoinPercentage: check.supercoinPercentage,
              seller,
              locationCount: matchedPins.length,
              // Only after a prior alert (OOS → in again). Fresh first / reminder: no header.
              isRestock: shouldNotifyNewStock ? Boolean(watch.lastStockNotifiedAt) : false,
              priceChange: shouldNotifyPriceChange ? priceChange as ManualSupercoinPriceChange : null,
            });
            // Persist pins before notify so View locations DM can load them.
            await updateManualSupercoinStock({
              productId: check.productId,
              inStock,
              deliverableCount: matchedPins.length,
              checked: stockChecked,
              seller,
              pins: matchedPins,
              pinsPartial,
              previouslyInStock: false,
              markNotified: false,
            });
            if (queueNotify) {
              const kind = notifyKind as ManualSupercoinNotifyKind;
              const eventKey = buildManualSupercoinNotifyEventKey({
                productId: check.productId,
                kind,
                lastStockNotifiedAt: watch.lastStockNotifiedAt,
                previousPrice: shouldNotifyPriceChange ? previousPrice : null,
                price: check.price,
                reminderIntervalMs: manualSupercoinReminderIntervalMs(),
              });
              const enqueued = await enqueueManualSupercoinNotifyOutbox({
                eventKey,
                productId: check.productId,
                kind,
                payload: {
                  text: message,
                  buyUrl,
                  productId: check.productId,
                  imageUrl: check.imageUrl ?? watch.imageUrl,
                  previousMessageId: watch.lastTelegramMessageId,
                  kind,
                  seller,
                  price: check.price,
                  previousPrice: shouldNotifyPriceChange ? previousPrice : null,
                },
              });
              // Cadence moves only for an already-covered row. Fresh/reopened rows wait for the sender.
              notified = enqueued.advanceCadence;
              console.log(JSON.stringify({
                event: enqueued.action === 'inserted'
                  ? 'telegram_outbox_enqueued'
                  : enqueued.action === 'reopened'
                    ? 'telegram_outbox_reopened'
                    : 'telegram_outbox_deduped',
                pid: check.productId,
                seller,
                pins: matchedPins.length,
                buyUrl,
                eventKey,
                outboxId: enqueued.id ?? undefined,
                kind: notifyKind,
                priceChange,
                previousPrice,
                price: check.price,
              }));
            } else {
              const result = await notifyManualSupercoinStockIfConfigured({
                text: message,
                buyUrl,
                productId: check.productId,
                imageUrl: check.imageUrl ?? watch.imageUrl,
                previousMessageId: watch.lastTelegramMessageId,
              });
              notified = result.sent;
              if (result.sent && result.messageId != null) {
                await setManualSupercoinTelegramMessageId(check.productId, result.messageId).catch(() => undefined);
              }
              console.log(JSON.stringify({
                event: result.sent ? 'telegram_notified' : 'telegram_skipped',
                pid: check.productId,
                seller,
                pins: matchedPins.length,
                buyUrl,
                messageId: result.messageId ?? undefined,
                reason: 'reason' in result ? result.reason : undefined,
                kind: notifyKind,
                priceChange,
                previousPrice,
                price: check.price,
              }));
            }
          } catch (notifyError) {
            if (isManualSupercoinScanLeaseLost(notifyError)) throw notifyError;
            console.log(JSON.stringify({
              event: 'telegram_failed',
              pid: check.productId,
              error: notifyError instanceof Error ? notifyError.message : String(notifyError),
            }));
          }
        }
      }

      await updateManualSupercoinStock({
        productId: check.productId,
        inStock,
        deliverableCount: matchedPins.length,
        checked: stockChecked,
        seller,
        pins: matchedPins,
        pinsPartial,
        previouslyInStock: inStock,
        markNotified: notified,
      });
      console.log(JSON.stringify({
        event: 'product_checked',
        current: stockDone,
        total: watches.length,
        phase,
        pid: check.productId,
        hasBanner: check.hasBanner,
        eligible: check.eligible,
        seller,
        inStock,
        matchedPins: matchedPins.length,
        allDeliverable: allPins.length,
        pinsPartial,
        stockChecked,
        newlyInStock: inStock && !wasInStock,
        priceChange,
        previousPrice,
        price: check.price,
        notified,
      }));
      markOutcome(check.productId, 'ok');
    } catch (stockError) {
      if (isStopError(stockError) || stopRequested()) throw new Error('Scan stopped.');
      if (isManualSupercoinScanLeaseLost(stockError)) {
        markOutcome(check.productId, 'lease_lost');
        console.log(JSON.stringify({
          event: 'scan_lease_lost',
          pid: check.productId,
          phase,
        }));
        return;
      }
      const message = stockError instanceof Error ? stockError.message : String(stockError);
      // Timeout/transport failures are not real OOS. Clearing previously_in_stock
      // here caused false "Back in stock" Telegram alerts on the next success.
      await updateManualSupercoinStock({
        productId: check.productId,
        inStock: Boolean(watch.inStock),
        deliverableCount: Number(watch.stockDeliverableCount ?? 0),
        checked: Number(watch.stockChecked ?? 0),
        // keep pins / previously_in_stock unchanged (omit pins + previouslyInStock)
        error: message,
      });
      failed += 1;
      console.log(JSON.stringify({
        event: 'stock_failed',
        current: stockDone,
        total: watches.length,
        phase,
        pid: check.productId,
        error: message,
        preservedInStock: Boolean(watch.inStock),
        preservedPreviouslyInStock: wasInStock,
      }));
      markOutcome(check.productId, 'ok');
    }
  };

  // Stock workers consume eligible products as soon as their own probe finishes.
  // This keeps pincode scans independent from the remaining eligibility probes.
  const stockWorkerTasks = Array.from({ length: productWorkers }, async () => {
    for (;;) {
      const item = stockQueue.shift();
      if (!item) {
        if (stockQueueClosed || stopRequested()) return;
        await new Promise<void>(resolve => stockQueueWaiters.push(resolve));
        continue;
      }
      try {
        if (stopRequested()) throw new Error('Scan stopped.');
        if (runId) {
          await updateManualSupercoinScanProgress({
            id: runId,
            checked,
            total: watches.length,
            withBanner,
            eligible,
            failed,
            label: item.watch.label,
          });
        }
        await processStock(item);
      } catch (error) {
        stockWorkerError ??= error;
        stockQueueClosed = true;
        for (const wake of stockQueueWaiters.splice(0)) wake();
        return;
      }
    }
  });

  try {
    // Probe every active watch. Eligible results are queued immediately for stock checks.
    // Keep this phase independent from pincode scans so one slow stock check cannot
    // block eligibility discovery for the remaining catalogue.
    const eligibilityStartedAt = Date.now();
    await mapPool(watches, eligibilityWorkers, async watch => {
      if (stopRequested()) throw new Error('Scan stopped.');
      const claim = claimFor(watch.productId);
      if (claim) {
        const owned = await renewManualSupercoinScanJobLease({
          jobId: claim.jobId,
          claimToken: claim.claimToken,
          workerId: claim.workerId,
        });
        if (!owned) {
          markOutcome(watch.productId, 'lease_lost');
          console.log(JSON.stringify({
            event: 'scan_lease_lost',
            pid: watch.productId,
            jobId: claim.jobId,
          }));
          return;
        }
      }
      const scanWatch = async () => {
      if (runId) {
        await updateManualSupercoinScanProgress({
          id: runId,
          checked,
          total: watches.length,
          withBanner,
          eligible,
          failed,
          label: watch.label,
        });
      }
      try {
        // Prefer stored Flipkart product URL. Short links (fkrt.co) often fail
        // from datacenter IPs even when the product page is fine.
        const pageUrl = manualSupercoinWatchPageUrl(watch);
        if (!pageUrl) throw new Error(`Missing product URL for ${watch.productId}`);
        const probeStartedAt = Date.now();
        const check = await checkManualSupercoinUrl({
          label: watch.label,
          sourceShortUrl: watch.sourceShortUrl,
          url: pageUrl,
          fallbackUrl: watch.sourceShortUrl && watch.productUrl ? watch.sourceShortUrl : null,
          cookie,
        });
        console.log(JSON.stringify({
          event: 'eligibility_probe',
          pid: check.productId,
          eligible: check.eligible,
          hasBanner: check.hasBanner,
          elapsedMs: Date.now() - probeStartedAt,
        }));
        // Read prior price/stock immediately before upsert so concurrent scanners
        // (Mac UI + VM) cannot erase a test/manual price change from the comparison.
        const prior = await db.query<{ price: number | null; previouslyInStock: boolean }>(
          `SELECT price::float AS price, previously_in_stock AS "previouslyInStock"
           FROM flipkart_manual_supercoin_watches
           WHERE product_id = $1
           LIMIT 1`,
          [watch.productId],
        );
        const previousPrice = prior.rows[0]?.price ?? watch.price;
        const wasInStock = Boolean(prior.rows[0]?.previouslyInStock ?? watch.previouslyInStock);
        await upsertManualSupercoinWatch(check, true);
        checked += 1;
        if (check.hasBanner) withBanner += 1;
        if (check.eligible) eligible += 1;

        const pending: PendingStockWork = { watch, check, previousPrice, wasInStock };
        markOutcome(check.productId, 'ok');
        if (check.eligible) {
          eligibleStock.push(pending);
          stockQueue.push(pending);
          stockQueueWaiters.shift()?.();
          console.log(JSON.stringify({
            event: 'eligible_stock_queued',
            pid: check.productId,
            seller: check.seller ?? null,
            queued: eligibleStock.length,
          }));
        }
      } catch (error) {
        if (isStopError(error) || stopRequested()) throw new Error('Scan stopped.');
        if (isManualSupercoinScanLeaseLost(error)) {
          markOutcome(watch.productId, 'lease_lost');
          console.log(JSON.stringify({
            event: 'scan_lease_lost',
            pid: watch.productId,
          }));
          return;
        }
        failed += 1;
        checked += 1;
        markOutcome(watch.productId, 'failed');
        const message = error instanceof Error ? error.message : String(error);
        try {
          await markManualSupercoinWatchError(watch.productId, message);
        } catch (markError) {
          if (isManualSupercoinScanLeaseLost(markError)) {
            markOutcome(watch.productId, 'lease_lost');
            return;
          }
          throw markError;
        }
        console.log(JSON.stringify({
          event: 'product_failed',
          current: checked,
          total: watches.length,
          pid: watch.productId,
          error: message,
        }));
      }
      if (runId) {
        await updateManualSupercoinScanProgress({
          id: runId,
          checked,
          total: watches.length,
          withBanner,
          eligible,
          failed,
          label: watch.label,
        });
      }
      };
      if (claim) {
        await manualSupercoinScanLeaseStore.run(
          { claimToken: claim.claimToken, workerId: claim.workerId },
          scanWatch,
        );
      } else {
        await scanWatch();
      }
    });

    console.log(JSON.stringify({
      event: 'eligibility_scan_done',
      checked,
      total: watches.length,
      eligible: eligibleStock.length,
      stockQueued: eligibleStock.length,
      failed,
      elapsedMs: Date.now() - eligibilityStartedAt,
    }));

    stockQueueClosed = true;
    for (const wake of stockQueueWaiters.splice(0)) wake();
    await Promise.all(stockWorkerTasks);
    if (stockWorkerError) throw stockWorkerError;
    console.log(JSON.stringify({
      event: 'eligible_stock_scan_done',
      queued: eligibleStock.length,
      completed: stockDone,
      failed,
    }));

    if (stopRequested()) throw new Error('Scan stopped.');

    if (runId) {
      await finishManualSupercoinScanRun({
        id: runId,
        status: 'success',
        checked,
        withBanner,
        eligible,
        failed,
        total: watches.length,
      });
    }
    console.log(JSON.stringify({
      event: 'scan_complete',
      checked,
      withBanner,
      eligible,
      failed,
    }));

    // After a successful stock pass only — never fail the scan if digest/Telegram errors.
    if (!skipBrillareDigest) {
      try {
        const digest = await maybeFlushBrillareDigest();
        console.log(JSON.stringify({ event: 'brillare_digest', ...digest }));
      } catch (digestError) {
        console.log(JSON.stringify({
          event: 'brillare_digest_failed',
          error: digestError instanceof Error ? digestError.message : String(digestError),
        }));
      }
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (runId) {
      await finishManualSupercoinScanRun({
        id: runId,
        status: 'failed',
        checked,
        withBanner,
        eligible,
        failed,
        total: watches.length,
        error: message,
      });
    }
    console.error(JSON.stringify({ event: 'scan_failed', error: message }));
    if (options?.closeDb !== false) process.exitCode = 1;
    return { code: 1, outcomes: Object.fromEntries(productOutcomes) };
  } finally {
    stockQueueClosed = true;
    for (const wake of stockQueueWaiters.splice(0)) wake();
    await Promise.all(stockWorkerTasks);
    clearManualSupercoinScanPid();
    if (options?.closeDb !== false) await db.end();
  }
  return { code: 0, outcomes: Object.fromEntries(productOutcomes) };
}

const invokedAsScanScript = (process.argv[1] || '').includes('flipkart-manual-supercoin-scan');
if (invokedAsScanScript) {
  runManualSupercoinScan({ closeDb: true }).catch(async error => {
    console.error(error);
    process.exitCode = 1;
    await db.end().catch(() => undefined);
  });
}
