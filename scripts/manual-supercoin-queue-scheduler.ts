/**
 * Enqueue due Manual SuperCoins scan jobs.
 * Duplicate protection is the partial unique index, not a session advisory lock.
 * No-op unless MANUAL_SUPERCOIN_QUEUE_MODE=on.
 */
import { db } from '../src/lib/db';
import {
  enqueueDueManualSupercoinScanJobs,
  manualSupercoinQueueModeEnabled,
  manualSupercoinWorkerId,
} from '../src/lib/manual-supercoin-scan-queue';

export async function runManualSupercoinQueueScheduler() {
  if (!manualSupercoinQueueModeEnabled()) {
    console.log(JSON.stringify({
      event: 'queue_scheduler_skipped',
      reason: 'MANUAL_SUPERCOIN_QUEUE_MODE_off',
    }));
    return { skipped: true as const };
  }

  const workerId = manualSupercoinWorkerId();
  const result = await enqueueDueManualSupercoinScanJobs({ workerId });
  console.log(JSON.stringify({
    event: 'queue_scheduler_enqueued',
    ...result,
    workerId,
  }));
  return { skipped: false as const, ...result, workerId };
}

const invokedDirectly = (process.argv[1] || '').includes('manual-supercoin-queue-scheduler');
if (invokedDirectly) {
  runManualSupercoinQueueScheduler()
    .then(() => db.end())
    .catch(async error => {
      console.error(JSON.stringify({
        event: 'queue_scheduler_failed',
        error: error instanceof Error ? error.message : String(error),
      }));
      process.exitCode = 1;
      await db.end().catch(() => undefined);
    });
}
