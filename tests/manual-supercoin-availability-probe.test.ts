import assert from 'node:assert/strict';
import test from 'node:test';
import {
  AVAILABILITY_PROBE_HOT_WORKERS,
  AVAILABILITY_PROBE_REST_WORKERS,
  collectProductListingIds,
  filterHotWatchesForRestShare,
  hasBuyBoxPurchaseCta,
  hotSkuRestShareIndex,
  hotWatchBelongsToRestShare,
  isAvailabilityProbeHotWorker,
  isAvailabilityProbeRestWorker,
  isAvailableSomewhere,
  markStaleAvailabilityProbeReport,
  mergeAvailabilityProbeReports,
  mergeProbeWatchListsByProductId,
  normalizeWatchListingId,
  orderAlternateListingIds,
  primaryListingIdFromProductHtml,
  readAvailabilitySignals,
  resolveAvailabilityProbeReports,
  restWorkerShareIndex,
  shouldProbeAlternateListings,
  type AvailabilityProbeReport,
  type AvailabilityProbeRow,
} from '../src/lib/manual-supercoin-availability-probe';

function row(productId: string): AvailabilityProbeRow {
  return {
    productId,
    label: productId,
    title: null,
    productUrl: `https://example.com/${productId}`,
    extrapeUrl: null,
    earnlyUrl: null,
    seller: null,
    banner: false,
    bannerText: null,
    notify: false,
    changeAddress: false,
    addressControl: null,
    availableSomewhere: false,
    ms: 1,
    error: null,
  };
}

function shard(
  worker: 'worker-1' | 'worker-2' | 'worker-3' | 'worker-4' | 'worker-16' | 'worker-19',
  overrides: Partial<AvailabilityProbeReport> = {},
): AvailabilityProbeReport {
  return {
    status: 'running',
    startedAt: '2026-11-22T00:00:00.000Z',
    finishedAt: null,
    pass: 10,
    done: 20,
    total: 55,
    current: null,
    error: null,
    rows: [row(worker === 'worker-1' ? 'A' : 'B')],
    worker,
    updatedAt: '2026-11-22T00:01:00.000Z',
    ...overrides,
  };
}

test('mergeAvailabilityProbeReports exposes per-worker progress', () => {
  const w1 = shard('worker-1', { pass: 10, done: 20, total: 55, current: 'SKU A' });
  const w2 = shard('worker-2', { pass: 9, done: 5, total: 54, current: 'SKU B' });
  const merged = mergeAvailabilityProbeReports([w1, w2]);
  assert.equal(merged.pass, 9);
  assert.equal(merged.done, 25);
  assert.equal(merged.total, 109);
  assert.equal(merged.workers?.length, 19);
  assert.equal(merged.workers?.[0]?.worker, 'worker-1');
  assert.equal(merged.workers?.[0]?.done, 20);
  assert.equal(merged.workers?.[0]?.assigned?.[0]?.productId, 'A');
  assert.equal(merged.workers?.[0]?.assigned?.[0]?.label, 'A');
  assert.equal(merged.workers?.[1]?.worker, 'worker-2');
  assert.equal(merged.workers?.[1]?.pass, 9);
  assert.equal(merged.workers?.[1]?.assigned?.[0]?.productId, 'B');
  assert.equal(merged.workers?.[2]?.worker, 'worker-3');
  assert.equal(merged.workers?.[2]?.status, 'stopped');
  assert.deepEqual(merged.workers?.[2]?.assigned, []);
  assert.equal(merged.workers?.[15]?.worker, 'worker-16');
  assert.equal(merged.workers?.[15]?.status, 'stopped');
  assert.equal(merged.workers?.[18]?.worker, 'worker-19');
  assert.equal(merged.workers?.[18]?.status, 'stopped');
});

test('markStaleAvailabilityProbeReport stops expired running shards', () => {
  const now = Date.parse('2026-11-22T00:05:00.000Z');
  const stale = markStaleAvailabilityProbeReport(
    shard('worker-1', { updatedAt: '2026-11-22T00:01:00.000Z' }),
    now,
    60_000,
  );
  assert.equal(stale.status, 'stopped');
  const fresh = markStaleAvailabilityProbeReport(
    shard('worker-1', { updatedAt: '2026-11-22T00:04:30.000Z' }),
    now,
    60_000,
  );
  assert.equal(fresh.status, 'running');
  const legacyRunning = markStaleAvailabilityProbeReport(
    { ...shard('worker-1'), updatedAt: null },
    now,
    60_000,
  );
  assert.equal(legacyRunning.status, 'running');
});

