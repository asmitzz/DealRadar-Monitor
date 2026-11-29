/**
 * Pure helpers for Hot guest-cart stock workers (unit-tested).
 * Script: scripts/hot-cart-stock-workers.ts
 * Cookie `.env` fallback lives in `hot-cart-stock-cookie.ts` (server/script only).
 */

export const HOT_CART_WORKER_MAX = 15;
export const HOT_CART_REPORT_FILE = '.dealradar/hot-cart-stock-workers.json';
export const HOT_CART_PID_FILE = '.dealradar/hot-cart-stock-workers.pid';
/** UI treats report older than this as stopped/stale. */
export const HOT_CART_STALE_MS = 90_000;

export type HotCartSkuReport = {
  productId: string;
  listingId: string;
  title: string | null;
  lastOutcome: 'in' | 'oos' | '429' | 'err' | 'unknown';
  lastMs: number | null;
  lastAt: string | null;
  inCount: number;
  oosCount: number;
  r429Count: number;
  errCount: number;
  lastSkipReason: string | null;
  /** Catalogue decorate (API) — not required in worker JSON. */
  imageUrl?: string | null;
  extrapeUrl?: string | null;
  earnlyUrl?: string | null;
};

export type HotCartShardReport = {
  worker: string;
  products: number;
  concurrency: number;
  skus: HotCartSkuReport[];
};

export type HotCartReport = {
  status: 'running' | 'stopped' | 'idle';
  updatedAt: string | null;
  startedAt: string | null;
  intervalMs: number;
  guest: boolean;
  dryRun: boolean;
  workers: number;
  pid: number | null;
  stats: {
    ok: number;
    oos: number;
    r429: number;
    err: number;
    tg: number;
  };
  shards: HotCartShardReport[];
};

export function emptyHotCartReport(): HotCartReport {
  return {
    status: 'idle',
    updatedAt: null,
    startedAt: null,
    intervalMs: 2000,
    guest: true,
    dryRun: false,
    workers: 0,
    pid: null,
    stats: { ok: 0, oos: 0, r429: 0, err: 0, tg: 0 },
    shards: [],
  };
}

export function resolveHotCartReportStatus(
  report: HotCartReport,
  nowMs = Date.now(),
  staleMs = HOT_CART_STALE_MS,
): HotCartReport['status'] {
  if (report.status === 'stopped') return 'stopped';
  if (!report.updatedAt) return report.status === 'running' ? 'running' : 'idle';
  const age = nowMs - Date.parse(report.updatedAt);
  if (!Number.isFinite(age) || age > staleMs) return 'stopped';
  return report.status === 'running' ? 'running' : report.status;
}

/** UI label: worker-1..5 = Hot N (shard convention), not SuperCoins %. */
export function hotCartWorkerLabel(worker: string): string {
  const match = /^worker-(\d+)$/i.exec(worker);
  if (!match) return worker;
  const n = Number(match[1]);
  if (n >= 1 && n <= 15) return `Hot ${n}`;
  if (n >= 16 && n <= 19) return `Rest ${n - 15}`;
  return `Worker ${n}`;
}

export function decorateHotCartReport(
  report: HotCartReport,
  catalog: Array<{
    productId: string;
    imageUrl: string | null;
    extrapeUrl: string | null;
    earnlyUrl: string | null;
    title: string | null;
  }>,
): HotCartReport {
  const byId = new Map(catalog.map(item => [item.productId, item]));
  return {
    ...report,
    shards: report.shards.map(shard => ({
      ...shard,
      skus: shard.skus.map(sku => {
        const meta = byId.get(sku.productId);
        return {
          ...sku,
          title: sku.title || meta?.title || sku.title,
          imageUrl: meta?.imageUrl ?? sku.imageUrl ?? null,
          extrapeUrl: meta?.extrapeUrl ?? sku.extrapeUrl ?? null,
          earnlyUrl: meta?.earnlyUrl ?? sku.earnlyUrl ?? null,
        };
      }),
    })),
  };
}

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

/** Cart OOS → TG caption edit only when a live stock alert stamp exists. */
export function shouldAttemptHotCartOosEdit(input: {
  lastTelegramMessageId: number | null | undefined;
  lastStockNotifiedAt: string | null | undefined;
}): boolean {
  if (input.lastTelegramMessageId == null || !Number.isFinite(Number(input.lastTelegramMessageId))) {
    return false;
  }
  if (!input.lastStockNotifiedAt) return false;
  return Number.isFinite(Date.parse(input.lastStockNotifiedAt));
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

/** `worker-3` → env `WORKER_COOKIE_3`. */
export function workerCookieEnvKey(worker: string): string | null {
  const match = /^worker-(\d+)$/i.exec(String(worker || '').trim());
  if (!match) return null;
  return `WORKER_COOKIE_${match[1]}`;
}

/** Truncated `T=…` shells are not usable Flipkart sessions. */
export function isLikelyValidFlipkartCookie(cookie: string | null | undefined): boolean {
  const value = String(cookie || '').trim();
  if (value.length < 80) return false;
  return value.includes(';');
}

/** CART_REMOVE only when this OOS check itself used a logged-in cookie (not after guest fallback). */
export function shouldCartRemoveOnOos(usedCookieForThisCheck: boolean): boolean {
  return usedCookieForThisCheck;
}
