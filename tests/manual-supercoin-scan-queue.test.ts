import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildManualSupercoinNotifyEventKey,
  manualSupercoinOutboxAdvancesNotifyCadence,
} from '../src/lib/manual-supercoin-notify-outbox';
import {
  manualSupercoinPanelScanPlan,
  manualSupercoinQueueCatalogueView,
  manualSupercoinQueueDuties,
  manualSupercoinQueueModeEnabled,
  manualSupercoinQueueModeFromEnvText,
  manualSupercoinQueueRole,
  manualSupercoinScanClaimBatchSize,
  manualSupercoinWorkerId,
  manualSupercoinShouldEnqueueCatalogue,
  manualSupercoinWorkerPercents,
  parseManualSupercoinScanProductIds,
} from '../src/lib/manual-supercoin-scan-queue';

function env( partial: Record<string, string | undefined>): NodeJS.ProcessEnv {
  return partial as unknown as NodeJS.ProcessEnv;
}

test('a new catalogue waits until the open pass is drained', () => {
  assert.equal(manualSupercoinShouldEnqueueCatalogue(0), true);
  assert.equal(manualSupercoinShouldEnqueueCatalogue(64), false);
});

test('worker split percents follow assigned products', () => {
  assert.deepEqual(manualSupercoinWorkerPercents({ mac: 0, vm: 0 }), { mac: 50, vm: 50 });
  assert.deepEqual(manualSupercoinWorkerPercents({ mac: 40, vm: 10 }), { mac: 80, vm: 20 });
  assert.deepEqual(manualSupercoinWorkerPercents({ mac: 1, vm: 2 }), { mac: 33, vm: 67 });
});

test('queue catalogue progress is one shared bar, not a claim wave', () => {
  const mid = manualSupercoinQueueCatalogueView({
    total: 115,
    checked: 42,
    failed: 1,
    queued: 60,
    leased: 13,
    startedAt: '2026-11-13T14:00:00.000Z',
    completedAt: null,
  });
  assert.equal(mid.running, true);
  assert.equal(mid.checked, 42);
  assert.equal(mid.total, 115);
  assert.equal(mid.percent, 37);
  assert.equal(mid.completedAt, null);

  const done = manualSupercoinQueueCatalogueView({
    total: 115,
    checked: 115,
    failed: 0,
    queued: 0,
    leased: 0,
    startedAt: '2026-11-13T14:00:00.000Z',
    completedAt: '2026-11-13T14:03:00.000Z',
  });
  assert.equal(done.running, false);
  assert.equal(done.checked, 115);
  assert.equal(done.percent, 100);
  assert.equal(done.completedAt, '2026-11-13T14:03:00.000Z');
});

test('panel Scan stays a catalogue spawn until queue mode, then enqueue-only', () => {
  const classic = manualSupercoinPanelScanPlan(env({}));
  assert.equal(classic.spawnCatalogueScan, true);
  assert.equal(classic.enqueueJobs, false);
  assert.equal(classic.stopSignalsLoop, false);
  const queued = manualSupercoinPanelScanPlan(env({ MANUAL_SUPERCOIN_QUEUE_MODE: 'on' }));
  assert.equal(queued.spawnCatalogueScan, false);
  assert.equal(queued.enqueueJobs, true);
  assert.equal(queued.stopSignalsLoop, true);
});

test('env file text turns the queue off when the key is missing or off', () => {
  assert.equal(manualSupercoinQueueModeFromEnvText(''), false);
  assert.equal(manualSupercoinQueueModeFromEnvText('OTHER=on\n'), false);
  assert.equal(manualSupercoinQueueModeFromEnvText('MANUAL_SUPERCOIN_QUEUE_MODE=off\n'), false);
  assert.equal(manualSupercoinQueueModeFromEnvText('MANUAL_SUPERCOIN_QUEUE_MODE="off"\n'), false);
  assert.equal(manualSupercoinQueueModeFromEnvText('MANUAL_SUPERCOIN_QUEUE_MODE=on\n'), true);
});

test('MANUAL_SUPERCOIN_QUEUE_MODE defaults off so live classic loop stays safe', () => {
  assert.equal(manualSupercoinQueueModeEnabled(env({})), false);
  assert.equal(manualSupercoinQueueModeEnabled(env({ MANUAL_SUPERCOIN_QUEUE_MODE: 'off' })), false);
  assert.equal(manualSupercoinQueueModeEnabled(env({ MANUAL_SUPERCOIN_QUEUE_MODE: 'on' })), true);
  assert.equal(manualSupercoinQueueModeEnabled(env({ MANUAL_SUPERCOIN_QUEUE_MODE: 'queue' })), true);
});

test('queue role defaults to all; worker id follows the host', () => {
  assert.equal(manualSupercoinQueueRole(env({})), 'all');
  assert.equal(manualSupercoinQueueRole(env({ MANUAL_SUPERCOIN_QUEUE_ROLE: 'scan' })), 'scan');
  assert.equal(manualSupercoinWorkerId(env({})), process.platform === 'darwin' ? 'mac' : 'vm');
  assert.equal(manualSupercoinWorkerId(env({ MANUAL_SUPERCOIN_WORKER_ID: 'vm' })), 'vm');
  assert.equal(manualSupercoinWorkerId(env({ MANUAL_SUPERCOIN_WORKER_ID: 'mac' })), 'mac');
});