test('resolveAvailabilityProbeReports prefers legacy over a lone leftover shard', () => {
  const legacy: AvailabilityProbeReport = {
    status: 'running',
    startedAt: '2026-11-22T00:00:00.000Z',
    finishedAt: null,
    pass: 3,
    done: 100,
    total: 109,
    current: null,
    error: null,
    rows: [row('LEGACY')],
    updatedAt: '2026-11-22T00:04:50.000Z',
  };
  const resolved = resolveAvailabilityProbeReports({
    shards: [shard('worker-1')],
    legacy,
    nowMs: Date.parse('2026-11-22T00:05:00.000Z'),
  });
  assert.equal(resolved.total, 109);
  assert.equal(resolved.rows[0]?.productId, 'LEGACY');
  assert.equal(resolved.warning, undefined);
});

test('resolveAvailabilityProbeReports warns when one dual shard is stopped', () => {
  const resolved = resolveAvailabilityProbeReports({
    shards: [
      shard('worker-1', { status: 'running', updatedAt: '2026-11-22T00:04:50.000Z' }),
      shard('worker-2', { status: 'running', updatedAt: '2026-11-22T00:01:00.000Z' }),
    ],
    legacy: null,
    nowMs: Date.parse('2026-11-22T00:05:00.000Z'),
  });
  // worker-2 file existed but is stale/stopped; padded worker-3..19 are not warned.
  assert.equal(resolved.warning, 'incomplete_shards:worker-2');
  assert.equal(resolved.workers?.[1]?.status, 'stopped');
  assert.equal(resolved.workers?.[15]?.worker, 'worker-16');
  assert.equal(resolved.workers?.[18]?.worker, 'worker-19');
  assert.equal(resolved.status, 'running');
});

test('resolveAvailabilityProbeReports ignores idle empty leftover shards', () => {
  const resolved = resolveAvailabilityProbeReports({
    shards: [
      shard('worker-1', { status: 'running', total: 4, updatedAt: '2026-11-22T00:04:50.000Z' }),
      shard('worker-16', { status: 'running', total: 24, updatedAt: '2026-11-22T00:04:50.000Z' }),
      shard('worker-2', {
        status: 'idle',
        total: 0,
        done: 0,
        rows: [],
        updatedAt: '2026-11-22T00:04:50.000Z',
      }),
    ],
    legacy: null,
    nowMs: Date.parse('2026-11-22T00:05:00.000Z'),
  });
  assert.equal(resolved.warning, undefined);
  assert.equal(resolved.status, 'running');
});

test('select delivery location is not the change button', () => {
  const html = `
    {"isLoggedIn":true}"ppd":{"finalPrice":8000}
    9102 SuperCoins cashback on this product
    "productActionButtonType":"NOTIFY_ME_V4"
    "text":"Notify Me"
    "text":"Select delivery location"
    "default_fk_pp_delivery_widget"
    "contentValue":"Change pincode to exchange item"
  `;
  const signals = readAvailabilitySignals(html);
  assert.equal(signals.banner, true);
  assert.equal(signals.notify, true);
  assert.equal(signals.addressControl, 'Select delivery location');
  assert.equal(signals.changeAddress, false);
});

test('a saved-address Change control is the change button', () => {
  const html = `
    {"isLoggedIn":true}"ppd":{"finalPrice":2000}
    1851 SuperCoins cashback on this product
    "productActionButtonType":"BUY_NOW"
    "text":"Change"
    default_fk_pp_delivery_widget
  `;
  const signals = readAvailabilitySignals(html);
  assert.equal(signals.notify, false);
  assert.equal(signals.addressControl, 'Change');
  assert.equal(signals.changeAddress, true);
  assert.equal(isAvailableSomewhere(signals), true);
});

test('banner + Buy Now without Change is available somewhere', () => {
  const html = `
    {"isLoggedIn":true}"ppd":{"finalPrice":2000}
    1851 SuperCoins cashback on this product
    "productActionButtonType":"BUY_NOW"
    "text":"Select delivery location"
    default_fk_pp_delivery_widget
  `;
  const signals = readAvailabilitySignals(html);
  assert.equal(signals.banner, true);
  assert.equal(signals.notify, false);
  assert.equal(signals.changeAddress, false);
  assert.equal(isAvailableSomewhere(signals), true);
});

