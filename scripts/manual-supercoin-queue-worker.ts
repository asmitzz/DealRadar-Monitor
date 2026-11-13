/**
 * Claim a product-worker-sized wave and scan those jobs in this process.
 * Heartbeats every claimed lease. A lost lease does not write stock.
 * No-op unless MANUAL_SUPERCOIN_QUEUE_MODE=on.
 */
import { db } from '../src/lib/db';
import {
  claimManualSupercoinScanJobs,
  completeManualSupercoinScanJob,
  failManualSupercoinScanJob,
  manualSupercoinQueueModeEnabled,
  manualSupercoinScanClaimBatchSize,
  manualSupercoinWorkerId,
  refreshManualSupercoinQueueModeFromEnvFile,
  startManualSupercoinScanLeaseHeartbeat,
  type ManualSupercoinScanJob,
} from '../src/lib/manual-supercoin-scan-queue';

export async function runManualSupercoinQueueWorker(input?: { shouldStop?: () => boolean }) {
  if (!manualSupercoinQueueModeEnabled()) {
    console.log(JSON.stringify({
      event: 'queue_worker_skipped',
      reason: 'MANUAL_SUPERCOIN_QUEUE_MODE_off',
    }));
    return { skipped: true as const, claimed: 0 };
  }

  const { runManualSupercoinScan } = await import('./flipkart-manual-supercoin-scan');
  const workerId = manualSupercoinWorkerId();
  const width = manualSupercoinScanClaimBatchSize();
  let claimed = 0;

  while (!input?.shouldStop?.()) {
    if (!refreshManualSupercoinQueueModeFromEnvFile()) {
      console.log(JSON.stringify({
        event: 'queue_worker_stopped',
        reason: 'MANUAL_SUPERCOIN_QUEUE_MODE_off',
      }));
      break;
    }
    const jobs = await claimManualSupercoinScanJobs({ workerId, limit: width });
    if (!jobs.length) break;
    claimed += jobs.length;
    console.log(JSON.stringify({
      event: 'queue_worker_claimed',
      workerId,
      count: jobs.length,
      width,
      productIds: jobs.map(job => job.productId),
    }));
    await scanWave(jobs, workerId, runManualSupercoinScan);
  }

  return { skipped: false as const, claimed };
}

async function scanWave(
  jobs: ManualSupercoinScanJob[],
  workerId: string,
  runManualSupercoinScan: typeof import('./flipkart-manual-supercoin-scan').runManualSupercoinScan,
) {
  const lost = new Set<number>();
  const beat = startManualSupercoinScanLeaseHeartbeat({
    jobs,
    workerId,
    onLost: jobId => lost.add(jobId),
  });
  try {
    const claimByProductId: Record<string, { jobId: number; claimToken: string; workerId: string }> = {};
    for (const job of jobs) {
      if (!job.claimToken) continue;
      claimByProductId[job.productId.toUpperCase()] = {
        jobId: job.id,
        claimToken: job.claimToken,
        workerId,
      };
    }
    const result = await runManualSupercoinScan({
      productIds: jobs.map(job => job.productId),
      claimByProductId,
      skipBrillareDigest: true,
      closeDb: false,
    });
    for (const job of jobs) {
      if (!job.claimToken) continue;
      const outcome = result.outcomes[job.productId.toUpperCase()] ?? result.outcomes[job.productId];
      if (lost.has(job.id) || outcome === 'lease_lost') {
        console.log(JSON.stringify({
          event: 'queue_worker_lease_lost',
          jobId: job.id,
          productId: job.productId,
        }));
        continue;
      }
      if (outcome !== 'ok') {
        const failed = await failManualSupercoinScanJob({
          jobId: job.id,
          claimToken: job.claimToken,
          workerId,
          error: outcome === 'failed' ? 'scan_failed' : 'scan_incomplete',
        });
        console.log(JSON.stringify({
          event: 'queue_worker_job_failed',
          jobId: job.id,
          productId: job.productId,
          outcome: outcome ?? 'missing',
          status: failed?.status ?? null,
        }));
        continue;
      }
      const completed = await completeManualSupercoinScanJob({
        jobId: job.id,
        claimToken: job.claimToken,
        workerId,
      });
      console.log(JSON.stringify({
        event: 'queue_worker_job_done',
        jobId: job.id,
        productId: job.productId,
        completed,
      }));
    }
  } finally {
    beat.stop();
  }
}

const invokedDirectly = (process.argv[1] || '').includes('manual-supercoin-queue-worker');
if (invokedDirectly) {
  runManualSupercoinQueueWorker()
    .then(() => db.end())
    .catch(async error => {
      console.error(JSON.stringify({
        event: 'queue_worker_failed',
        error: error instanceof Error ? error.message : String(error),
      }));
      process.exitCode = 1;
      await db.end().catch(() => undefined);
    });
}
