import assert from 'node:assert/strict';
import test from 'node:test';
import {
  assertSafeDealFinderDatabaseUrl,
  withCurrentPriceContext,
} from '../src/lib/deal-finder-db';
import {
  classifyDealPricingSignal,
  flipkartCanonicalProductUrl,
  isFlipkartTrafficBlockHtml,
  isStubFlipkartProductTitle,
  isStubFlipkartProductUrl,
  pickFlipkartProductPageUrl,
  pickFlipkartProductTitle,
  readProductDealOffers,
  resolveDealFinderLootBanner,
} from '../src/lib/flipkart-supercoins';
import {
  pidFromProductHtml,
  pidFromProductUrl,
  withFlipkartProductPid,
} from '../src/lib/manual-supercoin-watches';

test('recovers pid from Flipkart product HTML when the share URL omits ?pid=', () => {
  const html = '{"productId":"WATGX34AKBGH98PG","pid":"WATGX34AKBGH98PG"}/sellers?pid=WATGX34AKBGH98PG';
  assert.equal(pidFromProductHtml(html), 'WATGX34AKBGH98PG');
});

test('attaches pid to a /p/itm share link', () => {
  const share = 'https://www.flipkart.com/unltd-timex-group-analog-watch-women/p/itm9e8554bb459b9';
  assert.equal(pidFromProductUrl(share), null);
  assert.equal(
    withFlipkartProductPid(share, 'WATGX34AKBGH98PG'),
    'https://www.flipkart.com/unltd-timex-group-analog-watch-women/p/itm9e8554bb459b9?pid=WATGX34AKBGH98PG',
  );
});

test('detects stub Flipkart shells and Store Online titles', () => {
  assert.equal(isStubFlipkartProductUrl('https://www.flipkart.com/a/p/i?pid=WATHGGFDDYGV6TJC'), true);
  assert.equal(isStubFlipkartProductUrl('https://www.flipkart.com/x/p/x?pid=WATHGGFDDYGV6TJC'), true);
  assert.equal(isStubFlipkartProductUrl('https://www.flipkart.com/casio-watch/p/itmabc?pid=WATHGGFDDYGV6TJC'), false);
  assert.equal(isStubFlipkartProductTitle('X Store Online - Buy X Online at Best Price in India'), true);
  assert.equal(isStubFlipkartProductTitle('I Store Online - Buy I Online at Best Price in India'), true);
  assert.equal(isStubFlipkartProductTitle('CASIO G-SHOCK Analog-Digital Watch - For Women'), false);
  assert.equal(
    flipkartCanonicalProductUrl('WATHGGFDDYGV6TJC'),
    'https://www.flipkart.com/product/p/itmwathggfddygv6tjc?pid=WATHGGFDDYGV6TJC',
  );
});

test('prefers non-stub product titles from HTML', () => {
  const html = '<title>I Store Online - Buy I Online at Best Price in India | Flipkart.com</title>'
    + '<meta property="og:title" content="CASIO GMA-P2110-7ADR G-SHOCK WOMEN Analog-Digital Watch - For Women | Flipkart.com">';
  assert.equal(
    pickFlipkartProductTitle(html, 'fallback'),
    'CASIO GMA-P2110-7ADR G-SHOCK WOMEN Analog-Digital Watch - For Women',
  );
});

test('skips page/fetch icon names and prefers JSON title', () => {
  const html = '{"@type":"Product"},"icon_0":{"value":{"name":"ChevronRightIcon"}},'
    + '"params":{"title":"Analog Watch  - For Men GW0334G2","productId":"WATGF5JGFT6GVWHJ"},'
    + '"url":"/product/p/itmwatgf5jgft6gvwhj?pid=WATGF5JGFT6GVWHJ&lid=LSTWATGF5JGFT6GVWHJBGMBX7",'
    + '"url":"/maserati-analog-watch-men/p/itm20f2719d49b1c?pid=WATGF5JGFT6GVWHJ&lid=LSTWATGF5JGFT6GVWHJBGMBX7"}';
  assert.equal(pickFlipkartProductTitle(html), 'Analog Watch - For Men GW0334G2');
  assert.equal(isStubFlipkartProductTitle('ChevronRightIcon'), true);
  assert.equal(
    pickFlipkartProductPageUrl(html, 'WATGF5JGFT6GVWHJ'),
    'https://www.flipkart.com/maserati-analog-watch-men/p/itm20f2719d49b1c?pid=WATGF5JGFT6GVWHJ&lid=LSTWATGF5JGFT6GVWHJBGMBX7',
  );
});

