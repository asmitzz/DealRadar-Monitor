import assert from 'node:assert/strict';
import test from 'node:test';
import { chooseDeliverableCoin, couponApplied, deliveryDecision, pickPack, rankCandidates, summarizeCatalogue } from '../extensions/tapworthy-myntra-blink/lib/gold.js';

function coin(
  weight: number,
  price: number,
  code = 'BLINKDEAL60',
  productId = weight * 10,
  inventory = 20,
) {
  return {
    productId,
    name: `BHIMA ${weight}g 24K`,
    brand: 'BHIMA',
    weightGrams: weight,
    price,
    code,
    inventory,
    url: `https://www.myntra.com/${productId}`,
  };
}

test('exact 5g bar wins over smaller coins that also fill 5g', () => {
  const pack = pickPack([
    coin(5, 69920, 'BLINKDEAL60', 23250684),
    coin(1, 14333, 'BLINKDEAL60', 23250690),
    coin(0.5, 7266, 'BLINKDEAL60', 47105923),
    coin(2, 28234, 'BLINKDEAL60', 23250688),
  ], 5);
  assert.equal(pack?.lines.length, 1);
  assert.equal(pack?.lines[0].productId, 23250684);
  assert.equal(pack?.lines[0].quantity, 1);
  assert.equal(pack?.total, 69920);
});

test('a wide 1g and 2g gap stays on 4g instead of mixing to 5g', () => {
  const pack = pickPack([
    coin(2, 28234, 'BLINKDEAL8', 23250688, 2),
    coin(1, 14333, 'BLINKDEAL8', 23250690, 1),
  ], 5);
  assert.equal(pack?.exact, false);
  assert.equal(pack?.mixed, false);
  assert.equal(pack?.lines[0].weightGrams, 2);
  assert.equal(pack?.lines[0].quantity, 2);
  assert.equal(pack?.grams, 4);
});

test('1g tops up 2g only when the per-gram gap is under 200', () => {
  const pack = pickPack([
    coin(2, 28000, 'BLINKDEAL6', 11, 2),
    coin(1, 14100, 'BLINKDEAL6', 12, 1),
  ], 5);
  assert.equal(pack?.mixed, true);
  assert.equal(pack?.grams, 5);
  assert.equal(pack?.lines[0].quantity, 2);
  assert.equal(pack?.lines[1].quantity, 1);
});

test('an empty delivery reply is not treated as undeliverable', () => {
  const decision = deliveryDecision([
    { skuId: '74070448', serviceable: false, serviceabilityEntries: [] },
  ], []);
  assert.equal(decision.inconclusive, true);
  assert.equal(decision.allowed.has('74070448'), true);

  const refused = deliveryDecision([
    { skuId: '1', serviceable: false, serviceabilityEntries: [{ shippingMethod: 'NORMAL' }] },
    { skuId: '2', serviceable: true, serviceabilityEntries: [{ shippingMethod: 'NORMAL' }] },
  ], []);
  assert.equal(refused.inconclusive, false);
  assert.deepEqual([...refused.allowed], ['2']);
});

test('an undeliverable 5g coin falls forward by pack price', () => {
  const cheap = { ...coin(5, 69920, 'BLINKDEAL60', 23250684), skuId: 74070448 };
  const next = { ...coin(5, 69938, 'BLINKDEAL60', 31416932), skuId: 101307153 };
  const gram = { ...coin(1, 14333, 'BLINKDEAL60', 23250690), skuId: 99 };
  const choice = chooseDeliverableCoin([cheap, next, gram], 5, ['101307153', '99']);
  assert.equal(choice.pack?.lines[0].productId, 31416932);
  assert.equal(choice.skipped[0].productId, 23250684);

  const cheaperGram = { ...coin(1, 10000, 'BLINKDEAL60', 23250690), skuId: 99 };
  const byRank = chooseDeliverableCoin([cheap, next, cheaperGram], 5, ['101307153', '99']);
  assert.equal(byRank.pack?.lines[0].productId, 23250690);
  assert.equal(byRank.pack?.lines[0].quantity, 5);
  assert.equal(chooseDeliverableCoin([cheap, gram], 5, []).pack, null);
});

