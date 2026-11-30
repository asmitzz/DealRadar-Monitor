import {
  deriveSuperCoinPercentage,
  matchSuperCoinBanner,
  readProductHtmlOffer,
} from './flipkart-supercoins';

/** Same bar as Manual SuperCoins eligibility: cashback must be strictly more than half the price. */
export const AVAILABILITY_BANNER_MIN_PERCENT = 50;

export const AVAILABILITY_PROBE_FILE = '.dealradar/manual-supercoin-availability-probe.json';
export const AVAILABILITY_PROBE_PID = '.dealradar/manual-supercoin-availability-probe.pid';

/** Hot 1-SKU shards worker-1..15 + rest catalogue split across worker-16..19. */
export const AVAILABILITY_PROBE_WORKER_COUNT = 19;
/** First rest shard index (1-based worker number). */
export const AVAILABILITY_PROBE_REST_WORKER_START = 16;

export const AVAILABILITY_PROBE_WORKERS = [
  'worker-1', 'worker-2', 'worker-3', 'worker-4',
  'worker-5', 'worker-6', 'worker-7', 'worker-8',
  'worker-9', 'worker-10', 'worker-11', 'worker-12',
  'worker-13', 'worker-14', 'worker-15', 'worker-16',
  'worker-17', 'worker-18', 'worker-19',
] as const;

export type AvailabilityProbeWorkerId = (typeof AVAILABILITY_PROBE_WORKERS)[number];

export const AVAILABILITY_PROBE_REST_WORKERS = [
  'worker-16', 'worker-17', 'worker-18', 'worker-19',
] as const satisfies readonly AvailabilityProbeWorkerId[];

/** Hot-band shards (cart stock path). Rest probes also page_fetch a hash share of these. */
export const AVAILABILITY_PROBE_HOT_WORKERS = [
  'worker-1', 'worker-2', 'worker-3', 'worker-4',
  'worker-5', 'worker-6', 'worker-7', 'worker-8',
  'worker-9', 'worker-10', 'worker-11', 'worker-12',
  'worker-13', 'worker-14', 'worker-15',
] as const satisfies readonly AvailabilityProbeWorkerId[];

export function isAvailabilityProbeWorkerId(value: unknown): value is AvailabilityProbeWorkerId {
  return typeof value === 'string'
    && (AVAILABILITY_PROBE_WORKERS as readonly string[]).includes(value);
}

export function isAvailabilityProbeRestWorker(
  value: string | null | undefined,
): value is (typeof AVAILABILITY_PROBE_REST_WORKERS)[number] {
  return typeof value === 'string'
    && (AVAILABILITY_PROBE_REST_WORKERS as readonly string[]).includes(value);
}

export function isAvailabilityProbeHotWorker(value: string | null | undefined): boolean {
  return typeof value === 'string'
    && (AVAILABILITY_PROBE_HOT_WORKERS as readonly string[]).includes(value);
}

/** Rest shard index 0..3 for worker-16..19; null if not a Rest worker. */
export function restWorkerShareIndex(worker: string | null | undefined): number | null {
  if (!isAvailabilityProbeRestWorker(worker)) return null;
  return Number(worker.slice('worker-'.length)) - AVAILABILITY_PROBE_REST_WORKER_START;
}

/**
 * Stable 0..(restShardCount-1) bucket for Hot SKUs so Rest probes share the Hot band
 * without moving `probe_worker` (cart stays on Hot).
 */
export function hotSkuRestShareIndex(
  productId: string,
  restShardCount = AVAILABILITY_PROBE_REST_WORKERS.length,
): number {
  const id = String(productId || '').trim().toUpperCase();
  let hash = 0;
  for (let i = 0; i < id.length; i += 1) {
    hash = ((hash << 5) - hash + id.charCodeAt(i)) | 0;
  }
  const n = Math.max(1, Math.trunc(restShardCount) || 1);
  return Math.abs(hash) % n;
}

export function hotWatchBelongsToRestShare(
  productId: string,
  restWorker: string | null | undefined,
): boolean {
  const share = restWorkerShareIndex(restWorker);
  if (share === null) return false;
  return hotSkuRestShareIndex(productId) === share;
}

