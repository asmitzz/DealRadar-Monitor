import assert from 'node:assert/strict';
import test from 'node:test';
import {
  emptyBlinkDealAppStatus,
  nextBlinkDealAppStatus,
  parseBlinkDealAppStatus,
  pickBlinkDealCatalogueProducts,
} from '../src/lib/blinkdeal-status';
import type { BlinkDealProduct } from '../src/lib/blinkdeal';

const sampleProduct = (id: number): BlinkDealProduct => ({
  productId: id,
  productName: `Coin ${id}`,
  brand: 'Test',
  productUrl: `https://www.myntra.com/test/${id}`,
  imageUrl: null,
  weightGrams: 1,
  purityFineness: 0.999,
  purityLabel: '999',
  sellingPrice: 1000,
  couponPrice: 920,
  couponCode: 'BLINKDEAL8',
  couponDiscount: 80,
  couponPercent: 8,
  available: true,
  inventoryCount: 2,
  effectivePricePerFineGram: 920,
});

test('parseBlinkDealAppStatus reads status + last_active from JSON', () => {
  const parsed = parseBlinkDealAppStatus(JSON.stringify({
    status: 'active',
    last_active: '2026-11-20T10:00:00.000Z',
    last_ended_at: null,
    coupon_codes: ['BLINKDEAL8'],
    signature: 'sig-1',
    products: [sampleProduct(42)],
    products_fetched_at: '2026-11-20T10:00:05.000Z',
  }));
  assert.equal(parsed.status, 'active');
  assert.equal(parsed.last_active, '2026-11-20T10:00:00.000Z');
  assert.equal(parsed.last_ended_at, null);
  assert.deepEqual(parsed.coupon_codes, ['BLINKDEAL8']);
  assert.equal(parsed.signature, 'sig-1');
  assert.equal(parsed.products.length, 1);
  assert.equal(parsed.products[0]?.productId, 42);
  assert.equal(parsed.products_fetched_at, '2026-11-20T10:00:05.000Z');
});

test('pickBlinkDealCatalogueProducts reuses prior products within 30 minutes', () => {
  const previous = {
    ...emptyBlinkDealAppStatus(),
    products: [sampleProduct(7)],
    products_fetched_at: '2026-11-20T10:00:00.000Z',
  };
  const reused = pickBlinkDealCatalogueProducts({
    fetched: null,
    previous,
    now: new Date('2026-11-20T10:10:00.000Z'),
  });
  assert.equal(reused.products[0]?.productId, 7);
  assert.equal(reused.products_fetched_at, previous.products_fetched_at);

  const stale = pickBlinkDealCatalogueProducts({
    fetched: [],
    previous,
    now: new Date('2026-11-20T10:45:00.000Z'),
  });
  assert.deepEqual(stale.products, []);
  assert.equal(stale.products_fetched_at, null);

  const fresh = pickBlinkDealCatalogueProducts({
    fetched: [sampleProduct(9)],
    previous,
    now: new Date('2026-11-20T10:45:00.000Z'),
  });
  assert.equal(fresh.products[0]?.productId, 9);
  assert.equal(fresh.products_fetched_at, '2026-11-20T10:45:00.000Z');
});

test('nextBlinkDealAppStatus stamps last_active on activate and last_ended_at on expire', () => {
  const activatedAt = new Date('2026-11-20T10:00:00.000Z');
  const endedAt = new Date('2026-11-20T10:05:00.000Z');

  const live = nextBlinkDealAppStatus(emptyBlinkDealAppStatus(), {
    active: true,
    couponCodes: ['BLINKDEAL8'],
    signature: 'sig-live',
    at: activatedAt,
  });
  assert.equal(live.status, 'active');
  assert.equal(live.last_active, activatedAt.toISOString());
  assert.equal(live.last_ended_at, null);

  const stillLive = nextBlinkDealAppStatus(live, {
    active: true,
    couponCodes: ['BLINKDEAL8', 'BLINKDEAL60'],
    signature: 'sig-live-2',
    at: new Date('2026-11-20T10:02:00.000Z'),
  });
  assert.equal(stillLive.status, 'active');
  assert.equal(stillLive.last_active, activatedAt.toISOString());
  assert.deepEqual(stillLive.coupon_codes, ['BLINKDEAL8', 'BLINKDEAL60']);

  const ended = nextBlinkDealAppStatus(stillLive, {
    active: false,
    couponCodes: [],
    signature: 'sig-end',
    at: endedAt,
  });
  assert.equal(ended.status, 'inactive');
  assert.equal(ended.last_active, activatedAt.toISOString());
  assert.equal(ended.last_ended_at, endedAt.toISOString());

  const stillEnded = nextBlinkDealAppStatus(ended, {
    active: false,
    couponCodes: [],
    signature: 'sig-end-2',
    at: new Date('2026-11-20T10:10:00.000Z'),
  });
  assert.equal(stillEnded.last_active, activatedAt.toISOString());
  assert.equal(stillEnded.last_ended_at, endedAt.toISOString());
});
