import {
  answerTelegramCallbackQuery,
  editTelegramMessageText,
  telegramResultMessageId,
  escapeHtml,
  getTelegramBotUsername,
  sendTelegramDocument,
  sendTelegramMessage,
  type TelegramInlineKeyboardButton,
} from './telegram';
import {
  MANUAL_SUPERCOIN_PINS_CALLBACK_PREFIX,
  MANUAL_SUPERCOIN_PINS_HTML_CALLBACK_TOKEN,
  cleanManualSupercoinTitle,
  manualSupercoinPinsCallbackData,
  manualSupercoinPinsHtmlCallbackData,
  type StockPin,
} from './manual-supercoin-notify';
import {
  buildManualSupercoinPinsFilterHtml,
  manualSupercoinPinsHtmlFilename,
} from './manual-supercoin-pins-html';
import {
  isManualSupercoinPinRefreshInFlight,
  scheduleManualSupercoinPinRefresh,
  type ManualSupercoinPinRefreshResult,
} from './manual-supercoin-pin-refresh';
import {
  getManualSupercoinWatch,
  manualSupercoinLocationsUrl,
} from './manual-supercoin-watches';

/** Public https host only — localhost/LAN URLs are useless for channel users. */
export function isPublicAppBaseUrl(baseUrl = process.env.APP_PUBLIC_BASE_URL) {
  if (!baseUrl?.trim()) return false;
  try {
    const url = new URL(baseUrl);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return false;
    const host = url.hostname.toLowerCase();
    if (host === 'localhost' || host === '127.0.0.1' || host === '::1') return false;
    if (host.endsWith('.local')) return false;
    if (/^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[0-1])\.)/.test(host)) return false;
    return true;
  } catch {
    return false;
  }
}

const PINS_PER_PAGE = 25;

/** Banner + DM copy when a full pin pass found nothing deliverable. */
export const MANUAL_SUPERCOIN_NO_DELIVERY_LOCATIONS_MSG =
  'No delivery locations found. The product may be out of stock, or it delivers somewhere we don’t have an exact pin for.';

/**
 * Explicit empty `stock_pins` [] from a View locations full pass (partial cleared).
 * null/missing pins ≠ cached empty — those still Fetching.
 */
export function manualSupercoinCachedNoLocations(watch: {
  stockPins?: unknown;
  stockPinsPartial?: boolean | null;
}) {
  return Array.isArray(watch.stockPins)
    && watch.stockPins.length === 0
    && !watch.stockPinsPartial;
}

/** Telegram retries unanswered callbacks; ignore the same query id for a short window. */
const recentCallbackIds = new Map<string, number>();
const CALLBACK_DEDUP_MS = 120_000;

/**
 * Latest locations page the user navigated to on a DM message.
 * Pin refresh is async — without this, a stale refresh rewrites page 0 over page 2+.
 */
const latestPinsPageByMessage = new Map<string, { page: number; at: number }>();
const PINS_PAGE_TRACK_MS = 30 * 60_000;

/** In-flight first Fetching DM — later clicks join this message instead of sending another. */
const pendingFetchDmByProductUser = new Map<string, { chatId: number; messageId: number; at: number }>();
const PENDING_FETCH_DM_MS = 3 * 60_000;

function pendingFetchDmKey(productId: string, userId: number) {
  return `${productId}:${userId}`;
}

function rememberPendingFetchDm(productId: string, userId: number, chatId: number, messageId: number) {
  pendingFetchDmByProductUser.set(pendingFetchDmKey(productId, userId), {
    chatId,
    messageId,
    at: Date.now(),
  });
}

function peekPendingFetchDm(productId: string, userId: number) {
  const key = pendingFetchDmKey(productId, userId);
  const row = pendingFetchDmByProductUser.get(key);
  if (!row) return null;
  if (Date.now() - row.at > PENDING_FETCH_DM_MS) {
    pendingFetchDmByProductUser.delete(key);
    return null;
  }
  return row;
}

function clearPendingFetchDm(productId: string, userId: number) {
  pendingFetchDmByProductUser.delete(pendingFetchDmKey(productId, userId));
}

function pinsMessageKey(chatId: string | number, messageId: number) {
  return `${chatId}:${messageId}`;
}

