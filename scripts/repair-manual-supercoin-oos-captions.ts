/**
 * One-shot: re-edit OOS / False-alert Telegram captions (Price, duration, keyboard).
 *
 * Usage (on VM, from repo root with DATABASE_URL + TELEGRAM_* in env):
 *   npx tsx scripts/repair-manual-supercoin-oos-captions.ts
 *   npx tsx scripts/repair-manual-supercoin-oos-captions.ts --dry-run
 */
import { query } from '../src/lib/db';
import {
  editManualSupercoinFlickerGoneMessage,
  formatFlickerLiveDuration,
} from '../src/lib/manual-supercoin-flicker-confirm';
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
    messageId: number;
    lastStockNotifiedAt: string | null;
    lastStockAvailablePinsAt: string | null;
    updatedAt: string | null;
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
      last_telegram_message_id AS "messageId",
      last_stock_notified_at AS "lastStockNotifiedAt",
      last_stock_available_pins_at AS "lastStockAvailablePinsAt",
      updated_at AS "updatedAt",
      earnly_affiliate_url AS "earnlyAffiliateUrl",
      earnly_affiliate_status AS "earnlyAffiliateStatus",
      affiliate_url AS "affiliateUrl",
      affiliate_status AS "affiliateStatus"
    FROM flipkart_manual_supercoin_watches
    WHERE last_telegram_message_id IS NOT NULL
      -- Retract clears last_stock_notified_at; live stock alerts still have it — don't overwrite those.
      AND last_stock_notified_at IS NULL
    ORDER BY updated_at DESC NULLS LAST
    LIMIT 200
  `);

  console.log(JSON.stringify({ event: 'repair_oos_captions_start', count: rows.length, dryRun }));

  let ok = 0;
  let fail = 0;
  for (const row of rows) {
    const buyUrl = readyAffiliateBuyUrlForManualSupercoinWatch({
      earnlyAffiliateUrl: row.earnlyAffiliateUrl,
      earnlyAffiliateStatus: (row.earnlyAffiliateStatus as 'ready' | 'pending' | 'failed' | 'skipped' | null) ?? null,
      affiliateUrl: row.affiliateUrl,
      affiliateStatus: (row.affiliateStatus as 'ready' | 'pending' | 'failed' | 'skipped' | null) ?? null,
    }, preferred);
    // Prefer real live→OOS span. Never invent 8s — that was the bug on prior repair.
    const liveAt = row.lastStockNotifiedAt
      ? Date.parse(row.lastStockNotifiedAt)
      : row.lastStockAvailablePinsAt
        ? Date.parse(row.lastStockAvailablePinsAt)
        : NaN;
    const oosAt = row.updatedAt ? Date.parse(row.updatedAt) : Date.now();
    const blinkedMs = Number.isFinite(liveAt) && Number.isFinite(oosAt) && oosAt >= liveAt
      ? Math.max(1_000, oosAt - liveAt)
      : null;
    const payload = {
      messageId: Number(row.messageId),
      label: row.title || row.label,
      productId: row.productId,
      buyUrl,
      price: row.price,
      blinkedMs,
    };
    if (dryRun) {
      console.log(JSON.stringify({
        event: 'repair_oos_captions_dry',
        pid: row.productId,
        messageId: payload.messageId,
        price: row.price,
        duration: blinkedMs != null ? formatFlickerLiveDuration(blinkedMs) : null,
        buyUrl: Boolean(buyUrl),
      }));
      ok += 1;
      continue;
    }
    const result = await editManualSupercoinFlickerGoneMessage(payload);
    if (result.edited) {
      ok += 1;
      console.log(JSON.stringify({
        event: 'repair_oos_captions_ok',
        pid: row.productId,
        messageId: payload.messageId,
        via: result.via,
        duration: blinkedMs != null ? formatFlickerLiveDuration(blinkedMs) : null,
      }));
    } else {
      fail += 1;
      console.log(JSON.stringify({
        event: 'repair_oos_captions_fail',
        pid: row.productId,
        messageId: payload.messageId,
        reason: 'reason' in result ? result.reason : undefined,
        error: 'error' in result ? result.error : undefined,
      }));
    }
    await new Promise((r) => setTimeout(r, 350));
  }

  console.log(JSON.stringify({ event: 'repair_oos_captions_done', ok, fail, dryRun }));
  process.exit(fail > 0 && !dryRun ? 1 : 0);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
