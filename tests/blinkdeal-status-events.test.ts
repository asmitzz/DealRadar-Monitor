import assert from 'node:assert/strict';
import test from 'node:test';
import { emptyBlinkDealAppStatus, nextBlinkDealAppStatus } from '../src/lib/blinkdeal-status';
import {
  blinkDealProductsEqual,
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
  assert.equal(blinkDealProductsEqual(activated.products, productsOnly.products), false);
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

test('telegram ended copy uses End template', () => {
  const text = buildBlinkDealEndedTelegramMessage(null);
  assert.match(text, /Myntra Blinkdeal Ended/);
  assert.match(text, /window has ended/);
});

test('telegram live copy leads with premium LIVE title, coupon, market rate, and no goodreturns', () => {
  const text = buildBlinkDealTelegramLiveMessage(
    ['BLINKDEAL60'],
    [],
    [],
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
  assert.match(text, /⚡ GOLD BLINKDEAL IS LIVE!/);
  assert.match(text, /Coupon: <code>BLINKDEAL60<\/code>/);
  assert.match(text, /LIVE 24K GOLD RATE: ₹13,390\/g \(IBJA \+ 3% GST\)/);
  assert.match(text, /www\.myntra\.com\/gold-coin/);
  assert.match(text, /All links are affiliate links/);
  assert.doesNotMatch(text, /goodreturns/i);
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
