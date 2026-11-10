import { convertWithExtraPe } from './extrape-provider';
import {
  getManualSupercoinWatch,
  updateManualSupercoinAffiliate,
  type ManualSupercoinWatch,
} from './manual-supercoin-watches';

export async function ensureManualSupercoinAffiliate(
  productId: string,
  sourceUrl?: string | null,
): Promise<ManualSupercoinWatch | null> {
  const watch = await getManualSupercoinWatch(productId);
  if (!watch) return null;
  if (watch.affiliateStatus === 'ready' && watch.affiliateUrl) return watch;

  const url = sourceUrl || watch.productUrl || watch.sourceShortUrl;
  if (!url) {
    await updateManualSupercoinAffiliate({
      productId,
      affiliateUrl: null,
      affiliateStatus: 'failed',
      affiliateError: 'Missing product URL',
    });
    return getManualSupercoinWatch(productId);
  }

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
  return getManualSupercoinWatch(productId);
}
