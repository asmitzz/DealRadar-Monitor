import { db } from './db';
import {
  buyUrlForManualSupercoinWatch,
  getManualSupercoinAffiliateProvider,
} from './manual-supercoin-watches';

/** Wishlist ∩ active catalogue rows for Extension probe scan. */
export type ExtensionProbeScanMatch = {
  productId: string;
  listingId: string | null;
  productUrl: string;
  label: string;
  title: string | null;
  imageUrl: string | null;
  inStock: boolean | null;
  supercoinPercentage: number | null;
  hasBanner: boolean;
  stockCheckedAt: string | null;
  /** Preferred Earnly/ExtraPe affiliate URL (falls back to product URL). */
  buyUrl: string;
  affiliateProvider: 'earnly' | 'extrape' | null;
};

/**
 * Live probe treats SuperCoins banner as % > 50 before marking buyable.
 * Extension readiness uses probe-written `in_stock` (not the stale catalogue %).
 */
export const EXTENSION_PROBE_SCAN_MIN_PERCENT = 50;

const MAX_PROBE_SCAN_IDS = 500;

export function normalizeExtensionProductIds(productIds: unknown): string[] {
  if (!Array.isArray(productIds)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const value of productIds) {
    const id = String(value || '').trim().toUpperCase();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    out.push(id);
    if (out.length >= MAX_PROBE_SCAN_IDS) break;
  }
  return out;
}

/**
 * Match Flipkart wishlist product IDs against active catalogue watches.
 * Readiness is the probe’s live `in_stock` (banner path already requires SuperCoins % > 50).
 */
export async function listExtensionProbeScanMatches(
  productIds: string[],
): Promise<ExtensionProbeScanMatch[]> {
  const ids = normalizeExtensionProductIds(productIds);
  if (!ids.length) return [];

  const preferred = await getManualSupercoinAffiliateProvider();
  const result = await db.query<{
    productId: string;
    listingId: string | null;
    productUrl: string;
    sourceShortUrl: string | null;
    label: string;
    title: string | null;
    imageUrl: string | null;
    inStock: boolean | null;
    supercoinPercentage: number | null;
    hasBanner: boolean;
    stockCheckedAt: Date | string | null;
    affiliateUrl: string | null;
    affiliateStatus: 'pending' | 'ready' | 'failed';
    earnlyAffiliateUrl: string | null;
    earnlyAffiliateStatus: 'pending' | 'ready' | 'failed' | 'skipped';
  }>(
    `SELECT product_id AS "productId",
            listing_id AS "listingId",
            product_url AS "productUrl",
            source_short_url AS "sourceShortUrl",
            label,
            title,
            image_url AS "imageUrl",
            in_stock AS "inStock",
            supercoin_percentage::float AS "supercoinPercentage",
            COALESCE(has_banner, false) AS "hasBanner",
            stock_checked_at AS "stockCheckedAt",
            affiliate_url AS "affiliateUrl",
            affiliate_status AS "affiliateStatus",
            earnly_affiliate_url AS "earnlyAffiliateUrl",
            earnly_affiliate_status AS "earnlyAffiliateStatus"
     FROM flipkart_manual_supercoin_watches
     WHERE active = true
       AND product_id = ANY($1::text[])
     ORDER BY in_stock DESC NULLS LAST,
              supercoin_percentage DESC NULLS LAST,
              product_id ASC`,
    [ids],
  );

  return result.rows.map((row) => {
    const listingId = row.listingId || listingIdFromProductUrl(row.productUrl);
    const buyUrl = buyUrlForManualSupercoinWatch(
      {
        ...row,
        listingId,
      },
      preferred,
    );
    const earnlyReady = row.earnlyAffiliateStatus === 'ready' && Boolean(row.earnlyAffiliateUrl);
    const extrapeReady = row.affiliateStatus === 'ready' && Boolean(row.affiliateUrl);
    let affiliateProvider: 'earnly' | 'extrape' | null = null;
    if (preferred === 'earnly') {
      if (earnlyReady) affiliateProvider = 'earnly';
      else if (extrapeReady) affiliateProvider = 'extrape';
    } else if (extrapeReady) {
      affiliateProvider = 'extrape';
    } else if (earnlyReady) {
      affiliateProvider = 'earnly';
    }
    return {
      productId: row.productId,
      listingId,
      productUrl: row.productUrl,
      label: row.label,
      title: row.title,
      imageUrl: row.imageUrl,
      inStock: row.inStock,
      supercoinPercentage: row.supercoinPercentage,
      hasBanner: row.hasBanner,
      stockCheckedAt: row.stockCheckedAt == null
        ? null
        : row.stockCheckedAt instanceof Date
          ? row.stockCheckedAt.toISOString()
          : String(row.stockCheckedAt),
      buyUrl,
      affiliateProvider,
    };
  });
}

function listingIdFromProductUrl(productUrl: string | null | undefined) {
  const match = String(productUrl || '').match(/[?&]lid=([^&#]+)/i);
  if (!match) return null;
  try {
    return decodeURIComponent(match[1]);
  } catch {
    return match[1];
  }
}
