import { manualSupercoinStockInlineKeyboard } from './manual-supercoin-notify';
import {
  editTelegramMessageCaption,
  editTelegramMessageText,
  escapeHtml,
  getTelegramConfig,
  tryDeleteTelegramMessage,
} from './telegram';

/** Pending fast Telegram posts awaiting sustained buyable confirmation. */
export type ManualSupercoinFlickerPending = {
  productId: string;
  messageId: number;
  postedAtMs: number;
  /** Original stock alert text — kept for logs only. */
  label?: string | null;
  /** Affiliate buy URL shown under the title on OOS edit. */
  buyUrl?: string | null;
  /** Flipkart price kept on OOS edit (same as stock alert). */
  price?: number | null;
  coinAmount?: number | null;
  supercoinPercentage?: number | null;
  seller?: string | null;
};

const pendingByProduct = new Map<string, ManualSupercoinFlickerPending>();
/** Avoid re-hitting Telegram every probe pass after a successful False-alert edit. */
const retractedMessageIds = new Set<number>();

function isTelegramNotModified(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /message is not modified/i.test(message);
}

/** Default confirm window after a fast post (~2–3 dual-probe passes @ ~3–4s wall). */
export const AVAILABILITY_PROBE_FLICKER_CONFIRM_MS_DEFAULT = 12_000;

/**
 * Legacy env threshold (was: OOS younger than this → delete). Kept for config
 * compat only — retracts always edit to False alert now (never delete).
 */
export const AVAILABILITY_PROBE_FLICKER_DELETE_MS_DEFAULT = 8_000;

const CONFIRM_MS_MIN = 1_000;
const CONFIRM_MS_MAX = 120_000;

export function availabilityProbeFlickerConfirmMs(env: NodeJS.ProcessEnv = process.env) {
  const raw = Number(env.AVAILABILITY_PROBE_FLICKER_CONFIRM_MS ?? '');
  if (Number.isFinite(raw) && raw > 0) {
    return Math.min(CONFIRM_MS_MAX, Math.max(CONFIRM_MS_MIN, Math.trunc(raw)));
  }
  return AVAILABILITY_PROBE_FLICKER_CONFIRM_MS_DEFAULT;
}

export function availabilityProbeFlickerDeleteMs(env: NodeJS.ProcessEnv = process.env) {
  const confirmMs = availabilityProbeFlickerConfirmMs(env);
  // Important: Number('') === 0. Treat unset/blank as default — otherwise every
  // OOS retract becomes "edit" (age < 0 never true), even at 2s blinks.
  const rawStr = env.AVAILABILITY_PROBE_FLICKER_DELETE_MS;
  if (rawStr != null && String(rawStr).trim() !== '') {
    const raw = Number(rawStr);
    if (Number.isFinite(raw) && raw >= 0) {
      return Math.min(confirmMs, Math.trunc(raw));
    }
  }
  return Math.min(confirmMs, AVAILABILITY_PROBE_FLICKER_DELETE_MS_DEFAULT);
}

/** When false, skip arm/retract (tests / emergency). Default on. */
export function availabilityProbeFlickerConfirmEnabled(env: NodeJS.ProcessEnv = process.env) {
  const raw = (env.AVAILABILITY_PROBE_FLICKER_CONFIRM ?? 'on').trim().toLowerCase();
  return !(raw === '0' || raw === 'false' || raw === 'off' || raw === 'no');
}

export function armManualSupercoinFlickerConfirm(input: {
  productId: string;
  messageId: number | null | undefined;
  label?: string | null;
  buyUrl?: string | null;
  price?: number | null;
  coinAmount?: number | null;
  supercoinPercentage?: number | null;
  seller?: string | null;
  nowMs?: number;
}) {
  if (!availabilityProbeFlickerConfirmEnabled()) return;
  if (input.messageId == null || !Number.isFinite(input.messageId)) return;
  const existing = pendingByProduct.get(input.productId);
  // New post replaced an older pending alert — edit orphan to OOS copy (never delete).
  if (existing && existing.messageId !== input.messageId) {
    const blinkedMs = Math.max(0, (input.nowMs ?? Date.now()) - existing.postedAtMs);
    void editManualSupercoinFlickerGoneMessage({
      messageId: existing.messageId,
      label: existing.label,
      productId: existing.productId,
      buyUrl: existing.buyUrl,
      price: existing.price,
      coinAmount: existing.coinAmount,
      supercoinPercentage: existing.supercoinPercentage,
      seller: existing.seller,
      blinkedMs,
    });
  }
  pendingByProduct.set(input.productId, {
    productId: input.productId,
    messageId: input.messageId,
    postedAtMs: input.nowMs ?? Date.now(),
    label: input.label ?? null,
    buyUrl: input.buyUrl ?? null,
    price: input.price ?? null,
    coinAmount: input.coinAmount ?? null,
    supercoinPercentage: input.supercoinPercentage ?? null,
    seller: input.seller ?? null,
  });
}