function rememberPinsMessagePage(chatId: string | number, messageId: number, page: number) {
  const now = Date.now();
  for (const [key, row] of latestPinsPageByMessage) {
    if (now - row.at > PINS_PAGE_TRACK_MS) latestPinsPageByMessage.delete(key);
  }
  latestPinsPageByMessage.set(pinsMessageKey(chatId, messageId), { page, at: now });
}

function latestPinsMessagePage(chatId: string | number | undefined, messageId: number | undefined, fallback: number) {
  if (chatId == null || messageId == null) return fallback;
  return latestPinsPageByMessage.get(pinsMessageKey(chatId, messageId))?.page ?? fallback;
}

function rememberCallbackQueryId(id: string) {
  const now = Date.now();
  for (const [key, at] of recentCallbackIds) {
    if (now - at > CALLBACK_DEDUP_MS) recentCallbackIds.delete(key);
  }
  if (recentCallbackIds.has(id)) return false;
  recentCallbackIds.set(id, now);
  return true;
}

function isTelegramMessageNotModified(error: unknown) {
  const message = error instanceof Error ? error.message : String(error);
  return /message is not modified/i.test(message);
}

function plain(value: string | null | undefined, fallback = '—') {
  return (value ?? '').replace(/\s+/g, ' ').trim() || fallback;
}

/**
 * Plain one-line rows — never <pre>/<code> (those get green bar + Copy on mobile).
 * Telegram keeps it short (no Delivery); browser HTML filter page still shows delivery.
 */
