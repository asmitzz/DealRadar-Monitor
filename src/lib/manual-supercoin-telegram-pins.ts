import {
  answerTelegramCallbackQuery,
  editTelegramMessageText,
  escapeHtml,
  getTelegramBotUsername,
  sendTelegramMessage,
  type TelegramInlineKeyboardButton,
} from './telegram';
import {
  MANUAL_SUPERCOIN_PINS_CALLBACK_PREFIX,
  cleanManualSupercoinTitle,
  manualSupercoinPinsCallbackData,
  type StockPin,
} from './manual-supercoin-notify';
import {
  scheduleManualSupercoinPinRefresh,
  type ManualSupercoinPinRefreshResult,
} from './manual-supercoin-pin-refresh';
import { getManualSupercoinWatch } from './manual-supercoin-watches';

const PINS_PER_PAGE = 12;

/** Telegram retries unanswered callbacks; ignore the same query id for a short window. */
const recentCallbackIds = new Map<string, number>();
const CALLBACK_DEDUP_MS = 120_000;

function rememberCallbackQueryId(id: string) {
  const now = Date.now();
  for (const [key, at] of recentCallbackIds) {
    if (now - at > CALLBACK_DEDUP_MS) recentCallbackIds.delete(key);
  }
  if (recentCallbackIds.has(id)) return false;
  recentCallbackIds.set(id, now);
  return true;
}

function shortDelivery(value: string | null) {
  if (!value) return '—';
  const cleaned = value
    .replace(/^Delivery\s+by\s+/i, '')
    .replace(/^Delivery\s+in\s+/i, '')
    .replace(/\s+if ordered before.*$/i, '')
    .trim();
  return cleaned || '—';
}

function plain(value: string | null | undefined, fallback = '—') {
  return (value ?? '').replace(/\s+/g, ' ').trim() || fallback;
}

/**
 * Plain one-line rows — never <pre>/<code> (those get green bar + Copy on mobile).
 * Format: Pincode · Location · Seller · Delivery
 */
function formatPinsTable(pins: StockPin[]) {
  const header = `<b>Pincode · Location · Seller · Delivery</b>`;
  const rows = pins.map(pin => {
    const pincode = escapeHtml(plain(pin.pincode));
    const location = escapeHtml(plain(pin.place, 'Unknown'));
    const seller = escapeHtml(plain(pin.seller));
    const delivery = escapeHtml(shortDelivery(pin.delivery));
    return `${pincode} · ${location} · ${seller} · ${delivery}`;
  });
  return [header, '', ...rows].join('\n');
}

export type TelegramUpdate = {
  update_id?: number;
  callback_query?: {
    id: string;
    from?: { id: number; username?: string; first_name?: string };
    message?: {
      message_id: number;
      chat?: { id: number; type?: string };
      text?: string;
    };
    data?: string;
  };
};

function parsePins(value: unknown): StockPin[] {
  if (!Array.isArray(value)) return [];
  return value
    .map(row => {
      if (!row || typeof row !== 'object') return null;
      const pin = row as Record<string, unknown>;
      const pincode = typeof pin.pincode === 'string' ? pin.pincode : null;
      if (!pincode) return null;
      return {
        pincode,
        place: typeof pin.place === 'string' ? pin.place : '',
        seller: typeof pin.seller === 'string' ? pin.seller : null,
        price: typeof pin.price === 'number' ? pin.price : null,
        delivery: typeof pin.delivery === 'string' ? pin.delivery : null,
      } satisfies StockPin;
    })
    .filter((row): row is StockPin => Boolean(row));
}

export function parseManualSupercoinPinsCallback(data: string | undefined) {
  if (!data?.startsWith(`${MANUAL_SUPERCOIN_PINS_CALLBACK_PREFIX}:`)) return null;
  const [, productId, pageRaw] = data.split(':');
  if (!productId || !/^[A-Z0-9]{16}$/i.test(productId)) return null;
  const page = Math.max(0, Number(pageRaw || '0') || 0);
  return { productId, page };
}

export function formatManualSupercoinPinsTelegramPage(input: {
  label: string;
  title: string | null;
  seller: string | null;
  pins: StockPin[];
  page: number;
}) {
  const totalPages = Math.max(1, Math.ceil(input.pins.length / PINS_PER_PAGE));
  const page = Math.min(Math.max(0, input.page), totalPages - 1);
  const start = page * PINS_PER_PAGE;
  const slice = input.pins.slice(start, start + PINS_PER_PAGE);
  const name = escapeHtml(cleanManualSupercoinTitle(input.title, input.label));

  const countLine = totalPages > 1
    ? `Page ${page + 1}/${totalPages} · ${input.pins.length} locations`
    : `${input.pins.length} location${input.pins.length === 1 ? '' : 's'}`;

  return {
    page,
    totalPages,
    text: [
      `<b>Locations</b>`,
      `<b>${name}</b>`,
      countLine,
      ``,
      slice.length ? formatPinsTable(slice) : 'No locations saved.',
    ].filter(line => line !== null).join('\n'),
  };
}