export function getManualSupercoinFlickerPending(productId: string) {
  return pendingByProduct.get(productId) ?? null;
}

export function clearManualSupercoinFlickerPending(productId: string) {
  pendingByProduct.delete(productId);
}

/** Test helper — wipe in-memory pending map. */
export function resetManualSupercoinFlickerConfirmForTests() {
  pendingByProduct.clear();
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

function formatFlickerPriceInr(value: number) {
  return new Intl.NumberFormat('en-IN', {
    style: 'currency',
    currency: 'INR',
    maximumFractionDigits: 0,
  }).format(value);
}

function formatFlickerPercent(value: number) {
  return Number.isInteger(value)
    ? String(value)
    : value.toFixed(2).replace(/\.?0+$/, '');
}

/** @deprecated prefer {@link formatFlickerLiveDuration}. */
export function formatFlickerBlinkSeconds(ageMs: number) {
  return formatFlickerLiveDuration(ageMs);
}

/**
 * OOS edit copy (keeps stock-alert layout: title → gap → affiliate → Price):
 * - Live duration &lt; confirm window (default 12s) → False alert + `1s` / `2min 4s` …
 * - Otherwise → Out of stock + same duration style
 */
export function formatManualSupercoinFlickerGoneMessage(input: {
  label?: string | null;
  productId?: string | null;
  /** Affiliate / buy URL shown under the title (same as stock alert). */
  buyUrl?: string | null;
  /** Flipkart price — kept on OOS edit like the live stock alert. */
  price?: number | null;
  coinAmount?: number | null;
  supercoinPercentage?: number | null;
  seller?: string | null;
  /** How long the deal was live before OOS (ms since Telegram post). */
  blinkedMs?: number | null;
  /** False-alert vs sustained-OOS threshold (default confirm Ms = 12s). */
  falseAlertMs?: number | null;
  /** When true, drop the ⏱️ Went OOS / out of stock line (old-message cleanup). */
  omitTiming?: boolean;
}) {
  const name = escapeHtml((input.label || input.productId || 'Deal').trim() || 'Deal');
  const buyUrl = String(input.buyUrl || '').trim();
  const buyLink = buyUrl
    ? `Affiliate link: <a href="${escapeHtml(buyUrl)}">${escapeHtml(buyUrl)}</a>`
    : null;
  const priceNum = input.price == null ? null : Number(input.price);
  const priceLine = priceNum != null && Number.isFinite(priceNum) && priceNum > 0
    ? `Price: ${formatFlickerPriceInr(priceNum)}`
    : null;
  const coinNum = input.coinAmount == null ? null : Number(input.coinAmount);
  const pctNum = input.supercoinPercentage == null ? null : Number(input.supercoinPercentage);
  const coinLine = coinNum != null && Number.isFinite(coinNum)
    ? `SuperCoins back: ${formatFlickerPriceInr(coinNum)}${
      pctNum != null && Number.isFinite(pctNum) ? ` (${formatFlickerPercent(pctNum)}%)` : ''
    }`
    : null;
  const sellerRaw = String(input.seller || '').trim();
  const sellerLine = sellerRaw ? `Seller: ${escapeHtml(sellerRaw)}` : null;
  const hasDuration = input.blinkedMs != null && Number.isFinite(input.blinkedMs);
  const duration = hasDuration ? formatFlickerLiveDuration(Number(input.blinkedMs)) : null;
  const falseAlertMs = input.falseAlertMs != null && Number.isFinite(input.falseAlertMs)
    ? Math.max(0, Number(input.falseAlertMs))
    : availabilityProbeFlickerConfirmMs();
  // Unknown duration → sustained OOS (never fake "8s" / "1s").
  const isFalseAlert = hasDuration && Number(input.blinkedMs) < falseAlertMs;
  const header = isFalseAlert ? 'False alert' : 'Out of stock';
  const timing = input.omitTiming
    ? null
    : duration == null
      ? `⏱️ Went out of stock`
      : isFalseAlert
        ? `⏱️ Went OOS in ${duration}`
        : `⏱️ Went out of stock in ${duration}`;

  return [
    `<b>${header}</b>`,
    ``,
    `<b>${name}</b>`,
    buyLink ? `` : null,
    buyLink,
    buyLink ? `` : null,
    priceLine,
    priceLine ? `` : null,
    coinLine,
    coinLine ? `` : null,
    sellerLine,
    ``,
    `Tap View locations for delivery pincodes.`,
    timing ? `` : null,
    timing,
  ].filter((line) => line != null).join('\n');
}

/**
 * Best-effort edit to “False alert”.
 * Photo posts need caption edit; text posts use editMessageText.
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
  falseAlertMs?: number | null;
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
    falseAlertMs: input.falseAlertMs,
    omitTiming: input.omitTiming,
  });
  // Never strip location buttons on OOS / False alert edits.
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

export async function deleteManualSupercoinFlickerMessage(input: { messageId: number }) {
  const config = getTelegramConfig();
  if (!config) {
    return { deleted: false as const, reason: 'telegram_not_configured' as const };
  }
  const result = await tryDeleteTelegramMessage({
    chatId: config.chatId,
    messageId: input.messageId,
    config,
  });
  if (result.deleted) return { deleted: true as const };
  return {
    deleted: false as const,
    reason: result.reason,
    error: 'error' in result ? result.error : undefined,
  };
}

/**
 * Call each probe pass for a product.
 * - Still buyable inside window → keep pending.
 * - Past window still buyable → confirm (drop pending).
 * - Not buyable with in-memory pending → edit to False alert / Went OOS (HH:MM:SS)
 * - Not buyable after confirm / probe restart → same edit via fallbackMessageId
 *   **only when fallbackLiveAtMs is set** (a real stock notify was stamped). Prevents
 *   re-editing already-OOS posts after restart when last_stock_notified_at was cleared.
 * - Never deletes the channel post.
 * - Telegram fail → keep pending for retry when pending existed.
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
  confirmMs?: number;
  /** @deprecated Ignored — retracts always edit. Kept so callers/tests still compile. */
  deleteMs?: number;
  /**
   * When in-memory pending was lost (restart / confirmed), still edit this channel
   * message on OOS. Typically `last_telegram_message_id`.
   * Requires {@link fallbackLiveAtMs} — OOS edit only after a real stock notify.
   */
  fallbackMessageId?: number | null;
  /** Epoch ms when the deal first went LIVE (e.g. last_stock_notified_at). */
  fallbackLiveAtMs?: number | null;
}): Promise<
  | { action: 'none' }
  | { action: 'confirmed' }
  | {
      action: 'retracted';
      mode: 'edited';
      ok: boolean;
      messageId: number;
      error?: string;
      /** Live → OOS duration used in the edited copy. */
      blinkedMs?: number;
      via?: 'pending' | 'fallback';
    }
