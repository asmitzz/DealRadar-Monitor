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
  markManualSupercoinWatchError,
  startManualSupercoinScanRun,
  updateManualSupercoinScanProgress,
  updateManualSupercoinStock,
  upsertManualSupercoinWatch,
} from '../src/lib/manual-supercoin-watches';
import {
  detectManualSupercoinPriceChange,
  formatManualSupercoinStockTelegramMessage,
  notifyManualSupercoinStockIfConfigured,
  pinsMatchingSeller,
  preferSellerName,
  type ManualSupercoinPriceChange,
  type StockPin,
} from '../src/lib/manual-supercoin-notify';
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
  error?: string;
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

function runNormalPincodeStock(url: string, output: string) {
  return new Promise<void>((resolve, reject) => {
    if (stopRequested()) {
      reject(new Error('Scan stopped.'));
      return;
    }
    const workers = Math.max(1, Math.min(16, Number(process.env.MANUAL_SUPERCOIN_STOCK_WORKERS || '4') || 4));
    const child = spawn('python3', [
      SCRIPT,
      url,
      '--workers', String(workers),
      '--channel', 'flipkart',
      '--output', output,
    ], { cwd: process.cwd() });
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
    const timer = setTimeout(() => {
      killChildTree(child);
      finish(new Error('Flipkart stock check took too long.'));
    }, 25_000);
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
    await runNormalPincodeStock(url, output);
    const report = JSON.parse(await readFile(output, 'utf8')) as StockReport;
    return report;
  } finally {
    await rm(directory, { recursive: true, force: true }).catch(() => undefined);
  }
}

async function main() {
  const watches = await listManualSupercoinWatches({ activeOnly: true });
  if (!watches.length) {
    console.log(JSON.stringify({ event: 'empty' }));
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
  console.log(JSON.stringify({ event: 'scan_started', runId, products: watches.length }));
  const cookie = await flipkartCookieHeader();
  let checked = 0;
  let withBanner = 0;
  let eligible = 0;
  let failed = 0;

  try {
    for (const [index, watch] of watches.entries()) {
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
        const check = await checkManualSupercoinUrl({
          label: watch.label,
          sourceShortUrl: watch.sourceShortUrl,
          url: watch.productUrl || watch.sourceShortUrl || '',
          fallbackUrl: watch.sourceShortUrl && watch.productUrl ? watch.sourceShortUrl : null,
          cookie,
        });
        await upsertManualSupercoinWatch(check, true);
        checked += 1;
        if (check.hasBanner) withBanner += 1;
        if (check.eligible) eligible += 1;

        try {
          const stock = await checkStock(check.productUrl);
          const allPins = stockPinsFromReport(stock);
          const seller = preferSellerName([
            watch.seller,
            stock.seller,
            ...allPins.map(pin => pin.seller),
          ]);
          const matchedPins = pinsMatchingSeller(allPins, seller);
          const inStock = matchedPins.length > 0;
          const stockChecked = Number(stock.checked ?? 0);
          const wasInStock = Boolean(watch.previouslyInStock);
          const priceChange = wasInStock && inStock
            ? detectManualSupercoinPriceChange(watch.price, check.price)
            : null;
          const shouldNotifyNewStock = Boolean(check.eligible && inStock && !wasInStock && seller);
          const shouldNotifyPriceChange = Boolean(check.eligible && inStock && wasInStock && seller && priceChange);
          let notified = false;

          if (shouldNotifyNewStock || shouldNotifyPriceChange) {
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
              }, preferred);
              const message = formatManualSupercoinStockTelegramMessage({
                label: check.label,
                title: check.title,
                brand: check.brand,
                productId: check.productId,
                price: check.price,
                previousPrice: shouldNotifyPriceChange ? watch.price : null,
                coinAmount: check.coinAmount,
                supercoinPercentage: check.supercoinPercentage,
                seller,
                locationCount: matchedPins.length,
                // Only after a prior alert (OOS → in again). Fresh first notify has no header.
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
                previouslyInStock: false,
                markNotified: false,
              });
              const result = await notifyManualSupercoinStockIfConfigured({
                text: message,
                buyUrl,
                productId: check.productId,
                imageUrl: check.imageUrl ?? watch.imageUrl,
              });
              notified = result.sent;
              console.log(JSON.stringify({
                event: result.sent ? 'telegram_notified' : 'telegram_skipped',
                pid: check.productId,
                seller,
                pins: matchedPins.length,
                buyUrl,
                reason: 'reason' in result ? result.reason : undefined,
                kind: shouldNotifyPriceChange ? 'price_change' : (watch.lastStockNotifiedAt ? 'restock' : 'first_stock'),
                priceChange,
                previousPrice: watch.price,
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

          await updateManualSupercoinStock({
            productId: check.productId,
            inStock,
            deliverableCount: matchedPins.length,
            checked: stockChecked,
            seller,
            pins: matchedPins,
            previouslyInStock: inStock,
            markNotified: notified,
          });
          console.log(JSON.stringify({
            event: 'product_checked',
            current: index + 1,
            total: watches.length,
            pid: check.productId,
            hasBanner: check.hasBanner,
            eligible: check.eligible,
            seller,
            inStock,
            matchedPins: matchedPins.length,
            allDeliverable: allPins.length,
            newlyInStock: inStock && !wasInStock,
            priceChange,
            previousPrice: watch.price,
            price: check.price,
            notified,
          }));
        } catch (stockError) {
          if (isStopError(stockError) || stopRequested()) throw new Error('Scan stopped.');
          const message = stockError instanceof Error ? stockError.message : String(stockError);
          await updateManualSupercoinStock({
            productId: check.productId,
            inStock: false,
            deliverableCount: 0,
            checked: 0,
            pins: [],
            previouslyInStock: false,
            error: message,
          });
          console.log(JSON.stringify({
            event: 'stock_failed',
            current: index + 1,
            total: watches.length,
            pid: check.productId,
            error: message,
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
          current: index + 1,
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
    }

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