function formatPinsTable(pins: StockPin[]) {
  // Telegram collapses normal spaces — figure spaces keep a 6-char gap.
  const gap = '\u2007'.repeat(6);
  const header = `<b>Pincode${gap}Location</b>`;
  const rows = pins.map(pin => {
    const pincode = escapeHtml(plain(pin.pincode));
    const location = escapeHtml(plain(pin.place, 'Unknown'));
    return `${pincode}${gap}${location}`;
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
  if (pageRaw === MANUAL_SUPERCOIN_PINS_HTML_CALLBACK_TOKEN) {
    return { productId, mode: 'html' as const, page: 0 };
  }
  const page = Math.max(0, Number(pageRaw || '0') || 0);
  return { productId, mode: 'page' as const, page };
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

export function manualSupercoinPinsPagerKeyboard(
  productId: string,
  page: number,
  totalPages: number,
  pinCount = 0,
): TelegramInlineKeyboardButton[][] {
  const rows: TelegramInlineKeyboardButton[][] = [];
  if (totalPages > 1) {
    const row: TelegramInlineKeyboardButton[] = [];
    if (page > 0) {
      row.push({ text: '⬅️ Prev', callback_data: manualSupercoinPinsCallbackData(productId, page - 1) });
    }
    row.push({ text: `${page + 1}/${totalPages}`, callback_data: manualSupercoinPinsCallbackData(productId, page) });
    if (page < totalPages - 1) {
      row.push({ text: 'Next ➡️', callback_data: manualSupercoinPinsCallbackData(productId, page + 1) });
    }
    rows.push(row);
  }
  // Search only when the list is bigger than one page.
  if (pinCount > PINS_PER_PAGE) {
    // Public base URL → one-tap browser open. Otherwise send a self-contained HTML file
    // (localhost links only work on the machine running Next — useless for channel users).
    if (isPublicAppBaseUrl()) {
      rows.push([{
        text: '🔍 Filter in browser',
        url: manualSupercoinLocationsUrl(productId),
      }]);
    } else {
      rows.push([{
        text: '🔍 Filter in browser',
        callback_data: manualSupercoinPinsHtmlCallbackData(productId),
      }]);
    }
  }
  return rows;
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

async function editPlaceholderPinsMessage(
  target: PinRefreshPushTarget,
  statusLine: string,
) {
  if (target.chatId == null || target.messageId == null) {
    console.error(JSON.stringify({
      event: 'manual_supercoin_pins_refresh_edit_skipped',
      productId: target.productId,
      reason: 'missing_chat_or_message',
      chatId: target.chatId ?? null,
      messageId: target.messageId ?? null,
    }));
    return;
  }
  try {
    await editTelegramMessageText({
      chatId: target.chatId,
      messageId: target.messageId,
      text: [
        `<b>Locations</b>`,
        `<b>${escapeHtml(cleanManualSupercoinTitle(target.title, target.label))}</b>`,
        statusLine,
      ].join('\n'),
    });
    console.log(JSON.stringify({
      event: 'manual_supercoin_pins_refresh_edited',
      productId: target.productId,
      chatId: target.chatId,
      messageId: target.messageId,
      statusLine,
    }));
  } catch (error) {
    console.error(JSON.stringify({
      event: 'manual_supercoin_pins_refresh_edit_failed',
      productId: target.productId,
      chatId: target.chatId,
      messageId: target.messageId,
      error: error instanceof Error ? error.message : String(error),
    }));
  }
}

async function pushRefreshedPinsToUser(
  target: PinRefreshPushTarget,
  result: ManualSupercoinPinRefreshResult,
) {
  if (!result.ok || result.skipped) return;
  const nextPins = result.pins;
  const priorSignature = pinsSignature(target.priorPins);
  const nextSignature = pinsSignature(nextPins);
  // Empty→empty used to bail here, so the "Fetching all delivery locations…" DM
  // never got replaced after a 0-pin refresh.
  const placeholderNeedsUpdate = target.priorPins.length === 0
    && nextPins.length === 0
    && target.chatId != null
    && target.messageId != null;
  if (priorSignature === nextSignature && !placeholderNeedsUpdate) return;

  if (!nextPins.length) {
    // A weak pass must not turn a locations DM into "out of stock", and must not
    // send a second bubble that contradicts the list already on screen.
    if (!result.confidentOutOfStock) {
      if (target.priorPins.length > 0) return;
      if (target.chatId == null || target.messageId == null) return;
      await editPlaceholderPinsMessage(target, 'Could not refresh locations right now. Try again in a moment.');
      return;
    }
    if (target.chatId == null || target.messageId == null) return;
    await editPlaceholderPinsMessage(target, MANUAL_SUPERCOIN_NO_DELIVERY_LOCATIONS_MSG);
    return;
  }

  // Prefer the page the user is currently viewing — not the page from when refresh started.
  const page = latestPinsMessagePage(target.chatId, target.messageId, target.page);
  const pagePayload = formatManualSupercoinPinsTelegramPage({
    label: target.label,
    title: target.title,
    seller: result.seller,
    pins: nextPins,
    page,
  });
  const keyboard = manualSupercoinPinsPagerKeyboard(
    target.productId,
    pagePayload.page,
    pagePayload.totalPages,
    nextPins.length,
  );

  // Never send a second locations DM from refresh — that feels like a random new notification.
  if (target.chatId == null || target.messageId == null) return;
  try {
    await editTelegramMessageText({
      chatId: target.chatId,
      messageId: target.messageId,
      text: pagePayload.text,
      inlineKeyboard: keyboard,
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    // Channel alerts are photos. editMessageText cannot change them; send the list once.
    if (/there is no text in the message to edit/i.test(message) && target.userId != null) {
      await sendTelegramMessage({
        chatId: target.userId,
        text: pagePayload.text,
        inlineKeyboard: keyboard,
      }).catch(() => undefined);
      return;
    }
    if (!isTelegramMessageNotModified(error)) {
      console.error(JSON.stringify({
        event: 'manual_supercoin_pins_refresh_edit_failed',
        productId: target.productId,
        error: message,
      }));
    }
  }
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
      confidentOutOfStock: result.ok && !result.skipped ? result.confidentOutOfStock : undefined,
      error: result.ok ? undefined : result.error,
    }));
    try {
      await pushRefreshedPinsToUser(target, result);
    } finally {
      if (target.userId != null) clearPendingFetchDm(target.productId, target.userId);
    }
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

  let pins = parsePins(watch.stockPins);
  let seller = watch.seller;
  const userId = query.from?.id;
  const existingChatId = query.message?.chat?.id;
  const existingMessageId = query.message?.message_id;
  // Prev/Next always edit the private DM. Don't require "Locations" in text — Telegram
  // truncates / omits message text on some callbacks, which used to spawn a new DM.
  const isPrivateChat = query.message?.chat?.type === 'private';
  const canEditPrivatePinsMessage = isPrivateChat
    && existingChatId != null
    && existingMessageId != null
    && (parsed.mode === 'page' || Boolean(query.message?.text?.includes('Locations')));
  // View locations button also uses mode=page (page 0). Only skip stock re-run on
  // Prev/Next edits of an existing Locations DM — not on the first channel click.
  const isPagerNavigation = canEditPrivatePinsMessage && parsed.mode === 'page';
  // Only cold-path when we have nothing to show. Partial samples with pins are still
  // served as cache + BG refresh (do not force Fetching and ignore the list).
  const needsFullPinPass = !isPagerNavigation && pins.length === 0;
  const refreshTarget: PinRefreshPushTarget = {
    productId: parsed.productId,
    label: watch.label,
    title: watch.title,
    page: parsed.page,
    priorPins: pins,
    userId,
    chatId: existingChatId,
    messageId: existingMessageId,
    isPrivatePinsMessage: canEditPrivatePinsMessage,
  };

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

  const answerNeedsStart = async () => {
    const username = await getTelegramBotUsername().catch(() => null);
    const botUrl = username ? `https://t.me/${username}?start=view_locations` : undefined;
    if (botUrl) {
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
  };

  // No usable pin list yet: toast / banner, fetch in BG (or join in-flight), cache result.
  // Cached empty after a full pass: banner (not "Locations sent to DM").
  // In-flight: never send a second Fetching DM — join the existing refresh.
  if (needsFullPinPass) {
    const cachedNoLocations = pins.length === 0 && manualSupercoinCachedNoLocations(watch);
    if (cachedNoLocations && !isPagerNavigation) {
      await answerOnce({
        text: MANUAL_SUPERCOIN_NO_DELIVERY_LOCATIONS_MSG,
        showAlert: true,
      });
      // Quiet BG refresh — only DM if locations appear.
      scheduleManualSupercoinPinRefresh(parsed.productId, async result => {
        console.log(JSON.stringify({
          event: 'manual_supercoin_pin_refresh',
          productId: parsed.productId,
          ok: result.ok,
          skipped: result.ok ? Boolean(result.skipped) : false,
          reason: result.ok && result.skipped ? result.reason : undefined,
          inStock: result.ok && !result.skipped ? result.inStock : undefined,
          pins: result.ok && !result.skipped ? result.pins.length : undefined,
          confidentOutOfStock: result.ok && !result.skipped ? result.confidentOutOfStock : undefined,
          error: result.ok ? undefined : result.error,
          trigger: 'view_locations_cached_empty',
        }));
        if (!result.ok || result.skipped || !result.pins.length) return;
        if (userId == null) return;
        if (parsed.mode === 'html') {
          const chatId = query.message?.chat?.type === 'private' && existingChatId != null
            ? existingChatId
            : userId;
          const productTitle = cleanManualSupercoinTitle(watch.title, watch.label);
          await sendTelegramDocument({
            chatId,
            filename: manualSupercoinPinsHtmlFilename(),
            bytes: buildManualSupercoinPinsFilterHtml({
              productId: parsed.productId,
              label: watch.label,
              title: watch.title,
              seller: result.seller,
              pins: result.pins,
            }),
            contentType: 'text/html; charset=utf-8',
            caption: `Filter locations · ${productTitle}\nOpen in Chrome and type a pincode or city.`,
          }).catch(() => undefined);
          return;
        }
        const pagePayload = formatManualSupercoinPinsTelegramPage({
          label: watch.label,
          title: watch.title,
          seller: result.seller,
          pins: result.pins,
          page: 0,
        });
        const keyboard = manualSupercoinPinsPagerKeyboard(
          parsed.productId,
          pagePayload.page,
          pagePayload.totalPages,
          result.pins.length,
        );
        const sent = await sendTelegramMessage({
          chatId: userId,
          text: pagePayload.text,
          inlineKeyboard: keyboard,
        }).catch(() => undefined);
        const sentMessageId = sent ? telegramResultMessageId(sent) ?? undefined : undefined;
        if (sentMessageId != null) rememberPinsMessagePage(userId, sentMessageId, 0);
      });
      return {
        handled: true as const,
        ok: true as const,
        mode: 'oos_cached' as const,
        refreshQueued: true as const,
      };
    }

    // Same product already fetching — toast only, reuse the existing Fetching DM.
    if (userId != null && isManualSupercoinPinRefreshInFlight(parsed.productId)) {
      const pending = peekPendingFetchDm(parsed.productId, userId);
      await answerOnce({ text: 'Locations sent to your DM.' });
      scheduleViewLocationsPinRefresh({
        productId: parsed.productId,
        label: watch.label,
        title: watch.title,
        page: 0,
        priorPins: [],
        userId,
        chatId: pending?.chatId ?? userId,
        messageId: pending?.messageId,
        isPrivatePinsMessage: true,
      });
      return {
        handled: true as const,
        ok: true as const,
        mode: 'dm' as const,
        refreshQueued: true as const,
        joinedInFlight: true as const,
      };
    }

    if (parsed.mode === 'html') {
      const chatId = query.message?.chat?.type === 'private' && existingChatId != null
        ? existingChatId
        : userId;
      if (chatId == null) {
        await answerOnce({
          text: 'Could not identify Telegram user.',
          showAlert: true,
        });
        return { handled: true as const, ok: false as const, reason: 'no_user' };
      }
      await answerOnce({
        text: 'Filter page sent — open the HTML file in Chrome.',
      });
      scheduleManualSupercoinPinRefresh(parsed.productId, async result => {
        console.log(JSON.stringify({
          event: 'manual_supercoin_pin_refresh',
          productId: parsed.productId,
          ok: result.ok,
          skipped: result.ok ? Boolean(result.skipped) : false,
          reason: result.ok && result.skipped ? result.reason : undefined,
          inStock: result.ok && !result.skipped ? result.inStock : undefined,
          pins: result.ok && !result.skipped ? result.pins.length : undefined,
          error: result.ok ? undefined : result.error,
          trigger: 'view_locations_partial_html',
        }));
        if (!result.ok || result.skipped) {
          const failText = !result.ok
            ? (result.error.slice(0, 180) || 'Could not refresh locations.')
            : 'Could not refresh locations.';
          await sendTelegramMessage({
            chatId,
            text: `<b>Locations</b>\n${escapeHtml(failText)}`,
          }).catch(() => undefined);
          return;
        }
        if (!result.pins.length) {
          await sendTelegramMessage({
            chatId,
            text: [
              `<b>Locations</b>`,
              `<b>${escapeHtml(cleanManualSupercoinTitle(watch.title, watch.label))}</b>`,
              result.confidentOutOfStock
                ? MANUAL_SUPERCOIN_NO_DELIVERY_LOCATIONS_MSG
                : 'Could not refresh locations right now. Try again in a moment.',
            ].join('\n'),
          }).catch(() => undefined);
          return;
        }
        const productTitle = cleanManualSupercoinTitle(watch.title, watch.label);
        await sendTelegramDocument({
          chatId,
          filename: manualSupercoinPinsHtmlFilename(),
          bytes: buildManualSupercoinPinsFilterHtml({
            productId: parsed.productId,
            label: watch.label,
            title: watch.title,
            seller: result.seller,
            pins: result.pins,
          }),
          contentType: 'text/html; charset=utf-8',
          caption: `Filter locations · ${productTitle}\nOpen in Chrome and type a pincode or city.`,
        }).catch(() => undefined);
      });
      return {
        handled: true as const,
        ok: true as const,
        mode: 'html' as const,
        refreshQueued: true as const,
        fullRefresh: true as const,
      };
    }

    if (userId == null) {
      await answerOnce({
        text: 'Could not identify Telegram user.',
        showAlert: true,
      });
      return { handled: true as const, ok: false as const, reason: 'no_user' };
    }

    try {
      await answerOnce({ text: 'Locations sent to your DM.' });
      const placeholder = [
        `<b>Locations</b>`,
        `<b>${escapeHtml(cleanManualSupercoinTitle(watch.title, watch.label))}</b>`,
        `Fetching all delivery locations…`,
      ].join('\n');
      const sent = await sendTelegramMessage({
        chatId: userId,
        text: placeholder,
      });
      const sentMessageId = telegramResultMessageId(sent) ?? undefined;
      if (sentMessageId == null) {
        console.error(JSON.stringify({
          event: 'manual_supercoin_pins_placeholder_missing_id',
          productId: parsed.productId,
          userId,
        }));
      } else {
        rememberPinsMessagePage(userId, sentMessageId, 0);
        rememberPendingFetchDm(parsed.productId, userId, userId, sentMessageId);
      }
      scheduleViewLocationsPinRefresh({
        productId: parsed.productId,
        label: watch.label,
        title: watch.title,
        page: 0,
        priorPins: [],
        userId,
        chatId: userId,
        messageId: sentMessageId,
        isPrivatePinsMessage: true,
      });
      return {
        handled: true as const,
        ok: true as const,
        mode: 'dm' as const,
        refreshQueued: true as const,
        fullRefresh: true as const,
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (/can't initiate conversation|bot was blocked|forbidden|chat not found/i.test(message)) {
        await answerNeedsStart();
        return { handled: true as const, ok: false as const, reason: 'needs_start' };
      }
      throw error;
    }
  }

  if (!pins.length) {
    const scanCompleted = Boolean(watch.stockCheckedAt);
    const outOfStock = watch.inStock === false;
    const text = scanCompleted && outOfStock
      ? MANUAL_SUPERCOIN_NO_DELIVERY_LOCATIONS_MSG
      : 'No locations saved yet. Wait for the next scan.';
    await answerOnce({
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

  if (parsed.mode === 'html') {
    const chatId = query.message?.chat?.type === 'private' && existingChatId != null
      ? existingChatId
      : userId;
    if (chatId == null) {
      await answerOnce({
        text: 'Could not identify Telegram user.',
        showAlert: true,
      });
      return { handled: true as const, ok: false as const, reason: 'no_user' };
    }

    try {
      await answerOnce({
        text: 'Filter page sent — open the HTML file in Chrome.',
      });
      const productTitle = cleanManualSupercoinTitle(watch.title, watch.label);
      await sendTelegramDocument({
        chatId,
        filename: manualSupercoinPinsHtmlFilename(),
        bytes: buildManualSupercoinPinsFilterHtml({
          productId: parsed.productId,
          label: watch.label,
          title: watch.title,
          seller,
          pins,
        }),
        contentType: 'text/html; charset=utf-8',
        caption: `Filter locations · ${productTitle}\nOpen in Chrome and type a pincode or city.`,
      });
      return { handled: true as const, ok: true as const, mode: 'html' as const };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (/can't initiate conversation|bot was blocked|forbidden|chat not found/i.test(message)) {
        await answerNeedsStart();
        return { handled: true as const, ok: false as const, reason: 'needs_start' };
      }
      await answerOnce({
        text: 'Could not send filter page. Try again.',
        showAlert: true,
      });
      throw error;
    }
  }

  const pagePayload = formatManualSupercoinPinsTelegramPage({
    label: watch.label,
    title: watch.title,
    seller,
    pins,
    page: parsed.page,
  });
  const keyboard = manualSupercoinPinsPagerKeyboard(
    parsed.productId,
    pagePayload.page,
    pagePayload.totalPages,
    pins.length,
  );

  try {
    if (canEditPrivatePinsMessage && existingChatId != null && existingMessageId != null) {
      rememberPinsMessagePage(existingChatId, existingMessageId, pagePayload.page);
      try {
        await editTelegramMessageText({
          chatId: existingChatId,
          messageId: existingMessageId,
          text: pagePayload.text,
          inlineKeyboard: keyboard,
        });
      } catch (error) {
        if (!isTelegramMessageNotModified(error)) throw error;
      }
      await answerOnce();
      // Do NOT refresh stock on Prev/Next — an in-flight refresh was snapping users
      // back to page 0 and sometimes posting a second locations message.
      return { handled: true as const, ok: true as const, mode: 'edit' as const };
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
    if (sentMessageId != null) {
      rememberPinsMessagePage(userId, sentMessageId, pagePayload.page);
    }
    // Fresh open of a complete list — keep pins warm without fighting pagination.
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
    if (/can't initiate conversation|bot was blocked|forbidden|chat not found/i.test(message)) {
      await answerNeedsStart();
      return { handled: true as const, ok: false as const, reason: 'needs_start' };
    }
    await answerOnce({
      text: 'Could not open locations. Try again.',
      showAlert: true,
    });
    throw error;
  }
}