test('Plus SuperCoins cashback counts as banner when cashback is over 50%', () => {
  const html = `
    {"isLoggedIn":true}"ppd":{"finalPrice":546}
    551 SuperCoins cashback with Plus
    "productActionButtonType":"BUY_NOW"
    "text":"Select delivery location"
    default_fk_pp_delivery_widget
  `;
  const signals = readAvailabilitySignals(html);
  assert.equal(signals.banner, true);
  assert.match(signals.bannerText ?? '', /551 SuperCoins cashback with/i);
  assert.equal(isAvailableSomewhere(signals), true);
});

test('SuperCoins cashback at or below 50% is not a banner', () => {
  const low = `
    {"isLoggedIn":true}"ppd":{"finalPrice":2000}
    551 SuperCoins cashback with Plus
    "productActionButtonType":"BUY_NOW"
    "text":"Select delivery location"
    default_fk_pp_delivery_widget
  `;
  const equal = `
    {"isLoggedIn":true}"ppd":{"finalPrice":1102}
    551 SuperCoins cashback on this product
    "productActionButtonType":"BUY_NOW"
    "text":"Select delivery location"
    default_fk_pp_delivery_widget
  `;
  assert.equal(readAvailabilitySignals(low).banner, false);
  assert.equal(readAvailabilitySignals(equal).banner, false);
  assert.equal(isAvailableSomewhere(readAvailabilitySignals(low)), false);
});

test('banner text without a parseable price is not treated as banner', () => {
  const html = `
    1851 SuperCoins cashback on this product
    "productActionButtonType":"BUY_NOW"
    "text":"Select delivery location"
    default_fk_pp_delivery_widget
  `;
  const signals = readAvailabilitySignals(html);
  assert.equal(signals.banner, false);
  assert.equal(signals.bannerText, null);
});

test('recommendation NOTIFY_ME does not shadow buy-box BUY_NOW', () => {
  const html = `
    {"isLoggedIn":true}"ppd":{"finalPrice":1399}
    1386 SuperCoins cashback with Plus
    "productActionButtonData_0":{"value":{"productActionButtonType":"BUY_NOW","text":"Buy now"}}
    "productActionButtonData_1":{"value":{"productActionButtonType":"CART_ADD","text":"Add to cart"}}
    "RECOMMENDATION":{"cta":{"productActionButtonType":"NOTIFY_ME","text":"Notify Me"}}
    "text":"Select delivery location"
    default_fk_pp_delivery_widget
  `;
  const signals = readAvailabilitySignals(html);
  assert.equal(signals.banner, true);
  assert.equal(signals.notify, false);
  assert.equal(isAvailableSomewhere(signals), true);
});

test('buy-box CHANGE_ADDRESS still passes when Notify Me is absent and cashback is over 50%', () => {
  const html = `
    {"isLoggedIn":true}"ppd":{"finalPrice":1399}
    1386 SuperCoins cashback with Plus
    "productActionButtonData_0":{"value":{"productActionButtonType":"BUY_NOW","text":"Buy now"}}
    "productActionButtonData_1":{"value":{"productActionButtonType":"CHANGE_ADDRESS","text":"Change Address"}}
    "text":"Select delivery location"
    default_fk_pp_delivery_widget
  `;
  const signals = readAvailabilitySignals(html);
  assert.equal(signals.banner, true);
  assert.equal(signals.notify, false);
  assert.equal(signals.changeAddress, true);
  assert.equal(isAvailableSomewhere(signals), true);
});

test('buy-box NOTIFY_ME wins over recommendation BUY_NOW', () => {
  const html = `
    {"isLoggedIn":true}"ppd":{"finalPrice":1499}
    1485 SuperCoins cashback on this product
    "productActionButtonData_0":{"value":{"productActionButtonType":"NOTIFY_ME","text":"Notify Me"}}
    "RECOMMENDATION":{"cta":{"productActionButtonType":"BUY_NOW","text":"Buy now"}}
    "text":"Select delivery location"
    default_fk_pp_delivery_widget
  `;
  const signals = readAvailabilitySignals(html);
  assert.equal(signals.notify, true);
  assert.equal(isAvailableSomewhere(signals), false);
});

