import assert from 'node:assert/strict';
import test from 'node:test';
import {
  classifyCartHttpResponse,
  clampHotWorkerCount,
  decideDbAlertGate,
  decorateHotCartReport,
  emptyHotCartReport,
  hotCartWorkerLabel,
  isCartSkipOutcome,
  isHotCartWorkerProcessCommand,
  isLikelyValidFlipkartCookie,
  resolveHotCartReportStatus,
  shouldAttemptHotCartOosEdit,
  shouldCartRemoveOnOos,
  shouldClearNotifyClaimOnTelegramFail,
  workerCookieEnvKey,
  workerIdsForCount,
  type HotCartReport,
} from '../src/lib/hot-cart-stock';
import { resolveWorkerCartCookie } from '../src/lib/hot-cart-stock-cookie';

test('worker cookie env keys map worker-N → WORKER_COOKIE_N', () => {
  assert.equal(workerCookieEnvKey('worker-1'), 'WORKER_COOKIE_1');
  assert.equal(workerCookieEnvKey('worker-5'), 'WORKER_COOKIE_5');
  assert.equal(workerCookieEnvKey('other'), null);
  assert.equal(isLikelyValidFlipkartCookie('T=only'), false);
  assert.equal(isLikelyValidFlipkartCookie(`${'a'.repeat(40)};${'b'.repeat(40)}`), true);
  const okCookie = `${'x'.repeat(50)};SN=${'y'.repeat(40)}`;
  assert.equal(resolveWorkerCartCookie('worker-2', {
    WORKER_COOKIE_2: okCookie,
  } as NodeJS.ProcessEnv, '/tmp'), okCookie);
  // cwd without .env so truncated env cannot fall back to repo cookies
  assert.equal(resolveWorkerCartCookie('worker-2', {
    WORKER_COOKIE_2: 'T=truncated',
  } as NodeJS.ProcessEnv, '/tmp'), null);
  assert.equal(shouldCartRemoveOnOos(true), true);
  assert.equal(shouldCartRemoveOnOos(false), false);
});

test('shouldAttemptHotCartOosEdit needs live message + notify stamp', () => {
  assert.equal(shouldAttemptHotCartOosEdit({
    lastTelegramMessageId: 2526,
    lastStockNotifiedAt: '2026-11-29T11:57:22.226Z',
  }), true);
  assert.equal(shouldAttemptHotCartOosEdit({
    lastTelegramMessageId: null,
    lastStockNotifiedAt: '2026-11-29T11:57:22.226Z',
  }), false);
  assert.equal(shouldAttemptHotCartOosEdit({
    lastTelegramMessageId: 2526,
    lastStockNotifiedAt: null,
  }), false);
  assert.equal(shouldAttemptHotCartOosEdit({
    lastTelegramMessageId: 2526,
    lastStockNotifiedAt: 'not-a-date',
  }), false);
});

test('hotCartWorkerLabel maps shard ids to Hot/Rest bands', () => {
  assert.equal(hotCartWorkerLabel('worker-1'), 'Hot 1');
  assert.equal(hotCartWorkerLabel('worker-5'), 'Hot 5');
  assert.equal(hotCartWorkerLabel('worker-15'), 'Hot 15');
  assert.equal(hotCartWorkerLabel('worker-16'), 'Rest 1');
  assert.equal(hotCartWorkerLabel('worker-19'), 'Rest 4');
  assert.equal(hotCartWorkerLabel('other'), 'other');
});

test('decorateHotCartReport fills image + affiliate urls from catalogue', () => {
  const report: HotCartReport = {
    ...emptyHotCartReport(),
    shards: [{
      worker: 'worker-1',
      products: 1,
      concurrency: 1,
      skus: [{
        productId: 'WATABC',
        listingId: 'LST',
        title: null,
        lastOutcome: 'oos',
        lastMs: 100,
        lastAt: null,
        inCount: 0,
        oosCount: 1,
        r429Count: 0,
        errCount: 0,
        lastSkipReason: null,
      }],
    }],
  };
  const decorated = decorateHotCartReport(report, [{
    productId: 'WATABC',
    title: 'Casio watch',
    imageUrl: 'https://img.example/x.jpg',
    extrapeUrl: 'https://fkrt.co/x',
    earnlyUrl: 'https://fkrtt.in/en/y',
  }]);
  const sku = decorated.shards[0]!.skus[0]!;
  assert.equal(sku.title, 'Casio watch');
  assert.equal(sku.imageUrl, 'https://img.example/x.jpg');
  assert.equal(sku.extrapeUrl, 'https://fkrt.co/x');
  assert.equal(sku.earnlyUrl, 'https://fkrtt.in/en/y');
});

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
