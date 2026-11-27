import assert from 'node:assert/strict';
import test from 'node:test';
import type { BlinkDealProduct } from '../src/lib/blinkdeal';
import {
  BLINKDEAL_TELEGRAM_LIVE_TITLE,
  TELEGRAM_HTML_SAFE_LIMIT,
  buildBlinkDealTelegramLiveChunks,
  buildBlinkDealTelegramLiveMessage,
  splitBlinkDealTelegramMessages,
  type BlinkDealNotificationDeal,
} from '../src/lib/blinkdeal-notification';
import type { GoldMarketRate } from '../src/lib/gold-market-rate';

const market: GoldMarketRate = {
  ratePerGram: 12_632,
  ratePerGramExGst: 12_264.1,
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
};

function product(overrides: Partial<BlinkDealProduct> = {}): BlinkDealProduct {
  return {
    productId: 1,
    productName: 'Floral 24K 999 Purity Gold Bar 10 gram',
    brand: 'BHIMA',
    productUrl: 'https://www.myntra.com/1',
    imageUrl: null,
    weightGrams: 10,
    purityFineness: 0.999,
    purityLabel: '999',
    sellingPrice: 132_414,
    couponPrice: 132_414,
    couponCode: 'BLINKDEAL60',
    couponDiscount: 0,
    couponPercent: 0,
    available: true,
    inventoryCount: 810,
    effectivePricePerFineGram: 13_255,
    ...overrides,
  };
}

function deal(item: BlinkDealProduct, link = 'https://myntr.in/0P5qci'): BlinkDealNotificationDeal {
  return { product: item, link, affiliateConverted: true, affiliateError: null };
}

test('reverted vertical screenshot layout with raw affiliate URL', () => {
  const item = product();
  const chunks = buildBlinkDealTelegramLiveChunks(
    ['BLINKDEAL60'],
    [item],
    [deal(item)],
    { marketRate: market },
  );
  assert.equal(chunks.length, 1);
  assert.deepEqual(chunks[0].buyButtons, []);
  const text = chunks[0].text;

  assert.match(text, new RegExp(`<b>${BLINKDEAL_TELEGRAM_LIVE_TITLE.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}<\\/b>`));
  assert.match(text, /Coupon: <code>BLINKDEAL60<\/code>/);
  assert.match(text, /🪙 <i>LIVE 24K GOLD RATE: ₹12,632\/g \(IBJA \+ 3% GST\)<\/i>/);
  assert.match(text, /<i>1\. BHIMA Floral 24K 999 Purity Gold Bar 10 gram – 🔟 Gram<\/i>/);
  assert.match(text, /💰 Price: ₹1,32,414/);
  assert.match(text, /📊 Rate: ₹13,255\/g/);
  assert.match(text, /🔴 <i>₹623\/g ABOVE MARKET \(4\.93%\)<\/i>/);
  assert.match(text, /📦 Left: 810 units/);
  assert.match(text, /🔗 https:\/\/myntr\.in\/0P5qci/);
  assert.doesNotMatch(text, /BUY NOW|Gold weight:|────────/);
});

test('escapes HTML in titles; keeps raw link', () => {
  const item = product({
    brand: null,
    productName: 'Coin <b>x</b> & "y"',
    weightGrams: 1,
    inventoryCount: 2,
    couponPrice: 12_200,
    effectivePricePerFineGram: 12_200,
  });
  const text = buildBlinkDealTelegramLiveMessage(
    ['BLINKDEAL60'],
    [item],
    [deal(item, 'https://myntr.in/x?a=1&b=2')],
    { marketRate: market },
  );
  assert.match(text, /Coin &lt;b&gt;x&lt;\/b&gt; &amp; "y"/);
  assert.match(text, /🔗 https:\/\/myntr\.in\/x\?a=1&amp;b=2/);
  assert.match(text, /🟢 <i>₹432\/g BELOW MARKET \(3\.42%\)<\/i>/);
});

test('top 10 fit or split; no keyboard buttons', () => {
  const items = Array.from({ length: 10 }, (_, index) => product({
    productId: index + 1,
    productName: `Long Gold Bar Coin Edition ${index + 1} with extra words for truncation`,
    weightGrams: (index % 5) + 1,
    couponPrice: 50_000 + index * 1_000,
    effectivePricePerFineGram: 12_000 + index * 50,
    inventoryCount: 10 - index,
  }));
  const deals = items.map((item, index) => deal(item, `https://myntr.in/deal-${index + 1}`));
  const chunks = buildBlinkDealTelegramLiveChunks(
    ['BLINKDEAL60'],
    items,
    deals,
    { marketRate: market },
  );

  assert.ok(chunks.every((chunk) => chunk.buyButtons.length === 0));
  assert.ok(chunks.every((chunk) => chunk.text.length <= TELEGRAM_HTML_SAFE_LIMIT));
  const joined = chunks.map((chunk) => chunk.text).join('\n');
  for (let index = 1; index <= 10; index++) {
    assert.match(joined, new RegExp(`<i>${index}\\. `));
    assert.match(joined, new RegExp(`🔗 https://myntr\\.in/deal-${index}`));
  }
});

test('Live titles put weight keycaps before Gram (2/5/8/10g)', () => {
  const targets = [
    { grams: 2, emoji: '2️⃣' },
    { grams: 5, emoji: '5️⃣' },
    { grams: 8, emoji: '8️⃣' },
    { grams: 10, emoji: '🔟' },
  ];
  for (const [index, target] of targets.entries()) {
    const item = product({
      productId: index + 1,
      weightGrams: target.grams,
      productName: `${target.grams}g coin`,
    });
    const text = buildBlinkDealTelegramLiveMessage(
      ['BLINKDEAL60'],
      [item],
      [deal(item)],
      { marketRate: market },
    );
    assert.match(text, new RegExp(`<i>1\\. .+ – ${target.emoji} Gram</i>`));
  }
});

test('forced tiny limit still splits product blocks', () => {
  const pieces = Array.from({ length: 4 }, (_, index) => ({
    block: `<i>${index + 1}. Coin</i>\n💰 Price: ₹12,000\n🔗 https://myntr.in/${index + 1}`,
  }));
  const header = `<b>${BLINKDEAL_TELEGRAM_LIVE_TITLE}</b>\n\n`;
  const split = splitBlinkDealTelegramMessages(header, pieces, '<b>CTA</b>', 180);
  assert.ok(split.length >= 2);
  assert.ok(split.every((chunk) => chunk.text.length <= 180));
  assert.ok(split.every((chunk) => chunk.buyButtons.length === 0));
});
