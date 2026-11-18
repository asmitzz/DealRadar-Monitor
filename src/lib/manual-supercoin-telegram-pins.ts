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
  MANUAL_SUPERCOIN_LAST_PINS_CALLBACK_PREFIX,
  MANUAL_SUPERCOIN_PINS_CALLBACK_PREFIX,
  MANUAL_SUPERCOIN_PINS_HTML_CALLBACK_TOKEN,
  cleanManualSupercoinTitle,
  manualSupercoinLastPinsCallbackData,
  manualSupercoinLastPinsHtmlCallbackData,
  manualSupercoinPinsCallbackData,
  manualSupercoinPinsHtmlCallbackData,
  type StockPin,
} from './manual-supercoin-notify';
import {
  buildManualSupercoinPinsFilterHtml,
  manualSupercoinPinsHtmlFilename,
} from './manual-supercoin-pins-html';
import {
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
 * Explicit empty `stock_pins` [] from a View locations / not-buyable pass (partial cleared).
 * SQL NULL / missing pins ≠ cached empty — those still Fetching (incl. after restock).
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

/** Latest locations DM per product+user — BG refresh edits this bubble only. */
const pendingFetchDmByProductUser = new Map<string, { chatId: number; messageId: number; at: number }>();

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

/**
 * Always send a fresh locations DM (each View locations click = new bubble).
 * Remembers this message so BG refresh edits the latest one only.
 */
async function sendFreshLocationsDm(
  productId: string,
  userId: number,
  buildText: () => string,
  inlineKeyboard?: TelegramInlineKeyboardButton[][],
): Promise<{ chatId: number; messageId: number } | null> {
  const sent = await sendTelegramMessage({
    chatId: userId,
    text: buildText(),
    inlineKeyboard,
  });
  const messageId = telegramResultMessageId(sent) ?? undefined;
  if (messageId == null) return null;
  rememberPendingFetchDm(productId, userId, userId, messageId);
  rememberPinsMessagePage(userId, messageId, 0);
  return { chatId: userId, messageId };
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
      /** Photo stock posts put the deal copy here, not in text. */
      caption?: string;
    };
    data?: string;
  };
};

/** Body of the message the button was on (text or photo caption). */
function callbackMessageBody(message?: { text?: string; caption?: string } | null) {
  return `${message?.text ?? ''}\n${message?.caption ?? ''}`;
}

/**
 * True only for our private Locations DM bubbles (pager / filter), never for
 * channel stock posts — including older duplicate posts for the same watch.
 */
function isManualSupercoinLocationsDmMessage(input: {
  isPrivateChat: boolean;
  body: string;
}) {
  if (!input.isPrivateChat) return false;
  const body = input.body;
  return /<b>Locations<\/b>/i.test(body)
    || /Fetching all delivery locations/i.test(body)
    || /No delivery locations found/i.test(body)
    || /Filter locations/i.test(body);
}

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

export function parseManualSupercoinLastPinsCallback(data: string | undefined) {
  if (!data?.startsWith(`${MANUAL_SUPERCOIN_LAST_PINS_CALLBACK_PREFIX}:`)) return null;
  const [, productId, pageRaw] = data.split(':');
  if (!productId || !/^[A-Z0-9]{16}$/i.test(productId)) return null;
  if (pageRaw === MANUAL_SUPERCOIN_PINS_HTML_CALLBACK_TOKEN) {
    return { productId, mode: 'html' as const, page: 0 };
  }
  const page = Math.max(0, Number(pageRaw || '0') || 0);
  return { productId, mode: 'page' as const, page };
}

