import assert from 'node:assert/strict';
import test from 'node:test';
import type { BlinkDealProduct } from '../src/lib/blinkdeal';
import {
  buildBlinkDealExpiredMessage,
  buildBlinkDealNotificationMessage,
  buildBlinkDealRateLine,
  formatLiveDuration,
  prepareBlinkDealNotification,
  rankBlinkDealGoldProducts,
} from '../src/lib/blinkdeal-notification';

function product(overrides: Partial<BlinkDealProduct> = {}): BlinkDealProduct {
  return {
    productId: 1,
    productName: 'Gold Coin',
    brand: 'BHIMA',
    productUrl: 'https://www.myntra.com/gold/1',
    imageUrl: null,
    weightGrams: 5,
    purityFineness: 0.999,
    purityLabel: '999',
    sellingPrice: 75_000,
    couponPrice: 70_970,
    couponCode: 'BLINKDEAL60',
    couponDiscount: 4_030,
    couponPercent: 6,
    available: true,
    inventoryCount: 10,
    effectivePricePerFineGram: 14_194,
    ...overrides,
  };
}

test('ranks in-stock 24K by ₹/g and prefers Kalyan/Malabar on near ties', () => {
  const ranked = rankBlinkDealGoldProducts([
    product({ productId: 1, brand: 'Other Brand', effectivePricePerFineGram: 14_200 }),
    product({
      productId: 2,
      brand: 'Kalyan Jewellers',
      productName: 'Kalyan Jewellers 24KT 999 Purity Lotus Gold Bar Coin - 5 g',
      effectivePricePerFineGram: 14_210,
    }),
    product({
      productId: 3,
      brand: 'Malabar Gold & Diamonds',
      productName: 'Malabar Gold & Diamonds 24KT 999 Purity Laxmi Gold Coin - 5 g',
      effectivePricePerFineGram: 14_329,
      couponPrice: 71_645,
    }),
    product({ productId: 4, purityFineness: 0.916, purityLabel: '916', effectivePricePerFineGram: 13_000 }),
    product({ productId: 5, available: false, effectivePricePerFineGram: 10_000 }),
  ], 3);

  assert.deepEqual(ranked.map((item) => item.productId), [2, 1, 3]);
});

test('rankBlinkDealGoldProducts skips 20g so the next pick fills Top 5', () => {
  const ranked = rankBlinkDealGoldProducts([
    product({
      productId: 20,
      weightGrams: 20,
      brand: 'Kalyan Jewellers',
      effectivePricePerFineGram: 13_000,
      couponPrice: 260_000,
    }),
    product({ productId: 10, weightGrams: 10, effectivePricePerFineGram: 13_100, couponPrice: 131_000 }),
    product({ productId: 5, weightGrams: 5, effectivePricePerFineGram: 13_200, couponPrice: 66_000 }),
    product({ productId: 2, weightGrams: 2, effectivePricePerFineGram: 13_300, couponPrice: 26_600 }),
    product({ productId: 1, weightGrams: 1, effectivePricePerFineGram: 13_400, couponPrice: 13_400 }),
    product({ productId: 8, weightGrams: 8, effectivePricePerFineGram: 13_500, couponPrice: 108_000 }),
  ], 5);

  assert.equal(ranked.some((item) => Math.round(item.weightGrams ?? 0) === 20), false);
  assert.equal(ranked.length, 5);
  assert.deepEqual(ranked.map((item) => item.productId), [10, 5, 2, 1, 8]);
});

test('notification matches expected BlinkDeal format with direct product links', () => {
  const item = product({
    productId: 31416960,
    brand: 'Kalyan Jewellers',
    productName: 'Kalyan Jewellers 24KT 999 Purity Lotus Gold Bar Coin - 5 g',
  });
  const message = buildBlinkDealNotificationMessage(
    ['BLINKDEAL60'],
    [item],
    [{ product: item, link: 'https://www.myntra.com/31416960', affiliateConverted: false, affiliateError: null }],
    {
      spotRate: { ratePerGram: null, sourceOk: false, error: 'could not be read' },
      skuCount: 15,
    },
  );

  assert.match(message, /🟢 24K gold rate today: not available right now \(goodreturns\.in could not be read\)/);
  assert.match(message, /BLINKDEAL60 \(6% off\): 15 SKUs carry it\. Best in-stock 24K picks/);
  assert.match(message, /1\. Kalyan Jewellers 24KT 999 Purity Lotus Gold Bar Coin - 5 g/);
  assert.match(message, /Rs 70,970 for 5 g = Rs 14,194\/g, 10 left/);
  assert.match(message, /https:\/\/www\.myntra\.com\/31416960/);
  assert.doesNotMatch(message, /affiliate|extrape|fine gm|Detected at|Current best/i);
});

test('prepareBlinkDealNotification lists cheapest 24K picks without spot filter', async () => {
  const cheap = product({ productId: 42, effectivePricePerFineGram: 14_000 });
  const expensive = product({ productId: 43, effectivePricePerFineGram: 14_900 });
  const prepared = await prepareBlinkDealNotification(
    ['BLINKDEAL60'],
    [cheap, expensive],
    {
      fetchSpotRate: async () => ({
        ratePerGram: null,
        sourceOk: false,
        error: 'goodreturns.in could not be read',
      }),
      convertAffiliate: async (url) => `https://myntr.in/x?u=${encodeURIComponent(url)}`,
    },
  );
  assert.equal(prepared.deals.length, 2);
  assert.equal(prepared.deals[0].product.productId, 42);
  assert.equal(prepared.deals[0].affiliateConverted, true);
  assert.match(prepared.deals[0].link, /^https:\/\/myntr\.in\//);
  assert.equal(prepared.message, prepared.liveMessage);
  assert.match(prepared.message, /goodreturns\.in could not be read/);
  assert.match(prepared.message, /myntr\.in/);
});

test('prepareBlinkDealNotification falls back to direct URL when ExtraPe fails', async () => {
  const item = product({ productId: 99, effectivePricePerFineGram: 14_000 });
  const prepared = await prepareBlinkDealNotification(
    ['BLINKDEAL60'],
    [item],
    {
      spotRatePerGram: null,
      convertAffiliate: async () => {
        throw new Error('ExtraPe down');
      },
    },
  );
  assert.equal(prepared.deals[0].link, 'https://www.myntra.com/99');
  assert.equal(prepared.deals[0].affiliateConverted, false);
  assert.equal(prepared.deals[0].affiliateError, 'ExtraPe down');
});

test('rate line formats available and missing goodreturns values', () => {
  assert.equal(
    buildBlinkDealRateLine({ ratePerGram: 14_650, sourceOk: true, error: null }),
    '🟢 24K gold rate today: Rs 14,650/g (goodreturns.in)',
  );
  assert.equal(
    buildBlinkDealRateLine({ ratePerGram: null, sourceOk: false, error: 'x' }),
    '🟢 24K gold rate today: not available right now (goodreturns.in could not be read)',
  );
});

test('expired message includes live duration on a second line', () => {
  assert.equal(formatLiveDuration(233_000), '3m 53s');
  assert.equal(
    buildBlinkDealExpiredMessage(['BLINKDEAL60'], 233_000),
    '🔴 BLINKDEAL60 has ended now.\nIt was live for about 3m 53s.',
  );
});

test('telegram ended message uses minute round', async () => {
  const { buildBlinkDealEndedTelegramMessage } = await import('../src/lib/blinkdeal-notification');
  assert.equal(buildBlinkDealEndedTelegramMessage(233_000), 'Blinkdeal ended in 4 mins');
});