> {
  if (!availabilityProbeFlickerConfirmEnabled()) return { action: 'none' };
  const pending = pendingByProduct.get(input.productId);
  const now = input.nowMs ?? Date.now();
  const windowMs = input.confirmMs ?? availabilityProbeFlickerConfirmMs();

  if (input.inStock) {
    if (!pending) return { action: 'none' };
    const age = now - pending.postedAtMs;
    if (age >= windowMs) {
      pendingByProduct.delete(input.productId);
      return { action: 'confirmed' };
    }
    return { action: 'none' };
  }

  // OOS — prefer in-memory pending; else DB message id **with** live stamp only.
  const fallbackLiveOk = input.fallbackLiveAtMs != null && Number.isFinite(input.fallbackLiveAtMs);
  const fallbackIdOk = input.fallbackMessageId != null && Number.isFinite(input.fallbackMessageId);
  const messageId = pending?.messageId
    ?? (fallbackLiveOk && fallbackIdOk ? Number(input.fallbackMessageId) : null);
  if (messageId == null) return { action: 'none' };
  if (retractedMessageIds.has(messageId)) return { action: 'none' };

  const via = pending ? 'pending' as const : 'fallback' as const;
  const liveAtMs = pending?.postedAtMs
    ?? (fallbackLiveOk ? Number(input.fallbackLiveAtMs) : null);
  if (liveAtMs == null) return { action: 'none' };
  const age = Math.max(0, now - liveAtMs);

  const mode = 'edited' as const;
  const edit = await editManualSupercoinFlickerGoneMessage({
    messageId,
    label: input.label ?? pending?.label,
    productId: input.productId,
    buyUrl: input.buyUrl ?? pending?.buyUrl,
    price: input.price ?? pending?.price,
    coinAmount: input.coinAmount ?? pending?.coinAmount,
    supercoinPercentage: input.supercoinPercentage ?? pending?.supercoinPercentage,
    seller: input.seller ?? pending?.seller,
    blinkedMs: age,
    falseAlertMs: windowMs,
  });
  const ok = edit.edited;
  const error = edit.edited ? undefined : ('error' in edit ? edit.error : edit.reason);

  if (!ok) {
    // Keep pending (if any) so a later pass can retry Telegram.
    return {
      action: 'retracted',
      mode,
      ok: false,
      messageId,
      error,
      blinkedMs: age ?? undefined,
      via,
    };
  }

  if (pending) pendingByProduct.delete(input.productId);

  // Only mutate DB notify cadence after Telegram succeeded (avoids duplicate spam).
  const watches = await import('./manual-supercoin-watches');
  await watches.clearManualSupercoinStockNotified(input.productId).catch(() => undefined);
  await watches.setManualSupercoinTelegramMessageId(input.productId, messageId).catch(() => undefined);

  return {
    action: 'retracted',
    mode,
    ok: true,
    messageId,
    blinkedMs: age ?? undefined,
    via,
  };
}
