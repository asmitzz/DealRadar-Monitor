import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { db } from './db';
import { isBrillareManualSupercoinWatch, shouldRunManualSupercoinProductScan } from './manual-supercoin-notify';
import { listManualSupercoinWatches } from './manual-supercoin-watches';

export type ManualSupercoinScanJobStatus = 'queued' | 'leased' | 'done' | 'failed' | 'dead';

export type ManualSupercoinScanJob = {
  id: number;
  productId: string;
  status: ManualSupercoinScanJobStatus;
  scheduledAt: string;
  leasedBy: string | null;
  leaseExpiresAt: string | null;
  claimToken: string | null;
  attempts: number;
  maxAttempts: number;
  requiredWorker: 'mac' | 'vm' | null;
  lastError: string | null;
};

export type ManualSupercoinWorkerId = 'mac' | 'vm' | string;

const JOB_COLUMNS = `id,
  product_id AS "productId",
  status,
  scheduled_at AS "scheduledAt",
  leased_by AS "leasedBy",
  lease_expires_at AS "leaseExpiresAt",
  claim_token::text AS "claimToken",
  attempts,
  max_attempts AS "maxAttempts",
  required_worker AS "requiredWorker",
  last_error AS "lastError"`;

/**
 * Panel Scan / Stop while queue mode is on.
 * Scan must only enqueue. Stop must signal the loop. Never spawn an
 * unleased catalogue scan beside workers that already hold claim tokens.
 */
export function manualSupercoinPanelScanPlan(env: NodeJS.ProcessEnv = process.env) {
  const queue = manualSupercoinQueueModeEnabled(env);
  return {
    queue,
    spawnCatalogueScan: !queue,
    enqueueJobs: queue,
    stopSignalsLoop: queue,
  };
}

/** Queue mode is opt-in so the live classic scan-loop stays default. */
export function manualSupercoinQueueModeEnabled(env: NodeJS.ProcessEnv = process.env) {
  const raw = (env.MANUAL_SUPERCOIN_QUEUE_MODE || 'off').trim().toLowerCase();
  return raw === 'on' || raw === '1' || raw === 'true' || raw === 'queue';
}

