import { convertWithExtraPe } from './extrape-provider';
import type { WealthyDimesDeal } from './wealthydimes-provider';
import type { AffiliateConversion } from './supercoin-repository';

const CONCURRENCY = 3;

export async function convertSupercoinAffiliateLinks(
  deals: WealthyDimesDeal[],
  candidates: Set<string>,
  converter: (url: string) => Promise<string> = convertWithExtraPe,
): Promise<AffiliateConversion[]> {
  const queue = deals.filter((deal) => candidates.has(deal.productId));
  const results: AffiliateConversion[] = [];
  let cursor = 0;

  async function worker() {
    while (cursor < queue.length) {
      const deal = queue[cursor++];
      try {
        const affiliateUrl = await converter(deal.productUrl);
        results.push({ productId: deal.productId, affiliateUrl, error: null, attempted: true });
      } catch (error) {
        results.push({
          productId: deal.productId,
          affiliateUrl: null,
          error: error instanceof Error ? error.message : String(error),
          attempted: true,
        });
      }
    }
  }

  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, queue.length) }, () => worker()));
  return results;
}