test('the ranked five stay inside the gram cap and keep a live Blink code', () => {
  const products = [
    { ...coin(5, 69920, 'BLINKDEAL60', 1), skuId: 1 },
    { ...coin(5, 70000, 'BLINKDEAL60', 2), skuId: 2 },
    { ...coin(1, 14333, 'BLINKDEAL8', 3), skuId: 3 },
    { ...coin(2, 28234, 'BLINKDEAL6', 4), skuId: 4 },
    { ...coin(0.5, 7266, 'BLINKDEAL60', 5), skuId: 5 },
    { ...coin(20, 200000, 'BLINKDEAL60', 6), skuId: 6 },
    { ...coin(4, 1000, 'HELLOAGAIN', 7), skuId: 7 },
  ];
  const ranked = rankCandidates(products.filter((product) => product.weightGrams <= 5 && product.code.startsWith('BLINK')), 5, 5);
  assert.equal(ranked.some((product) => product.weightGrams > 5), false);
  assert.equal(ranked.some((product) => product.code === 'HELLOAGAIN'), false);
  assert.equal(ranked.some((product) => product.weightGrams === 1), true);
  const choice = chooseDeliverableCoin(products, 5, ['1', '2', '3', '4', '5', '6', '7']);
  assert.equal(choice.pack?.lines.length, 1);
  assert.equal(choice.pack?.lines[0].weightGrams, 5);
  assert.equal(choice.pack?.lines[0].code, 'BLINKDEAL60');
});

test('a 5g cap adds one 5g coin and never a 20g coin', () => {
  const pack = pickPack([
    coin(20, 278367, 'BLINKDEAL60', 31416923),
    coin(5, 69920, 'BLINKDEAL60', 23250684),
    coin(1, 14333, 'BLINKDEAL60', 23250690),
  ], 5);
  assert.equal(pack?.lines.length, 1);
  assert.equal(pack?.lines[0].weightGrams, 5);
  assert.equal(pack?.lines[0].quantity, 1);
  assert.equal(pack?.lines.some((line) => line.weightGrams === 20), false);
});

test('practice run can use a 24K coin that has no Blinkdeal code', () => {
  const summary = summarizeCatalogue([{
    products: [{
      productId: 23250684,
      productName: 'BHIMA 24K 5g gold coin',
      price: 69920,
      inventoryInfo: [{ available: true, inventory: 2 }],
    }],
  }], { requireBlink: false });
  const pack = pickPack(summary.blink, 5);
  assert.equal(summary.blinkActive, false);
  assert.equal(pack?.lines[0].productId, 23250684);
  assert.equal(pack?.lines[0].code, '');
});

test('catalogue summary ignores non-Blink coupons', () => {
  const summary = summarizeCatalogue([{
    products: [
      {
        productId: 1,
        productName: 'BHIMA 24K 5g gold coin',
        price: 70000,
        couponData: { couponDescription: { couponCode: 'HELLOAGAIN', bestPrice: 69800 } },
        inventoryInfo: [{ available: true, inventory: 2 }],
      },
      {
        productId: 2,
        productName: 'BHIMA 24K 5g gold coin',
        price: 70000,
        couponData: { couponDescription: { couponCode: 'BLINKDEAL60', bestPrice: 65000 } },
        inventoryInfo: [{ available: true, inventory: 2 }],
      },
    ],
  }]);
  assert.equal(summary.blinkActive, true);
  assert.equal(summary.blink.length, 1);
  assert.equal(summary.blink[0].code, 'BLINKDEAL60');
  assert.equal(summary.codes.HELLOAGAIN, 1);
});

test('coupon apply accepts only a live Blink code', () => {
  assert.equal(couponApplied({
    applicableCoupons: [{ code: 'BLINKDEAL60', description: '6% off' }],
  }, 'BLINKDEAL60'), true);
  assert.equal(couponApplied({
    coupons: [{ code: 'BLINKDEAL8', status: 'ERROR' }],
  }, 'BLINKDEAL8'), false);
});