test('skips Copy Link UI titles and keeps product name', () => {
  assert.equal(isStubFlipkartProductTitle('Copy Link'), true);
  const html = '"title":"Copy Link","title":"Copy Link",'
    + '"params":{"title":"Maserati Analog Watch - For Men R8871633001","productId":"WATFFPH4CGYKMRKD"}';
  assert.equal(pickFlipkartProductTitle(html), 'Maserati Analog Watch - For Men R8871633001');
});

test('skips Flipkart traffic-block titles', () => {
  assert.equal(isStubFlipkartProductTitle('Wow, looks like all of India is here!'), true);
  assert.equal(isStubFlipkartProductTitle('Use the App for the best experience!'), true);
});

test('traffic-block detector ignores PDP-embedded 429 config copy', () => {
  const pdp = '<html><head><title>Maserati Watch - Buy Online | Flipkart.com</title></head><body>'
    + '"statusCodesConfig":{"429":{"title":"Wow, looks like all of India is here!"}}'
    + '"ppd":{"finalPrice":22050,"mrp":31500}'
    + `${'x'.repeat(20_000)}</body></html>`;
  assert.equal(isFlipkartTrafficBlockHtml(pdp), false);
  assert.equal(
    isFlipkartTrafficBlockHtml('<html><head><title>Wow, looks like all of India is here!</title></head><body>wait</body></html>'),
    true,
  );
});

test('skips SEO Best Price titles and prefers product name', () => {
  assert.equal(
    isStubFlipkartProductTitle('Apple iPhone 5C (16 GB Storage) Online at Best Price On Flipkart.com'),
    true,
  );
  const html = '"title":"Apple iPhone 5C (16 GB Storage) Online at Best Price On Flipkart.com",'
    + '"params":{"title":"Apple iPhone 5C (Green, 16 GB)","productId":"MOBDPNKCUUF2TNCS"}';
  assert.equal(pickFlipkartProductTitle(html), 'Apple iPhone 5C (Green, 16 GB)');
});

test('reads flat ppd mrp and ignores Plus chrome for loot-only parse', async () => {
  const { parseLootSuperCoinText, readProductHtmlOffer, readProductMrp } = await import('../src/lib/flipkart-supercoins');
  const html = '{"isLoggedIn":true}"ppd":{"finalPrice":41900,"mrp":55900}'
    + '10 SuperCoins cashback with Plus';
  assert.equal(readProductMrp(html), 55900);
  assert.equal(readProductHtmlOffer(html).mrp, 55900);
  assert.equal(parseLootSuperCoinText(html).bannerText, null);
  assert.equal(parseLootSuperCoinText(`${html} 1200 SuperCoins cashback on this product`).coinAmount, 1200);
});

test('deal-finder banner accepts high cashback-with, rejects Plus chrome', () => {
  assert.equal(
    resolveDealFinderLootBanner('10 SuperCoins cashback with Plus', 2499).hasBanner,
    false,
  );
  const high = resolveDealFinderLootBanner('2386 SuperCoins cashback with', 2399);
  assert.equal(high.hasBanner, true);
  assert.equal(high.coinAmount, 2386);
  assert.equal(high.source, 'cashback_with');

  const classic = resolveDealFinderLootBanner('1200 SuperCoins cashback on this product', 1300);
  assert.equal(classic.hasBanner, true);
  assert.equal(classic.source, 'on_this_product');
  assert.equal(classic.coinAmount, 1200);
});