/** Keep Hot watches whose productId hashes to this Rest shard. */
export function filterHotWatchesForRestShare<T extends { productId: string }>(
  watches: T[],
  restWorker: string | null | undefined,
): T[] {
  if (!isAvailabilityProbeRestWorker(restWorker)) return [];
  return watches.filter(watch => hotWatchBelongsToRestShare(watch.productId, restWorker));
}

/** Merge Rest-owned + Hot-share lists; first occurrence wins. */
export function mergeProbeWatchListsByProductId<T extends { productId: string }>(
  owned: T[],
  shared: T[],
): T[] {
  const seen = new Set<string>();
  const out: T[] = [];
  for (const watch of [...owned, ...shared]) {
    const id = String(watch.productId || '').trim().toUpperCase();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    out.push(watch);
  }
  return out;
}

/** When off (default), the loop probes only — no Telegram. */
export function availabilityProbeTelegramEnabled(env: NodeJS.ProcessEnv = process.env) {
  const raw = (env.AVAILABILITY_PROBE_TELEGRAM ?? 'off').trim().toLowerCase();
  return raw === '1' || raw === 'true' || raw === 'on' || raw === 'yes';
}

/**
 * Shard id for this process. Empty / unset = load all watches (legacy single probe).
 * pm2 probes should pass `--worker=worker-1|…|worker-19` (CLI); do not put this in shared `.env`.
 */
export function availabilityProbeWorkerId(
  env: NodeJS.ProcessEnv = process.env,
): AvailabilityProbeWorkerId | null {
  const raw = (env.AVAILABILITY_PROBE_WORKER ?? '').trim().toLowerCase();
  if (!raw) return null;
  const normalized = raw.startsWith('worker-') ? raw : `worker-${raw}`;
  if (isAvailabilityProbeWorkerId(normalized)) return normalized;
  throw new Error(
    `Invalid AVAILABILITY_PROBE_WORKER=${raw} (use worker-1…worker-19 or empty)`,
  );
}

/** Per-worker report/pid paths so two probes do not clobber each other. */
export function availabilityProbePaths(worker: AvailabilityProbeWorkerId | null = null) {
  if (!worker) {
    return { reportFile: AVAILABILITY_PROBE_FILE, pidFile: AVAILABILITY_PROBE_PID };
  }
  return {
    reportFile: `.dealradar/manual-supercoin-availability-probe.${worker}.json`,
    pidFile: `.dealradar/manual-supercoin-availability-probe.${worker}.pid`,
  };
}

const ACTION_RE = /"productActionButtonType"\s*:\s*"([^"]+)"/g;
/** Prefer buy-box widgets — recommendation slots can embed stray BUY_NOW / NOTIFY_ME. */
const BUYBOX_ACTION_RE = /"productActionButtonData_\d+"\s*:\s*\{[\s\S]{0,500}?"productActionButtonType"\s*:\s*"([^"]+)"/g;

export type AddressControl = 'Change' | 'Select delivery location';

/** CTA types from productActionButtonData_* when present; else any productActionButtonType. */
export function buyboxActionTypes(raw: string): Set<string> {
  const scoped = new Set<string>();
  for (const match of (raw || '').matchAll(BUYBOX_ACTION_RE)) {
    if (match[1]) scoped.add(match[1]);
  }
  if (scoped.size > 0) return scoped;
  const fallback = new Set<string>();
  for (const match of (raw || '').matchAll(ACTION_RE)) {
    if (match[1]) fallback.add(match[1]);
  }
  return fallback;
}

export type AvailabilityProbeRow = {
  productId: string;
  label: string;
  title: string | null;
  productUrl: string;
  extrapeUrl: string | null;
  earnlyUrl: string | null;
  seller: string | null;
  banner: boolean;
  bannerText: string | null;
  notify: boolean;
  /** Saved-address Change control. "Select delivery location" is a different button. */
  changeAddress: boolean;
  addressControl: AddressControl | null;
  /** Banner is on and the buy box is not Notify me — listing is buyable somewhere. */
  availableSomewhere: boolean;
  ms: number | null;
  error: string | null;
  imageUrl?: string | null;
  /** False when catalogue scan alerts are muted for this product. */
  scanNotify?: boolean;
  /** True when Telegram needs 3 consecutive buyable passes. */
  notifyDebounce?: boolean;
  /** Shown when alerts are off, so the row stays even if the live probe skipped it. */
  alertsPaused?: boolean;
};

export type AvailabilityProbeStatus = 'idle' | 'running' | 'done' | 'error' | 'stopped';

