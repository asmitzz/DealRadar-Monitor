/**
 * One-shot: rebuild old OOS captions WITHOUT the Went OOS timing line,
 * but WITH Price + SuperCoins + Seller (same as stock alert body).
 *
 *   npx tsx --env-file=.env scripts/strip-oos-timing-from-telegram.ts
 */
import { query } from '../src/lib/db';
import { editManualSupercoinFlickerGoneMessage } from '../src/lib/manual-supercoin-flicker-confirm';
import {
  getManualSupercoinAffiliateProvider,
  readyAffiliateBuyUrlForManualSupercoinWatch,
} from '../src/lib/manual-supercoin-watches';

const dryRun = process.argv.includes('--dry-run');

async function main() {
  const preferred = await getManualSupercoinAffiliateProvider();
  const { rows } = await query<{
    productId: string;
    label: string | null;
    title: string | null;
    price: number | null;
    coinAmount: number | null;
    supercoinPercentage: number | null;
    seller: string | null;
    messageId: number;
    earnlyAffiliateUrl: string | null;
    earnlyAffiliateStatus: string | null;
    affiliateUrl: string | null;
    affiliateStatus: string | null;
  }>(`
    SELECT
      product_id AS "productId",
      label,
      title,
      price,
      coin_amount AS "coinAmount",
      supercoin_percentage AS "supercoinPercentage",
      seller,
      last_telegram_message_id AS "messageId",
      earnly_affiliate_url AS "earnlyAffiliateUrl",
      earnly_affiliate_status AS "earnlyAffiliateStatus",
      affiliate_url AS "affiliateUrl",
      affiliate_status AS "affiliateStatus"
    FROM flipkart_manual_supercoin_watches
    WHERE last_telegram_message_id IS NOT NULL
      AND last_stock_notified_at IS NULL
    ORDER BY updated_at DESC NULLS LAST
    LIMIT 300
  `);

  console.log(JSON.stringify({ event: 'strip_oos_timing_start', count: rows.length, dryRun }));

  let ok = 0;
  let fail = 0;
  for (const row of rows) {
    const buyUrl = readyAffiliateBuyUrlForManualSupercoinWatch({
      earnlyAffiliateUrl: row.earnlyAffiliateUrl,
      earnlyAffiliateStatus: (row.earnlyAffiliateStatus as 'ready' | 'pending' | 'failed' | 'skipped' | null) ?? null,
      affiliateUrl: row.affiliateUrl,
      affiliateStatus: (row.affiliateStatus as 'ready' | 'pending' | 'failed' | 'skipped' | null) ?? null,
    }, preferred);
    if (dryRun) {
      console.log(JSON.stringify({
        event: 'strip_oos_timing_dry',
        pid: row.productId,
        messageId: row.messageId,
        price: row.price,
        coinAmount: row.coinAmount,
        seller: row.seller,
      }));
      ok += 1;
      continue;
    }
    const result = await editManualSupercoinFlickerGoneMessage({
      messageId: Number(row.messageId),
      label: row.title || row.label,
      productId: row.productId,
      buyUrl,
      price: row.price,
      coinAmount: row.coinAmount,
      supercoinPercentage: row.supercoinPercentage,
      seller: row.seller,
      blinkedMs: 60_000,
      omitTiming: true,
    });
    if (result.edited) {
      ok += 1;
      console.log(JSON.stringify({
        event: 'strip_oos_timing_ok',
        pid: row.productId,
        messageId: row.messageId,
        via: result.via,
      }));
    } else {
      fail += 1;
      console.log(JSON.stringify({
        event: 'strip_oos_timing_fail',
        pid: row.productId,
        messageId: row.messageId,
        reason: 'reason' in result ? result.reason : undefined,
        error: 'error' in result ? result.error : undefined,
      }));
    }
    await new Promise((r) => setTimeout(r, 300));
  }

  console.log(JSON.stringify({ event: 'strip_oos_timing_done', ok, fail, dryRun }));
  process.exit(fail > 0 && !dryRun ? 1 : 0);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
