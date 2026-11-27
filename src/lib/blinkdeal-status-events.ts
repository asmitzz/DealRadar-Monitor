import type { BlinkDealProduct } from './blinkdeal';
import type { BlinkDealAppStatus } from './blinkdeal-status';

export type BlinkDealStatusEvent =
  | {
      type: 'activated';
      previous: BlinkDealAppStatus;
      next: BlinkDealAppStatus;
    }
  | {
      type: 'changed';
      previous: BlinkDealAppStatus;
      next: BlinkDealAppStatus;
    }
  | {
      type: 'ended';
      previous: BlinkDealAppStatus;
      next: BlinkDealAppStatus;
      liveDurationMs: number | null;
    };

/**
 * Stable compare for app_settings.blinkdeal_status — same value ⇒ no Live/End Telegram.
 * Intentionally ignores `products` / `products_fetched_at` so catalogue refreshes do not
 * re-fire Live/End; product changes drive in-place Live message edits instead.
 */
export function blinkDealStatusEqual(
  left: BlinkDealAppStatus,
  right: BlinkDealAppStatus,
): boolean {
  return (
    left.status === right.status
    && left.last_active === right.last_active
    && left.last_ended_at === right.last_ended_at
    && left.signature === right.signature
    && left.coupon_codes.length === right.coupon_codes.length
    && left.coupon_codes.every((code, index) => code === right.coupon_codes[index])
  );
}

/** Fingerprint for Live Top-N catalogue — stock/price/eligibility edits only. */
export function blinkDealProductsFingerprint(products: BlinkDealProduct[]): string {
  return JSON.stringify(
    (products || []).map((product) => ([
      product.productId,
      product.available ?? null,
      product.inventoryCount ?? null,
      product.couponPrice,
      product.sellingPrice,
      product.effectivePricePerFineGram,
      product.weightGrams,
      product.couponCode,
      product.brand,
    ])),
  );
}

export function blinkDealProductsEqual(
  left: BlinkDealProduct[] | null | undefined,
  right: BlinkDealProduct[] | null | undefined,
): boolean {
  return blinkDealProductsFingerprint(left || []) === blinkDealProductsFingerprint(right || []);
}

function liveDurationMs(previous: BlinkDealAppStatus, next: BlinkDealAppStatus): number | null {
  if (!previous.last_active) return null;
  const start = Date.parse(previous.last_active);
  if (!Number.isFinite(start)) return null;
  const endRaw = next.last_ended_at ?? new Date().toISOString();
  const end = Date.parse(endRaw);
  if (!Number.isFinite(end)) return null;
  return Math.max(0, end - start);
}

/**
 * Derive Blinkdeal Telegram events from an app_settings.blinkdeal_status write.
 * No events when previous and next are the same value (steady inactive / steady active).
 */
export function deriveBlinkDealStatusEvents(
  previous: BlinkDealAppStatus,
  next: BlinkDealAppStatus,
): BlinkDealStatusEvent[] {
  if (blinkDealStatusEqual(previous, next)) return [];

  const wasActive = previous.status === 'active';
  const isActive = next.status === 'active';

  if (!wasActive && isActive) {
    return [{ type: 'activated', previous, next }];
  }
  if (wasActive && !isActive) {
    return [{
      type: 'ended',
      previous,
      next,
      liveDurationMs: liveDurationMs(previous, next),
    }];
  }
  if (wasActive && isActive) {
    return [{ type: 'changed', previous, next }];
  }
  return [];
}