/** Watch assigned to a probe shard (Hot UI: photo + product link). */
export type AvailabilityProbeAssignedWatch = {
  productId: string;
  label: string;
  productUrl: string;
  imageUrl: string | null;
};

/** Per-shard progress for dual-worker UI. */
export type AvailabilityProbeWorkerProgress = {
  worker: AvailabilityProbeWorkerId | 'legacy';
  status: AvailabilityProbeStatus;
  pass: number;
  done: number;
  total: number;
  current: string | null;
  error: string | null;
  /** Watches currently assigned to this shard (from live report rows). */
  assigned: AvailabilityProbeAssignedWatch[];
};

export type AvailabilityProbeReport = {
  status: AvailabilityProbeStatus;
  startedAt: string | null;
  finishedAt: string | null;
  pass: number;
  done: number;
  total: number;
  current: string | null;
  error: string | null;
  rows: AvailabilityProbeRow[];
  /** Set on shard report files when AVAILABILITY_PROBE_WORKER is set. */
  worker?: AvailabilityProbeWorkerId | null;
  /** Present after merge when one or more shard/legacy reports were combined. */
  workers?: AvailabilityProbeWorkerProgress[];
  /** Bumped on every report save — used to detect hard-killed "running" shards. */
  updatedAt?: string | null;
  /** Ops hint when dual mode is incomplete (e.g. `incomplete_shards:worker-2`). */
  warning?: string | null;
};

/** Treat `running` as dead when updatedAt is older than this (hard kill / hung writer). */
export const AVAILABILITY_PROBE_STALE_MS = 90_000;

export function emptyAvailabilityProbeReport(): AvailabilityProbeReport {
  return {
    status: 'idle',
    startedAt: null,
    finishedAt: null,
    pass: 0,
    done: 0,
    total: 0,
    current: null,
    error: null,
    rows: [],
  };
}

export function assignedWatchesFromRows(
  rows: AvailabilityProbeRow[] | undefined,
): AvailabilityProbeAssignedWatch[] {
  if (!rows?.length) return [];
  const seen = new Set<string>();
  const assigned: AvailabilityProbeAssignedWatch[] = [];
  for (const row of rows) {
    const productId = String(row.productId || '').trim().toUpperCase();
    if (!productId || seen.has(productId)) continue;
    seen.add(productId);
    const label = String(row.title || row.label || productId).trim() || productId;
    assigned.push({
      productId,
      label,
      productUrl: String(row.productUrl || '').trim(),
      imageUrl: row.imageUrl ?? null,
    });
  }
  return assigned;
}

/** Fill assigned image/url from decorated catalogue rows (merge may lack images). */
export function enrichAvailabilityProbeWorkerAssigned(
  report: AvailabilityProbeReport,
): AvailabilityProbeReport {
  if (!report.workers?.length) return report;
  const byId = new Map(
    report.rows.map(row => [String(row.productId || '').trim().toUpperCase(), row]),
  );
  return {
    ...report,
    workers: report.workers.map(worker => ({
      ...worker,
      assigned: (worker.assigned ?? []).map(item => {
        const meta = byId.get(item.productId);
        if (!meta) return item;
        return {
          productId: item.productId,
          label: String(meta.title || meta.label || item.label).trim() || item.label,
          productUrl: String(meta.productUrl || item.productUrl || '').trim(),
          imageUrl: meta.imageUrl ?? item.imageUrl ?? null,
        };
      }),
    })),
  };
}

function workerProgressFromReport(
  report: AvailabilityProbeReport,
  fallback: AvailabilityProbeWorkerId | 'legacy' = 'legacy',
): AvailabilityProbeWorkerProgress {
  const worker = isAvailabilityProbeWorkerId(report.worker)
    ? report.worker
    : fallback;
  return {
    worker,
    status: report.status,
    pass: report.pass || 0,
    done: report.done || 0,
    total: report.total || 0,
    current: report.current ?? null,
    error: report.error ?? null,
    assigned: assignedWatchesFromRows(report.rows),
  };
}

function emptyWorkerProgress(worker: AvailabilityProbeWorkerId): AvailabilityProbeWorkerProgress {
  return {
    worker,
    status: 'stopped',
    pass: 0,
    done: 0,
    total: 0,
    current: null,
    error: null,
    assigned: [],
  };
}

