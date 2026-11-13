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
  notifyManualSupercoinStockIfConfigured,
  pinsMatchingSeller,
  resolveManualSupercoinSeller,
  shouldRemindManualSupercoinStock,
  shouldRunManualSupercoinProductScan,
  type ManualSupercoinPriceChange,
  type StockPin,
} from '../src/lib/manual-supercoin-notify';
import { maybeFlushBrillareDigest } from '../src/lib/manual-supercoin-brillare-digest';
import { ensureManualSupercoinAffiliate } from '../src/lib/manual-supercoin-affiliate';
import {
  clearManualSupercoinScanPid,
  manualSupercoinStopRequested,
  writeManualSupercoinScanPid,
} from '../src/lib/manual-supercoin-scan-process';
import { db } from '../src/lib/db';

const SCRIPT = path.join(process.cwd(), 'scripts', 'flipkart-pincode-stock.py');

let stopSignal = false;
process.on('SIGTERM', () => { stopSignal = true; });
process.on('SIGINT', () => { stopSignal = true; });

function stopRequested() {
  return stopSignal || manualSupercoinStopRequested();
}

writeManualSupercoinScanPid(process.pid);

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

function runNormalPincodeStock(url: string, output: string, opts?: { stopAfterMatched?: number }) {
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

async function checkStock(url: string): Promise<StockReport> {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'manual-supercoin-stock-'));
  const output = path.join(directory, 'report.json');
  try {
    await runNormalPincodeStock(url, output, {
      stopAfterMatched: manualSupercoinStockStopAfterMatched(),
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

/** Default 1 preserves sequential VM behaviour; raise on Mac for daytime speed. */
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

async function main() {
  const allWatches = sortWatchesEligibleFirst(
    await listManualSupercoinWatches({ activeOnly: true }),
  );
  if (!allWatches.length) {
    console.log(JSON.stringify({ event: 'empty' }));
    await db.end();
    return;
  }

  const skippedWatches = allWatches.filter(watch => !shouldRunManualSupercoinProductScan(watch));
  const watches = allWatches.filter(watch => shouldRunManualSupercoinProductScan(watch));
  const skippedScanNotify = skippedWatches.filter(watch => watch.scanNotify === false).length;
  const skippedBrillare = skippedWatches.filter(watch => isBrillareManualSupercoinWatch(watch)).length;

  if (!watches.length) {
    console.log(JSON.stringify({
      event: 'empty_after_skip',
      active: allWatches.length,
      skipped: skippedWatches.length,
      skippedScanNotify,
      skippedBrillare,
    }));
    // Still allow Brillare digest on an empty stock pass (uses last DB stock).
    try {
      const digest = await maybeFlushBrillareDigest();
      console.log(JSON.stringify({ event: 'brillare_digest', ...digest }));
    } catch (digestError) {
      console.log(JSON.stringify({
        event: 'brillare_digest_failed',
        error: digestError instanceof Error ? digestError.message : String(digestError),
      }));
    }
    await db.end();
    return;
  }

  const runId = process.env.MANUAL_SUPERCOIN_SCAN_RUN_ID || await startManualSupercoinScanRun(watches.length);
  await updateManualSupercoinScanProgress({
    id: runId,
    checked: 0,
    total: watches.length,
    withBanner: 0,
    eligible: 0,
    failed: 0,
    label: 'Starting…',
  });
  const priorEligible = watches.filter(watch => watch.eligible).length;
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
    productWorkers,
    stockWorkers,
    stopAfterMatched,
  }));
  const cookie = await flipkartCookieHeader();
  let checked = 0;
  let withBanner = 0;
  let eligible = 0;
  let failed = 0;
  let stockDone = 0;
  const deferredStock: PendingStockWork[] = [];

  const processStock = async (item: PendingStockWork, phase: 'eligible' | 'non_eligible') => {
    const { watch, check, previousPrice, wasInStock } = item;
    stockDone += 1;
    try {
      const stock = await checkStock(check.productUrl);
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
      let notified = false;

      if (shouldNotifyNewStock || shouldNotifyPriceChange || shouldNotifyReminder) {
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
          } catch (notifyError) {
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
    } catch (stockError) {
      if (isStopError(stockError) || stopRequested()) throw new Error('Scan stopped.');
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
    }
  };

  try {
    // Pass 1: offer/eligibility checks. Previously-eligible first.
    // Currently-eligible products get stock immediately; non-eligible stock is deferred.
    // productWorkers>1 (Mac daytime) runs several products at once; VM keeps default 1.
    await mapPool(watches, productWorkers, async watch => {
      if (stopRequested()) throw new Error('Scan stopped.');
      await updateManualSupercoinScanProgress({
        id: runId,
        checked,
        total: watches.length,
        withBanner,
        eligible,
        failed,
        label: watch.label,
      });
      try {
        // Prefer stored Flipkart product URL. Short links (fkrt.co) often fail
        // from datacenter IPs even when the product page is fine.
        const pageUrl = manualSupercoinWatchPageUrl(watch);
        if (!pageUrl) throw new Error(`Missing product URL for ${watch.productId}`);
        const check = await checkManualSupercoinUrl({
          label: watch.label,
          sourceShortUrl: watch.sourceShortUrl,
          url: pageUrl,
          fallbackUrl: watch.sourceShortUrl && watch.productUrl ? watch.sourceShortUrl : null,
          cookie,
        });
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
        if (check.eligible) {
          await processStock(pending, 'eligible');
        } else {
          deferredStock.push(pending);
          console.log(JSON.stringify({
            event: 'stock_deferred',
            pid: check.productId,
            hasBanner: check.hasBanner,
            eligible: false,
            deferredCount: deferredStock.length,
          }));
        }
      } catch (error) {
        if (isStopError(error) || stopRequested()) throw new Error('Scan stopped.');
        failed += 1;
        checked += 1;
        const message = error instanceof Error ? error.message : String(error);
        await markManualSupercoinWatchError(watch.productId, message);
        console.log(JSON.stringify({
          event: 'product_failed',
          current: checked,
          total: watches.length,
          pid: watch.productId,
          error: message,
        }));
      }
      await updateManualSupercoinScanProgress({
        id: runId,
        checked,
        total: watches.length,
        withBanner,
        eligible,
        failed,
        label: watch.label,
      });
    });

    console.log(JSON.stringify({
      event: 'scan_eligible_stock_done',
      stockDone,
      deferred: deferredStock.length,
      eligible,
    }));

    // Pass 2: stock-check non-eligible products after all eligible stock work.
    await mapPool(deferredStock, productWorkers, async item => {
      if (stopRequested()) throw new Error('Scan stopped.');
      await updateManualSupercoinScanProgress({
        id: runId,
        checked,
        total: watches.length,
        withBanner,
        eligible,
        failed,
        label: item.watch.label,
      });
      await processStock(item, 'non_eligible');
    });

    if (stopRequested()) throw new Error('Scan stopped.');

    await finishManualSupercoinScanRun({
      id: runId,
      status: 'success',
      checked,
      withBanner,
      eligible,
      failed,
      total: watches.length,
    });
    console.log(JSON.stringify({
      event: 'scan_complete',
      checked,
      withBanner,
      eligible,
      failed,
    }));

    // After a successful stock pass only — never fail the scan if digest/Telegram errors.
    try {
      const digest = await maybeFlushBrillareDigest();
      console.log(JSON.stringify({ event: 'brillare_digest', ...digest }));
    } catch (digestError) {
      console.log(JSON.stringify({
        event: 'brillare_digest_failed',
        error: digestError instanceof Error ? digestError.message : String(digestError),
      }));
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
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
    console.error(JSON.stringify({ event: 'scan_failed', error: message }));
    process.exitCode = 1;
  } finally {
    clearManualSupercoinScanPid();
    await db.end();
  }
}

main().catch(async error => {
  console.error(error);
  process.exitCode = 1;
  await db.end().catch(() => undefined);
});
