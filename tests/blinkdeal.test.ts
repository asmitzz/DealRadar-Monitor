import assert from 'node:assert/strict';
import test from 'node:test';
import {
  blinkDealCodesOnlySnapshot,
  detectBlinkDealTransition,
  mergeBlinkDealSnapshots,
  parseBlinkDealCartResponse,
  parseBlinkDealHtml,
} from '../src/lib/blinkdeal';

const htmlFor = (products: unknown[]) => `<script>window.__myx = ${JSON.stringify({ searchData: { results: { products } } })}</script>`;
const product = (code = 'BLINKDEAL8', bestPrice = 920) => ({
  productId: 42, product: '24K 999 Gold Coin - 1 gram', additionalInfo: '1g 24 KT', brand: 'Test',
  price: 1000, landingPageUrl: '/test/product/42', inventoryInfo: [{ available: true, inventory: 2 }],
  couponData: { couponDiscount: 80, couponDescription: { couponCode: code, bestPrice } },
});

test('parses eligible gold products without inventing missing product facts', () => {
  const parsed = parseBlinkDealHtml(htmlFor([product(), { ...product('BLINKDEAL6', 940), productId: 43, product: 'Gold product', additionalInfo: '' }]));
  assert.equal(parsed.active, true);
  assert.deepEqual(parsed.couponCodes, ['BLINKDEAL6', 'BLINKDEAL8']);
  assert.equal(parsed.products[0].weightGrams, 1);
  assert.equal(parsed.products[0].purityLabel, '999');
  assert.equal(parsed.products[1].weightGrams, null);
  assert.equal(parsed.products[1].purityLabel, null);
  assert.equal(parsed.products[1].effectivePricePerFineGram, null);
});

test('accepts any gold coupon at or above 2% and ignores weaker discounts', () => {
  const parsed = parseBlinkDealHtml(htmlFor([
    product('GOLD2', 980),
    { ...product('BANK1', 995), productId: 99 },
  ]));
  assert.equal(parsed.active, true);
  assert.deepEqual(parsed.couponCodes, ['GOLD2']);
  assert.equal(parsed.products[0].couponPercent, 2);
});

test('excludes new-account flat coupons like MYNTRA300', () => {
  const parsed = parseBlinkDealHtml(htmlFor([
    { ...product('MYNTRA300', 700), productId: 50, price: 1000 },
    product('BLINKDEAL60', 940),
  ]));
  assert.deepEqual(parsed.couponCodes, ['BLINKDEAL60']);
  assert.equal(parsed.products.every((item) => item.couponCode !== 'MYNTRA300'), true);

  const cart = parseBlinkDealCartResponse({
    applicableCoupons: [
      { code: 'MYNTRA300', description: 'Flat 300 off' },
      { code: 'BLINKDEAL60', description: '6% off' },
    ],
  });
  assert.deepEqual(cart.couponCodes, ['BLINKDEAL60']);
});

test('blinkDealCodesOnlySnapshot drops non-BLINKDEAL codes and stabilizes signature', () => {
  const mixed = parseBlinkDealCartResponse({
    applicableCoupons: [
      { code: 'GOLD2', description: '2% off' },
      { code: 'BLINKDEAL8', description: '8% off' },
    ],
  });
  assert.deepEqual(mixed.couponCodes.sort(), ['BLINKDEAL8', 'GOLD2'].sort());
  const only = blinkDealCodesOnlySnapshot(mixed);
  assert.deepEqual(only.couponCodes, ['BLINKDEAL8']);
  assert.equal(only.active, true);
  const again = blinkDealCodesOnlySnapshot({
    ...mixed,
    couponCodes: ['BLINKDEAL8', 'GOLD5'],
    signature: 'noise',
  });
  assert.equal(again.signature, only.signature);
  assert.equal(
    detectBlinkDealTransition({ status: 'active', signature: only.signature }, again),
    null,
  );
});

test('cart response treats applicable BLINKDEAL as active and disabled coupon as inactive', () => {
  const active = parseBlinkDealCartResponse({ applicableCoupons: [{ code: 'BLINKDEAL8', description: '8% off' }] });
  const disabled = parseBlinkDealCartResponse({ coupons: [{ code: 'BLINKDEAL8', description: '8% off', status: 'ERROR', message: 'disabled' }] });
  const disabledApplicable = parseBlinkDealCartResponse({
    applicableCoupons: [{ code: 'BLINKDEAL8', description: '8% off', status: 'ERROR', message: 'disabled' }],
  });
  const twoPercent = parseBlinkDealCartResponse({ applicableCoupons: [{ code: 'GOLD2', description: '2% off' }] });
  const onePercent = parseBlinkDealCartResponse({ applicableCoupons: [{ code: 'BANK1', description: '1% off' }] });
  assert.equal(active.active, true);
  assert.deepEqual(active.couponCodes, ['BLINKDEAL8']);
  assert.equal(disabled.active, false);
  assert.equal(disabledApplicable.active, false);
  assert.equal(twoPercent.active, true);
  assert.equal(onePercent.active, false);
});

test('detects activation, expiration and material coupon changes without duplicate events', () => {
  const inactive = parseBlinkDealCartResponse({ coupons: [{ code: 'BLINKDEAL8', status: 'ERROR' }] });
  const eight = parseBlinkDealCartResponse({ applicableCoupons: [{ code: 'BLINKDEAL8', description: '8% off' }] });
  const six = parseBlinkDealCartResponse({ applicableCoupons: [{ code: 'BLINKDEAL6', description: '6% off' }] });
  assert.equal(detectBlinkDealTransition({ status: 'inactive', signature: inactive.signature }, eight), 'activated');
  assert.equal(detectBlinkDealTransition({ status: 'active', signature: eight.signature }, eight), null);
  assert.equal(detectBlinkDealTransition({ status: 'active', signature: eight.signature }, six), 'changed');
  assert.equal(detectBlinkDealTransition({ status: 'active', signature: eight.signature }, inactive), 'expired');
});

test('catalogue price or stock movement does not create a coupon-change event', () => {
  const before = parseBlinkDealHtml(htmlFor([product('BLINKDEAL8', 920)]));
  const after = parseBlinkDealHtml(htmlFor([{ ...product('BLINKDEAL8', 828), price: 900, inventoryInfo: [{ available: true, inventory: 1 }], couponData: { couponDiscount: 72, couponDescription: { couponCode: 'BLINKDEAL8', bestPrice: 828 } } }]));
  assert.equal(before.signature, after.signature);
  assert.equal(detectBlinkDealTransition({ status: 'active', signature: before.signature }, after), null);
});

test('cart activation can be combined with catalogue product details', () => {
  const catalogue = parseBlinkDealHtml(htmlFor([product()]));
  const cart = parseBlinkDealCartResponse({ applicableCoupons: [{ code: 'BLINKDEAL8', description: '8% off' }] });
  const merged = mergeBlinkDealSnapshots(catalogue, cart);
  assert.equal(merged.active, true);
  assert.equal(merged.products.length, 1);
  assert.deepEqual(merged.couponCodes, ['BLINKDEAL8']);
  assert.equal(merged.products[0].couponCode, 'BLINKDEAL8');
});