/** Always show all expected worker slots when any shard report is present. */
export function padAvailabilityProbeWorkers(
  workers: AvailabilityProbeWorkerProgress[],
): AvailabilityProbeWorkerProgress[] {
  const byWorker = new Map(
    workers
      .filter(worker => isAvailabilityProbeWorkerId(worker.worker))
      .map(worker => [worker.worker, worker]),
  );
  if (!byWorker.size) return workers;
  return AVAILABILITY_PROBE_WORKERS.map(
    id => byWorker.get(id) ?? emptyWorkerProgress(id),
  );
}

/** Infer worker id from report path (`…worker-1.json`). */
export function availabilityProbeWorkerFromPath(filePath: string): AvailabilityProbeWorkerId | null {
  const match = /availability-probe\.(worker-\d+)\.json$/i.exec(filePath.replace(/\\/g, '/'));
  if (!match) return null;
  return isAvailabilityProbeWorkerId(match[1]) ? match[1] : null;
}

/**
 * Coerce stale `running` → `stopped` when updatedAt is present and too old.
 * Reports without updatedAt are left alone (pre-heartbeat files; use PID checks locally).
 */
export function markStaleAvailabilityProbeReport(
  report: AvailabilityProbeReport,
  nowMs = Date.now(),
  maxAgeMs = AVAILABILITY_PROBE_STALE_MS,
): AvailabilityProbeReport {
  if (report.status !== 'running') return report;
  if (!report.updatedAt) return report;
  const updatedMs = Date.parse(report.updatedAt);
  if (!Number.isFinite(updatedMs) || nowMs - updatedMs <= maxAgeMs) return report;
  return {
    ...report,
    status: 'stopped',
    current: null,
  };
}

/**
 * Dual UI path only when both worker reports exist.
 * A lone leftover shard must not mask a live legacy monolith.
 */
export function resolveAvailabilityProbeReports(input: {
  shards: AvailabilityProbeReport[];
  legacy: AvailabilityProbeReport | null;
  nowMs?: number;
}): AvailabilityProbeReport {
  const nowMs = input.nowMs ?? Date.now();
  const byWorker = new Map<AvailabilityProbeWorkerId, AvailabilityProbeReport>();
  for (const report of input.shards) {
    const worker = report.worker;
    if (!isAvailabilityProbeWorkerId(worker)) continue;
    byWorker.set(worker, markStaleAvailabilityProbeReport(report, nowMs));
  }
  // Prefer multi-shard merge when 2+ shard reports exist. A lone leftover shard
  // must not mask a live legacy monolith.
  if (byWorker.size >= 2) {
    const merged = mergeAvailabilityProbeReports([...byWorker.values()]);
    // Only warn when a shard that still has catalogue work is not live (dead PID /
    // stale heartbeat). Idle leftovers (total=0) from deleted hot shards must not
    // flash incomplete_shards — common after shrinking Hot 15→5.
    const stopped = [...byWorker.values()]
      .filter(report => report.status !== 'running' && (report.total || 0) > 0)
      .map(report => report.worker)
      .filter((worker): worker is AvailabilityProbeWorkerId => isAvailabilityProbeWorkerId(worker));
    const anyRunning = [...byWorker.values()].some(report => report.status === 'running');
    if (stopped.length && anyRunning) {
      return { ...merged, warning: `incomplete_shards:${stopped.join(',')}` };
    }
    return merged;
  }

  if (input.legacy) {
    return markStaleAvailabilityProbeReport(input.legacy, nowMs);
  }

  // Lone shard without legacy: show progress, but skip the incomplete warning —
  // a single missing sibling is often a transient JSON read during save.
  const only = [...byWorker.values()][0];
  if (!only) return emptyAvailabilityProbeReport();
  const merged = mergeAvailabilityProbeReports([only]);
  return {
    ...merged,
    workers: padAvailabilityProbeWorkers(merged.workers ?? [workerProgressFromReport(only)]),
  };
}

