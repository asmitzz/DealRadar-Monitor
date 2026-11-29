import { db } from './db';
import { ensureManualSupercoinAffiliate } from './manual-supercoin-affiliate';
import {
  formatManualSupercoinStockTelegramMessage,
  notifyManualSupercoinStockIfConfigured,
} from './manual-supercoin-notify';
import { refreshManualSupercoinPins } from './manual-supercoin-pin-refresh';
import {
  buyUrlForManualSupercoinWatch,
  checkManualSupercoinUrl,
  flipkartCookieHeader,
  getManualSupercoinAffiliateProvider,
  getManualSupercoinWatch,
  manualSupercoinWatchPageUrl,
  setManualSupercoinTelegramMessageId,
  updateManualSupercoinStock,
  upsertManualSupercoinWatch,
} from './manual-supercoin-watches';

export type ManualSupercoinTelegramPostResult =
  | {
      posted: true;
      productId: string;
      pins: number;
      seller: string | null;
    }
  | {
      posted: false;
      productId: string;
      reason:
        | 'out_of_stock'
        | 'stock_check_failed'
        | 'already_refreshing'
        | 'missing_watch'
        | 'missing_url'
        | 'invalid_url'
        | 'telegram_not_configured'
        | 'telegram_failed'
        | 'no_seller';
      error?: string;
      pins?: number;
      seller?: string | null;
    };

/**
 * Manual UI action: run a normal Flipkart city-pin stock pass, then post to the
 * Telegram channel only when seller-matched pins are deliverable.
 */
export async function postManualSupercoinTelegramAlert(
  productId: string,
): Promise<ManualSupercoinTelegramPostResult> {
  const refresh = await refreshManualSupercoinPins(productId);
  if (!refresh.ok) {
    return {
      posted: false,
      productId,
      reason: 'stock_check_failed',
      error: refresh.error,
    };
  }
  if (refresh.skipped) {
    if (refresh.reason === 'already_refreshing') {
      return { posted: false, productId, reason: 'already_refreshing' };
    }
    if (refresh.reason === 'missing_watch') {
      return { posted: false, productId, reason: 'missing_watch' };
    }
    return { posted: false, productId, reason: 'missing_url' };
  }

  if (!refresh.inStock || refresh.pins.length === 0) {
    return {
      posted: false,
      productId,
      reason: 'out_of_stock',
      pins: refresh.pins.length,
      seller: refresh.seller,
    };
  }

  if (!refresh.seller?.trim()) {
    return {
      posted: false,
      productId,
      reason: 'no_seller',
      pins: refresh.pins.length,
    };
  }

  const watch = await getManualSupercoinWatch(productId);
  if (!watch) {
    return { posted: false, productId, reason: 'missing_watch' };
  }

  try {
    const withAffiliate = await ensureManualSupercoinAffiliate(
      productId,
      manualSupercoinWatchPageUrl(watch) || watch.productUrl || watch.sourceShortUrl,
      { convertEarnly: true },
    );
    const preferred = await getManualSupercoinAffiliateProvider();
    const buyUrl = buyUrlForManualSupercoinWatch(withAffiliate ?? watch, preferred);
    const text = formatManualSupercoinStockTelegramMessage({
      label: watch.label,
      title: watch.title,
      brand: watch.brand,
      productId,
      price: watch.price,
      coinAmount: watch.coinAmount,
      supercoinPercentage: watch.supercoinPercentage,
      seller: refresh.seller,
      locationCount: refresh.pins.length,
      buyUrl,
      isRestock: false,
      priceChange: null,
    });

    const result = await notifyManualSupercoinStockIfConfigured({
      text,
      buyUrl,
      productId,
      imageUrl: watch.imageUrl,
      telegramPhotoFileId: watch.telegramPhotoFileId,
      telegramPhotoSourceUrl: watch.telegramPhotoSourceUrl,
      previousMessageId: watch.lastTelegramMessageId,
    });
    if (!result.sent) {
      return {
        posted: false,
        productId,
        reason: 'telegram_not_configured',
        error: 'reason' in result ? result.reason : undefined,
        pins: refresh.pins.length,
        seller: refresh.seller,
      };
    }

    await updateManualSupercoinStock({
      productId,
      inStock: true,
      deliverableCount: refresh.pins.length,
      checked: refresh.checked,
      seller: refresh.seller,
      pins: refresh.pins,
      pinsPartial: false,
      previouslyInStock: true,
      markNotified: true,
    });
    if (result.messageId != null) {
      await setManualSupercoinTelegramMessageId(productId, result.messageId).catch(() => undefined);
    }

    return {
      posted: true,
      productId,
      pins: refresh.pins.length,
      seller: refresh.seller,
    };
  } catch (error) {
    return {
      posted: false,
      productId,
      reason: 'telegram_failed',
      error: error instanceof Error ? error.message : String(error),
      pins: refresh.pins.length,
      seller: refresh.seller,
    };
  }
}

