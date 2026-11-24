import assert from 'node:assert/strict';
import test from 'node:test';
import {
  chooseDeliverableCoin,
  couponApplied,
  deliveryDecision,
  extractMyxPayload,
  packUsesUnknownSku,
  pickPack,
  rankCandidates,
  rankCheapestDeals,
  summarizeCatalogue,
} from '../extensions/tapworthy-myntra-blink/lib/gold.js';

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

test('unknown SKUs stay eligible when another coin is deliverable', () => {
  const decision = deliveryDecision([
    { skuId: 'bhima', serviceable: true, serviceabilityEntries: [{ shippingMethod: 'NORMAL' }] },
    { skuId: 'gadgil', serviceable: false, serviceabilityEntries: [] },
  ], []);
  assert.equal(decision.allowed.has('bhima'), true);
  assert.equal(decision.allowed.has('gadgil'), true);
  assert.equal(decision.unknown.has('gadgil'), true);
  assert.equal(decision.inconclusive, true);
  assert.deepEqual(decision.refused, []);
});

test('requested SKUs missing from the reply stay unknown', () => {
  const decision = deliveryDecision(
    [{ skuId: 'bhima', serviceable: true, serviceabilityEntries: [{ shippingMethod: 'NORMAL' }] }],
    [],
    ['bhima', 'gadgil'],
  );
  assert.equal(decision.allowed.has('bhima'), true);
  assert.equal(decision.allowed.has('gadgil'), true);
  assert.equal(decision.unknown.has('gadgil'), true);
  assert.deepEqual(decision.refused, []);
});

test('empty placeholder serviceability entries are unknown, not refused', () => {
  const decision = deliveryDecision([
    { skuId: 'bhima', serviceable: true, serviceabilityEntries: [{ shippingMethod: 'NORMAL' }] },
    { skuId: 'gadgil', serviceable: false, serviceabilityEntries: [{}] },
  ], []);
  assert.equal(decision.allowed.has('gadgil'), true);
  assert.equal(decision.unknown.has('gadgil'), true);
  assert.deepEqual(decision.refused, []);
});

test('bag copy is uncertain only when the chosen pack uses an unknown SKU', () => {
  const decision = deliveryDecision([
    { skuId: 'bhima', serviceable: true, serviceabilityEntries: [{ shippingMethod: 'NORMAL' }] },
    { skuId: 'gadgil', serviceable: false, serviceabilityEntries: [] },
  ], []);
  const barPack = { lines: [{ skuId: 'bhima', weightGrams: 5, quantity: 1 }] };
  const gramPack = { lines: [{ skuId: 'gadgil', weightGrams: 1, quantity: 5 }] };
  assert.equal(packUsesUnknownSku(barPack, decision.unknown), false);
  assert.equal(packUsesUnknownSku(gramPack, decision.unknown), true);
});

test('cheaper 1g packs beat a single 4g or 5g bar', () => {
  const four = pickPack([
    coin(4, 53185, 'BLINKDEAL60', 40),
    coin(2, 26668, 'BLINKDEAL60', 20),
    coin(1, 13293, 'BLINKDEAL60', 10),
  ], 4);
  assert.equal(four?.lines[0].weightGrams, 1);
  assert.equal(four?.lines[0].quantity, 4);
  assert.equal(four?.total, 53172);

  const five = pickPack([
    coin(5, 66474, 'BLINKDEAL60', 50),
    coin(1, 13293, 'BLINKDEAL60', 10),
  ], 5);
  assert.equal(five?.lines[0].weightGrams, 1);
  assert.equal(five?.lines[0].quantity, 5);
  assert.equal(five?.total, 66465);
});

test('chooseDeliverable keeps a cheaper unknown 1g over a deliverable bar', () => {
  const bar = { ...coin(5, 66474, 'BLINKDEAL60', 50), skuId: 74070448 };
  const gram = { ...coin(1, 13293, 'BLINKDEAL60', 10), skuId: 103823981 };
  const decision = deliveryDecision([
    { skuId: '74070448', serviceable: true, serviceabilityEntries: [{ shippingMethod: 'NORMAL' }] },
    { skuId: '103823981', serviceable: false, serviceabilityEntries: [] },
  ], []);
  const choice = chooseDeliverableCoin([bar, gram], 5, decision.allowed, { requireBlink: true });
  assert.equal(choice.pack?.lines[0].productId, 10);
  assert.equal(choice.pack?.lines[0].quantity, 5);
});

test('cheapest 1g outside the ranked five still wins via the full pool', () => {
  const products = [
    { ...coin(0.5, 40, 'BLINKDEAL60', 1), skuId: 1, inventory: 1 },
    { ...coin(2, 160, 'BLINKDEAL60', 2), skuId: 2 },
    { ...coin(3, 240, 'BLINKDEAL60', 3), skuId: 3 },
    { ...coin(4, 320, 'BLINKDEAL60', 4), skuId: 4 },
    { ...coin(5, 400, 'BLINKDEAL60', 5), skuId: 5, inventory: 0 },
    { ...coin(1, 100, 'BLINKDEAL60', 6), skuId: 6 },
  ];
  const ranked = rankCandidates(products, 5, 5);
  assert.equal(ranked.some((product) => product.productId === 6), false);
  assert.notEqual(pickPack(ranked, 5)?.lines[0].productId, 6);
  const choice = chooseDeliverableCoin(products, 5, products.map((product) => String(product.skuId)));
  assert.equal(choice.pack?.lines[0].productId, 6);
  assert.equal(choice.pack?.lines[0].quantity, 5);
});