/** Merge shard reports for the UI (VM SSH / local). */
export function mergeAvailabilityProbeReports(
  reports: AvailabilityProbeReport[],
): AvailabilityProbeReport {
  const live = reports.filter(report => report && Array.isArray(report.rows));
  if (!live.length) return emptyAvailabilityProbeReport();
  const byId = new Map<string, AvailabilityProbeRow>();
  for (const report of live) {
    for (const row of report.rows) {
      if (row?.productId) byId.set(row.productId, row);
    }
  }
  const running = live.some(report => report.status === 'running');
  const errored = live.find(report => report.status === 'error');
  // Prefer live operation over partial shard failure (sibling may still be scanning).
  const status = running
    ? 'running'
    : errored
      ? 'error'
      : (live[0]?.status ?? 'idle');
  // Min pass ≈ completed full cycles across shards that actually have work.
  // Idle empty shards (total=0) must not pin merged pass at 0.
  const probing = live.filter(report => (report.total || 0) > 0);
  const passes = (probing.length ? probing : live).map(report => report.pass || 0);
  const pass = passes.length ? Math.min(...passes) : 0;
  const done = live.reduce((sum, report) => sum + (report.done || 0), 0);
  const total = live.reduce((sum, report) => sum + (report.total || 0), 0);
  const startedAt = live
    .map(report => report.startedAt)
    .filter((value): value is string => Boolean(value))
    .sort()[0] ?? null;
  const finishedAt = running
    ? null
    : live
      .map(report => report.finishedAt)
      .filter((value): value is string => Boolean(value))
      .sort()
      .at(-1) ?? null;
  const updatedAt = live
    .map(report => report.updatedAt)
    .filter((value): value is string => Boolean(value))
    .sort()
    .at(-1) ?? null;
  const rawWorkers = live.map(report => workerProgressFromReport(report));
  const sharded = rawWorkers.some(worker => isAvailabilityProbeWorkerId(worker.worker));
  const workers = sharded ? padAvailabilityProbeWorkers(rawWorkers) : undefined;
  return {
    status,
    startedAt,
    finishedAt,
    pass,
    done,
    total,
    current: live.find(report => report.status === 'running' && report.current)?.current
      ?? live.find(report => report.current)?.current
      ?? null,
    error: status === 'error' ? (errored?.error ?? null) : null,
    rows: [...byId.values()],
    workers,
    updatedAt,
  };
}

const ADDRESS_LABEL_RE = /"text"\s*:\s*"(Select delivery location|Change)"/g;

/** Delivery-strip label only. Exchange copy ("Change pincode…") is a different control. */
export function readAddressControl(html: string): AddressControl | null {
  for (const match of html.matchAll(ADDRESS_LABEL_RE)) {
    const after = html.slice(match.index ?? 0, (match.index ?? 0) + 800);
    const onDeliveryStrip = after.includes('default_fk_pp_delivery')
      || after.includes('user-address-v3')
      || after.includes('DELIVERY_ADDRESS_SELECTION');
    if (!onDeliveryStrip) continue;
    return match[1] === 'Change' ? 'Change' : 'Select delivery location';
  }
  return null;
}

export function readAvailabilitySignals(html: string): {
  banner: boolean;
  bannerText: string | null;
  notify: boolean;
  changeAddress: boolean;
  addressControl: AddressControl | null;
} {
  const bannerMatch = matchSuperCoinBanner(html);
  const offer = readProductHtmlOffer(html);
  const percentage = deriveSuperCoinPercentage(offer.coinAmount, offer.price);
  const banner = Boolean(
    bannerMatch
    && percentage != null
    && percentage > AVAILABILITY_BANNER_MIN_PERCENT,
  );
  const actions = buyboxActionTypes(html);
  const notify = [...actions].some(action => action.startsWith('NOTIFY_ME'));
  const addressControl = readAddressControl(html);
  // Strip "Change" OR buy-box CHANGE_ADDRESS (same as Python page/fetch stock).
  const changeAddress = addressControl === 'Change' || actions.has('CHANGE_ADDRESS');
  return {
    banner,
    bannerText: banner ? (bannerMatch?.[0] ?? null) : null,
    notify,
    changeAddress,
    addressControl: changeAddress && !addressControl ? 'Change' : addressControl,
  };
}

/** Available when SuperCoins cashback is over 50% and Notify Me is not showing. Change address does not block this. */
export function isAvailableSomewhere(signals: {
  banner: boolean;
  notify: boolean;
}) {
  return signals.banner && !signals.notify;
}

/** Buy-box shows a purchase CTA (not only Notify Me). */
export function hasBuyBoxPurchaseCta(raw: string): boolean {
  const actions = buyboxActionTypes(raw);
  return [...actions].some(
    (action) => action === 'BUY_NOW'
      || action === 'ADD_TO_CART'
      || action === 'CART_ADD'
      || /^BUY_/i.test(action),
  );
}

