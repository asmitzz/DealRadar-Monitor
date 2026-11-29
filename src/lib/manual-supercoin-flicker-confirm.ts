import { manualSupercoinStockInlineKeyboard } from './manual-supercoin-notify';
import {
  editTelegramMessageCaption,
  editTelegramMessageText,
  escapeHtml,
  getTelegramConfig,
} from './telegram';

/** Avoid re-hitting Telegram every probe pass after a successful OOS edit. */
const retractedMessageIds = new Set<number>();

function isTelegramNotModified(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /message is not modified/i.test(message);
}

/** When false, skip OOS caption edits (tests / emergency). Default on. */
export function availabilityProbeOosEditEnabled(env: NodeJS.ProcessEnv = process.env) {
  const raw = (env.AVAILABILITY_PROBE_FLICKER_CONFIRM ?? 'on').trim().toLowerCase();
  return !(raw === '0' || raw === 'false' || raw === 'off' || raw === 'no');
}

/** @deprecated use {@link availabilityProbeOosEditEnabled}. */
export function availabilityProbeFlickerConfirmEnabled(env: NodeJS.ProcessEnv = process.env) {
  return availabilityProbeOosEditEnabled(env);
}

/** Test helper. */
export function resetManualSupercoinFlickerConfirmForTests() {
  retractedMessageIds.clear();
}

/**
 * Human duration from Live post → OOS:
 * `1s` · `2min 4s` · `1hr 2min 2s` · `2hrs 4min 5s` (never `0s`).
 */
export function formatFlickerLiveDuration(ageMs: number) {
  const totalSec = Math.max(1, Math.round(Number(ageMs) / 1000) || 1);
  const hours = Math.floor(totalSec / 3600);
  const minutes = Math.floor((totalSec % 3600) / 60);
  const seconds = totalSec % 60;
  const parts: string[] = [];
  if (hours > 0) parts.push(`${hours}hr${hours === 1 ? '' : 's'}`);
  if (minutes > 0) parts.push(`${minutes}min`);
  if (seconds > 0 || parts.length === 0) parts.push(`${seconds}s`);
  return parts.join(' ');
}

/** node-pg returns `numeric` as string — never call `.toFixed` on raw DB values. */
function asFiniteNumber(value: unknown): number | null {
  if (value == null || value === '') return null;
  const n = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(n) ? n : null;
}

function formatFlickerPriceInr(value: number | string) {
  const n = asFiniteNumber(value);
  if (n == null) return String(value);
  return new Intl.NumberFormat('en-IN', {
    style: 'currency',
    currency: 'INR',
    maximumFractionDigits: 0,
  }).format(n);
}

function formatFlickerPercent(value: number | string) {
  const n = asFiniteNumber(value);
  if (n == null) return String(value);
  return Number.isInteger(n)
    ? String(n)
    : n.toFixed(2).replace(/\.?0+$/, '');
}

/** @deprecated prefer {@link formatFlickerLiveDuration}. */
export function formatFlickerBlinkSeconds(ageMs: number) {
  return formatFlickerLiveDuration(ageMs);
}

/** @deprecated Unused — OOS copy no longer labels short blinks as False alert. */
export const FALSE_ALERT_OOS_MS = 10_000;

/**
 * OOS edit copy — stock body + timing:
 * Title → Affiliate → Price → SuperCoins → Seller → Tap View locations →
 * `⏱️ Went out of stock in 1s` / `⏱️ Went out of stock in 2min 15s`
 */
export function formatManualSupercoinFlickerGoneMessage(input: {
  label?: string | null;
  productId?: string | null;
  buyUrl?: string | null;
  price?: number | null;
  coinAmount?: number | null;
  supercoinPercentage?: number | null;
  seller?: string | null;
  blinkedMs?: number | null;
  omitTiming?: boolean;
}) {
  const name = escapeHtml((input.label || input.productId || 'Deal').trim() || 'Deal');
  const buyUrl = String(input.buyUrl || '').trim();
  const buyLink = buyUrl
    // Plain URL (not <a href>) — Telegram auto-linkifies it; avoids extra "Open link" confirm that HTML anchors often trigger on shortener domains.
    ? `Affiliate link: ${escapeHtml(buyUrl)}`
    : null;
  const priceNum = input.price == null ? null : Number(input.price);
  const pricePart = priceNum != null && Number.isFinite(priceNum) && priceNum > 0
    ? `Price: ${formatFlickerPriceInr(priceNum)}`
    : null;
  const coinNum = input.coinAmount == null ? null : Number(input.coinAmount);
  const pctNum = input.supercoinPercentage == null ? null : Number(input.supercoinPercentage);
  const coinPart = coinNum != null && Number.isFinite(coinNum)
    ? `SuperCoins back: ${formatFlickerPriceInr(coinNum)}${
      pctNum != null && Number.isFinite(pctNum) ? ` (${formatFlickerPercent(pctNum)}%)` : ''
    }`
    : null;
  const priceCoinLine = [pricePart, coinPart].filter(Boolean).join(' | ') || null;
  const sellerRaw = String(input.seller || '').trim();
  const sellerLine = sellerRaw ? `Seller: ${escapeHtml(sellerRaw)}` : null;
  const hasDuration = input.blinkedMs != null && Number.isFinite(input.blinkedMs);
  const blinkedMs = hasDuration ? Number(input.blinkedMs) : null;
  const duration = blinkedMs != null ? formatFlickerLiveDuration(blinkedMs) : null;
  const timing = input.omitTiming
    ? null
    : duration == null
      ? `⏱️ Went out of stock`
      : `⏱️ Went out of stock in ${duration}`;

  return [
    `<b>${name}</b>`,
    buyLink ? `` : null,
    buyLink,
    buyLink ? `` : null,
    priceCoinLine,
    priceCoinLine ? `` : null,
    sellerLine,
    ``,
    `Tap View locations for delivery pincodes.`,
    timing ? `` : null,
    timing,
  ].filter((line) => line != null).join('\n');
}