function formatLastPinsAsOf(iso: string | null | undefined) {
  if (!iso) return null;
  const at = new Date(iso);
  if (Number.isNaN(at.getTime())) return null;
  return at.toLocaleString('en-IN', {
    timeZone: 'Asia/Kolkata',
    day: 'numeric',
    month: 'short',
    year: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
    hour12: true,
  }) + ' IST';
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

/** Same 25/page DM layout as View locations, labeled as last-known snapshot. */
export function formatManualSupercoinLastPinsTelegramPage(input: {
  label: string;
  title: string | null;
  seller: string | null;
  pins: StockPin[];
  page: number;
  asOf?: string | null;
}) {
  const totalPages = Math.max(1, Math.ceil(input.pins.length / PINS_PER_PAGE));
  const page = Math.min(Math.max(0, input.page), totalPages - 1);
  const start = page * PINS_PER_PAGE;
  const slice = input.pins.slice(start, start + PINS_PER_PAGE);
  const name = escapeHtml(cleanManualSupercoinTitle(input.title, input.label));
  const countLine = totalPages > 1
    ? `Page ${page + 1}/${totalPages} · ${input.pins.length} locations`
    : `${input.pins.length} location${input.pins.length === 1 ? '' : 's'}`;
  const asOf = formatLastPinsAsOf(input.asOf);
  const sellerLine = input.seller?.trim()
    ? `Seller: ${escapeHtml(plain(input.seller))}`
    : null;

  return {
    page,
    totalPages,
    text: [
      `<b>Last known locations</b>`,
      `<b>${name}</b>`,
      countLine,
      sellerLine,
      asOf ? `As of ${escapeHtml(asOf)}` : null,
      ``,
      slice.length ? formatPinsTable(slice) : 'No previous locations saved.',
    ].filter((line): line is string => line != null).join('\n'),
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

/** Last-pins pager — same 25/page UX; Filter always sends HTML from the snapshot (not live URL). */
export function manualSupercoinLastPinsPagerKeyboard(
  productId: string,
  page: number,
  totalPages: number,
  pinCount = 0,
): TelegramInlineKeyboardButton[][] {
  const rows: TelegramInlineKeyboardButton[][] = [];
  if (totalPages > 1) {
    const row: TelegramInlineKeyboardButton[] = [];
    if (page > 0) {
      row.push({ text: '⬅️ Prev', callback_data: manualSupercoinLastPinsCallbackData(productId, page - 1) });
    }
    row.push({ text: `${page + 1}/${totalPages}`, callback_data: manualSupercoinLastPinsCallbackData(productId, page) });
    if (page < totalPages - 1) {
      row.push({ text: 'Next ➡️', callback_data: manualSupercoinLastPinsCallbackData(productId, page + 1) });
    }
    rows.push(row);
  }
  if (pinCount > PINS_PER_PAGE) {
    rows.push([{
      text: '🔍 Filter in browser',
      callback_data: manualSupercoinLastPinsHtmlCallbackData(productId),
    }]);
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
    if (isTelegramMessageNotModified(error)) return;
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

  // Edit only — never open a second locations bubble (channel photos / bad targets stay quiet).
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
    if (isTelegramMessageNotModified(error)) return;
    console.error(JSON.stringify({
      event: 'manual_supercoin_pins_refresh_edit_failed',
      productId: target.productId,
      chatId: target.chatId,
      messageId: target.messageId,
      error: message,
    }));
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
    await pushRefreshedPinsToUser(target, result);
    // Keep pendingFetchDm so a later View locations click edits the same DM.
    if (
      target.userId != null
      && target.chatId != null
      && target.messageId != null
      && result.ok
      && !result.skipped
    ) {
      rememberPendingFetchDm(target.productId, target.userId, target.chatId, target.messageId);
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

  if (parseManualSupercoinLastPinsCallback(query.data)) {
    return handleManualSupercoinLastPinsCallback(update, { skipDedup: true });
  }

  const parsed = parseManualSupercoinPinsCallback(query.data);
  if (!parsed) return { handled: false as const };

  // Answer immediately so channel buttons never spin while DB/DM work runs.
  // (Deleted/ghost posts never reach here — Telegram sends no callback for them.)
  let answeredEarly = false;
  try {
    await answerTelegramCallbackQuery({
      callbackQueryId: query.id,
      text: 'Opening locations…',
    });
    answeredEarly = true;
  } catch {
    // Query already expired / answered — still try to deliver the DM.
  }

  const watch = await getManualSupercoinWatch(parsed.productId);
  if (!watch) {
    if (!answeredEarly) {
      await answerTelegramCallbackQuery({
        callbackQueryId: query.id,
        text: 'Watch not found.',
        showAlert: true,
      }).catch(() => undefined);
    }
    return { handled: true as const, ok: false as const, reason: 'missing_watch' };
  }

  if (!watch.eligible) {
    if (!answeredEarly) {
      await answerTelegramCallbackQuery({
        callbackQueryId: query.id,
        text: 'SuperCoins offer is no longer eligible on this product.',
        showAlert: true,
      }).catch(() => undefined);
    } else {
      // Already toasted Opening… — follow up in DM when possible.
      const uid = query.from?.id;
      if (uid != null) {
        await sendTelegramMessage({
          chatId: uid,
          text: 'SuperCoins offer is no longer eligible on this product.',
        }).catch(() => undefined);
      }
    }
    return { handled: true as const, ok: false as const, reason: 'not_eligible' };
  }

  let pins = parsePins(watch.stockPins);
  let seller = watch.seller;
  const userId = query.from?.id;
  const existingChatId = query.message?.chat?.id;
  const existingMessageId = query.message?.message_id;
  const sourceChatType = query.message?.chat?.type ?? null;
  const messageBody = callbackMessageBody(query.message);
  const isPrivateChat = sourceChatType === 'private';
  // Only the private Locations DM is editable pager UI. Channel stock posts
  // (old or new duplicates for the same pid) always open a fresh DM.
  const isLocationsDm = isManualSupercoinLocationsDmMessage({
    isPrivateChat,
    body: messageBody,
  });
  const canEditPrivatePinsMessage = isLocationsDm
    && existingChatId != null
    && existingMessageId != null;
  const isPagerNavigation = canEditPrivatePinsMessage && parsed.mode === 'page';
  // Cache hit = non-empty pins. Cached confident empty = explicit [] + !partial (OOS alert + BG).
  // True miss (null / never fully written) → toast + Fetching DM + BG probe/144.
  const hasCachedPins = pins.length > 0;
  const cachedNoLocations = !hasCachedPins && manualSupercoinCachedNoLocations(watch);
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
  const callbackMeta = {
    sourceChatType,
    sourceChatId: existingChatId ?? null,
    sourceMessageId: existingMessageId ?? null,
    isLocationsDm,
  };

  let answered = answeredEarly;
  const answerOnce = async (input: { text?: string; showAlert?: boolean; url?: string } = {}) => {
    if (answered) {
      // Callback already answered — surface important alerts via DM instead.
      if (input.showAlert && input.text && query.from?.id != null) {
        await sendTelegramMessage({
          chatId: query.from.id,
          text: input.text,
        }).catch(() => undefined);
      }
      return;
    }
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

  // Prev/Next on an existing Locations DM — edit page only, no stock re-run.
  if (isPagerNavigation && hasCachedPins) {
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
    if (existingChatId != null && existingMessageId != null) {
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
    }
    await answerOnce();
    return { handled: true as const, ok: true as const, mode: 'edit' as const, ...callbackMeta };
  }

  // Confident empty cache: OOS alert only when availability probe also says not in stock.
  // Empty pins + in_stock (stale false-OOS wipe) must NOT popup OOS — fall through to
  // Fetching DM so the user actually sees the pin list after refresh.
  if (cachedNoLocations && !watch.inStock) {
    try {
      if (userId == null) {
        await answerOnce({
          text: 'Could not identify Telegram user.',
          showAlert: true,
        });
        return { handled: true as const, ok: false as const, reason: 'no_user', ...callbackMeta };
      }
      await answerOnce({
        text: MANUAL_SUPERCOIN_NO_DELIVERY_LOCATIONS_MSG,
        showAlert: true,
      });
      scheduleViewLocationsPinRefresh({
        ...refreshTarget,
        priorPins: [],
        userId,
        // Banner-only OOS: do not edit channel/callback message; DB refresh is silent.
        chatId: undefined,
        messageId: undefined,
        isPrivatePinsMessage: false,
      });
      return {
        handled: true as const,
        ok: true as const,
        mode: 'oos_cached' as const,
        refreshQueued: true as const,
        ...callbackMeta,
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (/can't initiate conversation|bot was blocked|forbidden|chat not found/i.test(message)) {
        await answerNeedsStart();
        return { handled: true as const, ok: false as const, reason: 'needs_start', ...callbackMeta };
      }
      await answerOnce({
        text: MANUAL_SUPERCOIN_NO_DELIVERY_LOCATIONS_MSG,
        showAlert: true,
      });
      scheduleManualSupercoinPinRefresh(parsed.productId);
      return {
        handled: true as const,
        ok: true as const,
        mode: 'oos_cached' as const,
        refreshQueued: true as const,
        ...callbackMeta,
      };
    }
  }

  // Cache hit: show stored pins now, then always refresh 144 pins into DB in BG.
  if (hasCachedPins) {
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
        await answerOnce({
          text: 'Filter page sent — open the HTML file in Chrome.',
        });
        scheduleManualSupercoinPinRefresh(parsed.productId, async result => {
          console.log(JSON.stringify({
            event: 'manual_supercoin_pin_refresh',
            productId: parsed.productId,
            ok: result.ok,
            skipped: result.ok ? Boolean(result.skipped) : false,
            pins: result.ok && !result.skipped ? result.pins.length : undefined,
            error: result.ok ? undefined : result.error,
            trigger: 'view_locations_cache_hit_html',
          }));
        });
        return {
          handled: true as const,
          ok: true as const,
          mode: 'html' as const,
          refreshQueued: true as const,
          fromCache: true as const,
        };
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
      if (userId == null) {
        await answerOnce({
          text: 'Could not identify Telegram user.',
          showAlert: true,
        });
        return { handled: true as const, ok: false as const, reason: 'no_user' };
      }

      // Answer first so old/new channel posts both stop spinning even if DM is slow.
      await answerOnce({ text: 'Locations sent to your DM.' });
      // Each click (any channel post for this pid) sends a fresh locations DM.
      const dm = await sendFreshLocationsDm(
        parsed.productId,
        userId,
        () => pagePayload.text,
        keyboard,
      );
      if (!dm) {
        await sendTelegramMessage({
          chatId: userId,
          text: 'Could not open locations. Try again.',
        }).catch(() => undefined);
        return {
          handled: true as const,
          ok: false as const,
          reason: 'dm_send_failed',
          ...callbackMeta,
        };
      }
      rememberPinsMessagePage(dm.chatId, dm.messageId, pagePayload.page);
      scheduleViewLocationsPinRefresh({
        ...refreshTarget,
        userId,
        chatId: dm.chatId,
        messageId: dm.messageId,
        isPrivatePinsMessage: true,
      });
      return {
        handled: true as const,
        ok: true as const,
        mode: 'dm' as const,
        refreshQueued: true as const,
        fromCache: true as const,
        ...callbackMeta,
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (/can't initiate conversation|bot was blocked|forbidden|chat not found/i.test(message)) {
        await answerNeedsStart();
        return { handled: true as const, ok: false as const, reason: 'needs_start', ...callbackMeta };
      }
      await answerOnce({
        text: 'Could not open locations. Try again.',
        showAlert: true,
      });
      throw error;
    }
  }

  // Cache miss (null pins): toast + Fetching DM now, probe/144 in BG, then edit DM.
  const htmlChatId = query.message?.chat?.type === 'private' && existingChatId != null
    ? existingChatId
    : userId;
  if (parsed.mode === 'html') {
    if (htmlChatId == null) {
      await answerOnce({
        text: 'Could not identify Telegram user.',
        showAlert: true,
      });
      return { handled: true as const, ok: false as const, reason: 'no_user' };
    }
    try {
      await answerOnce({ text: 'Refreshing locations…' });
      scheduleManualSupercoinPinRefresh(parsed.productId, async result => {
        console.log(JSON.stringify({
          event: 'manual_supercoin_pin_refresh',
          productId: parsed.productId,
          ok: result.ok,
          skipped: result.ok ? Boolean(result.skipped) : false,
          pins: result.ok && !result.skipped ? result.pins.length : undefined,
          error: result.ok ? undefined : result.error,
          trigger: 'view_locations_cache_miss_html',
        }));
        if (!result.ok || result.skipped) {
          await sendTelegramMessage({
            chatId: htmlChatId,
            text: `<b>Locations</b>\n${escapeHtml(
              !result.ok
                ? (result.error.slice(0, 180) || 'Could not refresh locations.')
                : 'Could not refresh locations.',
            )}`,
          }).catch(() => undefined);
          return;
        }
        if (!result.pins.length) {
          await sendTelegramMessage({
            chatId: htmlChatId,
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
          chatId: htmlChatId,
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
      };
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

  if (userId == null) {
    await answerOnce({
      text: 'Could not identify Telegram user.',
      showAlert: true,
    });
    return { handled: true as const, ok: false as const, reason: 'no_user', ...callbackMeta };
  }

  try {
    // Answer before DM so every channel post (old or new) gives instant feedback.
    await answerOnce({ text: 'Locations sent to your DM.' });
    const dm = await sendFreshLocationsDm(
      parsed.productId,
      userId,
      () => [
        `<b>Locations</b>`,
        `<b>${escapeHtml(cleanManualSupercoinTitle(watch.title, watch.label))}</b>`,
        `Fetching all delivery locations…`,
      ].join('\n'),
    );
    if (!dm) {
      await sendTelegramMessage({
        chatId: userId,
        text: 'Could not open locations. Try again.',
      }).catch(() => undefined);
      return {
        handled: true as const,
        ok: false as const,
        reason: 'dm_send_failed',
        ...callbackMeta,
      };
    }
    scheduleViewLocationsPinRefresh({
      productId: parsed.productId,
      label: watch.label,
      title: watch.title,
      page: 0,
      priorPins: [],
      userId,
      chatId: dm.chatId,
      messageId: dm.messageId,
      isPrivatePinsMessage: true,
    });
    return {
      handled: true as const,
      ok: true as const,
      mode: 'dm' as const,
      refreshQueued: true as const,
      fromCache: false as const,
      ...callbackMeta,
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (/can't initiate conversation|bot was blocked|forbidden|chat not found/i.test(message)) {
      await answerNeedsStart();
      return { handled: true as const, ok: false as const, reason: 'needs_start', ...callbackMeta };
    }
    await answerOnce({
      text: 'Could not open locations. Try again.',
      showAlert: true,
    });
    throw error;
  }
}

/**
 * Last pins — same 25/page DM pagination as View locations, from last_stock_available_pins.
 * No live pin refresh; snapshot only.
 */
export async function handleManualSupercoinLastPinsCallback(
  update: TelegramUpdate,
  opts: { skipDedup?: boolean } = {},
) {
  const query = update.callback_query;
  if (!query?.id || !query.data) return { handled: false as const };

  if (!opts.skipDedup) {
    if (!rememberCallbackQueryId(String(query.id))) {
      try {
        await answerTelegramCallbackQuery({ callbackQueryId: query.id });
      } catch {
        // Already answered / expired.
      }
      return { handled: true as const, ok: true as const, mode: 'deduped' as const };
    }
  }

  const parsed = parseManualSupercoinLastPinsCallback(query.data);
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

  const pins = parsePins(watch.lastStockAvailablePins);
  const seller = watch.lastStockAvailablePinsSeller ?? watch.seller;
  const userId = query.from?.id;
  const existingChatId = query.message?.chat?.id;
  const existingMessageId = query.message?.message_id;
  const isPrivateChat = query.message?.chat?.type === 'private';
  const canEditPrivatePinsMessage = isPrivateChat
    && existingChatId != null
    && existingMessageId != null
    && (parsed.mode === 'page' || Boolean(query.message?.text?.includes('Last known locations')));
  const isPagerNavigation = canEditPrivatePinsMessage && parsed.mode === 'page';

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
    const botUrl = username ? `https://t.me/${username}?start=last_pins` : undefined;
    if (botUrl) {
      await answerOnce({
        url: botUrl,
        text: `Opening @${username} — tap Start, then press Last known locations again.`,
      });
    } else {
      await answerOnce({
        text: 'Open this bot, tap Start, then press Last known locations again.',
        showAlert: true,
      });
    }
  };

  if (!pins.length) {
    await answerOnce({
      text: 'No previous locations saved for this product yet.',
      showAlert: true,
    });
    return { handled: true as const, ok: true as const, mode: 'empty' as const };
  }

  if (parsed.mode === 'html') {
    const chatId = isPrivateChat && existingChatId != null ? existingChatId : userId;
    if (chatId == null) {
      await answerOnce({
        text: 'Could not identify Telegram user.',
        showAlert: true,
      });
      return { handled: true as const, ok: false as const, reason: 'no_user' };
    }
    try {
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
        caption: `Filter last known locations · ${productTitle}\nOpen in Chrome and type a pincode or city.`,
      });
      await answerOnce({
        text: 'Filter page sent — open the HTML file in Chrome.',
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

  const pagePayload = formatManualSupercoinLastPinsTelegramPage({
    label: watch.label,
    title: watch.title,
    seller,
    pins,
    page: parsed.page,
    asOf: watch.lastStockAvailablePinsAt,
  });
  const keyboard = manualSupercoinLastPinsPagerKeyboard(
    parsed.productId,
    pagePayload.page,
    pagePayload.totalPages,
    pins.length,
  );

  // Prev/Next on an existing Last known locations DM — edit in place.
  if (isPagerNavigation) {
    if (existingChatId != null && existingMessageId != null) {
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
    }
    await answerOnce();
    return { handled: true as const, ok: true as const, mode: 'edit' as const };
  }

  try {
    if (userId == null) {
      await answerOnce({
        text: 'Could not identify Telegram user.',
        showAlert: true,
      });
      return { handled: true as const, ok: false as const, reason: 'no_user' };
    }

    const sent = await sendTelegramMessage({
      chatId: userId,
      text: pagePayload.text,
      inlineKeyboard: keyboard,
    });
    const messageId = telegramResultMessageId(sent) ?? undefined;
    if (messageId == null) {
      await answerOnce({
        text: 'Could not open last known locations. Try again.',
        showAlert: true,
      });
      return { handled: true as const, ok: false as const, reason: 'dm_send_failed' };
    }
    rememberPinsMessagePage(userId, messageId, pagePayload.page);
    await answerOnce({ text: 'Last known locations sent to your DM.' });
    return { handled: true as const, ok: true as const, mode: 'dm' as const };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (/can't initiate conversation|bot was blocked|forbidden|chat not found/i.test(message)) {
      await answerNeedsStart();
      return { handled: true as const, ok: false as const, reason: 'needs_start' };
    }
    await answerOnce({
      text: 'Could not open last known locations. Try again.',
      showAlert: true,
    });
    throw error;
  }
}
