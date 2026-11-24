/** Pure helpers for Buy on Alert events — shared contract for probe, catalogue, tests. */

export type ExtensionAutoBuyAction = 'buy' | 'cancel';

export type ExtensionAutoBuyEvent = {
  id: number;
  action: ExtensionAutoBuyAction;
  productId: string;
  messageId: number | null;
  buyUrl: string;
  label: string;
  createdAt: string | null;
};

export const AUTO_BUY_NOTIFY_CHANNEL = 'extension_auto_buy';

/** Requirements: buy before Telegram; TG fail must not cancel extension. */
export const EXTENSION_AUTO_BUY_POLICY = {
  publishBeforeTelegram: true,
  cancelOnTelegramSkipOrFail: false,
  cancelOnFlickerRetractOk: true,
} as const;

/** Probe notify side-effect order after claim (requirements.md). */
export const PROBE_NOTIFY_PHASE_ORDER = [
  'resolve_buy_url',
  'publish_extension_buy',
  'telegram_send',
  'arm_flicker_or_rollback',
  'stock_write',
] as const;

export type ProbeNotifyPhase = (typeof PROBE_NOTIFY_PHASE_ORDER)[number];

export function normalizeAutoBuyProductId(productId: unknown): string {
  return String(productId || '').trim().toUpperCase();
}

export function buildAutoBuyInsertValues(input: {
  action: ExtensionAutoBuyAction;
  productId: string;
  messageId?: number | null;
  buyUrl?: string | null;
  label?: string | null;
}): [ExtensionAutoBuyAction, string, number | null, string | null, string | null] | null {
  const productId = normalizeAutoBuyProductId(input.productId);
  if (!productId) return null;
  const messageId = input.messageId != null && Number.isFinite(input.messageId)
    ? Math.trunc(input.messageId)
    : null;
  return [
    input.action,
    productId,
    messageId,
    input.buyUrl ? String(input.buyUrl).slice(0, 2000) : null,
    input.label ? String(input.label).slice(0, 300) : null,
  ];
}

export function mapAutoBuyEventRow(row: {
  id: unknown;
  action?: unknown;
  productId?: unknown;
  messageId?: unknown;
  buyUrl?: unknown;
  label?: unknown;
  createdAt?: unknown;
}): ExtensionAutoBuyEvent {
  return {
    id: Number(row.id),
    action: row.action === 'cancel' ? 'cancel' : 'buy',
    productId: String(row.productId || ''),
    messageId: row.messageId == null ? null : Number(row.messageId),
    buyUrl: row.buyUrl ? String(row.buyUrl) : '',
    label: row.label ? String(row.label) : '',
    createdAt: row.createdAt ? new Date(String(row.createdAt)).toISOString() : null,
  };
}

/** SSE wire format for EventSource `onmessage` (data JSON). */
export function formatAutoBuySseMessage(event: ExtensionAutoBuyEvent): string {
  return `id: ${event.id}\ndata: ${JSON.stringify(event)}\n\n`;
}

export function shouldCancelExtensionOnTelegramOutcome(_sent: boolean): boolean {
  return EXTENSION_AUTO_BUY_POLICY.cancelOnTelegramSkipOrFail;
}

export function shouldCancelExtensionOnFlickerRetract(ok: boolean): boolean {
  return EXTENSION_AUTO_BUY_POLICY.cancelOnFlickerRetractOk && ok;
}

/**
 * Buy on Alert picks: null = all (default), empty Set = none (Clear), else only ticked.
 * Mirrors extension `autoBuyListens`.
 */
export function autoBuyListens(
  allow: Set<string> | null,
  productId: string,
  catalogueSize = 0,
): boolean {
  const pid = normalizeAutoBuyProductId(productId);
  if (!pid) return false;
  if (allow === null) return true;
  if (!allow.size) return false;
  if (catalogueSize && allow.size >= catalogueSize) return true;
  return allow.has(pid);
}

/** Cancel match when either side lacks messageId → productId (requirements). */
export function sameAutoBuyEvent(
  event: { messageId?: number | null; productId?: string | null },
  current: { messageId?: number | null; productId?: string | null } | null,
): boolean {
  if (!current || !event) return false;
  if (event.messageId != null && current.messageId != null) {
    return Number(event.messageId) === Number(current.messageId);
  }
  return normalizeAutoBuyProductId(event.productId) === normalizeAutoBuyProductId(current.productId);
}

export function assertProbeNotifyPhaseOrder(phases: ProbeNotifyPhase[]): void {
  let expectIdx = 0;
  for (const phase of phases) {
    const at = PROBE_NOTIFY_PHASE_ORDER.indexOf(phase);
    if (at < 0) throw new Error(`unknown phase ${phase}`);
    if (at < expectIdx) {
      throw new Error(`phase order regression: ${phase} after earlier phase`);
    }
    expectIdx = at;
  }
}