test('listings without a skuId are reported in skipped', () => {
  const bare = coin(1, 100, 'BLINKDEAL60', 9);
  const ready = { ...coin(5, 500, 'BLINKDEAL60', 5), skuId: 5 };
  const choice = chooseDeliverableCoin([bare, ready], 5, ['5']);
  assert.equal(choice.skipped.some((product) => product.productId === 9), true);
  assert.equal(choice.pack?.lines[0].productId, 5);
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

test('extractMyxPayload reads SSR gold listing products', () => {
  const html = `<html><script>window.__myx = ${JSON.stringify({
    searchData: {
      results: {
        products: [{
          productId: 23250684,
          productName: 'BHIMA 24K 5g gold coin',
          price: 70000,
          couponData: { couponDescription: { couponCode: 'BLINKDEAL60', bestPrice: 65000 } },
          inventoryInfo: [{ available: true, inventory: 2 }],
        }],
      },
    },
  })};</script></html>`;
  const payload = extractMyxPayload(html) as {
    searchData: { results: { products: Array<{ productId: number }> } };
  };
  assert.equal(payload.searchData.results.products[0].productId, 23250684);
  const summary = summarizeCatalogue([payload]);
  assert.equal(summary.blinkActive, true);
  assert.equal(summary.blink[0].productId, 23250684);
});

test('same-price 2g prefers inventory that can fill 2g×2', () => {
  const pack = pickPack([
    { ...coin(2, 26668, 'BLINKDEAL60', 1001, 1), skuId: 1001 },
    { ...coin(2, 26668, 'BLINKDEAL60', 1002, 3), skuId: 1002 },
    { ...coin(4, 54000, 'BLINKDEAL60', 1003, 5), skuId: 1003 },
  ], 4);
  assert.equal(pack?.lines.length, 1);
  assert.equal(pack?.lines[0].weightGrams, 2);
  assert.equal(pack?.lines[0].quantity, 2);
  assert.equal(pack?.lines[0].productId, 1002);
  assert.equal(pack?.total, 53336);
});

test('rankCheapestDeals sorts by ₹/g and prefers one product per weight', () => {
  const deals = rankCheapestDeals([
    { ...coin(5, 70000, 'BLINKDEAL60', 1), skuId: 1 },
    { ...coin(1, 13200, 'BLINKDEAL60', 2), skuId: 2 },
    { ...coin(2, 27000, 'BLINKDEAL60', 3), skuId: 3 },
    { ...coin(1, 13100, 'BLINKDEAL60', 4), skuId: 4 },
    { ...coin(0.5, 6600, 'BLINKDEAL60', 5), skuId: 5 },
    { ...coin(4, 54000, 'BLINKDEAL60', 6), skuId: 6 },
    { ...coin(1, 14000, 'BLINKDEAL60', 7), skuId: 7 },
  ], 5);
  assert.equal(deals.length, 5);
  // Unique weights by ₹/g: 1g@13100, 0.5g, 2g, 4g, 5g (extra 1g SKUs skipped)
  assert.deepEqual(deals.map((row) => row.productId), [4, 5, 3, 6, 1]);
});

test('rankCheapestDeals keeps only the cheapest of many same-weight Kalyan 10g', () => {
  const deals = rankCheapestDeals([
    { ...coin(10, 131721, 'X', 101, 5), skuId: 101, brand: 'Kalyan', name: 'Om 10g' },
    { ...coin(10, 131721, 'X', 102, 5), skuId: 102, brand: 'Kalyan', name: 'Ram 10g' },
    { ...coin(10, 131721, 'X', 103, 5), skuId: 103, brand: 'Kalyan', name: 'Lakshmi 10g' },
    { ...coin(20, 262911, 'X', 104, 5), skuId: 104, brand: 'Kalyan', name: 'Bar 20g' },
    { ...coin(1, 13200, 'X', 105, 5), skuId: 105, brand: 'BHIMA', name: '1g' },
  ], 5);
  assert.equal(deals.filter((row) => row.weightGrams === 10).length, 1);
  assert.equal(deals.find((row) => row.weightGrams === 10)?.productId, 101);
  // 20g never appears in Top 5 (not deliverable on Blinkdeal) — next weights fill instead.
  assert.equal(deals.some((row) => row.weightGrams === 20), false);
  assert.ok(deals.some((row) => row.productId === 105));
});

test('rankCheapestDeals skips 20g so the next weight fills Top 5', () => {
  const deals = rankCheapestDeals([
    { ...coin(20, 250000, 'X', 1), skuId: 1 }, // would win ₹/g but excluded
    { ...coin(10, 131000, 'X', 2), skuId: 2 },
    { ...coin(5, 66000, 'X', 3), skuId: 3 },
    { ...coin(2, 27000, 'X', 4), skuId: 4 },
    { ...coin(1, 13600, 'X', 5), skuId: 5 },
    { ...coin(0.5, 6900, 'X', 6), skuId: 6 },
    { ...coin(4, 54000, 'X', 7), skuId: 7 },
  ], 5);
  assert.equal(deals.length, 5);
  assert.equal(deals.some((row) => row.weightGrams === 20), false);
  // ₹/g after dropping 20g: 10 → 5 → 2 → 4 → 1 (0.5 is 6th)
  assert.deepEqual(deals.map((row) => row.productId), [2, 3, 4, 7, 5]);
});
