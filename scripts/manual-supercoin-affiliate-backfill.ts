import { convertWithExtraPe } from '../src/lib/extrape-provider';
import { db } from '../src/lib/db';
import { affiliateConversionSourceUrl } from '../src/lib/manual-supercoin-affiliate';
import {
  listManualSupercoinWatches,
  updateManualSupercoinAffiliate,
} from '../src/lib/manual-supercoin-watches';

const CONCURRENCY = 3;
/** FORCE=1 / --force → recreate ExtraPe links for every watch from product URL (not only missing). */
const FORCE = process.env.FORCE === '1' || process.argv.includes('--force');

async function main() {
  const watches = await listManualSupercoinWatches({ activeOnly: true });
  const queue = FORCE
    ? watches.filter(watch => Boolean(watch.productUrl || watch.sourceShortUrl))
    : watches.filter(watch => watch.affiliateStatus !== 'ready' || !watch.affiliateUrl);
  console.log(JSON.stringify({
    event: 'affiliate_backfill_start',
    force: FORCE,
    total: watches.length,
    pending: queue.length,
  }));

  let cursor = 0;
  let ready = 0;
  let failed = 0;
  let unchanged = 0;

  async function worker() {
    while (cursor < queue.length) {
      const watch = queue[cursor++];
      const sourceUrl = affiliateConversionSourceUrl(watch) || watch.productUrl || watch.sourceShortUrl;
      if (!sourceUrl) {
        await updateManualSupercoinAffiliate({
          productId: watch.productId,
          affiliateUrl: null,
          affiliateStatus: 'failed',
          affiliateError: 'Missing product URL',
        });
        failed += 1;
        console.log(JSON.stringify({ event: 'affiliate_failed', pid: watch.productId, error: 'Missing product URL' }));
        continue;
      }
      try {
        const affiliateUrl = await convertWithExtraPe(sourceUrl);
        await updateManualSupercoinAffiliate({
          productId: watch.productId,
          affiliateUrl,
          affiliateProvider: 'extrape',
          affiliateStatus: 'ready',
        });
        ready += 1;
        console.log(JSON.stringify({
          event: 'affiliate_ready',
          pid: watch.productId,
          affiliateUrl,
          previous: watch.affiliateUrl,
        }));
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        // Force refresh: keep prior ready URL so a transient ExtraPe blip does not wipe alerts.
        if (FORCE && watch.affiliateStatus === 'ready' && watch.affiliateUrl) {
          unchanged += 1;
          console.log(JSON.stringify({
            event: 'affiliate_keep_previous',
            pid: watch.productId,
            affiliateUrl: watch.affiliateUrl,
            error: message,
          }));
          continue;
        }
        await updateManualSupercoinAffiliate({
          productId: watch.productId,
          affiliateUrl: null,
          affiliateStatus: 'failed',
          affiliateError: message,
        });
        failed += 1;
        console.log(JSON.stringify({ event: 'affiliate_failed', pid: watch.productId, error: message }));
      }
    }
  }

  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, Math.max(queue.length, 1)) }, () => worker()));
  console.log(JSON.stringify({
    event: 'affiliate_backfill_done',
    force: FORCE,
    ready,
    failed,
    unchanged,
    skipped: watches.length - queue.length,
  }));
}

main()
  .catch(error => {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  })
  .finally(async () => {
    await db.end().catch(() => undefined);
  });