test('Telegram send is VM-only; Mac scan role enqueues and scans', () => {
  const macScan = manualSupercoinQueueDuties(env({
    MANUAL_SUPERCOIN_QUEUE_ROLE: 'scan',
    MANUAL_SUPERCOIN_WORKER_ID: 'mac',
  }));
  assert.equal(macScan.enqueue, true);
  assert.equal(macScan.scan, true);
  assert.equal(macScan.send, false);

  const macAll = manualSupercoinQueueDuties(env({
    MANUAL_SUPERCOIN_QUEUE_ROLE: 'all',
    MANUAL_SUPERCOIN_WORKER_ID: 'mac',
  }));
  assert.equal(macAll.send, false);

  const vm = manualSupercoinQueueDuties(env({
    MANUAL_SUPERCOIN_QUEUE_ROLE: 'all',
    MANUAL_SUPERCOIN_WORKER_ID: 'vm',
  }));
  assert.equal(vm.enqueue, true);
  assert.equal(vm.scan, true);
  assert.equal(vm.send, true);

  const claimOnly = manualSupercoinQueueDuties(env({
    MANUAL_SUPERCOIN_QUEUE_ROLE: 'worker',
    MANUAL_SUPERCOIN_WORKER_ID: 'mac',
  }));
  assert.equal(claimOnly.enqueue, false);
  assert.equal(claimOnly.scan, true);
  assert.equal(claimOnly.send, false);
});

test('claim width defaults to product workers so a wave is scanned together', () => {
  assert.equal(manualSupercoinScanClaimBatchSize(env({ MANUAL_SUPERCOIN_PRODUCT_WORKERS: '3' })), 3);
  assert.equal(manualSupercoinScanClaimBatchSize(env({
    MANUAL_SUPERCOIN_PRODUCT_WORKERS: '3',
    MANUAL_SUPERCOIN_SCAN_CLAIM_BATCH: '1',
  })), 1);
});

test('outbox cadence advances only for a covered pending, sending, or sent row', () => {
  assert.equal(manualSupercoinOutboxAdvancesNotifyCadence('inserted', 'pending'), false);
  assert.equal(manualSupercoinOutboxAdvancesNotifyCadence('reopened', 'pending'), false);
  assert.equal(manualSupercoinOutboxAdvancesNotifyCadence('deduped', 'pending'), true);
  assert.equal(manualSupercoinOutboxAdvancesNotifyCadence('deduped', 'sending'), true);
  assert.equal(manualSupercoinOutboxAdvancesNotifyCadence('deduped', 'sent'), true);
  assert.equal(manualSupercoinOutboxAdvancesNotifyCadence('deduped', 'dead'), false);
});

test('parseManualSupercoinScanProductIds merges argv + env uniquely', () => {
  const ids = parseManualSupercoinScanProductIds(
    env({ MANUAL_SUPERCOIN_SCAN_PRODUCT_IDS: 'abc123,def456' }),
    ['--product-id=abc123', '--product-id=zzz999'],
  );
  assert.deepEqual(ids, ['ABC123', 'ZZZ999', 'DEF456']);
});

test('notify event keys dedupe first_stock and bucket reminders', () => {
  assert.equal(
    buildManualSupercoinNotifyEventKey({ productId: 'watxyz', kind: 'first_stock' }),
    'msc:WATXYZ:first_stock',
  );
  assert.equal(
    buildManualSupercoinNotifyEventKey({
      productId: 'watxyz',
      kind: 'restock',
      lastStockNotifiedAt: '2026-11-13T10:00:00.000Z',
    }),
    'msc:WATXYZ:restock:2026-11-13T10:00:00.000Z',
  );
  assert.equal(
    buildManualSupercoinNotifyEventKey({
      productId: 'watxyz',
      kind: 'restock',
      lastStockNotifiedAt: new Date('2026-11-13T10:00:00.000Z'),
    }),
    'msc:WATXYZ:restock:2026-11-13T10:00:00.000Z',
  );
  const interval = 4 * 60 * 60 * 1000;
  const a = buildManualSupercoinNotifyEventKey({
    productId: 'watxyz',
    kind: 'reminder',
    nowMs: interval * 10 + 1,
    reminderIntervalMs: interval,
  });
  const b = buildManualSupercoinNotifyEventKey({
    productId: 'watxyz',
    kind: 'reminder',
    nowMs: interval * 10 + interval - 1,
    reminderIntervalMs: interval,
  });
  const c = buildManualSupercoinNotifyEventKey({
    productId: 'watxyz',
    kind: 'reminder',
    nowMs: interval * 11,
    reminderIntervalMs: interval,
  });
  assert.equal(a, b);
  assert.notEqual(a, c);
});