/**
 * Best-effort OOS caption edit (stock body + Went out of stock timing).
 * Never deletes. Always keeps location buttons.
 */
export async function editManualSupercoinFlickerGoneMessage(input: {
  messageId: number;
  label?: string | null;
  productId?: string | null;
  buyUrl?: string | null;
  price?: number | null;
  coinAmount?: number | null;
  supercoinPercentage?: number | null;
  seller?: string | null;
  blinkedMs?: number | null;
  omitTiming?: boolean;
}) {
  const config = getTelegramConfig();
  if (!config) {
    return { edited: false as const, reason: 'telegram_not_configured' as const };
  }
  const text = formatManualSupercoinFlickerGoneMessage({
    label: input.label,
    productId: input.productId,
    buyUrl: input.buyUrl,
    price: input.price,
    coinAmount: input.coinAmount,
    supercoinPercentage: input.supercoinPercentage,
    seller: input.seller,
    blinkedMs: input.blinkedMs,
    omitTiming: input.omitTiming,
  });
  const productId = String(input.productId || '').trim();
  const inlineKeyboard = productId
    ? manualSupercoinStockInlineKeyboard('', productId)
    : undefined;
  try {
    await editTelegramMessageText({
      chatId: config.chatId,
      messageId: input.messageId,
      text,
      parseMode: 'HTML',
      inlineKeyboard,
    });
    retractedMessageIds.add(input.messageId);
    return { edited: true as const, via: 'text' as const };
  } catch (textError) {
    if (isTelegramNotModified(textError)) {
      retractedMessageIds.add(input.messageId);
      return { edited: true as const, via: 'text' as const };
    }
    try {
      await editTelegramMessageCaption({
        chatId: config.chatId,
        messageId: input.messageId,
        caption: text,
        parseMode: 'HTML',
        inlineKeyboard,
      });
      retractedMessageIds.add(input.messageId);
      return { edited: true as const, via: 'caption' as const };
    } catch (captionError) {
      if (isTelegramNotModified(captionError)) {
        retractedMessageIds.add(input.messageId);
        return { edited: true as const, via: 'caption' as const };
      }
      return {
        edited: false as const,
        reason: 'edit_failed' as const,
        error: [
          textError instanceof Error ? textError.message : String(textError),
          captionError instanceof Error ? captionError.message : String(captionError),
        ].join(' | '),
      };
    }
  }
}

/**
 * Simple OOS path:
 * - Still in stock → no-op
 * - OOS after a real stock notify → edit that Telegram message (never delete)
 *
 * Uses DB `last_telegram_message_id` + `last_stock_notified_at` (no 12s confirm window).
 */
export async function maybeConfirmOrRetractManualSupercoinFlicker(input: {
  productId: string;
  inStock: boolean;
  label?: string | null;
  buyUrl?: string | null;
  price?: number | null;
  coinAmount?: number | null;
  supercoinPercentage?: number | null;
  seller?: string | null;
  nowMs?: number;
  /** Channel message from the stock alert (`last_telegram_message_id`). */
  fallbackMessageId?: number | null;
  /** When the stock alert was stamped (`last_stock_notified_at`). */
  fallbackLiveAtMs?: number | null;
}): Promise<
  | { action: 'none' }
  | {
      action: 'retracted';
      mode: 'edited';
      ok: boolean;
      messageId: number;
      error?: string;
      blinkedMs?: number;
      via?: 'fallback';
    }
> {
  if (!availabilityProbeOosEditEnabled()) return { action: 'none' };
  if (input.inStock) return { action: 'none' };

  const messageId = input.fallbackMessageId != null && Number.isFinite(input.fallbackMessageId)
    ? Number(input.fallbackMessageId)
    : null;
  const liveAtMs = input.fallbackLiveAtMs != null && Number.isFinite(input.fallbackLiveAtMs)
    ? Number(input.fallbackLiveAtMs)
    : null;
  if (messageId == null || liveAtMs == null) return { action: 'none' };
  if (retractedMessageIds.has(messageId)) return { action: 'none' };

  const now = input.nowMs ?? Date.now();
  const age = Math.max(0, now - liveAtMs);
  const edit = await editManualSupercoinFlickerGoneMessage({
    messageId,
    label: input.label,
    productId: input.productId,
    buyUrl: input.buyUrl,
    price: input.price,
    coinAmount: input.coinAmount,
    supercoinPercentage: input.supercoinPercentage,
    seller: input.seller,
    blinkedMs: age,
  });
  const ok = edit.edited;
  const error = edit.edited ? undefined : ('error' in edit ? edit.error : edit.reason);

  if (!ok) {
    return {
      action: 'retracted',
      mode: 'edited',
      ok: false,
      messageId,
      error,
      blinkedMs: age,
      via: 'fallback',
    };
  }

  const watches = await import('./manual-supercoin-watches');
  await watches.clearManualSupercoinStockNotified(input.productId).catch(() => undefined);
  await watches.setManualSupercoinTelegramMessageId(input.productId, messageId).catch(() => undefined);

  return {
    action: 'retracted',
    mode: 'edited',
    ok: true,
    messageId,
    blinkedMs: age,
    via: 'fallback',
  };
}