test('alternate-lid probe triggers only for buyable buy-box without high-SC banner', () => {
  const buyNoBanner = `
    "productActionButtonData_0":{"value":{"productActionButtonType":"BUY_NOW","text":"Buy Now"}}
    10 SuperCoins cashback with Plus
  `;
  const signalsBuy = readAvailabilitySignals(buyNoBanner);
  assert.equal(signalsBuy.banner, false);
  assert.equal(signalsBuy.notify, false);
  assert.equal(hasBuyBoxPurchaseCta(buyNoBanner), true);
  assert.equal(shouldProbeAlternateListings(signalsBuy, buyNoBanner), true);

  const cartAddNoBanner = `
    "productActionButtonData_0":{"value":{"productActionButtonType":"CART_ADD","text":"Add to cart"}}
    10 SuperCoins cashback with Plus
  `;
  assert.equal(hasBuyBoxPurchaseCta(cartAddNoBanner), true);
  assert.equal(
    shouldProbeAlternateListings(readAvailabilitySignals(cartAddNoBanner), cartAddNoBanner),
    true,
  );

  const notifyNoBanner = `
    "productActionButtonData_0":{"value":{"productActionButtonType":"NOTIFY_ME","text":"Notify Me"}}
  `;
  const signalsNotify = readAvailabilitySignals(notifyNoBanner);
  assert.equal(shouldProbeAlternateListings(signalsNotify, notifyNoBanner), false);

  const buyWithBanner = `
    {"isLoggedIn":true}"ppd":{"finalPrice":1499}
    1485 SuperCoins cashback on this product
    "productActionButtonData_0":{"value":{"productActionButtonType":"BUY_NOW","text":"Buy Now"}}
  `;
  const signalsBanner = readAvailabilitySignals(buyWithBanner);
  assert.equal(shouldProbeAlternateListings(signalsBanner, buyWithBanner), false);
});

test('collectProductListingIds finds LST lids for the pid only', () => {
  const pid = 'WATHF4D5ZTD4RXBZ';
  const blob = `lid=LSTWATHF4D5ZTD4RXBZA06OGC other LSTWATGUGYYH77J9YZ7AAAAAA and LSTWATHF4D5ZTD4RXBZ8VLAFQ`;
  assert.deepEqual(
    collectProductListingIds(blob, pid).sort(),
    ['LSTWATHF4D5ZTD4RXBZ8VLAFQ', 'LSTWATHF4D5ZTD4RXBZA06OGC'].sort(),
  );
});

test('orderAlternateListingIds skips seed buy-box lid already covered by pid-only', () => {
  const pid = 'WATHF4D5ZTD4RXBZ';
  const seedLid = 'LSTWATHF4D5ZTD4RXBZA06OGC';
  const otherLid = 'LSTWATHF4D5ZTD4RXBZ8VLAFQ';
  const seedHtml = `?pid=${pid}&lid=${seedLid} also ${otherLid}`;
  assert.equal(primaryListingIdFromProductHtml(seedHtml, pid), seedLid);
  assert.deepEqual(
    orderAlternateListingIds({
      productId: pid,
      seedHtml,
      sellerLids: [seedLid, otherLid, 'LSTWATHF4D5ZTD4RXBZSELLER'],
    }),
    [otherLid, 'LSTWATHF4D5ZTD4RXBZSELLER'],
  );
});

test('normalizeWatchListingId accepts only LST{pid}… lids', () => {
  const pid = 'WATHGXZJWZNB5MTT';
  assert.equal(
    normalizeWatchListingId(pid, 'LSTWATHGXZJWZNB5MTTXLSTXN'),
    'LSTWATHGXZJWZNB5MTTXLSTXN',
  );
  assert.equal(normalizeWatchListingId(pid, 'lstwathgxzjwznb5mttxlstxn'), 'LSTWATHGXZJWZNB5MTTXLSTXN');
  assert.equal(normalizeWatchListingId(pid, 'LSTWATHF4CJNEAJCEHR9VDAY9'), null);
  assert.equal(normalizeWatchListingId(pid, ''), null);
  assert.equal(normalizeWatchListingId(pid, null), null);
});

