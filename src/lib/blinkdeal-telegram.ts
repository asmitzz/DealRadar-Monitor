import type { BlinkDealProduct } from './blinkdeal';
import {
  buildBlinkDealEndedTelegramMessage,
  prepareBlinkDealTelegramLiveMessage,
} from './blinkdeal-notification';
import {
  deriveBlinkDealStatusEvents,
  type BlinkDealStatusEvent,
} from './blinkdeal-status-events';
import type { BlinkDealAppStatus } from './blinkdeal-status';
import { getTelegramConfig, sendTelegramMessage } from './telegram';

/** Default OFF. Set FF_BLINKDEAL_TELEGRAM=true to post LIVE/ended channel alerts. */
export function blinkdealTelegramAlertsEnabled(): boolean {
  const raw = String(
    process.env.FF_BLINKDEAL_TELEGRAM || process.env.BLINKDEAL_TELEGRAM_ALERTS || '',
  )
    .trim()
    .toLowerCase();
  return raw === '1' || raw === 'true' || raw === 'yes' || raw === 'on';
}

export type BlinkDealTelegramDispatchResult = {
  events: BlinkDealStatusEvent[];
  sent: number;
  skipped: string[];
  errors: string[];
};

/** Catalogue for Top 5 — Neon snapshot from cart (never fetch Myntra from notify/VM). */
export function resolveBlinkDealTelegramProducts(input: {
  next: BlinkDealAppStatus;
  previous: BlinkDealAppStatus;
  products?: BlinkDealProduct[];
}): BlinkDealProduct[] {
  if (input.products?.length) return input.products;
  if (input.next.products?.length) return input.next.products;
  if (input.previous.products?.length) return input.previous.products;
  return [];
}

async function liveText(
  event: Extract<BlinkDealStatusEvent, { type: 'activated' | 'changed' }>,
  products?: BlinkDealProduct[],
) {
  const codes = event.next.coupon_codes.length
    ? event.next.coupon_codes
    : event.previous.coupon_codes;
  const list = resolveBlinkDealTelegramProducts({
    next: event.next,
    previous: event.previous,
    products,
  });
  return prepareBlinkDealTelegramLiveMessage(codes, list);
}

/**
 * When `app_settings.blinkdeal_status` flips, post Telegram:
 * - activated/changed → live + top 5 cheapest (₹/g) from stored catalogue products
 * - ended → "Blinkdeal ended in xx mins"
 *
 * Does not fetch Myntra — cart writes `products` onto the status payload.
 */
export async function dispatchBlinkDealStatusTelegram(input: {
  previous: BlinkDealAppStatus;
  next: BlinkDealAppStatus;
  /** Optional catalogue products (full worker already has them). */
  products?: BlinkDealProduct[];
}): Promise<BlinkDealTelegramDispatchResult> {
  // Hard rule: identical blinkdeal_status ⇒ zero Telegram traffic.
  const events = deriveBlinkDealStatusEvents(input.previous, input.next);
  const result: BlinkDealTelegramDispatchResult = {
    events,
    sent: 0,
    skipped: [],
    errors: [],
  };
  if (!events.length) {
    result.skipped.push('status_unchanged');
    return result;
  }

  if (!getTelegramConfig()) {
    result.skipped.push('telegram_not_configured');
    return result;
  }

  for (const event of events) {
    try {
      const text = event.type === 'ended'
        ? buildBlinkDealEndedTelegramMessage(event.liveDurationMs)
        : await liveText(event, input.products);
      await sendTelegramMessage({
        text,
        parseMode: 'HTML',
        disableWebPagePreview: false,
      });
      result.sent += 1;
    } catch (error) {
      result.errors.push(error instanceof Error ? error.message : String(error));
    }
  }
  return result;
}
