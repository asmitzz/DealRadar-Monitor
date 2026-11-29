import assert from 'node:assert/strict';
import test from 'node:test';
import {
  classifyCartHttpResponse,
  clampHotWorkerCount,
  decideDbAlertGate,
  emptyHotCartReport,
  isCartSkipOutcome,
  isHotCartWorkerProcessCommand,
  resolveHotCartReportStatus,
  shouldClearNotifyClaimOnTelegramFail,
  workerIdsForCount,
} from '../src/lib/hot-cart-stock';

test('clampHotWorkerCount bounds to 1..15', () => {
  assert.equal(clampHotWorkerCount(0), 1);
  assert.equal(clampHotWorkerCount(-3), 1);
  assert.equal(clampHotWorkerCount(5), 5);
  assert.equal(clampHotWorkerCount(10), 10);
  assert.equal(clampHotWorkerCount(99), 15);
  assert.equal(clampHotWorkerCount(Number.NaN), 1);
});

test('workerIdsForCount returns worker-1..N', () => {
  assert.deepEqual(workerIdsForCount(3), ['worker-1', 'worker-2', 'worker-3']);
  assert.equal(workerIdsForCount(10).length, 10);
  assert.equal(workerIdsForCount(10).at(-1), 'worker-10');
});

test('isHotCartWorkerProcessCommand guards --stop', () => {
  assert.equal(
    isHotCartWorkerProcessCommand('npx tsx --env-file=.env scripts/hot-cart-stock-workers.ts --workers=5'),
    true,
  );
  assert.equal(isHotCartWorkerProcessCommand('/usr/bin/node dealradar-probe'), false);
  assert.equal(isHotCartWorkerProcessCommand(''), false);
  assert.equal(isHotCartWorkerProcessCommand(null), false);
});

test('shouldClearNotifyClaimOnTelegramFail keeps claim after auto-buy publish', () => {
  assert.equal(shouldClearNotifyClaimOnTelegramFail(true), false);
  assert.equal(shouldClearNotifyClaimOnTelegramFail(false), true);
});

test('decideDbAlertGate requires banner + eligible + seller', () => {
  assert.deepEqual(
    decideDbAlertGate({
      hasBanner: true,
      eligible: true,
      scanNotify: true,
      seller: 'Titan',
      isBrillare: false,
    }),
    { ok: true, reason: 'ok' },
  );
  assert.equal(
    decideDbAlertGate({
      hasBanner: false,
      eligible: true,
      scanNotify: true,
      seller: 'Titan',
      isBrillare: false,
    }).reason,
    'no_banner',
  );
  assert.equal(
    decideDbAlertGate({
      hasBanner: true,
      eligible: false,
      scanNotify: true,
      seller: 'Titan',
      isBrillare: false,
    }).reason,
    'not_eligible',
  );
  assert.equal(
    decideDbAlertGate({
      hasBanner: true,
      eligible: true,
      scanNotify: false,
      seller: 'Titan',
      isBrillare: false,
    }).reason,
    'scan_notify_off',
  );
  assert.equal(
    decideDbAlertGate({
      hasBanner: true,
      eligible: true,
      scanNotify: true,
      seller: '  ',
      isBrillare: false,
    }).reason,
    'no_seller',
  );
  assert.equal(
    decideDbAlertGate({
      hasBanner: true,
      eligible: true,
      scanNotify: true,
      seller: 'X',
      isBrillare: true,
    }).reason,
    'brillare',
  );
});

test('classifyCartHttpResponse maps IN / OOS / 429', () => {
  const lid = 'LSTWATHGGFDDYGV6TJCSSZBVA';
  assert.deepEqual(
    classifyCartHttpResponse({
      httpStatus: 200,
      listingId: lid,
      body: {
        STATUS_CODE: 200,
        RESPONSE: { cartResponse: { [lid]: { presentInCart: true } } },
      },
    }),
    { outcome: 'in', errorCode: null },
  );
  assert.deepEqual(
    classifyCartHttpResponse({
      httpStatus: 200,
      listingId: lid,
      body: {
        STATUS_CODE: 200,
        RESPONSE: {
          cartResponse: {
            [lid]: { presentInCart: false, errorCode: 'ERR_CO_007' },
          },
        },
      },
    }),
    { outcome: 'oos', errorCode: 'ERR_CO_007' },
  );
  assert.equal(
    classifyCartHttpResponse({ httpStatus: 429, listingId: lid, body: {} }).outcome,
    'http_429',
  );
  assert.equal(
    classifyCartHttpResponse({
      httpStatus: 200,
      listingId: lid,
      body: { STATUS_CODE: 429 },
    }).outcome,
    'status_429',
  );
  assert.equal(
    classifyCartHttpResponse({ httpStatus: 200, listingId: lid, body: 'nope' }).outcome,
    'parse_err',
  );
});

test('isCartSkipOutcome treats 429/errors as non-stock', () => {
  assert.equal(isCartSkipOutcome('http_429'), true);
  assert.equal(isCartSkipOutcome('status_429'), true);
  assert.equal(isCartSkipOutcome('parse_err'), true);
  assert.equal(isCartSkipOutcome('in'), false);
  assert.equal(isCartSkipOutcome('oos'), false);
});

test('resolveHotCartReportStatus marks stale running as stopped', () => {
  const base = emptyHotCartReport();
  const fresh = {
    ...base,
    status: 'running' as const,
    updatedAt: new Date().toISOString(),
  };
  assert.equal(resolveHotCartReportStatus(fresh), 'running');
  const stale = {
    ...base,
    status: 'running' as const,
    updatedAt: new Date(Date.now() - 120_000).toISOString(),
  };
  assert.equal(resolveHotCartReportStatus(stale), 'stopped');
});
