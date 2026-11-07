import { db, transaction } from './db';
import type { WealthyDimesDeal } from './wealthydimes-provider';

export type AffiliateConversion = { productId: string; affiliateUrl: string | null; error: string | null; attempted: boolean };
export type SupercoinDealRow = WealthyDimesDeal & { source: string; sourcePage: number; firstSeenAt: string; lastSeenAt: string; affiliateUrl: string | null; affiliateProvider: string | null; affiliateStatus: 'pending' | 'ready' | 'failed' };
const columns = `source,product_id AS "productId",category,title,product_url AS "productUrl",affiliate_url AS "affiliateUrl",affiliate_provider AS "affiliateProvider",affiliate_status AS "affiliateStatus",image_url AS "imageUrl",mrp::float,listed_price::float AS "listedPrice",effective_price::float AS "effectivePrice",supercoin_discount::float AS "supercoinDiscount",coins_used AS "coinsUsed",coins_needed AS "coinsNeeded",supercoin_label AS "supercoinLabel",stock_status AS "stockStatus",offer_observed_at AS "offerObservedAt",source_page AS "sourcePage",first_seen_at AS "firstSeenAt",last_seen_at AS "lastSeenAt"`;

export async function listCachedSupercoinDeals(category: string, page: number, limit = 50) {
  const result = await db.query<SupercoinDealRow>(`SELECT ${columns} FROM supercoin_deals WHERE source='wealthydimes' AND category=$1 AND source_page=$2 ORDER BY CASE WHEN stock_status='in' THEN 0 ELSE 1 END,COALESCE(supercoin_discount,0) DESC,last_seen_at DESC LIMIT $3`, [category, page, limit]);
  return result.rows;
}

export async function latestSupercoinSync(category: string, page: number) {
  return (await db.query<{ completedAt: string }>(`SELECT completed_at AS "completedAt" FROM supercoin_sync_runs WHERE source='wealthydimes' AND category=$1 AND source_page=$2 AND status='success' ORDER BY completed_at DESC LIMIT 1`, [category, page])).rows[0] ?? null;
}

export async function affiliateConversionCandidates(productIds: string[]) {
  if (!productIds.length) return new Set<string>();
  const result = await db.query<{ productId: string }>(`SELECT input.product_id AS "productId" FROM unnest($1::text[]) AS input(product_id) LEFT JOIN supercoin_deals deal ON deal.source='wealthydimes' AND deal.product_id=input.product_id WHERE deal.product_id IS NULL OR (deal.affiliate_url IS NULL AND (deal.affiliate_last_attempted_at IS NULL OR deal.affiliate_last_attempted_at < now() - interval '1 hour'))`, [productIds]);
  return new Set(result.rows.map((row) => row.productId));
}

export async function syncSupercoinDeals(input: { category: string; page: number; deals: WealthyDimesDeal[]; conversions: AffiliateConversion[]; startedAt: number }) {
  return transaction(async client => {
    const run = await client.query<{ id: string }>(`INSERT INTO supercoin_sync_runs(category,source_page,status,products_fetched) VALUES($1,$2,'running',$3) RETURNING id`, [input.category, input.page, input.deals.length]);
    let upserted = 0;
    const conversions = new Map(input.conversions.map((conversion) => [conversion.productId, conversion]));
    for (const deal of input.deals) {
      const conversion = conversions.get(deal.productId);
      await client.query(`INSERT INTO supercoin_deals(source,product_id,category,title,product_url,image_url,mrp,listed_price,effective_price,supercoin_discount,coins_used,coins_needed,supercoin_label,stock_status,offer_observed_at,source_page,affiliate_url,affiliate_provider,affiliate_status,affiliate_last_attempted_at,affiliate_error) VALUES('wealthydimes',$1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20) ON CONFLICT(source,product_id) DO UPDATE SET category=EXCLUDED.category,title=EXCLUDED.title,product_url=EXCLUDED.product_url,image_url=EXCLUDED.image_url,mrp=EXCLUDED.mrp,listed_price=EXCLUDED.listed_price,effective_price=EXCLUDED.effective_price,supercoin_discount=EXCLUDED.supercoin_discount,coins_used=EXCLUDED.coins_used,coins_needed=EXCLUDED.coins_needed,supercoin_label=EXCLUDED.supercoin_label,stock_status=EXCLUDED.stock_status,offer_observed_at=EXCLUDED.offer_observed_at,source_page=EXCLUDED.source_page,affiliate_url=COALESCE(EXCLUDED.affiliate_url,supercoin_deals.affiliate_url),affiliate_provider=COALESCE(EXCLUDED.affiliate_provider,supercoin_deals.affiliate_provider),affiliate_status=CASE WHEN supercoin_deals.affiliate_url IS NOT NULL THEN 'ready' ELSE EXCLUDED.affiliate_status END,affiliate_last_attempted_at=COALESCE(EXCLUDED.affiliate_last_attempted_at,supercoin_deals.affiliate_last_attempted_at),affiliate_error=CASE WHEN supercoin_deals.affiliate_url IS NOT NULL THEN NULL ELSE EXCLUDED.affiliate_error END,last_seen_at=now(),updated_at=now()`, [deal.productId, deal.category, deal.title, deal.productUrl, deal.imageUrl, deal.mrp, deal.listedPrice, deal.effectivePrice, deal.supercoinDiscount, deal.coinsUsed, deal.coinsNeeded, deal.supercoinLabel, deal.stockStatus, deal.offerObservedAt, input.page, conversion?.affiliateUrl ?? null, conversion?.affiliateUrl ? 'extrape' : null, conversion?.affiliateUrl ? 'ready' : conversion?.attempted ? 'failed' : 'pending', conversion?.attempted ? new Date() : null, conversion?.error?.slice(0, 1000) ?? null]);
      upserted += 1;
    }
    await client.query(`UPDATE supercoin_sync_runs SET status='success',completed_at=now(),products_upserted=$2,duration_ms=$3 WHERE id=$1`, [run.rows[0].id, upserted, Date.now() - input.startedAt]);
    return upserted;
  });
}

export async function recordSupercoinSyncFailure(input: { category: string; page: number; startedAt: number; error: string }) {
  await db.query(`INSERT INTO supercoin_sync_runs(category,source_page,status,completed_at,duration_ms,error_message) VALUES($1,$2,'failed',now(),$3,$4)`, [input.category, input.page, Date.now() - input.startedAt, input.error.slice(0, 2000)]);
}
