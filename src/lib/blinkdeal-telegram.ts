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

/**
 * Dedicated BlinkDeal channel only — never uses stock-alert TELEGRAM_CHAT_ID.
 * Set BLINKDEAL_TELEGRAM_CHAT_ID=-100…
 */
export function getBlinkDealTelegramChatId(): string | null {
  const dedicated = String(process.env.BLINKDEAL_TELEGRAM_CHAT_ID || '').trim();
  return dedicated || null;
}

/** BlinkDeal Live/End always go to Telegram when bot + BlinkDeal chat are configured. */
export function blinkdealTelegramAlertsEnabled(): boolean {
  const raw = String(
    process.env.FF_BLINKDEAL_TELEGRAM || process.env.BLINKDEAL_TELEGRAM_ALERTS || 'true',
  )
    .trim()
    .toLowerCase();
  if (raw === '0' || raw === 'false' || raw === 'no' || raw === 'off') return false;
  return Boolean(getTelegramConfig()?.botToken && getBlinkDealTelegramChatId());
}

export type BlinkDealTelegramDispatchResult = {
  events: BlinkDealStatusEvent[];
  sent: number;
  skipped: string[];
  errors: string[];
  chatId: string | null;
};

/** Catalogue for Top 10 — Neon snapshot from Android/cart (never fetch Myntra from notify/VM). */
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
 * When `app_settings.blinkdeal_status` flips, post Telegram to the BlinkDeal channel:
 * - activated/changed → Live + top 10 (affiliate links)
 * - ended → End template
 *
 * Replaces ntfy for BlinkDeal events. Does not fetch Myntra.
 */
export async function dispatchBlinkDealStatusTelegram(input: {
  previous: BlinkDealAppStatus;
  next: BlinkDealAppStatus;
  /** Optional catalogue products (full worker already has them). */
  products?: BlinkDealProduct[];
}): Promise<BlinkDealTelegramDispatchResult> {
  const chatId = getBlinkDealTelegramChatId();
  const events = deriveBlinkDealStatusEvents(input.previous, input.next);
  const result: BlinkDealTelegramDispatchResult = {
    events,
    sent: 0,
    skipped: [],
    errors: [],
    chatId,
  };
  if (!events.length) {
    result.skipped.push('status_unchanged');
    return result;
  }

  const config = getTelegramConfig();
  if (!config?.botToken) {
    result.skipped.push('telegram_not_configured');
    return result;
  }
  if (!chatId) {
    result.skipped.push('blinkdeal_chat_not_configured');
    return result;
  }
  if (!blinkdealTelegramAlertsEnabled()) {
    result.skipped.push('telegram_ff_off');
    return result;
  }

  for (const event of events) {
    try {
      const text = event.type === 'ended'
        ? buildBlinkDealEndedTelegramMessage(event.liveDurationMs)
        : await liveText(event, input.products);
      await sendTelegramMessage({
        text,
        chatId,
        parseMode: 'HTML',
        disableWebPagePreview: true,
        config,
      });
      result.sent += 1;
    } catch (error) {
      result.errors.push(error instanceof Error ? error.message : String(error));
    }
  }
  return result;
}

/** Ops/test helper — post plain HTML to the BlinkDeal channel. */
export async function sendBlinkDealTelegramRaw(text: string): Promise<void> {
  const config = getTelegramConfig();
  const chatId = getBlinkDealTelegramChatId();
  if (!config?.botToken || !chatId) {
    throw new Error('BlinkDeal Telegram bot/chat not configured');
  }
  await sendTelegramMessage({
    text,
    chatId,
    parseMode: 'HTML',
    disableWebPagePreview: true,
    config,
  });
}
