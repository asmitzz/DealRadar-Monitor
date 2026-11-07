import assert from 'node:assert/strict';
import test from 'node:test';
import type { BlinkDealProduct } from '../src/lib/blinkdeal';
import {
  buildBlinkDealNotificationMessage,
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
    weightGrams: 1,
    purityFineness: 0.999,
    purityLabel: '999',
    sellingPrice: 15_000,
    couponPrice: 14_100,
    couponCode: 'BLINKDEAL6',
    couponDiscount: 900,
    couponPercent: 6,
    available: true,
    inventoryCount: 1,
    effectivePricePerFineGram: 14_114.11,
    ...overrides,
  };
}

test('ranks only available verified 24K and 22K products by fine-gold price', () => {
  const ranked = rankBlinkDealGoldProducts([
    product({ productId: 1, effectivePricePerFineGram: 14_100 }),
    product({ productId: 2, purityFineness: 0.916, purityLabel: '916', effectivePricePerFineGram: 13_900 }),
    product({ productId: 3, purityFineness: 0.75, purityLabel: '18K', effectivePricePerFineGram: 12_000 }),
    product({ productId: 4, available: false, effectivePricePerFineGram: 10_000 }),
    product({ productId: 5, purityFineness: null, purityLabel: null, effectivePricePerFineGram: null }),
  ]);
  assert.deepEqual(ranked.map((item) => item.productId), [2, 1]);
});

test('notification includes ranked deal facts and verified coupon percentage', () => {
  const item = product();
  const message = buildBlinkDealNotificationMessage(
    ['BLINKDEAL6'],
    [item],
    [{ product: item, link: 'https://extrape.example/deal', affiliateConverted: true, affiliateError: null }],
    new Date('2026-11-05T10:00:00Z'),
  );
  assert.match(message, /BLINKDEAL6 @ 6% IS LIVE/);
  assert.match(message, /24K · 999/);
  assert.match(message, /Coupon price: ₹14,100/);
  assert.match(message, /https:\/\/extrape\.example\/deal/);
  assert.doesNotMatch(message, /market|below|above/i);
});

test('affiliate conversion failure falls back to the verified product URL', async () => {
  const item = product();
  const prepared = await prepareBlinkDealNotification(
    ['BLINKDEAL6'],
    [item],
    async () => { throw new Error('session expired'); },
  );
  assert.equal(prepared.deals[0].affiliateConverted, false);
  assert.equal(prepared.deals[0].affiliateError, 'session expired');
  assert.match(prepared.message, new RegExp(item.productUrl));
});