test('orderAlternateListingIds preferred first; preferredOnly never leaks seed lids', () => {
  const pid = 'WATHGXZJWZNB5MTT';
  const seedLid = 'LSTWATHGXZJWZNB5MTTAAAAAA';
  const preferred = 'LSTWATHGXZJWZNB5MTTXLSTXN';
  const otherSeed = 'LSTWATHGXZJWZNB5MTTBBBBBB';
  const seedHtml = `?pid=${pid}&lid=${seedLid} ${otherSeed}`;

  assert.deepEqual(
    orderAlternateListingIds({
      productId: pid,
      seedHtml,
      sellerLids: ['LSTWATHGXZJWZNB5MTTSELLER'],
      preferredListingIds: [preferred, 'LSTOTHERPRODUCTXXXX'],
    }),
    [preferred, otherSeed, 'LSTWATHGXZJWZNB5MTTSELLER'],
  );

  assert.deepEqual(
    orderAlternateListingIds({
      productId: pid,
      seedHtml,
      sellerLids: ['LSTWATHGXZJWZNB5MTTSELLER'],
      preferredListingIds: [preferred],
      preferredOnly: true,
    }),
    [preferred],
  );

  // preferred == seed buy-box → excluded even in preferredOnly
  assert.deepEqual(
    orderAlternateListingIds({
      productId: pid,
      seedHtml,
      preferredListingIds: [seedLid],
      preferredOnly: true,
    }),
    [],
  );
});

test('Rest/Hot worker helpers + Hot→Rest share partitioning', () => {
  assert.equal(AVAILABILITY_PROBE_HOT_WORKERS.length, 15);
  assert.equal(AVAILABILITY_PROBE_HOT_WORKERS[0], 'worker-1');
  assert.equal(AVAILABILITY_PROBE_HOT_WORKERS[14], 'worker-15');
  assert.deepEqual([...AVAILABILITY_PROBE_REST_WORKERS], [
    'worker-16', 'worker-17', 'worker-18', 'worker-19',
  ]);

  assert.equal(isAvailabilityProbeRestWorker('worker-16'), true);
  assert.equal(isAvailabilityProbeRestWorker('worker-6'), false);
  assert.equal(isAvailabilityProbeHotWorker('worker-6'), true);
  assert.equal(isAvailabilityProbeHotWorker('worker-16'), false);

  assert.equal(restWorkerShareIndex('worker-16'), 0);
  assert.equal(restWorkerShareIndex('worker-19'), 3);
  assert.equal(restWorkerShareIndex('worker-1'), null);

  const diesel = 'WATEY9PTJEC2PZVB';
  const share = hotSkuRestShareIndex(diesel);
  assert.ok(share >= 0 && share <= 3);
  assert.equal(hotSkuRestShareIndex(diesel.toLowerCase()), share);
  assert.equal(hotSkuRestShareIndex(`  ${diesel}  `), share);

  const restWorker = AVAILABILITY_PROBE_REST_WORKERS[share];
  assert.equal(hotWatchBelongsToRestShare(diesel, restWorker), true);
  for (const other of AVAILABILITY_PROBE_REST_WORKERS) {
    if (other === restWorker) continue;
    assert.equal(hotWatchBelongsToRestShare(diesel, other), false);
  }

  const hot = [
    { productId: 'WATEY9PTJEC2PZVB' },
    { productId: 'WATHGXZJWZNB5MTT' },
    { productId: 'WATFJJKTFJ9DWZSJ' },
    { productId: 'AAAA' },
    { productId: 'BBBB' },
    { productId: 'CCCC' },
    { productId: 'DDDD' },
    { productId: 'EEEE' },
  ];
  const buckets = AVAILABILITY_PROBE_REST_WORKERS.map(worker =>
    filterHotWatchesForRestShare(hot, worker).map(w => w.productId),
  );
  assert.equal(buckets.flat().length, hot.length);
  assert.equal(new Set(buckets.flat()).size, hot.length);
  assert.deepEqual(filterHotWatchesForRestShare(hot, 'worker-1'), []);

  const owned = [{ productId: 'REST1' }, { productId: diesel }];
  const shared = filterHotWatchesForRestShare(hot, restWorker);
  const merged = mergeProbeWatchListsByProductId(owned, shared);
  assert.equal(merged[0]?.productId, 'REST1');
  assert.equal(merged.filter(w => w.productId === diesel).length, 1);
  assert.ok(merged.length >= owned.length);
});
