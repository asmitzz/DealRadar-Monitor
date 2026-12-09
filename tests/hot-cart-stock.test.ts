import assert from 'node:assert/strict';
import test from 'node:test';
import {
  chainHotCartPidWork,
  classifyCartHttpResponse,
  clampHotWorkerCount,
  concurrencyForWorker,
  decideDbAlertGate,
  parseShardConcurrencyMap,
  decideHotCartLiveBannerGate,
  decideHotCartPreLiveBannerGate,
  didPeerWinHotCartOosEditClaim,
  isHotCartPageFetchCookieReady,
  decorateHotCartReport,
  emptyHotCartReport,
  hotCartWorkerLabel,
  isCartSkipOutcome,
  isHotCartPrimaryNotifyKind,
  isHotCartWorkerProcessCommand,
  resolveHotCartReportStatus,
  shouldAttemptHotCartOosEdit,
  shouldClearNotifyClaimOnTelegramFail,
  shouldPublishHotCartBuyEvent,
  workerIdsForCount,
  type HotCartReport,
} from '../src/lib/hot-cart-stock';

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

test('didPeerWinHotCartOosEditClaim when DB notify stamp cleared', () => {
  assert.equal(didPeerWinHotCartOosEditClaim(null), true);
  assert.equal(didPeerWinHotCartOosEditClaim(undefined), true);
  assert.equal(didPeerWinHotCartOosEditClaim(''), true);
  assert.equal(didPeerWinHotCartOosEditClaim('2026-12-01T10:00:00.000Z'), false);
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

test('parseShardConcurrencyMap reads repeatable and comma forms', () => {
  const map = parseShardConcurrencyMap([
    '--workers=6',
    '--shard-concurrency=worker-1:16',
    '--shard-concurrency=worker-2:4,worker-3:8',
    '--shard-concurrency=bad',
    '--shard-concurrency=worker-99:0',
  ]);
  assert.equal(map.get('worker-1'), 16);
  assert.equal(map.get('worker-2'), 4);
  assert.equal(map.get('worker-3'), 8);
  assert.equal(map.get('worker-99'), 1); // clamped floor
  assert.equal(map.has('bad' as string), false);
  assert.equal(concurrencyForWorker('worker-1', map), 16);
  assert.equal(concurrencyForWorker('worker-4', map), 1);
  assert.equal(concurrencyForWorker('worker-4', null), 1);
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

test('shouldClearNotifyClaimOnTelegramFail always clears so Rest can backup TG', () => {
  assert.equal(shouldClearNotifyClaimOnTelegramFail(true), true);
  assert.equal(shouldClearNotifyClaimOnTelegramFail(false), true);
});

test('cart buy event only for first/restock once per wave', () => {
  assert.equal(isHotCartPrimaryNotifyKind('first_stock'), true);
  assert.equal(isHotCartPrimaryNotifyKind('restock'), true);
  assert.equal(isHotCartPrimaryNotifyKind('reminder'), false);
  assert.equal(isHotCartPrimaryNotifyKind('price_change'), false);
  assert.equal(shouldPublishHotCartBuyEvent({ kind: 'first_stock', buyPublishedThisWave: false }), true);
  assert.equal(shouldPublishHotCartBuyEvent({ kind: 'restock', buyPublishedThisWave: true }), false);
  assert.equal(shouldPublishHotCartBuyEvent({ kind: 'reminder', buyPublishedThisWave: false }), false);
});

test('chainHotCartPidWork serializes work per productId', async () => {
  const inflight = new Map<string, Promise<void>>();
  const order: string[] = [];
  let releaseFirst!: () => void;
  const firstGate = new Promise<void>(resolve => { releaseFirst = resolve; });

  const a = chainHotCartPidWork(inflight, 'pid1', async () => {
    order.push('a-start');
    await firstGate;
    order.push('a-end');
  });
  const b = chainHotCartPidWork(inflight, 'pid1', async () => {
    order.push('b');
  });
  const c = chainHotCartPidWork(inflight, 'pid2', async () => {
    order.push('c');
  });

  await c;
  assert.deepEqual(order, ['a-start', 'c']);
  releaseFirst();
  await Promise.all([a, b]);
  assert.deepEqual(order, ['a-start', 'c', 'a-end', 'b']);
  assert.equal(inflight.size, 0);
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

test('decideHotCartPreLiveBannerGate skips mute/brillare/seller before page_fetch', () => {
  assert.deepEqual(
    decideHotCartPreLiveBannerGate({
      scanNotify: true,
      seller: 'Titan',
      isBrillare: false,
    }),
    { ok: true, reason: 'ok' },
  );
  assert.equal(
    decideHotCartPreLiveBannerGate({
      scanNotify: false,
      seller: 'Titan',
      isBrillare: false,
    }).reason,
    'scan_notify_off',
  );
  assert.equal(
    decideHotCartPreLiveBannerGate({
      scanNotify: true,
      seller: ' ',
      isBrillare: false,
    }).reason,
    'no_seller',
  );
  assert.equal(
    decideHotCartPreLiveBannerGate({
      scanNotify: true,
      seller: 'X',
      isBrillare: true,
    }).reason,
    'brillare',
  );
});

test('decideHotCartLiveBannerGate requires live high-SC banner and no Notify Me', () => {
  assert.deepEqual(decideHotCartLiveBannerGate(true, false), { ok: true, reason: 'ok' });
  assert.deepEqual(decideHotCartLiveBannerGate(true), { ok: true, reason: 'ok' });
  assert.deepEqual(decideHotCartLiveBannerGate(false), { ok: false, reason: 'no_banner' });
  assert.deepEqual(decideHotCartLiveBannerGate(true, true), { ok: false, reason: 'notify_me' });
  assert.deepEqual(decideHotCartLiveBannerGate(false, true), { ok: false, reason: 'notify_me' });
});

test('isHotCartPageFetchCookieReady rejects empty/truncated cookies', () => {
  assert.equal(isHotCartPageFetchCookieReady(null), false);
  assert.equal(isHotCartPageFetchCookieReady(''), false);
  assert.equal(isHotCartPageFetchCookieReady('T=abc'), false);
  assert.equal(isHotCartPageFetchCookieReady('T=abc; SN=xyz'), true);
});

test('pageUriFromProductUrl keeps pid/lid query', async () => {
  const { pageUriFromProductUrl } = await import('../src/lib/flipkart-page-fetch.ts');
  assert.equal(
    pageUriFromProductUrl(
      'https://www.flipkart.com/diesel-analog-watch-men/p/itmf99e4a1370eb9?pid=WATEY9PTJEC2PZVB&lid=LSTWATEY9PTJEC2PZVBBTUAH6',
    ),
    '/diesel-analog-watch-men/p/itmf99e4a1370eb9?pid=WATEY9PTJEC2PZVB&lid=LSTWATEY9PTJEC2PZVBBTUAH6',
  );
  assert.equal(pageUriFromProductUrl('not-a-url'), null);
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
