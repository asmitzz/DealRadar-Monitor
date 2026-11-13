import assert from 'node:assert/strict';
import test from 'node:test';
import { normalizePincodeStockProductUrl, resolveFlipkartWatchPageUrl } from '../src/lib/flipkart-supercoins';
import { shouldRunManualSupercoinProductScan } from '../src/lib/manual-supercoin-notify';
import {
  buyUrlForManualSupercoinWatch,
  isManualSupercoinEligible,
  manualSupercoinPinsNeedFullRefresh,
  manualSupercoinShouldQueueFullPinPass,
  manualSupercoinStockStopAfterMatched,
  manualSupercoinWatchPageUrl,
  shouldSendManualScanTelegram,
} from '../src/lib/manual-supercoin-watches';

const SONATA = {
  productId: 'WATHGWHZWXTHNDHP',
  listingId: 'LSTWATHGWHZWXTHNDHPUUHTK1',
  productUrl: 'https://www.flipkart.com/sonata-verve/p/itm8eb8f533ce0b6?pid=WATHGWHZWXTHNDHP',
  sourceShortUrl: null as string | null,
};

test('Pincode Check / Deep / Minutes paste keeps listing id', () => {
  const pasted = `${SONATA.productUrl}&lid=${SONATA.listingId}&affid=admingopai&affExtParam1=x`;
  assert.equal(
    normalizePincodeStockProductUrl(pasted),
    `https://www.flipkart.com/sonata-verve/p/itm8eb8f533ce0b6?pid=${SONATA.productId}&lid=${SONATA.listingId}`,
  );
  assert.equal(normalizePincodeStockProductUrl('https://example.com/not-flipkart'), null);
});

test('Manual SuperCoins card Open/Post fallback URL reattaches stored listing id', () => {
  assert.equal(
    manualSupercoinWatchPageUrl(SONATA),
    `https://www.flipkart.com/sonata-verve/p/itm8eb8f533ce0b6?pid=${SONATA.productId}&lid=${SONATA.listingId}`,
  );
});

test('Scan alerts toggle gates scanner Telegram', () => {
  assert.equal(shouldSendManualScanTelegram({ scanNotify: true }), true);
  assert.equal(shouldSendManualScanTelegram({ scanNotify: undefined }), true);
  assert.equal(shouldSendManualScanTelegram({ scanNotify: null }), true);
  assert.equal(shouldSendManualScanTelegram({ scanNotify: false }), false);
});

test('Product scan skips scan_notify=false and Brillare digest watches', () => {
  assert.equal(shouldRunManualSupercoinProductScan({ scanNotify: true, label: 'Sonata' }), true);
  assert.equal(shouldRunManualSupercoinProductScan({ scanNotify: false, label: 'Sonata' }), false);
  assert.equal(shouldRunManualSupercoinProductScan({ scanNotify: true, title: 'Brillare oil' }), false);
  assert.equal(shouldRunManualSupercoinProductScan({ scanNotify: false, title: 'Brillare oil' }), false);
});

test('Buy link prefers Earnly then ExtraPe then lid-bearing Flipkart URL', () => {
  assert.equal(
    buyUrlForManualSupercoinWatch({
      ...SONATA,
      affiliateUrl: 'https://extrape.example/x',
      affiliateStatus: 'ready',
      earnlyAffiliateUrl: 'https://fkrtt.in/en/rChh2I',
      earnlyAffiliateStatus: 'ready',
    }, 'earnly'),
    'https://fkrtt.in/en/rChh2I',
  );
  assert.equal(
    buyUrlForManualSupercoinWatch({
      ...SONATA,
      affiliateUrl: 'https://extrape.example/x',
      affiliateStatus: 'ready',
      earnlyAffiliateUrl: null,
      earnlyAffiliateStatus: 'skipped',
    }, 'earnly'),
    'https://extrape.example/x',
  );
  assert.equal(
    buyUrlForManualSupercoinWatch({
      ...SONATA,
      affiliateUrl: null,
      affiliateStatus: 'pending',
      earnlyAffiliateUrl: null,
      earnlyAffiliateStatus: 'pending',
    }, 'earnly'),
    `https://www.flipkart.com/sonata-verve/p/itm8eb8f533ce0b6?pid=${SONATA.productId}&lid=${SONATA.listingId}`,
  );
});

test('eligibility matches Manual SuperCoins card rules', () => {
  assert.equal(isManualSupercoinEligible({
    session: 'in',
    hasBanner: true,
    price: 4344,
    percentage: 79.21,
  }), true);
  assert.equal(isManualSupercoinEligible({
    session: 'in',
    hasBanner: true,
    price: 4344,
    percentage: 50,
  }), false);
  assert.equal(isManualSupercoinEligible({
    session: 'out',
    hasBanner: true,
    price: 4344,
    percentage: 79,
  }), false);
  assert.equal(isManualSupercoinEligible({
    session: 'in',
    hasBanner: false,
    price: 4344,
    percentage: 79,
  }), false);
});

test('View locations / scan share the same page URL builder as Post to Telegram', () => {
  const fromWatch = manualSupercoinWatchPageUrl(SONATA);
  const fromPaste = resolveFlipkartWatchPageUrl({
    url: `${SONATA.productUrl}&lid=${SONATA.listingId}`,
    productId: SONATA.productId,
    listingId: SONATA.listingId,
  });
  assert.equal(fromWatch, fromPaste);
});

test('stock early-exit flag drives View locations full refresh, not pin count', () => {
  assert.equal(manualSupercoinPinsNeedFullRefresh({ stockPinsPartial: true }), true);
  assert.equal(manualSupercoinPinsNeedFullRefresh({ stockPinsPartial: false }), false);
  assert.equal(manualSupercoinPinsNeedFullRefresh({}), false);
});

test('View locations page-0 is not treated as pager; Prev/Next is', () => {
  // Channel "View locations" callback is also mode=page — must still queue full refresh.
  assert.equal(manualSupercoinShouldQueueFullPinPass({
    stockPinsPartial: true,
    isPagerNavigation: false,
  }), true);
  assert.equal(manualSupercoinShouldQueueFullPinPass({
    stockPinsPartial: true,
    isPagerNavigation: true,
  }), false);
  assert.equal(manualSupercoinShouldQueueFullPinPass({
    stockPinsPartial: false,
    isPagerNavigation: false,
  }), false);
});

test('MANUAL_SUPERCOIN_STOCK_STOP_AFTER_MATCHED defaults to 2 and treats 0 as off', () => {
  const prev = process.env.MANUAL_SUPERCOIN_STOCK_STOP_AFTER_MATCHED;
  try {
    delete process.env.MANUAL_SUPERCOIN_STOCK_STOP_AFTER_MATCHED;
    assert.equal(manualSupercoinStockStopAfterMatched(), 2);
    process.env.MANUAL_SUPERCOIN_STOCK_STOP_AFTER_MATCHED = '0';
    assert.equal(manualSupercoinStockStopAfterMatched(), 0);
    process.env.MANUAL_SUPERCOIN_STOCK_STOP_AFTER_MATCHED = '2';
    assert.equal(manualSupercoinStockStopAfterMatched(), 2);
  } finally {
    if (prev === undefined) delete process.env.MANUAL_SUPERCOIN_STOCK_STOP_AFTER_MATCHED;
    else process.env.MANUAL_SUPERCOIN_STOCK_STOP_AFTER_MATCHED = prev;
  }
});
