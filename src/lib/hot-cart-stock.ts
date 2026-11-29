/**
 * Pure helpers for Hot guest-cart stock workers (unit-tested).
 * Script: scripts/hot-cart-stock-workers.ts
 */

export const HOT_CART_WORKER_MAX = 15;

export type HotCartOutcome = 'in' | 'oos' | 'http_429' | 'status_429' | 'http_other' | 'missing_entry' | 'parse_err';

export function clampHotWorkerCount(n: number, max = HOT_CART_WORKER_MAX): number {
  if (!Number.isFinite(n)) return 1;
  return Math.min(max, Math.max(1, Math.trunc(n)));
}

export function workerIdsForCount(n: number, max = HOT_CART_WORKER_MAX): string[] {
  const count = clampHotWorkerCount(n, max);
  return Array.from({ length: count }, (_, i) => `worker-${i + 1}`);
}

/** True when `ps`/cmdline looks like this script (safe --stop guard). */
export function isHotCartWorkerProcessCommand(command: string | null | undefined): boolean {
  const c = (command || '').toLowerCase();
  if (!c.trim()) return false;
  return c.includes('hot-cart-stock-workers');
}

/**
 * After extension auto-buy publish succeeds, never clear the notify claim on TG failure —
 * otherwise the ~2s loop re-claims and re-publishes buy events.
 */
export function shouldClearNotifyClaimOnTelegramFail(autoBuyPublished: boolean): boolean {
  return !autoBuyPublished;
}

export type DbAlertGateInput = {
  hasBanner: boolean;
  eligible: boolean;
  scanNotify: boolean;
  seller: string | null | undefined;
  isBrillare: boolean;
};

export type DbAlertGateReason =
  | 'ok'
  | 'no_banner'
  | 'not_eligible'
  | 'scan_notify_off'
  | 'brillare'
  | 'no_seller';

export function decideDbAlertGate(input: DbAlertGateInput): { ok: boolean; reason: DbAlertGateReason } {
  if (!input.hasBanner) return { ok: false, reason: 'no_banner' };
  if (!input.eligible) return { ok: false, reason: 'not_eligible' };
  if (!input.scanNotify) return { ok: false, reason: 'scan_notify_off' };
  if (input.isBrillare) return { ok: false, reason: 'brillare' };
  if (!String(input.seller || '').trim()) return { ok: false, reason: 'no_seller' };
  return { ok: true, reason: 'ok' };
}

export function classifyCartHttpResponse(input: {
  httpStatus: number;
  body: unknown;
  listingId: string;
}): { outcome: HotCartOutcome; errorCode: string | null } {
  if (input.httpStatus === 429) return { outcome: 'http_429', errorCode: null };
  if (input.body == null || typeof input.body !== 'object') {
    return { outcome: 'parse_err', errorCode: null };
  }
  const data = input.body as Record<string, any>;
  if (data.STATUS_CODE === 429) return { outcome: 'status_429', errorCode: null };
  if (input.httpStatus !== 200) return { outcome: 'http_other', errorCode: null };
  const entry = data?.RESPONSE?.cartResponse?.[input.listingId];
  if (!entry || typeof entry !== 'object') {
    return { outcome: 'missing_entry', errorCode: null };
  }
  if (entry.presentInCart === true) return { outcome: 'in', errorCode: null };
  const errorCode = entry.errorCode != null ? String(entry.errorCode) : null;
  return { outcome: 'oos', errorCode };
}

/** 429 / transport / parse → never treat as stock signal. */
export function isCartSkipOutcome(outcome: HotCartOutcome): boolean {
  return outcome === 'http_429'
    || outcome === 'status_429'
    || outcome === 'http_other'
    || outcome === 'missing_entry'
    || outcome === 'parse_err';
}