export function manualSupercoinPinsPagerKeyboard(productId: string, page: number, totalPages: number): TelegramInlineKeyboardButton[][] {
  if (totalPages <= 1) return [];
  const row: TelegramInlineKeyboardButton[] = [];
  if (page > 0) {
    row.push({ text: '⬅️ Prev', callback_data: manualSupercoinPinsCallbackData(productId, page - 1) });
  }
  row.push({ text: `${page + 1}/${totalPages}`, callback_data: manualSupercoinPinsCallbackData(productId, page) });
  if (page < totalPages - 1) {
    row.push({ text: 'Next ➡️', callback_data: manualSupercoinPinsCallbackData(productId, page + 1) });
  }
  return [row];
}

function pinsSignature(pins: StockPin[]) {
  return pins
    .map(pin => `${pin.pincode}|${plain(pin.place)}|${plain(pin.seller)}|${plain(pin.delivery)}`)
    .join('\n');
}

type PinRefreshPushTarget = {
  productId: string;
  label: string;
  title: string | null;
  page: number;
  priorPins: StockPin[];
  userId?: number;
  chatId?: number;
  messageId?: number;
  isPrivatePinsMessage: boolean;
};

async function pushRefreshedPinsToUser(
  target: PinRefreshPushTarget,
  result: ManualSupercoinPinRefreshResult,
) {
  if (!result.ok || result.skipped) return;
  const nextPins = result.pins;
  const priorSignature = pinsSignature(target.priorPins);
  const nextSignature = pinsSignature(nextPins);
  if (priorSignature === nextSignature) return;

  if (!nextPins.length) {
    const text = 'Out of stock — no delivery locations right now.';
    if (target.isPrivatePinsMessage && target.chatId != null && target.messageId != null) {
      try {
        await editTelegramMessageText({
          chatId: target.chatId,
          messageId: target.messageId,
          text: [
            `<b>Locations</b>`,
            `<b>${escapeHtml(cleanManualSupercoinTitle(target.title, target.label))}</b>`,
            text,
          ].join('\n'),
        });
      } catch {
        // Message may be unchanged / deleted — ignore.
      }
      return;
    }
    if (target.userId != null && target.priorPins.length > 0) {
      await sendTelegramMessage({
        chatId: target.userId,
        text: [
          `<b>Locations</b>`,
          `<b>${escapeHtml(cleanManualSupercoinTitle(target.title, target.label))}</b>`,
          text,
        ].join('\n'),
      }).catch(() => undefined);
    }
    return;
  }

  const pagePayload = formatManualSupercoinPinsTelegramPage({
    label: target.label,
    title: target.title,
    seller: result.seller,
    pins: nextPins,
    page: target.page,
  });
  const keyboard = manualSupercoinPinsPagerKeyboard(
    target.productId,
    pagePayload.page,
    pagePayload.totalPages,
  );

  if (target.isPrivatePinsMessage && target.chatId != null && target.messageId != null) {
    try {
      await editTelegramMessageText({
        chatId: target.chatId,
        messageId: target.messageId,
        text: pagePayload.text,
        inlineKeyboard: keyboard,
      });
      return;
    } catch {
      // Fall through to DM if edit fails.
    }
  }

  if (target.userId == null) return;
  await sendTelegramMessage({
    chatId: target.userId,
    text: pagePayload.text,
    inlineKeyboard: keyboard,
  }).catch(() => undefined);
}

function scheduleViewLocationsPinRefresh(target: PinRefreshPushTarget) {
  scheduleManualSupercoinPinRefresh(target.productId, async result => {
    console.log(JSON.stringify({
      event: 'manual_supercoin_pin_refresh',
      productId: target.productId,
      ok: result.ok,
      skipped: result.ok ? Boolean(result.skipped) : false,
      reason: result.ok && result.skipped ? result.reason : undefined,
      inStock: result.ok && !result.skipped ? result.inStock : undefined,
      pins: result.ok && !result.skipped ? result.pins.length : undefined,
      error: result.ok ? undefined : result.error,
    }));
    await pushRefreshedPinsToUser(target, result);
  });
}