/**
 * Availability-probe UI: post the current catalogue alert immediately.
 * Does not re-run city pins. last_stock_notified_at moves only after Telegram accepts.
 */
export async function postAvailabilityProbeTelegram(
  productId: string,
): Promise<ManualSupercoinTelegramPostResult> {
  const watch = await getManualSupercoinWatch(productId);
  if (!watch) {
    return { posted: false, productId, reason: 'missing_watch' };
  }
  const seller = watch.seller?.trim() || null;
  if (!seller) {
    return { posted: false, productId, reason: 'no_seller' };
  }

  try {
    const withAffiliate = await ensureManualSupercoinAffiliate(
      productId,
      manualSupercoinWatchPageUrl(watch) || watch.productUrl || watch.sourceShortUrl,
      { convertEarnly: true },
    );
    const preferred = await getManualSupercoinAffiliateProvider();
    const current = withAffiliate ?? watch;
    const buyUrl = buyUrlForManualSupercoinWatch(current, preferred);
    const locationCount = Math.max(1, Number(watch.stockDeliverableCount ?? 0) || 0);
    const text = formatManualSupercoinStockTelegramMessage({
      label: current.label,
      title: current.title,
      brand: current.brand,
      productId,
      price: current.price,
      coinAmount: current.coinAmount,
      supercoinPercentage: current.supercoinPercentage,
      seller,
      locationCount,
      buyUrl,
      isRestock: false,
      priceChange: null,
    });
    const result = await notifyManualSupercoinStockIfConfigured({
      text,
      buyUrl,
      productId,
      imageUrl: current.imageUrl,
      telegramPhotoFileId: current.telegramPhotoFileId,
      telegramPhotoSourceUrl: current.telegramPhotoSourceUrl,
      previousMessageId: current.lastTelegramMessageId,
    });
    if (!result.sent) {
      return {
        posted: false,
        productId,
        reason: 'telegram_not_configured',
        error: 'reason' in result ? result.reason : undefined,
        seller,
      };
    }
    await db.query(
      `UPDATE flipkart_manual_supercoin_watches
       SET last_stock_notified_at = now(),
           previously_in_stock = true,
           updated_at = now()
       WHERE product_id = $1`,
      [productId],
    );
    if (result.messageId != null) {
      await setManualSupercoinTelegramMessageId(productId, result.messageId).catch(() => undefined);
    }
    return { posted: true, productId, pins: locationCount, seller };
  } catch (error) {
    return {
      posted: false,
      productId,
      reason: 'telegram_failed',
      error: error instanceof Error ? error.message : String(error),
      seller,
    };
  }
}

/**
 * Pincode-stock UI: ensure the URL is in Manual SuperCoins watches, then run the
 * same live pin check + Telegram post path as the catalogue button.
 */
export async function postManualSupercoinTelegramAlertFromUrl(
  url: string,
): Promise<ManualSupercoinTelegramPostResult> {
  const trimmed = url.trim();
  if (!trimmed) {
    return { posted: false, productId: '', reason: 'invalid_url', error: 'Paste a Flipkart product URL.' };
  }
  try {
    const cookie = await flipkartCookieHeader();
    const check = await checkManualSupercoinUrl({
      label: trimmed,
      sourceShortUrl: trimmed,
      url: trimmed,
      cookie,
    });
    await upsertManualSupercoinWatch(check, true);
    await ensureManualSupercoinAffiliate(check.productId, check.productUrl, {
      convertEarnly: true,
    }).catch(() => undefined);
    return postManualSupercoinTelegramAlert(check.productId);
  } catch (error) {
    return {
      posted: false,
      productId: '',
      reason: 'invalid_url',
      error: error instanceof Error ? error.message : String(error),
    };
  }
}
