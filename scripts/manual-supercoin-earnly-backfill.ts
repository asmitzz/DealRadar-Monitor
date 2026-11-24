import { convertWithEarnly } from '../src/lib/earnly-provider';
import { db } from '../src/lib/db';
import { affiliateConversionSourceUrl } from '../src/lib/manual-supercoin-affiliate';
import {
  listManualSupercoinWatches,
  updateManualSupercoinEarnlyAffiliate,
} from '../src/lib/manual-supercoin-watches';

const CONCURRENCY = 2;
/** FORCE=1 / --force → recreate Earnly links for every watch from product URL (not only missing). */
const FORCE = process.env.FORCE === '1' || process.argv.includes('--force');

async function main() {
  const watches = await listManualSupercoinWatches({ activeOnly: true });
  const queue = FORCE
    ? watches.filter(watch => Boolean(watch.productUrl || watch.sourceShortUrl))
    : watches.filter(watch => watch.earnlyAffiliateStatus !== 'ready' || !watch.earnlyAffiliateUrl);
  console.log(JSON.stringify({
    event: 'earnly_backfill_start',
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
        await updateManualSupercoinEarnlyAffiliate({
          productId: watch.productId,
          earnlyAffiliateUrl: null,
          earnlyAffiliateStatus: 'failed',
          earnlyAffiliateError: 'Missing product URL',
        });
        failed += 1;
        console.log(JSON.stringify({ event: 'earnly_failed', pid: watch.productId, error: 'Missing product URL' }));
        continue;
      }
      try {
        const earnlyUrl = await convertWithEarnly(sourceUrl);
        await updateManualSupercoinEarnlyAffiliate({
          productId: watch.productId,
          earnlyAffiliateUrl: earnlyUrl,
          earnlyAffiliateStatus: 'ready',
        });
        ready += 1;
        console.log(JSON.stringify({
          event: 'earnly_ready',
          pid: watch.productId,
          earnlyUrl,
          previous: watch.earnlyAffiliateUrl,
        }));
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        // Force refresh: keep prior ready URL so a transient Earnly blip does not wipe alerts.
        if (FORCE && watch.earnlyAffiliateStatus === 'ready' && watch.earnlyAffiliateUrl) {
          unchanged += 1;
          console.log(JSON.stringify({
            event: 'earnly_keep_previous',
            pid: watch.productId,
            earnlyUrl: watch.earnlyAffiliateUrl,
            error: message,
          }));
          continue;
        }
        await updateManualSupercoinEarnlyAffiliate({
          productId: watch.productId,
          earnlyAffiliateUrl: null,
          earnlyAffiliateStatus: 'failed',
          earnlyAffiliateError: message,
        });
        failed += 1;
        console.log(JSON.stringify({ event: 'earnly_failed', pid: watch.productId, error: message }));
      }
    }
  }

  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, Math.max(queue.length, 1)) }, () => worker()));
  console.log(JSON.stringify({
    event: 'earnly_backfill_done',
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
