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
  // Different weights so same-weight ₹150 dedupe does not hide the near-tie brand prefer.
  const ranked = rankBlinkDealGoldProducts([
    product({ productId: 1, brand: 'Other Brand', weightGrams: 2, effectivePricePerFineGram: 14_200 }),
    product({
      productId: 2,
      brand: 'Kalyan Jewellers',
      productName: 'Kalyan Jewellers 24KT 999 Purity Lotus Gold Bar Coin - 5 g',
      weightGrams: 5,
      effectivePricePerFineGram: 14_210,
    }),
    product({
      productId: 3,
      brand: 'Malabar Gold & Diamonds',
      productName: 'Malabar Gold & Diamonds 24KT 999 Purity Laxmi Gold Coin - 1 g',
      weightGrams: 1,
      effectivePricePerFineGram: 14_329,
      couponPrice: 14_329,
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

test('rankBlinkDealGoldProducts skips consecutive same-weight within ₹150/g of last kept', () => {
  const ranked = rankBlinkDealGoldProducts([
    product({ productId: 101, weightGrams: 10, effectivePricePerFineGram: 13_000, couponPrice: 130_000 }),
    product({ productId: 102, weightGrams: 10, effectivePricePerFineGram: 13_080, couponPrice: 130_800 }),
    product({ productId: 103, weightGrams: 10, effectivePricePerFineGram: 13_160, couponPrice: 131_600 }),
    product({ productId: 81, weightGrams: 8, effectivePricePerFineGram: 13_200, couponPrice: 105_600 }),
    product({ productId: 82, weightGrams: 8, effectivePricePerFineGram: 13_340, couponPrice: 106_720 }),
    product({ productId: 83, weightGrams: 8, effectivePricePerFineGram: 13_360, couponPrice: 106_880 }),
    product({ productId: 51, weightGrams: 5, effectivePricePerFineGram: 13_400, couponPrice: 67_000 }),
    product({ productId: 52, weightGrams: 5, effectivePricePerFineGram: 13_450, couponPrice: 67_250 }),
  ], 10);

  // 10g: keep 101, skip 102 (₹80), keep 103 (₹160).
  // 8g: keep 81, skip 82 (₹140), keep 83 (₹160).
  // 5g: keep 51, skip 52 (₹50) — all weights use the same band now.
  assert.deepEqual(
    ranked.map((item) => item.productId),
    [101, 103, 81, 83, 51],
  );
});

test('rankBlinkDealGoldProducts collapses Kalyan 4g same ₹/g spam to one', () => {
  const ranked = rankBlinkDealGoldProducts([
    product({
      productId: 401,
      brand: 'Kalyan Jewellers',
      weightGrams: 4,
      effectivePricePerFineGram: 13_421,
      couponPrice: 53_684,
    }),
    product({
      productId: 402,
      brand: 'Kalyan Jewellers',
      weightGrams: 4,
      effectivePricePerFineGram: 13_421,
      couponPrice: 53_684,
    }),
    product({
      productId: 403,
      brand: 'Kalyan Jewellers',
      weightGrams: 4,
      effectivePricePerFineGram: 13_421,
      couponPrice: 53_684,
    }),
    product({
      productId: 404,
      brand: 'Kalyan Jewellers',
      weightGrams: 4,
      effectivePricePerFineGram: 13_421,
      couponPrice: 53_684,
    }),
    product({
      productId: 405,
      brand: 'Kalyan Jewellers',
      weightGrams: 4,
      effectivePricePerFineGram: 13_421,
      couponPrice: 53_684,
    }),
    product({
      productId: 406,
      brand: 'Kalyan Jewellers',
      weightGrams: 4,
      effectivePricePerFineGram: 13_421,
      couponPrice: 53_684,
    }),
    product({ productId: 2, weightGrams: 2, effectivePricePerFineGram: 13_500, couponPrice: 27_000 }),
  ], 10);

  assert.deepEqual(ranked.map((item) => item.productId), [401, 2]);
});

test('rankBlinkDealGoldProducts keeps consecutive 10g when ₹/g gap is ≥ ₹150', () => {
  const ranked = rankBlinkDealGoldProducts([
    product({ productId: 1, weightGrams: 10, effectivePricePerFineGram: 13_000, couponPrice: 130_000 }),
    product({ productId: 2, weightGrams: 10, effectivePricePerFineGram: 13_150, couponPrice: 131_500 }),
    product({ productId: 3, weightGrams: 4, effectivePricePerFineGram: 13_200, couponPrice: 52_800 }),
  ], 5);

  assert.deepEqual(ranked.map((item) => item.productId), [1, 2, 3]);
});

test('rankBlinkDealGoldProducts does not dedupe 10g across a different weight in between', () => {
  const ranked = rankBlinkDealGoldProducts([
    product({ productId: 1, weightGrams: 10, effectivePricePerFineGram: 13_000, couponPrice: 130_000 }),
    product({ productId: 5, weightGrams: 5, effectivePricePerFineGram: 13_050, couponPrice: 65_250 }),
    product({ productId: 2, weightGrams: 10, effectivePricePerFineGram: 13_080, couponPrice: 130_800 }),
  ], 5);

  assert.deepEqual(ranked.map((item) => item.productId), [1, 5, 2]);
});

test('notification Live template lists products with IBJA market vs deltas', () => {
  const item = product({
    productId: 31416960,
    brand: 'Kalyan Jewellers',
    productName: 'Kalyan Jewellers 24KT 999 Purity Lotus Gold Bar Coin - 5 g',
    weightGrams: 5,
    effectivePricePerFineGram: 12_200,
    couponPrice: 61_000,
  });
  const message = buildBlinkDealNotificationMessage(
    ['BLINKDEAL60'],
    [item],
    [{ product: item, link: 'https://myntr.in/abc', affiliateConverted: true, affiliateError: null }],
    {
      marketRate: {
        ratePerGram: 13_390,
        ratePerGramExGst: 13_000,
        gstRate: 0.03,
        purity: '999',
        karat: '24K',
        currency: 'INR',
        rateDate: '2026-11-26',
        session: 'PM',
        fetchedAt: '2026-11-26T12:00:00.000Z',
        sourceName: 'IBJA + 3% GST',
        sourceUrl: 'https://ibjarates.com/',
        attribution: 'IBJA + 3% GST',
        cached: false,
        stale: false,
      },
    },
  );

  assert.match(message, /⚡ Myntra Blinkdeal is LIVE!/);
  assert.match(message, /Coupon: BLINKDEAL60/);
  assert.match(message, /LIVE 24K GOLD RATE: ₹13,390\/g \(IBJA \+ 3% GST\)/);
  assert.match(message, /1\. Kalyan Jewellers 24KT 999 Purity Lotus Gold Bar Coin\.\.\. – 5 Gram/);
  assert.match(message, /💰 Price: ₹61,000/);
  assert.match(message, /📊 Rate: ₹12,200\/g/);
  assert.match(message, /🟢 ₹1,190\/g BELOW MARKET \(8\.89%\)/);
  assert.match(message, /📦 Left: 10 units/);
  assert.match(message, /🔗 https:\/\/myntr\.in\/abc/);
  assert.doesNotMatch(message, /· ₹/); // no horizontal meta joiners
  assert.match(message, /Grab these deals now before they sell out!/);
  assert.match(message, /All links are affiliate links — at no extra cost to you/);
  assert.doesNotMatch(message, /goodreturns/i);
});

test('prepareBlinkDealNotification lists cheapest 24K picks and can skip market fetch', async () => {
  const cheap = product({ productId: 42, effectivePricePerFineGram: 14_000 });
  const expensive = product({ productId: 43, effectivePricePerFineGram: 14_900 });
  const prepared = await prepareBlinkDealNotification(
    ['BLINKDEAL60'],
    [cheap, expensive],
    {
      marketRate: null,
      convertAffiliate: async (url) => `https://myntr.in/x?u=${encodeURIComponent(url)}`,
    },
  );
  assert.equal(prepared.deals.length, 2);
  assert.equal(prepared.deals[0].product.productId, 42);
  assert.equal(prepared.deals[0].affiliateConverted, true);
  assert.match(prepared.deals[0].link, /^https:\/\/myntr\.in\//);
  assert.equal(prepared.message, prepared.liveMessage);
  assert.equal(prepared.spotRatePerGram, null);
  assert.equal(prepared.marketRate, null);
  assert.match(prepared.message, /myntr\.in/);
  assert.doesNotMatch(prepared.message, /goodreturns/i);
  assert.doesNotMatch(prepared.message, /LIVE 24K GOLD RATE/);
});

test('prepareBlinkDealNotification falls back to direct URL when ExtraPe fails', async () => {
  const item = product({ productId: 99, effectivePricePerFineGram: 14_000 });
  const prepared = await prepareBlinkDealNotification(
    ['BLINKDEAL60'],
    [item],
    {
      marketRate: null,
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

test('telegram ended message uses fixed End template', async () => {
  const { buildBlinkDealEndedTelegramMessage } = await import('../src/lib/blinkdeal-notification');
  const text = buildBlinkDealEndedTelegramMessage(233_000);
  assert.match(text, /Myntra Blinkdeal Ended/);
  assert.match(text, /window has ended/);
  assert.doesNotMatch(text, /goodreturns/i);
});
