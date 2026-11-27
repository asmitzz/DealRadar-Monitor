import assert from 'node:assert/strict';
import test from 'node:test';
import type { BlinkDealProduct } from '../src/lib/blinkdeal';
import {
  blinkDealProductsEqual,
  blinkDealProductsFingerprint,
  blinkDealStatusEqual,
} from '../src/lib/blinkdeal-status-events';
import { emptyBlinkDealAppStatus, nextBlinkDealAppStatus } from '../src/lib/blinkdeal-status';
import {
  blinkDealTelegramChunksFingerprint,
  resolveBlinkDealTelegramProducts,
} from '../src/lib/blinkdeal-telegram';
import {
  emptyBlinkDealTelegramLiveState,
  parseBlinkDealTelegramLiveState,
} from '../src/lib/blinkdeal-telegram-live-state';
import { rankBlinkDealGoldProducts } from '../src/lib/blinkdeal-notification';

function product(overrides: Partial<BlinkDealProduct> = {}): BlinkDealProduct {
  return {
    productId: 1,
    productName: 'Gold Coin',
    brand: 'Kalyan Jewellers',
    productUrl: 'https://www.myntra.com/1',
    imageUrl: null,
    weightGrams: 4,
    purityFineness: 0.999,
    purityLabel: '999',
    sellingPrice: 54_000,
    couponPrice: 53_684,
    couponCode: 'BLINKDEAL60',
    couponDiscount: 316,
    couponPercent: 1,
    available: true,
    inventoryCount: 6,
    effectivePricePerFineGram: 13_421,
    ...overrides,
  };
}

test('status equal ignores products; products fingerprint catches OOS/price/qty', () => {
  const live = nextBlinkDealAppStatus(emptyBlinkDealAppStatus(), {
    active: true,
    couponCodes: ['BLINKDEAL60'],
    signature: 'sig-1',
    at: new Date('2026-11-27T00:00:00.000Z'),
    products: [product({ productId: 1, inventoryCount: 6 })],
    productsFetchedAt: '2026-11-27T00:00:00.000Z',
  });
  const refreshed = {
    ...live,
    products: [product({ productId: 1, inventoryCount: 0, available: false })],
    products_fetched_at: '2026-11-27T00:01:00.000Z',
  };
  assert.equal(blinkDealStatusEqual(live, refreshed), true);
  assert.equal(blinkDealProductsEqual(live.products, refreshed.products), false);
  assert.notEqual(
    blinkDealProductsFingerprint(live.products),
    blinkDealProductsFingerprint(refreshed.products),
  );
});

test('rank drops OOS and fills next eligible before Top 10 cut', () => {
  const ranked = rankBlinkDealGoldProducts([
    product({ productId: 1, weightGrams: 2, effectivePricePerFineGram: 13_000, inventoryCount: 0, available: false }),
    product({ productId: 2, weightGrams: 5, effectivePricePerFineGram: 13_100, inventoryCount: 3 }),
    product({ productId: 3, weightGrams: 1, effectivePricePerFineGram: 13_200, inventoryCount: 8 }),
  ], 10);
  assert.deepEqual(ranked.map((item) => item.productId), [2, 3]);
});

test('chunk fingerprint stable for identical Live HTML', () => {
  const chunks = [
    { text: '<b>LIVE</b>\n1. Coin', buyButtons: [] },
    { text: 'continued', buyButtons: [{ label: 'Buy', url: 'https://myntr.in/x' }] },
  ];
  assert.equal(
    blinkDealTelegramChunksFingerprint(chunks),
    blinkDealTelegramChunksFingerprint([...chunks]),
  );
  assert.notEqual(
    blinkDealTelegramChunksFingerprint(chunks),
    blinkDealTelegramChunksFingerprint([
      { text: '<b>LIVE</b>\n1. Coin v2', buyButtons: [] },
      chunks[1],
    ]),
  );
});

test('resolveBlinkDealTelegramProducts prefers explicit then next then previous', () => {
  const previous = nextBlinkDealAppStatus(emptyBlinkDealAppStatus(), {
    active: true,
    couponCodes: ['BLINKDEAL60'],
    signature: 'sig',
    products: [product({ productId: 9 })],
  });
  const next = {
    ...previous,
    products: [product({ productId: 2 })],
  };
  assert.equal(
    resolveBlinkDealTelegramProducts({ previous, next, products: [product({ productId: 7 })] })[0]?.productId,
    7,
  );
  assert.equal(resolveBlinkDealTelegramProducts({ previous, next })[0]?.productId, 2);
  assert.equal(
    resolveBlinkDealTelegramProducts({ previous, next: { ...next, products: [] } })[0]?.productId,
    9,
  );
});

test('parseBlinkDealTelegramLiveState keeps message ids', () => {
  const parsed = parseBlinkDealTelegramLiveState(JSON.stringify({
    signature: 'sig',
    chatId: '-1001',
    messageIds: [11, 12],
    contentFingerprint: 'fp',
    updatedAt: '2026-11-27T00:00:00.000Z',
  }));
  assert.deepEqual(parsed.messageIds, [11, 12]);
  assert.equal(parsed.chatId, '-1001');
  assert.deepEqual(parseBlinkDealTelegramLiveState(null), emptyBlinkDealTelegramLiveState());
});
