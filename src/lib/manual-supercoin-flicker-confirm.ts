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
  /** Affiliate buy URL shown under the title on False alert edit. */
  buyUrl?: string | null;
};

const pendingByProduct = new Map<string, ManualSupercoinFlickerPending>();

/** Default confirm window after a fast post (~2–3 dual-probe passes @ ~3–4s wall). */
export const AVAILABILITY_PROBE_FLICKER_CONFIRM_MS_DEFAULT = 12_000;

/**
 * Inside the confirm window: OOS younger than this → delete the post;
 * OOS at/after this → edit to False alert. Must be ≤ confirm Ms.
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
  nowMs?: number;
}) {
  if (!availabilityProbeFlickerConfirmEnabled()) return;
  if (input.messageId == null || !Number.isFinite(input.messageId)) return;
  const existing = pendingByProduct.get(input.productId);
  // New post replaced an older pending alert — best-effort drop the orphan.
  if (existing && existing.messageId !== input.messageId) {
    void deleteManualSupercoinFlickerMessage({ messageId: existing.messageId });
  }
  pendingByProduct.set(input.productId, {
    productId: input.productId,
    messageId: input.messageId,
    postedAtMs: input.nowMs ?? Date.now(),
    label: input.label ?? null,
    buyUrl: input.buyUrl ?? null,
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
}

/** Human duration for False-alert copy (never “0 seconds”). */
export function formatFlickerBlinkSeconds(ageMs: number) {
  const seconds = Math.max(1, Math.round(Number(ageMs) / 1000) || 1);
  return `${seconds} second${seconds === 1 ? '' : 's'}`;
}

export function formatManualSupercoinFlickerGoneMessage(input: {
  label?: string | null;
  productId?: string | null;
  /** Affiliate / buy URL shown under the title (same as stock alert). */
  buyUrl?: string | null;
  /** How long the deal was live before OOS (ms since Telegram post). */
  blinkedMs?: number | null;
}) {
  const name = escapeHtml((input.label || input.productId || 'Deal').trim() || 'Deal');
  const buyUrl = String(input.buyUrl || '').trim();
  const buyLink = buyUrl
    ? `Affiliate link: <a href="${escapeHtml(buyUrl)}">${escapeHtml(buyUrl)}</a>`
    : null;
  const duration = input.blinkedMs != null && Number.isFinite(input.blinkedMs)
    ? formatFlickerBlinkSeconds(input.blinkedMs)
    : 'a few seconds';
  return [
    `<b>False alert</b>`,
    name,
    buyLink,
    buyLink ? `` : null,
    `This deal only blinked for ${duration} and is gone now. False alert.`,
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
  blinkedMs?: number | null;
}) {
  const config = getTelegramConfig();
  if (!config) {
    return { edited: false as const, reason: 'telegram_not_configured' as const };
  }
  const text = formatManualSupercoinFlickerGoneMessage({
    label: input.label,
    productId: input.productId,
    buyUrl: input.buyUrl,
    blinkedMs: input.blinkedMs,
  });
  try {
    await editTelegramMessageText({
      chatId: config.chatId,
      messageId: input.messageId,
      text,
      parseMode: 'HTML',
      inlineKeyboard: [],
    });
    return { edited: true as const, via: 'text' as const };
  } catch (textError) {
    try {
      await editTelegramMessageCaption({
        chatId: config.chatId,
        messageId: input.messageId,
        caption: text,
        parseMode: 'HTML',
        inlineKeyboard: [],
      });
      return { edited: true as const, via: 'caption' as const };
    } catch (captionError) {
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
 * - Not buyable (inside or after window):
 *   - age < deleteMs (default 8s) → delete post
 *   - age ≥ deleteMs → edit to False alert
 * - Telegram fail → keep pending for retry (even past confirm window) so cadence
 *   is not cleared while the unretracted stock alert is still in the channel.
 */
export async function maybeConfirmOrRetractManualSupercoinFlicker(input: {
  productId: string;
  inStock: boolean;
  label?: string | null;
  buyUrl?: string | null;
  nowMs?: number;
  confirmMs?: number;
  deleteMs?: number;
}): Promise<
  | { action: 'none' }
  | { action: 'confirmed' }
  | {
      action: 'retracted';
      mode: 'deleted' | 'edited';
      ok: boolean;
      messageId: number;
      error?: string;
    }
> {
  if (!availabilityProbeFlickerConfirmEnabled()) return { action: 'none' };
  const pending = pendingByProduct.get(input.productId);
  if (!pending) return { action: 'none' };

  const now = input.nowMs ?? Date.now();
  const windowMs = input.confirmMs ?? availabilityProbeFlickerConfirmMs();
  const deleteMs = Math.min(
    windowMs,
    input.deleteMs ?? availabilityProbeFlickerDeleteMs(),
  );
  const age = now - pending.postedAtMs;

  if (input.inStock) {
    if (age >= windowMs) {
      pendingByProduct.delete(input.productId);
      return { action: 'confirmed' };
    }
    return { action: 'none' };
  }

  // OOS: always attempt retract. Past confirm window still edits (not delete) and
  // keeps pending on Telegram fail so Notify Me clear cannot open a duplicate send.
  const mode = age < deleteMs ? 'deleted' : 'edited';

  let ok = false;
  let error: string | undefined;
  if (mode === 'deleted') {
    const del = await deleteManualSupercoinFlickerMessage({ messageId: pending.messageId });
    ok = del.deleted;
    error = del.deleted ? undefined : ('error' in del ? del.error : del.reason);
  } else {
    const edit = await editManualSupercoinFlickerGoneMessage({
      messageId: pending.messageId,
      label: input.label ?? pending.label,
      productId: input.productId,
      buyUrl: input.buyUrl ?? pending.buyUrl,
      blinkedMs: age,
    });
    ok = edit.edited;
    error = edit.edited ? undefined : ('error' in edit ? edit.error : edit.reason);
  }

  if (!ok) {
    // Keep pending so a later pass can retry Telegram (inside or after window).
    return {
      action: 'retracted',
      mode,
      ok: false,
      messageId: pending.messageId,
      error,
    };
  }

  pendingByProduct.delete(input.productId);

  // Only mutate DB notify cadence after Telegram succeeded (avoids duplicate spam).
  const watches = await import('./manual-supercoin-watches');
  await watches.clearManualSupercoinStockNotified(input.productId).catch(() => undefined);
  if (mode === 'deleted') {
    await watches.setManualSupercoinTelegramMessageId(input.productId, null).catch(() => undefined);
  } else {
    await watches.setManualSupercoinTelegramMessageId(input.productId, pending.messageId).catch(() => undefined);
  }

  return {
    action: 'retracted',
    mode,
    ok: true,
    messageId: pending.messageId,
  };
}