export async function handleManualSupercoinPinsCallback(update: TelegramUpdate) {
  const query = update.callback_query;
  if (!query?.id || !query.data) return { handled: false as const };

  // Drop Telegram retries of the same button press (common when DM send is slow).
  if (!rememberCallbackQueryId(String(query.id))) {
    try {
      await answerTelegramCallbackQuery({ callbackQueryId: query.id });
    } catch {
      // Already answered / expired — fine.
    }
    return { handled: true as const, ok: true as const, mode: 'deduped' as const };
  }

  const parsed = parseManualSupercoinPinsCallback(query.data);
  if (!parsed) return { handled: false as const };

  const watch = await getManualSupercoinWatch(parsed.productId);
  if (!watch) {
    await answerTelegramCallbackQuery({
      callbackQueryId: query.id,
      text: 'Watch not found.',
      showAlert: true,
    });
    return { handled: true as const, ok: false as const, reason: 'missing_watch' };
  }

  if (!watch.eligible) {
    await answerTelegramCallbackQuery({
      callbackQueryId: query.id,
      text: 'SuperCoins offer is no longer eligible on this product.',
      showAlert: true,
    });
    return { handled: true as const, ok: false as const, reason: 'not_eligible' };
  }

  const pins = parsePins(watch.stockPins);
  const userId = query.from?.id;
  const existingChatId = query.message?.chat?.id;
  const existingMessageId = query.message?.message_id;
  const isPrivatePinsMessage = query.message?.chat?.type === 'private'
    && Boolean(query.message?.text?.includes('Locations'));
  const refreshTarget: PinRefreshPushTarget = {
    productId: parsed.productId,
    label: watch.label,
    title: watch.title,
    page: parsed.page,
    priorPins: pins,
    userId,
    chatId: existingChatId,
    messageId: existingMessageId,
    isPrivatePinsMessage,
  };

  if (!pins.length) {
    const scanCompleted = Boolean(watch.stockCheckedAt);
    const outOfStock = watch.inStock === false;
    const text = scanCompleted && outOfStock
      ? 'Out of stock — no delivery locations right now.'
      : 'No locations saved yet. Wait for the next scan.';
    await answerTelegramCallbackQuery({
      callbackQueryId: query.id,
      text,
      showAlert: true,
    });
    // Full scan loop is slow; re-run the normal pin stock pass immediately.
    scheduleViewLocationsPinRefresh(refreshTarget);
    return {
      handled: true as const,
      ok: false as const,
      reason: scanCompleted && outOfStock ? 'out_of_stock' : 'no_pins',
      refreshQueued: true as const,
    };
  }

  const pagePayload = formatManualSupercoinPinsTelegramPage({
    label: watch.label,
    title: watch.title,
    seller: watch.seller,
    pins,
    page: parsed.page,
  });
  const keyboard = manualSupercoinPinsPagerKeyboard(parsed.productId, pagePayload.page, pagePayload.totalPages);

  let answered = false;
  const answerOnce = async (input: { text?: string; showAlert?: boolean; url?: string } = {}) => {
    if (answered) return;
    try {
      await answerTelegramCallbackQuery({
        callbackQueryId: query.id,
        text: input.text,
        showAlert: input.showAlert,
        url: input.url,
      });
      answered = true;
    } catch (error) {
      // Invalid callback urls (or timeouts) must not leave the Telegram button spinning.
      if (input.url) {
        await answerTelegramCallbackQuery({
          callbackQueryId: query.id,
          text: input.text,
          showAlert: input.showAlert,
        });
        answered = true;
        return;
      }
      throw error;
    }
  };

  try {
    if (isPrivatePinsMessage && existingChatId != null && existingMessageId != null) {
      await editTelegramMessageText({
        chatId: existingChatId,
        messageId: existingMessageId,
        text: pagePayload.text,
        inlineKeyboard: keyboard,
      });
      await answerOnce();
      scheduleViewLocationsPinRefresh({
        ...refreshTarget,
        chatId: existingChatId,
        messageId: existingMessageId,
        isPrivatePinsMessage: true,
      });
      return { handled: true as const, ok: true as const, mode: 'edit' as const, refreshQueued: true as const };
    }

    if (userId == null) {
      await answerOnce({
        text: 'Could not identify Telegram user.',
        showAlert: true,
      });
      return { handled: true as const, ok: false as const, reason: 'no_user' };
    }

    // Answer first so Telegram does not retry the click while the DM is sending
    // (retries were producing duplicate location DMs). New users still hit needsStart.
    await answerOnce({
      text: 'Locations sent to your DM.',
    });
    const sent = await sendTelegramMessage({
      chatId: userId,
      text: pagePayload.text,
      inlineKeyboard: keyboard,
    });
    const sentMessageId = typeof (sent.result as { message_id?: unknown } | undefined)?.message_id === 'number'
      ? (sent.result as { message_id: number }).message_id
      : undefined;
    scheduleViewLocationsPinRefresh({
      ...refreshTarget,
      userId,
      chatId: userId,
      messageId: sentMessageId,
      isPrivatePinsMessage: true,
    });
    return { handled: true as const, ok: true as const, mode: 'dm' as const, refreshQueued: true as const };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const needsStart = /can't initiate conversation|bot was blocked|forbidden|chat not found/i.test(message);
    if (needsStart) {
      const username = await getTelegramBotUsername().catch(() => null);
      const botUrl = username ? `https://t.me/${username}?start=view_locations` : undefined;
      if (botUrl) {
        // Callback url redirects into the bot chat (tap Start there), no manual search.
        await answerOnce({
          url: botUrl,
          text: `Opening @${username} — tap Start, then press View locations again.`,
        });
      } else {
        await answerOnce({
          text: 'Open this bot, tap Start, then press View locations again.',
          showAlert: true,
        });
      }
      return { handled: true as const, ok: false as const, reason: 'needs_start' };
    }
    await answerOnce({
      text: 'Could not open locations. Try again.',
      showAlert: true,
    });
    throw error;
  }
}
