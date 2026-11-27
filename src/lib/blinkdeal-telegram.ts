import type { BlinkDealProduct } from './blinkdeal';
import {
  buildBlinkDealEndedTelegramMessage,
  prepareBlinkDealTelegramLiveChunks,
  type BlinkDealTelegramLiveChunk,
} from './blinkdeal-notification';
import {
  deriveBlinkDealStatusEvents,
  type BlinkDealStatusEvent,
} from './blinkdeal-status-events';
import type { BlinkDealAppStatus } from './blinkdeal-status';
import {
  clearBlinkDealTelegramLiveState,
  getBlinkDealTelegramLiveState,
  setBlinkDealTelegramLiveState,
  type BlinkDealTelegramLiveState,
} from './blinkdeal-telegram-live-state';
import {
  editTelegramMessageText,
  getTelegramConfig,
  sendTelegramMessage,
  telegramResultMessageId,
  tryDeleteTelegramMessage,
  type TelegramInlineKeyboardButton,
} from './telegram';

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
  edited: number;
  skipped: string[];
  errors: string[];
  chatId: string | null;
  liveState: BlinkDealTelegramLiveState | null;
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

export function blinkDealTelegramChunksFingerprint(
  chunks: BlinkDealTelegramLiveChunk[],
): string {
  return chunks
    .map((chunk) => `${chunk.text}\n${JSON.stringify(chunk.buyButtons)}`)
    .join('\n---\n');
}

function inlineKeyboardForChunk(
  chunk: BlinkDealTelegramLiveChunk,
): TelegramInlineKeyboardButton[][] | undefined {
  if (!chunk.buyButtons.length) return undefined;
  return chunk.buyButtons.map((button) => [{ text: button.label, url: button.url }]);
}

function isTelegramNotModified(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /message is not modified/i.test(message);
}

async function liveChunks(
  codes: string[],
  previous: BlinkDealAppStatus,
  next: BlinkDealAppStatus,
  products?: BlinkDealProduct[],
) {
  const list = resolveBlinkDealTelegramProducts({ next, previous, products });
  const resolvedCodes = codes.length
    ? codes
    : (next.coupon_codes.length ? next.coupon_codes : previous.coupon_codes);
  return prepareBlinkDealTelegramLiveChunks(resolvedCodes, list);
}

async function postLiveChunks(input: {
  chunks: BlinkDealTelegramLiveChunk[];
  chatId: string;
  signature: string | null;
  botToken: string;
}): Promise<BlinkDealTelegramLiveState> {
  const messageIds: number[] = [];
  for (const chunk of input.chunks) {
    const body = await sendTelegramMessage({
      text: chunk.text,
      chatId: input.chatId,
      parseMode: 'HTML',
      disableWebPagePreview: true,
      config: { botToken: input.botToken, chatId: input.chatId },
      inlineKeyboard: inlineKeyboardForChunk(chunk),
    });
    const messageId = telegramResultMessageId(body);
    if (messageId != null) messageIds.push(messageId);
  }
  return {
    signature: input.signature,
    chatId: input.chatId,
    messageIds,
    contentFingerprint: blinkDealTelegramChunksFingerprint(input.chunks),
    updatedAt: new Date().toISOString(),
  };
}

/**
 * Edit existing Live message(s) in place. Sends extra chunks only when the
 * refreshed Top 10 no longer fits the previous message count; deletes surplus.
 */
export async function refreshBlinkDealTelegramLive(input: {
  previous: BlinkDealAppStatus;
  next: BlinkDealAppStatus;
  products?: BlinkDealProduct[];
  liveState?: BlinkDealTelegramLiveState | null;
}): Promise<BlinkDealTelegramDispatchResult> {
  const chatId = getBlinkDealTelegramChatId();
  const result: BlinkDealTelegramDispatchResult = {
    events: [],
    sent: 0,
    edited: 0,
    skipped: [],
    errors: [],
    chatId,
    liveState: null,
  };
  if (input.next.status !== 'active') {
    result.skipped.push('not_live');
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

  const existing = input.liveState ?? await getBlinkDealTelegramLiveState();
  if (!existing.messageIds.length || existing.chatId !== chatId) {
    result.skipped.push('no_live_message_ids');
    return result;
  }

  try {
    const chunks = await liveChunks(
      input.next.coupon_codes,
      input.previous,
      input.next,
      input.products,
    );
    const fingerprint = blinkDealTelegramChunksFingerprint(chunks);
    if (fingerprint === existing.contentFingerprint) {
      result.skipped.push('content_unchanged');
      result.liveState = existing;
      return result;
    }

    const messageIds = [...existing.messageIds];
    const shared = Math.min(chunks.length, messageIds.length);

    for (let index = 0; index < shared; index += 1) {
      const chunk = chunks[index];
      try {
        await editTelegramMessageText({
          chatId,
          messageId: messageIds[index],
          text: chunk.text,
          parseMode: 'HTML',
          inlineKeyboard: inlineKeyboardForChunk(chunk) ?? [],
          botToken: config.botToken,
        });
        result.edited += 1;
      } catch (error) {
        if (isTelegramNotModified(error)) continue;
        throw error;
      }
    }

    for (let index = shared; index < chunks.length; index += 1) {
      const chunk = chunks[index];
      const body = await sendTelegramMessage({
        text: chunk.text,
        chatId,
        parseMode: 'HTML',
        disableWebPagePreview: true,
        config: { botToken: config.botToken, chatId },
        inlineKeyboard: inlineKeyboardForChunk(chunk),
      });
      const messageId = telegramResultMessageId(body);
      if (messageId != null) messageIds.push(messageId);
      result.sent += 1;
    }

    for (let index = chunks.length; index < existing.messageIds.length; index += 1) {
      await tryDeleteTelegramMessage({
        chatId,
        messageId: existing.messageIds[index],
        botToken: config.botToken,
      });
    }
    messageIds.length = chunks.length;

    const liveState: BlinkDealTelegramLiveState = {
      signature: input.next.signature,
      chatId,
      messageIds,
      contentFingerprint: fingerprint,
      updatedAt: new Date().toISOString(),
    };
    await setBlinkDealTelegramLiveState(liveState);
    result.liveState = liveState;
  } catch (error) {
    result.errors.push(error instanceof Error ? error.message : String(error));
  }
  return result;
}

/**
 * When `app_settings.blinkdeal_status` flips, post Telegram to the BlinkDeal channel:
 * - activated/changed → Live + top 10 (affiliate links); stores message ids for edits
 * - ended → End template; clears live message state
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
    edited: 0,
    skipped: [],
    errors: [],
    chatId,
    liveState: null,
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
      if (event.type === 'ended') {
        await sendTelegramMessage({
          text: buildBlinkDealEndedTelegramMessage(event.liveDurationMs),
          chatId,
          parseMode: 'HTML',
          disableWebPagePreview: true,
          config: { botToken: config.botToken, chatId },
        });
        result.sent += 1;
        await clearBlinkDealTelegramLiveState();
        result.liveState = null;
        continue;
      }

      const chunks = await liveChunks(
        event.next.coupon_codes,
        event.previous,
        event.next,
        input.products,
      );
      const liveState = await postLiveChunks({
        chunks,
        chatId,
        signature: event.next.signature,
        botToken: config.botToken,
      });
      await setBlinkDealTelegramLiveState(liveState);
      result.liveState = liveState;
      result.sent += chunks.length;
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
