import { convertWithEarnly } from './earnly-provider';
import { convertWithExtraPe } from './extrape-provider';
import {
  buyUrlForManualSupercoinWatch,
  getManualSupercoinAffiliateProvider,
  getManualSupercoinWatch,
  updateManualSupercoinAffiliate,
  updateManualSupercoinEarnlyAffiliate,
  type ManualSupercoinAffiliateProvider,
  type ManualSupercoinWatch,
} from './manual-supercoin-watches';

export type EnsureManualSupercoinAffiliateOptions = {
  /** When true (new Add link), attempt Earnly once. Existing catalogue stays skipped. */
  convertEarnly?: boolean;
};

export async function ensureManualSupercoinAffiliate(
  productId: string,
  sourceUrl?: string | null,
  options: EnsureManualSupercoinAffiliateOptions = {},
): Promise<ManualSupercoinWatch | null> {
  const convertEarnly = Boolean(options.convertEarnly);
  let watch = await getManualSupercoinWatch(productId);
  if (!watch) return null;

  const url = sourceUrl || watch.productUrl || watch.sourceShortUrl;
  if (!url) {
    if (watch.affiliateStatus !== 'ready') {
      await updateManualSupercoinAffiliate({
        productId,
        affiliateUrl: null,
        affiliateStatus: 'failed',
        affiliateError: 'Missing product URL',
      });
    }
    if (convertEarnly && watch.earnlyAffiliateStatus !== 'ready') {
      await updateManualSupercoinEarnlyAffiliate({
        productId,
        earnlyAffiliateUrl: null,
        earnlyAffiliateStatus: 'failed',
        earnlyAffiliateError: 'Missing product URL',
      });
    }
    return getManualSupercoinWatch(productId);
  }

  // New Add link (or re-add): try Earnly once. Scans never pass convertEarnly, so
  // existing catalogue rows marked skipped do not hit Earnly on every alert.
  if (convertEarnly && watch.earnlyAffiliateStatus !== 'ready') {
    try {
      const earnlyUrl = await convertWithEarnly(url);
      await updateManualSupercoinEarnlyAffiliate({
        productId,
        earnlyAffiliateUrl: earnlyUrl,
        earnlyAffiliateStatus: 'ready',
      });
    } catch (error) {
      await updateManualSupercoinEarnlyAffiliate({
        productId,
        earnlyAffiliateUrl: null,
        earnlyAffiliateStatus: 'failed',
        earnlyAffiliateError: error instanceof Error ? error.message : String(error),
      });
    }
    watch = await getManualSupercoinWatch(productId) ?? watch;
  }

  if (watch.affiliateStatus !== 'ready' || !watch.affiliateUrl) {
    try {
      const affiliateUrl = await convertWithExtraPe(url);
      await updateManualSupercoinAffiliate({
        productId,
        affiliateUrl,
        affiliateProvider: 'extrape',
        affiliateStatus: 'ready',
      });
    } catch (error) {
      await updateManualSupercoinAffiliate({
        productId,
        affiliateUrl: null,
        affiliateStatus: 'failed',
        affiliateError: error instanceof Error ? error.message : String(error),
      });
    }
  }

  return getManualSupercoinWatch(productId);
}

export async function resolveManualSupercoinBuyUrl(
  watch: ManualSupercoinWatch,
  preferred?: ManualSupercoinAffiliateProvider,
) {
  const provider = preferred ?? await getManualSupercoinAffiliateProvider();
  return buyUrlForManualSupercoinWatch(watch, provider);
}