/** Parse MANUAL_SUPERCOIN_QUEUE_MODE from .env text. Missing key is off. */
export function manualSupercoinQueueModeFromEnvText(text: string) {
  const match = text.match(/^MANUAL_SUPERCOIN_QUEUE_MODE=(.*)$/m);
  if (!match) return false;
  const value = match[1].trim().replace(/^['"]|['"]$/g, '');
  // Partial env object is fine — only QUEUE_MODE is read.
  return manualSupercoinQueueModeEnabled(
    { MANUAL_SUPERCOIN_QUEUE_MODE: value } as unknown as NodeJS.ProcessEnv,
  );
}

/**
 * Re-read the flag from .env and copy it onto process.env.
 * The scan loop calls this every cycle, so setting the flag to off takes
 * effect on the next pass without a new deploy. A missing file keeps the
 * current process value.
 */
export function refreshManualSupercoinQueueModeFromEnvFile(envPath = path.join(process.cwd(), '.env')) {
  try {
    const enabled = manualSupercoinQueueModeFromEnvText(readFileSync(envPath, 'utf8'));
    process.env.MANUAL_SUPERCOIN_QUEUE_MODE = enabled ? 'on' : 'off';
    return enabled;
  } catch {
    return manualSupercoinQueueModeEnabled();
  }
}

/**
 * What this process does when queue mode is on.
 * - all: enqueue + scan + send (VM only actually sends)
 * - scan: enqueue + scan, never send (Mac helper — keeps the queue moving if VM is down)
 * - worker: claim/scan only
 * - scheduler / sender: single duty
 */
export type ManualSupercoinQueueRole = 'all' | 'scan' | 'worker' | 'scheduler' | 'sender';

export function manualSupercoinQueueRole(env: NodeJS.ProcessEnv = process.env): ManualSupercoinQueueRole {
  const raw = (env.MANUAL_SUPERCOIN_QUEUE_ROLE || 'all').trim().toLowerCase();
  if (raw === 'scan' || raw === 'worker' || raw === 'scheduler' || raw === 'sender' || raw === 'all') return raw;
  return 'all';
}

export function manualSupercoinWorkerId(env: NodeJS.ProcessEnv = process.env): ManualSupercoinWorkerId {
  const raw = (env.MANUAL_SUPERCOIN_WORKER_ID || env.MANUAL_SUPERCOIN_RUN_SOURCE || '').trim().toLowerCase();
  if (raw) return raw;
  // Mac must not inherit the VM sender identity.
  return process.platform === 'darwin' ? 'mac' : 'vm';
}

export function manualSupercoinQueueDuties(env: NodeJS.ProcessEnv = process.env) {
  const role = manualSupercoinQueueRole(env);
  const workerId = manualSupercoinWorkerId(env);
  return {
    role,
    workerId,
    enqueue: role === 'all' || role === 'scheduler' || role === 'scan',
    scan: role === 'all' || role === 'worker' || role === 'scan',
    /** Telegram outbox drain is VM-only, even if a Mac role is `all` or `sender`. */
    send: workerId === 'vm' && (role === 'all' || role === 'sender'),
  };
}

/** Optional product filter for single-job workers (`pid1,pid2` or argv). */
export function parseManualSupercoinScanProductIds(
  env: NodeJS.ProcessEnv = process.env,
  argv: string[] = process.argv.slice(2),
): string[] {
  const fromEnv = (env.MANUAL_SUPERCOIN_SCAN_PRODUCT_IDS || '')
    .split(',')
    .map(value => value.trim().toUpperCase())
    .filter(Boolean);
  const fromArgv: string[] = [];
  for (const arg of argv) {
    if (arg.startsWith('--product-id=')) {
      const value = arg.slice('--product-id='.length).trim().toUpperCase();
      if (value) fromArgv.push(value);
    } else if (arg === '--product-id') {
      // next token handled below via index — keep simple: only = form
    }
  }
  const merged = [...fromArgv, ...fromEnv];
  return [...new Set(merged)];
}

export function manualSupercoinScanLeaseSeconds(env: NodeJS.ProcessEnv = process.env) {
  const raw = Number(env.MANUAL_SUPERCOIN_SCAN_LEASE_SECONDS || '180');
  return Number.isFinite(raw) && raw >= 30 ? raw : 180;
}

/**
 * Jobs claimed per wave. Default matches product-worker width so every claimed
 * job is scanned immediately (none sit leased while earlier jobs run).
 */
export function manualSupercoinScanClaimBatchSize(env: NodeJS.ProcessEnv = process.env) {
  const explicit = env.MANUAL_SUPERCOIN_SCAN_CLAIM_BATCH;
  const fallback = Number(env.MANUAL_SUPERCOIN_PRODUCT_WORKERS || '1') || 1;
  const raw = explicit == null || explicit === '' ? fallback : Number(explicit);
  return Math.max(1, Math.min(32, Number.isFinite(raw) && raw > 0 ? raw : 1));
}

export type ManualSupercoinQueueCatalogueCounts = {
  total: number;
  checked: number;
  failed: number;
  queued: number;
  leased: number;
  startedAt: string | null;
  completedAt: string | null;
};

/** Panel numbers for one shared catalogue pass (Mac and VM claim the same batch). */
export function manualSupercoinQueueCatalogueView(counts: ManualSupercoinQueueCatalogueCounts) {
  const running = counts.queued + counts.leased > 0;
  const total = Math.max(0, counts.total);
  const checked = Math.min(Math.max(0, counts.checked), total || counts.checked);
  return {
    running,
    checked,
    total,
    failed: counts.failed,
    percent: total > 0 ? Math.round((checked / total) * 100) : 0,
    label: total > 0 ? `${checked} / ${total}` : null,
    startedAt: counts.startedAt,
    completedAt: running ? null : counts.completedAt,
  };
}

/**
 * Current pass = the insert that still has queued/leased rows.
 * When the queue is idle, the newest insert (one `now()` for the whole catalogue).
 */
function shortActiveScanLabel(value: string, productId: string) {
  const cleaned = (value || '')
    .replace(/\s+/g, ' ')
    .replace(/\s+[|–-]\s+.*$/, '')
    .replace(/\s+-\s+For\b.*$/i, '')
    .trim();
  const text = cleaned || productId;
  if (text.length <= 42) return text;
  const cut = text.slice(0, 42);
  const space = cut.lastIndexOf(' ');
  return (space > 18 ? cut.slice(0, space) : cut).trim();
}

export type ManualSupercoinQueueActiveScan = {
  workerId: string;
  productId: string;
  label: string;
};

/** Products a host has claimed and is scanning right now. */
export async function manualSupercoinQueueActiveScans(): Promise<ManualSupercoinQueueActiveScan[]> {
  const result = await db.query<ManualSupercoinQueueActiveScan>(
    `SELECT j.leased_by AS "workerId",
            j.product_id AS "productId",
            COALESCE(NULLIF(w.label, ''), NULLIF(w.title, ''), j.product_id) AS label
     FROM manual_supercoin_scan_jobs j
     LEFT JOIN flipkart_manual_supercoin_watches w ON w.product_id = j.product_id
     WHERE j.status = 'leased'
       AND j.lease_expires_at > now()
     ORDER BY j.leased_by, j.id`,
  );
  return result.rows.map(row => ({
    workerId: row.workerId || 'worker',
    productId: row.productId,
    label: shortActiveScanLabel(row.label, row.productId),
  }));
}

export type ManualSupercoinQueueWorkerSplit = {
  mac: number;
  vm: number;
  waiting: number;
};

/** Share of products already taken or pinned. An empty queue reads as 50/50. */
export function manualSupercoinWorkerPercents(split: { mac: number; vm: number }) {
  const assigned = Math.max(0, split.mac) + Math.max(0, split.vm);
  if (assigned <= 0) return { mac: 50, vm: 50 };
  const mac = Math.round((Math.max(0, split.mac) / assigned) * 100);
  return { mac, vm: 100 - mac };
}

const QUEUE_BATCH_ANCHOR = `WITH open_start AS (
  SELECT min(created_at) AS started
  FROM manual_supercoin_scan_jobs
  WHERE status IN ('queued', 'leased')
),
latest AS (
  SELECT max(created_at) AS started
  FROM manual_supercoin_scan_jobs
),
anchor AS (
  SELECT COALESCE((SELECT started FROM open_start), (SELECT started FROM latest)) AS started
)`;

export async function manualSupercoinQueueWorkerSplit(): Promise<ManualSupercoinQueueWorkerSplit | null> {
  const result = await db.query<ManualSupercoinQueueWorkerSplit>(
    `${QUEUE_BATCH_ANCHOR}
     SELECT
       count(*) FILTER (
         WHERE (status IN ('leased', 'done', 'dead') AND leased_by = 'mac')
            OR (status = 'queued' AND required_worker = 'mac')
       )::int AS mac,
       count(*) FILTER (
         WHERE (status IN ('leased', 'done', 'dead') AND leased_by = 'vm')
            OR (status = 'queued' AND required_worker = 'vm')
       )::int AS vm,
       count(*) FILTER (
         WHERE status = 'queued' AND required_worker IS NULL
       )::int AS waiting
     FROM manual_supercoin_scan_jobs
     WHERE created_at >= (SELECT started FROM anchor)
       AND created_at < (SELECT started FROM anchor) + interval '2 seconds'`,
  );
  const row = result.rows[0];
  if (!row) return null;
  const split = {
    mac: Number(row.mac) || 0,
    vm: Number(row.vm) || 0,
    waiting: Number(row.waiting) || 0,
  };
  if (split.mac + split.vm + split.waiting === 0) return null;
  return split;
}

/**
 * Pin jobs that are still queued. Leased and finished rows stay with the
 * host that already claimed them.
 */
export async function assignManualSupercoinQueueWorkers(mode: 'balance' | 'mac' | 'vm') {
  if (mode === 'balance') {
    await db.query(
      `${QUEUE_BATCH_ANCHOR},
       queued AS (
         SELECT id, (row_number() OVER (ORDER BY id) - 1) AS n
         FROM manual_supercoin_scan_jobs
         WHERE status = 'queued'
           AND created_at >= (SELECT started FROM anchor)
           AND created_at < (SELECT started FROM anchor) + interval '2 seconds'
       )
       UPDATE manual_supercoin_scan_jobs AS j
       SET required_worker = CASE WHEN q.n % 2 = 0 THEN 'mac' ELSE 'vm' END,
           updated_at = now()
       FROM queued AS q
       WHERE j.id = q.id`,
    );
  } else {
    await db.query(
      `${QUEUE_BATCH_ANCHOR}
       UPDATE manual_supercoin_scan_jobs
       SET required_worker = $1,
           updated_at = now()
       WHERE status = 'queued'
         AND created_at >= (SELECT started FROM anchor)
         AND created_at < (SELECT started FROM anchor) + interval '2 seconds'`,
      [mode],
    );
  }
  return manualSupercoinQueueWorkerSplit();
}

export async function manualSupercoinQueueCatalogueCounts(): Promise<ManualSupercoinQueueCatalogueCounts | null> {
  const result = await db.query<{
    total: number;
    checked: number;
    failed: number;
    queued: number;
    leased: number;
    startedAt: string | null;
    completedAt: string | null;
  }>(
    `WITH open_start AS (
       SELECT min(created_at) AS started
       FROM manual_supercoin_scan_jobs
       WHERE status IN ('queued', 'leased')
     ),
     latest AS (
       SELECT max(created_at) AS started
       FROM manual_supercoin_scan_jobs
     ),
     anchor AS (
       SELECT COALESCE((SELECT started FROM open_start), (SELECT started FROM latest)) AS started
     )
     SELECT
       count(*)::int AS total,
       count(*) FILTER (WHERE status IN ('done', 'dead'))::int AS checked,
       count(*) FILTER (WHERE status = 'dead')::int AS failed,
       count(*) FILTER (WHERE status = 'queued')::int AS queued,
       count(*) FILTER (WHERE status = 'leased')::int AS leased,
       min(created_at) AS "startedAt",
       max(completed_at) AS "completedAt"
     FROM manual_supercoin_scan_jobs
     WHERE created_at >= (SELECT started FROM anchor)
       AND created_at < (SELECT started FROM anchor) + interval '2 seconds'`,
  );
  const row = result.rows[0];
  if (!row || row.total === 0) return null;
  return row;
}

export function manualSupercoinDeadRequeueSeconds(env: NodeJS.ProcessEnv = process.env) {
  const raw = Number(env.MANUAL_SUPERCOIN_DEAD_REQUEUE_SECONDS || '900');
  return Number.isFinite(raw) && raw >= 0 ? raw : 900;
}

/** A new catalogue starts only after the previous queued and leased jobs are gone. */
export function manualSupercoinShouldEnqueueCatalogue(openJobs: number) {
  return openJobs <= 0;
}

/**
 * One INSERT for every scan-eligible watch. The partial unique index is the
 * real duplicate guard (session advisory locks are not reliable on a pool).
 * A recent `dead` row blocks requeue for MANUAL_SUPERCOIN_DEAD_REQUEUE_SECONDS
 * so max_attempts is not immediately reset by a fresh job.
 * While any job is still queued or leased, insert nothing. Finished products
 * must not open a shorter second pass beside the catalogue still in flight.
 */
export async function enqueueDueManualSupercoinScanJobs(input?: {
  workerId?: ManualSupercoinWorkerId;
}) {
  const watches = await listManualSupercoinWatches({ activeOnly: true });
  const due = watches.filter(watch => shouldRunManualSupercoinProductScan(watch));
  const ids = due.map(watch => watch.productId);
  const cooldownSeconds = manualSupercoinDeadRequeueSeconds();
  const open = await db.query<{ n: number }>(
    `SELECT count(*)::int AS n
     FROM manual_supercoin_scan_jobs
     WHERE status IN ('queued', 'leased')`,
  );
  const openJobs = Number(open.rows[0]?.n ?? 0);
  if (!manualSupercoinShouldEnqueueCatalogue(openJobs)) {
    return {
      due: ids.length,
      inserted: 0,
      skippedActive: ids.length,
      skippedBrillare: watches.filter(isBrillareManualSupercoinWatch).length,
      deadRequeueSeconds: cooldownSeconds,
      workerId: input?.workerId ?? null,
      passOpen: true,
      openJobs,
    };
  }
  let inserted = 0;
  if (ids.length) {
    const result = await db.query<{ productId: string }>(
      `INSERT INTO manual_supercoin_scan_jobs (product_id, status, scheduled_at)
       SELECT pid, 'queued', now()
       FROM unnest($1::text[]) AS pid
       WHERE NOT EXISTS (
         SELECT 1 FROM manual_supercoin_scan_jobs dead
         WHERE dead.product_id = pid
           AND dead.status = 'dead'
           AND dead.completed_at > now() - make_interval(secs => $2::int)
       )
       ON CONFLICT (product_id) WHERE status IN ('queued', 'leased') DO NOTHING
       RETURNING product_id AS "productId"`,
      [ids, cooldownSeconds],
    );
    inserted = result.rowCount ?? 0;
  }
  return {
    due: ids.length,
    inserted,
    skippedActive: ids.length - inserted,
    skippedBrillare: watches.filter(isBrillareManualSupercoinWatch).length,
    deadRequeueSeconds: cooldownSeconds,
    workerId: input?.workerId ?? null,
  };
}

/**
 * After a crash/restart the old process is gone but leases stay `leased` until
 * expiry (default 180s). Drop this worker's open leases back to `queued` so the
 * new process can claim immediately instead of empty-spinning.
 */
export async function releaseManualSupercoinWorkerLeases(workerId: ManualSupercoinWorkerId) {
  const result = await db.query<{ id: number }>(
    `UPDATE manual_supercoin_scan_jobs
     SET status = 'queued',
         leased_by = NULL,
         lease_expires_at = NULL,
         claim_token = NULL,
         last_error = COALESCE(last_error, 'worker_restart'),
         updated_at = now()
     WHERE status = 'leased'
       AND leased_by = $1
     RETURNING id`,
    [workerId],
  );
  return result.rows.length;
}

/** Atomic claim of queued or expired leases. Commit before Flipkart I/O. */
export async function claimManualSupercoinScanJobs(input: {
  workerId: ManualSupercoinWorkerId;
  limit?: number;
  leaseSeconds?: number;
}) {
  const limit = input.limit ?? manualSupercoinScanClaimBatchSize();
  const leaseSeconds = input.leaseSeconds ?? manualSupercoinScanLeaseSeconds();
  const token = randomUUID();
  const result = await db.query<ManualSupercoinScanJob>(
    `WITH candidates AS (
       SELECT id
       FROM manual_supercoin_scan_jobs
       WHERE (
           (status = 'queued' AND scheduled_at <= now())
           OR (status = 'leased' AND lease_expires_at < now())
         )
         AND (required_worker IS NULL OR required_worker = $1)
       ORDER BY scheduled_at ASC, id ASC
       LIMIT $2
       FOR UPDATE SKIP LOCKED
     )
     UPDATE manual_supercoin_scan_jobs AS j
     SET status = 'leased',
         leased_by = $1,
         lease_expires_at = now() + make_interval(secs => $3),
         claim_token = $4::uuid,
         attempts = j.attempts + 1,
         last_error = NULL,
         updated_at = now()
     FROM candidates AS c
     WHERE j.id = c.id
     RETURNING j.id,
       j.product_id AS "productId",
       j.status,
       j.scheduled_at AS "scheduledAt",
       j.leased_by AS "leasedBy",
       j.lease_expires_at AS "leaseExpiresAt",
       j.claim_token::text AS "claimToken",
       j.attempts,
       j.max_attempts AS "maxAttempts",
       j.required_worker AS "requiredWorker",
       j.last_error AS "lastError"`,
    [input.workerId, limit, leaseSeconds, token],
  );
  return result.rows;
}

export async function renewManualSupercoinScanJobLease(input: {
  jobId: number;
  claimToken: string;
  workerId: ManualSupercoinWorkerId;
  leaseSeconds?: number;
}) {
  const leaseSeconds = input.leaseSeconds ?? manualSupercoinScanLeaseSeconds();
  const result = await db.query<{ id: number }>(
    `UPDATE manual_supercoin_scan_jobs
     SET lease_expires_at = now() + make_interval(secs => $4),
         updated_at = now()
     WHERE id = $1
       AND status = 'leased'
       AND claim_token = $2::uuid
       AND leased_by = $3
     RETURNING id`,
    [input.jobId, input.claimToken, input.workerId, leaseSeconds],
  );
  return Boolean(result.rows[0]);
}

export async function completeManualSupercoinScanJob(input: {
  jobId: number;
  claimToken: string;
  workerId: ManualSupercoinWorkerId;
}) {
  const result = await db.query<{ id: number }>(
    `UPDATE manual_supercoin_scan_jobs
     SET status = 'done',
         completed_at = now(),
         lease_expires_at = NULL,
         updated_at = now()
     WHERE id = $1
       AND status = 'leased'
       AND claim_token = $2::uuid
       AND leased_by = $3
     RETURNING id`,
    [input.jobId, input.claimToken, input.workerId],
  );
  return Boolean(result.rows[0]);
}

export async function failManualSupercoinScanJob(input: {
  jobId: number;
  claimToken: string;
  workerId: ManualSupercoinWorkerId;
  error: string;
  retryDelaySeconds?: number;
}) {
  const retryDelaySeconds = input.retryDelaySeconds ?? 60;
  const result = await db.query<{ id: number; status: string }>(
    `UPDATE manual_supercoin_scan_jobs
     SET status = CASE
           WHEN attempts >= max_attempts THEN 'dead'
           ELSE 'queued'
         END,
         last_error = left($4, 1000),
         leased_by = NULL,
         claim_token = NULL,
         lease_expires_at = NULL,
         scheduled_at = CASE
           WHEN attempts >= max_attempts THEN scheduled_at
           ELSE now() + make_interval(secs => $5)
         END,
         completed_at = CASE WHEN attempts >= max_attempts THEN now() ELSE NULL END,
         updated_at = now()
     WHERE id = $1
       AND status = 'leased'
       AND claim_token = $2::uuid
       AND leased_by = $3
     RETURNING id, status`,
    [input.jobId, input.claimToken, input.workerId, input.error, retryDelaySeconds],
  );
  return result.rows[0] ?? null;
}

/** Renew every claimed job, not only the one currently inside Flipkart I/O. */
export function startManualSupercoinScanLeaseHeartbeat(input: {
  jobs: Array<{ id: number; claimToken: string | null }>;
  workerId: ManualSupercoinWorkerId;
  intervalMs?: number;
  onLost?: (jobId: number) => void;
}) {
  const lost = new Set<number>();
  const tick = async () => {
    for (const job of input.jobs) {
      if (!job.claimToken || lost.has(job.id)) continue;
      const owned = await renewManualSupercoinScanJobLease({
        jobId: job.id,
        claimToken: job.claimToken,
        workerId: input.workerId,
      });
      if (!owned) {
        lost.add(job.id);
        input.onLost?.(job.id);
      }
    }
  };
  const timer = setInterval(() => {
    void tick().catch(() => undefined);
  }, input.intervalMs ?? 30_000);
  return {
    lost,
    stop: () => clearInterval(timer),
  };
}
