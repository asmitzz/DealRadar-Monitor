/**
 * Background loop for Manual SuperCoins scans on a VM (or Mac helper).
 *
 * Default (MANUAL_SUPERCOIN_QUEUE_MODE=off): classic full-catalogue scan → sleep.
 * Queue mode on: enqueue (if role allows) + in-process scans, with the VM sender
 * draining Telegram on its own loop. Mac role `scan` enqueues and scans, never sends.
 */
import { spawn } from 'node:child_process';
import path from 'node:path';
import { manualSupercoinStopRequested } from '../src/lib/manual-supercoin-scan-process';
import {
  manualSupercoinQueueDuties,
  manualSupercoinWorkerId,
  refreshManualSupercoinQueueModeFromEnvFile,
  releaseManualSupercoinWorkerLeases,
} from '../src/lib/manual-supercoin-scan-queue';

const rawInterval = Number(process.env.MANUAL_SUPERCOIN_SCAN_INTERVAL_MS ?? '3000');
/** Inter-catalogue sleep. 0 = no pause (allowed). Default 3000 when unset/invalid. */
const INTERVAL_MS = Number.isFinite(rawInterval) && rawInterval >= 0
  ? Math.floor(rawInterval)
  : 3_000;
/** When INTERVAL=0 and claim is empty, still back off so we do not busy-spin Neon. */
const IDLE_CLAIM_BACKOFF_MS = Math.max(
  1_000,
  Number(process.env.MANUAL_SUPERCOIN_QUEUE_IDLE_MS || '1500') || 1_500,
);
const SENDER_INTERVAL_MS = Math.max(
  1_000,
  Number(process.env.MANUAL_SUPERCOIN_OUTBOX_INTERVAL_MS || '2000') || 2_000,
);
const SCAN_SCRIPT = path.join(process.cwd(), 'scripts', 'flipkart-manual-supercoin-scan.ts');
const TSX = path.join(process.cwd(), 'node_modules', 'tsx', 'dist', 'cli.mjs');

let stopping = false;
process.on('SIGTERM', () => { stopping = true; });
process.on('SIGINT', () => { stopping = true; });
process.on('SIGHUP', () => {
  console.log(JSON.stringify({ event: 'manual_supercoin_scan_loop_sighup_ignored' }));
});

function sleep(ms: number) {
  return new Promise<void>(resolve => setTimeout(resolve, ms));
}

function runClassicScan() {
  return new Promise<number>(resolve => {
    const child = spawn(process.execPath, [TSX, '--env-file=.env', SCAN_SCRIPT], {
      cwd: process.cwd(),
      stdio: 'inherit',
      env: process.env,
      detached: false,
    });
    child.on('error', error => {
      console.error(JSON.stringify({ event: 'scan_spawn_failed', error: error.message }));
      resolve(1);
    });
    child.on('close', code => resolve(code ?? 1));
  });
}

async function runQueueCycle() {
  const duties = manualSupercoinQueueDuties();
  console.log(JSON.stringify({
    event: 'queue_cycle_begin',
    ...duties,
  }));
  let senderStop = false;
  const sender = duties.send
    ? (async () => {
      const { runManualSupercoinOutboxSender } = await import('./manual-supercoin-outbox-sender');
      while (!stopping && !senderStop) {
        await runManualSupercoinOutboxSender().catch(error => {
          console.error(JSON.stringify({
            event: 'outbox_sender_failed',
            error: error instanceof Error ? error.message : String(error),
          }));
        });
        await sleep(SENDER_INTERVAL_MS);
      }
      await runManualSupercoinOutboxSender().catch(() => undefined);
    })()
    : null;

  let code = 0;
  let claimed = 0;
  try {
    if (duties.enqueue && !stopping) {
      const { runManualSupercoinQueueScheduler } = await import('./manual-supercoin-queue-scheduler');
      await runManualSupercoinQueueScheduler();
    }
    if (duties.scan && !stopping) {
      const { runManualSupercoinQueueWorker } = await import('./manual-supercoin-queue-worker');
      const result = await runManualSupercoinQueueWorker({
        shouldStop: () => stopping || manualSupercoinStopRequested(),
      });
      claimed = result.claimed ?? 0;
    }
  } catch (error) {
    code = 1;
    console.error(JSON.stringify({
      event: 'queue_cycle_failed',
      error: error instanceof Error ? error.message : String(error),
    }));
  } finally {
    senderStop = true;
    if (sender) await sender;
  }
  return { code, claimed };
}

async function main() {
  let queueMode = refreshManualSupercoinQueueModeFromEnvFile();
  console.log(JSON.stringify({
    event: 'manual_supercoin_scan_loop_started',
    intervalMs: INTERVAL_MS,
    idleClaimBackoffMs: IDLE_CLAIM_BACKOFF_MS,
    pid: process.pid,
    queueMode,
    ...(queueMode ? manualSupercoinQueueDuties() : {}),
  }));

  if (queueMode) {
    const workerId = manualSupercoinWorkerId();
    const released = await releaseManualSupercoinWorkerLeases(workerId).catch(() => 0);
    console.log(JSON.stringify({
      event: 'queue_worker_leases_released',
      workerId,
      released,
      reason: 'loop_start',
    }));
  }

  while (!stopping) {
    queueMode = refreshManualSupercoinQueueModeFromEnvFile();
    if (queueMode && manualSupercoinStopRequested()) {
      console.log(JSON.stringify({
        event: 'loop_paused',
        reason: 'panel_stop',
        at: new Date().toISOString(),
      }));
      await sleep(Math.max(INTERVAL_MS, IDLE_CLAIM_BACKOFF_MS));
      continue;
    }
    const started = Date.now();
    console.log(JSON.stringify({
      event: 'loop_scan_begin',
      at: new Date().toISOString(),
      queueMode,
    }));
    let code = 0;
    let claimed = 0;
    if (queueMode) {
      const cycle = await runQueueCycle();
      code = cycle.code;
      claimed = cycle.claimed;
    } else {
      code = await runClassicScan();
    }
    const durationMs = Date.now() - started;
    console.log(JSON.stringify({
      event: 'loop_scan_end',
      code,
      claimed,
      durationMs,
      at: new Date().toISOString(),
      queueMode,
    }));
    if (stopping) break;
    // INTERVAL=0 is fine between productive waves; empty claim must not hammer Neon.
    const sleepMs = queueMode && claimed === 0
      ? Math.max(INTERVAL_MS, IDLE_CLAIM_BACKOFF_MS)
      : INTERVAL_MS;
    console.log(JSON.stringify({ event: 'loop_sleep', sleepMs, claimed }));
    await sleep(sleepMs);
  }

  console.log(JSON.stringify({ event: 'manual_supercoin_scan_loop_stopped' }));
}

main().catch(error => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
