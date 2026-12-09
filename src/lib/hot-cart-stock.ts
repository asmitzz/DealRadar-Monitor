/**
 * Pure helpers for Hot guest-cart stock workers (unit-tested).
 * Script: scripts/hot-cart-stock-workers.ts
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

/**
 * Parse `--shard-concurrency=worker-1:16` (repeatable / comma-separated) into a map.
 * Invalid tokens are skipped. Concurrency clamped to 1..64.
 */
export function parseShardConcurrencyMap(
  rawArgs: readonly string[],
  maxConcurrency = 64,
): Map<string, number> {
  const out = new Map<string, number>();
  const chunks: string[] = [];
  for (const arg of rawArgs) {
    if (!arg.startsWith('--shard-concurrency=')) continue;
    const value = arg.slice('--shard-concurrency='.length).trim();
    if (!value) continue;
    for (const part of value.split(',')) {
      const piece = part.trim();
      if (piece) chunks.push(piece);
    }
  }
  for (const chunk of chunks) {
    const m = /^worker-(\d+):(\d+)$/i.exec(chunk);
    if (!m) continue;
    const worker = `worker-${Number(m[1])}`;
    const n = Number(m[2]);
    if (!Number.isFinite(n)) continue;
    out.set(worker, Math.min(maxConcurrency, Math.max(1, Math.trunc(n))));
  }
  return out;
}

/** Per-shard cart concurrency; default 1 (sequential). */
export function concurrencyForWorker(
  worker: string,
  overrides: ReadonlyMap<string, number> | null | undefined,
  fallback = 1,
): number {
  const n = overrides?.get(worker);
  if (n == null || !Number.isFinite(n)) return Math.max(1, Math.trunc(fallback) || 1);
  return Math.max(1, Math.trunc(n));
}

/** True when `ps`/cmdline looks like this script (safe --stop guard). */
export function isHotCartWorkerProcessCommand(command: string | null | undefined): boolean {
  const c = (command || '').toLowerCase();
  if (!c.trim()) return false;
  return c.includes('hot-cart-stock-workers');
}

/**
 * Cart TG fail → always clear claim so Rest can backup Telegram.
 * Re-buy spam is blocked by `buyPublishedThisWave`, not by keeping the claim.
 */
export function shouldClearNotifyClaimOnTelegramFail(_autoBuyPublished = false): boolean {
  return true;
}

/** Cart owns first_stock / restock only — not reminder / price_change. */
export function isHotCartPrimaryNotifyKind(
  kind: 'first_stock' | 'restock' | 'reminder' | 'price_change' | null | undefined,
): boolean {
  return kind === 'first_stock' || kind === 'restock';
}

/**
 * Publish buy once per IN wave. Skip reminders and skip if this wave already published
 * (claim lost / TG fail → Rest backup without re-spamming buy every ~2s).
 */
export function shouldPublishHotCartBuyEvent(input: {
  kind: 'first_stock' | 'restock' | 'reminder' | 'price_change' | null | undefined;
  buyPublishedThisWave: boolean;
}): boolean {
  if (!isHotCartPrimaryNotifyKind(input.kind)) return false;
  return !input.buyPublishedThisWave;
}

/**
 * Serialize fire-and-forget cart notify/edit work per productId so a slow TG
 * pass cannot overlap the next cart IN/OOS handler (duplicate auto-buy risk).
 */
export function chainHotCartPidWork(
  inflight: Map<string, Promise<void>>,
  productId: string,
  work: () => Promise<void>,
): Promise<void> {
  const pid = String(productId || '').trim().toUpperCase();
  if (!pid) return work().then(() => undefined, () => undefined);
  const prev = inflight.get(pid) ?? Promise.resolve();
  let entry!: Promise<void>;
  entry = prev
    .then(work, work)
    .then(() => undefined, () => undefined)
    .finally(() => {
      if (inflight.get(pid) === entry) inflight.delete(pid);
    });
  inflight.set(pid, entry);
  return entry;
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

/**
 * After cart calls flicker and gets `action: 'none'`, refresh DB:
 * stamp cleared → Rest (or peer) won OOS claim — clear buy wave for next restock.
 * stamp still set → transient claim miss; keep wave and retry later.
 */
export function didPeerWinHotCartOosEditClaim(dbLastStockNotifiedAt: string | null | undefined): boolean {
  return !dbLastStockNotifiedAt;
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

/**
 * Cheap pre-checks before paying for live page_fetch SC recheck on cart IN.
 * Banner/eligible come from live parse later — not DB.
 */
export function decideHotCartPreLiveBannerGate(input: {
  scanNotify: boolean;
  seller: string | null | undefined;
  isBrillare: boolean;
}): { ok: boolean; reason: Exclude<DbAlertGateReason, 'no_banner' | 'not_eligible'> } {
  if (!input.scanNotify) return { ok: false, reason: 'scan_notify_off' };
  if (input.isBrillare) return { ok: false, reason: 'brillare' };
  if (!String(input.seller || '').trim()) return { ok: false, reason: 'no_seller' };
  return { ok: true, reason: 'ok' };
}

/**
 * After a successful page/fetch parse on cart IN → TG path.
 * Alert only when the high-SC banner is present and Notify Me is not.
 */
export function decideHotCartLiveBannerGate(
  liveHighScBanner: boolean,
  notifyMe = false,
): {
  ok: boolean;
  reason: 'ok' | 'no_banner' | 'notify_me';
} {
  if (notifyMe) return { ok: false, reason: 'notify_me' };
  if (!liveHighScBanner) return { ok: false, reason: 'no_banner' };
  return { ok: true, reason: 'ok' };
}

/**
 * Logged-out page/fetch usually has no SuperCoins text → false "no banner".
 * Require a real Flipkart cookie before treating a miss as confident clear.
 */
export function isHotCartPageFetchCookieReady(cookie: string | null | undefined): boolean {
  const c = String(cookie || '').trim();
  // Truncated shell exports often keep only one name=value (no `;`).
  return c.length > 0 && c.includes(';');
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
