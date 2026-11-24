/**
 * Regenerate Manual SuperCoins Earnly + ExtraPe affiliate shorts from clean
 * product URLs (`…?pid=XXXX&lid=LST…` when listing_id exists).
 *
 * Usage:
 *   npx tsx --env-file=.env scripts/manual-supercoin-affiliate-regen.ts
 *   npx tsx --env-file=.env scripts/manual-supercoin-affiliate-regen.ts --force
 *   npx tsx --env-file=.env scripts/manual-supercoin-affiliate-regen.ts --force --provider=earnly
 *   npx tsx --env-file=.env scripts/manual-supercoin-affiliate-regen.ts --dry-run
 *
 * Env: FORCE=1 same as --force. DATABASE_URL + EARNLY_* / EXTRAPE_* required.
 */
import { convertWithEarnly } from '../src/lib/earnly-provider';
import { convertWithExtraPe } from '../src/lib/extrape-provider';
import { db } from '../src/lib/db';
import { affiliateConversionSourceUrl } from '../src/lib/manual-supercoin-affiliate';
import {
  listManualSupercoinWatches,
  updateManualSupercoinAffiliate,
  updateManualSupercoinEarnlyAffiliate,
  type ManualSupercoinWatch,
} from '../src/lib/manual-supercoin-watches';

type Provider = 'both' | 'earnly' | 'extrape';

const FORCE = process.env.FORCE === '1' || process.argv.includes('--force');
const DRY_RUN = process.argv.includes('--dry-run');
const providerArg = process.argv.find(a => a.startsWith('--provider='))?.slice('--provider='.length);
const PROVIDER: Provider = providerArg === 'earnly' || providerArg === 'extrape' || providerArg === 'both'
  ? providerArg
  : 'both';
const CONCURRENCY = Number(process.env.AFFILIATE_REGEN_CONCURRENCY || 2) || 2;

function needsEarnly(watch: ManualSupercoinWatch) {
  return FORCE || watch.earnlyAffiliateStatus !== 'ready' || !watch.earnlyAffiliateUrl;
}

function needsExtrape(watch: ManualSupercoinWatch) {
  return FORCE || watch.affiliateStatus !== 'ready' || !watch.affiliateUrl;
}

