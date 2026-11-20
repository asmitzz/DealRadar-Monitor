import {
  parseBlinkDealHtml,
  type BlinkDealProduct,
} from './blinkdeal';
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

const GOLD_PAGE = 'https://www.myntra.com/gold-coin';
const FETCH_TIMEOUT_MS = 12_000;

export type BlinkDealTelegramDispatchResult = {
  events: BlinkDealStatusEvent[];
  sent: number;
  skipped: string[];
  errors: string[];
};

async function fetchGoldCatalogueProducts(): Promise<BlinkDealProduct[]> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
  try {
    const response = await fetch(GOLD_PAGE, {
      signal: controller.signal,
      cache: 'no-store',
      headers: {
        accept: 'text/html',
        'user-agent': 'DealRadar/0.1 (+blinkdeal telegram top-5)',
      },
    });
    const html = await response.text();
    if (!response.ok) {
      throw new Error(`Myntra gold page returned HTTP ${response.status}`);
    }
    return parseBlinkDealHtml(html).products;
  } finally {
    clearTimeout(timer);
  }
}

async function liveText(event: Extract<BlinkDealStatusEvent, { type: 'activated' | 'changed' }>, products?: BlinkDealProduct[]) {
  const codes = event.next.coupon_codes.length
    ? event.next.coupon_codes
    : event.previous.coupon_codes;
  let list = products;
  if (!list?.length) {
    try {
      list = await fetchGoldCatalogueProducts();
    } catch {
      list = [];
    }
  }
  return prepareBlinkDealTelegramLiveMessage(codes, list);
}

/**
 * When `app_settings.blinkdeal_status` flips, post Telegram:
 * - activated/changed → live + top 5 cheapest (₹/g)
 * - ended → "Blinkdeal ended in xx mins"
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
