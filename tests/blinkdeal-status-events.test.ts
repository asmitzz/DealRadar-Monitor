import assert from 'node:assert/strict';
import test from 'node:test';
import { emptyBlinkDealAppStatus, nextBlinkDealAppStatus } from '../src/lib/blinkdeal-status';
import {
  blinkDealStatusEqual,
  deriveBlinkDealStatusEvents,
} from '../src/lib/blinkdeal-status-events';
import {
  buildBlinkDealEndedTelegramMessage,
  buildBlinkDealTelegramLiveMessage,
} from '../src/lib/blinkdeal-notification';
import { resolveBlinkDealTelegramProducts } from '../src/lib/blinkdeal-telegram';

test('deriveBlinkDealStatusEvents emits activated then ended from app_settings transitions', () => {
  const inactive = emptyBlinkDealAppStatus();
  const activated = nextBlinkDealAppStatus(inactive, {
    active: true,
    couponCodes: ['BLINKDEAL60'],
    signature: 'sig-a',
    at: new Date('2026-11-20T10:00:00.000Z'),
  });
  assert.deepEqual(
    deriveBlinkDealStatusEvents(inactive, activated).map((event) => event.type),
    ['activated'],
  );

  const stillLive = nextBlinkDealAppStatus(activated, {
    active: true,
    couponCodes: ['BLINKDEAL60'],
    signature: 'sig-a',
    at: new Date('2026-11-20T10:05:00.000Z'),
  });
  assert.equal(blinkDealStatusEqual(activated, stillLive), true);
  assert.deepEqual(deriveBlinkDealStatusEvents(activated, stillLive), []);
  assert.deepEqual(deriveBlinkDealStatusEvents(activated, activated), []);
  assert.deepEqual(
    deriveBlinkDealStatusEvents(inactive, emptyBlinkDealAppStatus()),
    [],
  );

  const productsOnly = {
    ...activated,
    products: [{
      productId: 1,
      productName: 'Coin',
      brand: 'X',
      productUrl: 'https://www.myntra.com/x/1',
      imageUrl: null,
      weightGrams: 1,
      purityFineness: 0.999,
      purityLabel: '999',
      sellingPrice: 1000,
      couponPrice: 940,
      couponCode: 'BLINKDEAL60',
      couponDiscount: 60,
      couponPercent: 6,
      available: true,
      inventoryCount: 1,
      effectivePricePerFineGram: 940,
    }],
    products_fetched_at: '2026-11-20T10:05:00.000Z',
  };
  assert.equal(blinkDealStatusEqual(activated, productsOnly), true);
  assert.deepEqual(deriveBlinkDealStatusEvents(activated, productsOnly), []);

  const ended = nextBlinkDealAppStatus(activated, {
    active: false,
    couponCodes: [],
    signature: 'sig-a',
    at: new Date('2026-11-20T10:12:00.000Z'),
  });
  const events = deriveBlinkDealStatusEvents(activated, ended);
  assert.equal(events.length, 1);
  assert.equal(events[0].type, 'ended');
  if (events[0].type === 'ended') {
    assert.equal(events[0].liveDurationMs, 12 * 60_000);
  }
});

test('telegram ended copy uses whole minutes', () => {
  assert.equal(buildBlinkDealEndedTelegramMessage(null), 'Blinkdeal ended');
  assert.equal(buildBlinkDealEndedTelegramMessage(45_000), 'Blinkdeal ended in 1 min');
  assert.equal(buildBlinkDealEndedTelegramMessage(12 * 60_000), 'Blinkdeal ended in 12 mins');
});

test('telegram live copy leads with top 5 banner', () => {
  const text = buildBlinkDealTelegramLiveMessage(
    ['BLINKDEAL60'],
    [],
    [],
    { spotRate: { ratePerGram: 14650, sourceOk: true, error: null } },
  );
  assert.match(text, /<b>Blinkdeal is live with the top 5 cheapest \(by ₹\/g\)<\/b>/);
  assert.match(text, /www\.myntra\.com\/gold-coin/);
});

test('resolveBlinkDealTelegramProducts prefers stored Neon catalogue over empty override', () => {
  const product = {
    productId: 9,
    productName: 'Coin',
    brand: 'X',
    productUrl: 'https://www.myntra.com/x/9',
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
    inventoryCount: 1,
    effectivePricePerFineGram: 920,
  };
  const next = {
    ...emptyBlinkDealAppStatus(),
    status: 'active' as const,
    coupon_codes: ['BLINKDEAL8'],
    products: [product],
    products_fetched_at: '2026-11-20T10:00:00.000Z',
  };
  const resolved = resolveBlinkDealTelegramProducts({
    previous: emptyBlinkDealAppStatus(),
    next,
  });
  assert.equal(resolved.length, 1);
  assert.equal(resolved[0]?.productId, 9);
});