async function regenOne(watch: ManualSupercoinWatch) {
  const sourceUrl = affiliateConversionSourceUrl(watch);
  const doEarnly = PROVIDER !== 'extrape' && needsEarnly(watch);
  const doExtrape = PROVIDER !== 'earnly' && needsExtrape(watch);

  if (!doEarnly && !doExtrape) {
    return { pid: watch.productId, skipped: true as const };
  }

  if (!sourceUrl) {
    if (!DRY_RUN) {
      if (doExtrape) {
        await updateManualSupercoinAffiliate({
          productId: watch.productId,
          affiliateUrl: null,
          affiliateStatus: 'failed',
          affiliateError: 'Missing product URL',
        });
      }
      if (doEarnly) {
        await updateManualSupercoinEarnlyAffiliate({
          productId: watch.productId,
          earnlyAffiliateUrl: null,
          earnlyAffiliateStatus: 'failed',
          earnlyAffiliateError: 'Missing product URL',
        });
      }
    }
    console.log(JSON.stringify({
      event: 'affiliate_regen_failed',
      pid: watch.productId,
      error: 'Missing product URL',
    }));
    return { pid: watch.productId, failed: true as const };
  }

  const result: Record<string, unknown> = {
    event: 'affiliate_regen',
    pid: watch.productId,
    sourceUrl,
    hasLid: Boolean(watch.listingId) || /[?&]lid=/.test(sourceUrl),
    dryRun: DRY_RUN,
  };

  if (doEarnly) {
    try {
      if (DRY_RUN) {
        result.earnly = 'dry-run';
      } else {
        const earnlyUrl = await convertWithEarnly(sourceUrl);
        await updateManualSupercoinEarnlyAffiliate({
          productId: watch.productId,
          earnlyAffiliateUrl: earnlyUrl,
          earnlyAffiliateStatus: 'ready',
        });
        result.earnly = earnlyUrl;
        result.earnlyPrevious = watch.earnlyAffiliateUrl;
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      result.earnlyError = message;
      if (!DRY_RUN) {
        if (FORCE && watch.earnlyAffiliateStatus === 'ready' && watch.earnlyAffiliateUrl) {
          result.earnlyKept = watch.earnlyAffiliateUrl;
        } else {
          await updateManualSupercoinEarnlyAffiliate({
            productId: watch.productId,
            earnlyAffiliateUrl: null,
            earnlyAffiliateStatus: 'failed',
            earnlyAffiliateError: message,
          });
        }
      }
    }
  }

  if (doExtrape) {
    try {
      if (DRY_RUN) {
        result.extrape = 'dry-run';
      } else {
        const affiliateUrl = await convertWithExtraPe(sourceUrl);
        await updateManualSupercoinAffiliate({
          productId: watch.productId,
          affiliateUrl,
          affiliateProvider: 'extrape',
          affiliateStatus: 'ready',
        });
        result.extrape = affiliateUrl;
        result.extrapePrevious = watch.affiliateUrl;
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      result.extrapeError = message;
      if (!DRY_RUN) {
        if (FORCE && watch.affiliateStatus === 'ready' && watch.affiliateUrl) {
          result.extrapeKept = watch.affiliateUrl;
        } else {
          await updateManualSupercoinAffiliate({
            productId: watch.productId,
            affiliateUrl: null,
            affiliateStatus: 'failed',
            affiliateError: message,
          });
        }
      }
    }
  }

  console.log(JSON.stringify(result));
  return {
    pid: watch.productId,
    earnlyOk: Boolean(result.earnly) && !result.earnlyError,
    extrapeOk: Boolean(result.extrape) && !result.extrapeError,
    earnlyKept: Boolean(result.earnlyKept),
    extrapeKept: Boolean(result.extrapeKept),
    failed: Boolean(result.earnlyError || result.extrapeError) && !result.earnlyKept && !result.extrapeKept,
  };
}

async function main() {
  const watches = await listManualSupercoinWatches({ activeOnly: true });
  const queue = watches.filter(w => {
    const wantEarnly = PROVIDER !== 'extrape' && needsEarnly(w);
    const wantExtrape = PROVIDER !== 'earnly' && needsExtrape(w);
    return wantEarnly || wantExtrape;
  });

  console.log(JSON.stringify({
    event: 'affiliate_regen_start',
    force: FORCE,
    dryRun: DRY_RUN,
    provider: PROVIDER,
    concurrency: CONCURRENCY,
    total: watches.length,
    pending: queue.length,
    withListingId: watches.filter(w => Boolean(w.listingId?.trim())).length,
  }));

  let cursor = 0;
  let earnlyReady = 0;
  let extrapeReady = 0;
  let kept = 0;
  let failed = 0;
  let skipped = watches.length - queue.length;

  async function worker() {
    while (cursor < queue.length) {
      const watch = queue[cursor++];
      const out = await regenOne(watch);
      if ('skipped' in out && out.skipped) {
        skipped += 1;
        continue;
      }
      if ('earnlyOk' in out && out.earnlyOk) earnlyReady += 1;
      if ('extrapeOk' in out && out.extrapeOk) extrapeReady += 1;
      if (('earnlyKept' in out && out.earnlyKept) || ('extrapeKept' in out && out.extrapeKept)) kept += 1;
      if ('failed' in out && out.failed) failed += 1;
    }
  }

  await Promise.all(
    Array.from({ length: Math.min(CONCURRENCY, Math.max(queue.length, 1)) }, () => worker()),
  );

  console.log(JSON.stringify({
    event: 'affiliate_regen_done',
    force: FORCE,
    dryRun: DRY_RUN,
    provider: PROVIDER,
    earnlyReady,
    extrapeReady,
    kept,
    failed,
    skipped,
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