test('reads SuperCoin / NEP / EMI offers from page-fetch shaped JSON', () => {
  const blob = JSON.stringify({
    RESPONSE: {
      slots: [{
        widget: {
          data: {
            collapseTitle: 'Buy at ₹28,992',
            offers: [{
              value: {
                title: 'Buy at ₹28,992',
                subtitle: 'EMI @ ₹9,939 x 3m',
                offerSummariesRC: [
                  {
                    value: {
                      offerType: 'CNC',
                      offerTitle: 'SuperCoin Benefit',
                      discountedPriceText: '₹18 off',
                      offerSubTitleRC: {
                        value: {
                          contentList: [
                            { contentValue: 'Save extra ₹18 off using ' },
                            { contentValue: 'SuperCoinIcon' },
                          ],
                        },
                      },
                    },
                  },
                  {
                    value: {
                      offerType: 'PBO_EMI',
                      offerTitle: 'EMI offers',
                      discountedPriceText: '₹0 off',
                      collapsedText: 'EMI at ₹9,939/m',
                    },
                  },
                ],
              },
            }],
          },
        },
      }],
    },
  });
  const offers = readProductDealOffers(blob);
  assert.ok(offers.some((row) => row.type === 'CNC' && /SuperCoin Benefit/i.test(row.title)));
  assert.ok(offers.some((row) => row.type === 'NEP' && /Buy at/i.test(row.title)));
  assert.equal(offers.some((row) => row.amountText === '₹0 off' && /EMI offers/i.test(row.title)), false);
});

test('classifies pricing signals from MRP off only (ignores SC%)', () => {
  assert.equal(classifyDealPricingSignal({ mrpDiscountPct: 92 }), 'error');
  assert.equal(classifyDealPricingSignal({ mrpDiscountPct: 86 }), 'deep');
  assert.equal(classifyDealPricingSignal({ mrpDiscountPct: 82 }), 'hot');
  assert.equal(classifyDealPricingSignal({ mrpDiscountPct: 75 }), null);
  assert.equal(classifyDealPricingSignal({ mrpDiscountPct: 55 }), null);
  assert.equal(classifyDealPricingSignal({}), null);
});

test('deal-finder history URL allows Mac Docker :5432 only', () => {
  assert.equal(
    assertSafeDealFinderDatabaseUrl('postgresql://dealradar:dealradar@127.0.0.1:5432/dealradar'),
    'postgresql://dealradar:dealradar@127.0.0.1:5432/dealradar',
  );
  assert.throws(() => assertSafeDealFinderDatabaseUrl('postgresql://dealradar:dealradar@127.0.0.1:5433/dealradar'));
  assert.throws(() => assertSafeDealFinderDatabaseUrl('postgresql://dealradar:dealradar@130.210.34.20:5432/dealradar'));
  assert.throws(() => assertSafeDealFinderDatabaseUrl('postgresql://dealradar:dealradar@localhost:5434/dealradar'));
});

test('withCurrentPriceContext drop% and 7d new-low', () => {
  assert.equal(withCurrentPriceContext(undefined, 999).isNewLow7d, false);
  assert.equal(withCurrentPriceContext(undefined, 999).dropPctVsPrev, null);
  const drop = withCurrentPriceContext({
    prevPrice: 1000,
    prevSeenAt: null,
    dropPctVsPrev: null,
    minPrice7d: 900,
    isNewLow7d: false,
  }, 800);
  assert.equal(drop.dropPctVsPrev, 20);
  assert.equal(drop.isNewLow7d, true);
  const notLow = withCurrentPriceContext({
    prevPrice: 1000,
    prevSeenAt: null,
    dropPctVsPrev: null,
    minPrice7d: 800,
    isNewLow7d: false,
  }, 800);
  assert.equal(notLow.isNewLow7d, false);
});