/**
 * Pid-only buy-box is purchaseable but missing high-SC banner → try other lids
 * for this pass only (do not persist lid / seller lock).
 * Gate: buy CTA present + Notify Me absent + no high-SC banner.
 */
export function shouldProbeAlternateListings(
  signals: { banner: boolean; notify: boolean },
  raw: string,
): boolean {
  return !signals.banner && !signals.notify && hasBuyBoxPurchaseCta(raw);
}

/** Listing ids for this pid embedded in page/fetch or sellers HTML (`LST{pid}…`). */
export function collectProductListingIds(blob: string, productId: string): string[] {
  const pid = productId.trim().toUpperCase();
  if (!/^[A-Z0-9]{16}$/.test(pid)) return [];
  const found = new Set<string>();
  const embedded = new RegExp(`LST${pid}[A-Z0-9]+`, 'gi');
  for (const match of blob.matchAll(embedded)) {
    found.add(match[0].toUpperCase());
  }
  const query = new RegExp(`[?&]lid=(LST${pid}[A-Z0-9]+)`, 'gi');
  for (const match of blob.matchAll(query)) {
    found.add(match[1].toUpperCase());
  }
  return [...found];
}

/**
 * Current buy-box lid already shown on the pid-only seed page (first `lid=LST{pid}…`).
 * Alt-lid probes should skip this — we already fetched that buy-box via pid-only.
 */
export function primaryListingIdFromProductHtml(blob: string, productId: string): string | null {
  const pid = productId.trim().toUpperCase();
  if (!/^[A-Z0-9]{16}$/.test(pid)) return null;
  const match = blob.match(new RegExp(`[?&]lid=(LST${pid}[A-Z0-9]+)`, 'i'));
  return match?.[1]?.toUpperCase() ?? null;
}

/**
 * DB/watch listing_id that belongs to this pid (`LST{pid}…`), else null.
 */
export function normalizeWatchListingId(
  productId: string,
  raw: string | null | undefined,
): string | null {
  const pid = productId.trim().toUpperCase();
  if (!/^[A-Z0-9]{16}$/.test(pid)) return null;
  const key = String(raw || '').trim().toUpperCase();
  if (!key.startsWith(`LST${pid}`)) return null;
  return key;
}

/**
 * Deduped alt lids for this pass: preferred (stored) first, then seed + sellers,
 * excluding the seed buy-box lid already covered by pid-only.
 * Preferred lids are never persisted as a sticky primary fetch — this pass only.
 *
 * When `preferredOnly` is set, returns at most the validated preferred lids
 * (still excluding the seed buy-box lid). No seed/seller leakage.
 */
export function orderAlternateListingIds(input: {
  productId: string;
  seedHtml: string;
  sellerLids?: string[];
  /** Stored watch listing_id — tried before page/sellers discovery. */
  preferredListingIds?: string[] | null;
  /** Only emit validated preferred lids (no seed/seller append). */
  preferredOnly?: boolean;
}): string[] {
  const pid = input.productId.trim().toUpperCase();
  const exclude = primaryListingIdFromProductHtml(input.seedHtml, input.productId);
  const preferred: string[] = [];
  for (const raw of input.preferredListingIds ?? []) {
    const key = normalizeWatchListingId(pid, raw);
    if (!key) continue;
    preferred.push(key);
  }
  const seedLids = input.preferredOnly
    ? []
    : collectProductListingIds(input.seedHtml, input.productId);
  const sellerLids = input.preferredOnly ? [] : (input.sellerLids ?? []);
  const ordered: string[] = [];
  const seen = new Set<string>();
  for (const lid of [...preferred, ...seedLids, ...sellerLids]) {
    const key = lid.trim().toUpperCase();
    if (!key || seen.has(key)) continue;
    if (exclude && key === exclude) continue;
    seen.add(key);
    ordered.push(key);
  }
  return ordered;
}

/** Default cap on alternate-lid PDP probes per SKU per pass. */
export function availabilityProbeAlternateLidLimit(env: NodeJS.ProcessEnv = process.env) {
  const raw = Number(env.AVAILABILITY_PROBE_ALT_LIDS ?? '4');
  if (!Number.isFinite(raw) || raw <= 0) return 4;
  return Math.max(1, Math.min(8, Math.trunc(raw)));
}
