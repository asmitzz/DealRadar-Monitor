import { convertWithExtraPe } from '../src/lib/extrape-provider';
import { db } from '../src/lib/db';
import {
  listManualSupercoinWatches,
  updateManualSupercoinAffiliate,
} from '../src/lib/manual-supercoin-watches';

const CONCURRENCY = 3;

async function main() {
  const watches = await listManualSupercoinWatches({ activeOnly: true });
  const queue = watches.filter(watch => watch.affiliateStatus !== 'ready' || !watch.affiliateUrl);
  console.log(JSON.stringify({ event: 'affiliate_backfill_start', total: watches.length, pending: queue.length }));

  let cursor = 0;
  let ready = 0;
  let failed = 0;

  async function worker() {
    while (cursor < queue.length) {
      const watch = queue[cursor++];
      const sourceUrl = watch.productUrl || watch.sourceShortUrl;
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
        console.log(JSON.stringify({ event: 'affiliate_ready', pid: watch.productId, affiliateUrl }));
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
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
  console.log(JSON.stringify({ event: 'affiliate_backfill_done', ready, failed, skipped: watches.length - queue.length }));
}

main()
  .catch(error => {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  })
  .finally(async () => {
    await db.end().catch(() => undefined);
  });
