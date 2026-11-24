import assert from 'node:assert/strict';
import test from 'node:test';
import { deriveSuperCoinPercentage, findSuperCoinEvidence, normalizeFlipkartProductUrl, parseSuperCoinText, readProductHtmlOffer, readProductPageSeller, resolveFlipkartWatchPageUrl, withFlipkartListingId } from '../src/lib/flipkart-supercoins';

test('parses verified SuperCoins cashback banner text', () => {
  assert.deepEqual(parseSuperCoinText('4365 SuperCoins cashback on this product'), { coinAmount: 4365, explicitPercentage: null });
});

test('parses Flipkart Plus SuperCoins cashback as a banner', () => {
  assert.deepEqual(parseSuperCoinText('551 SuperCoins cashback with Plus'), {
    coinAmount: 551,
    explicitPercentage: null,
  });
  assert.deepEqual(parseSuperCoinText('551 SuperCoins cashback with'), {
    coinAmount: 551,
    explicitPercentage: null,
  });
  const plusHtml = '{"isLoggedIn":true}"ppd":{"finalPrice":546}551 SuperCoins cashback with Plus Fulfilled by BrillareScience';
  const offer = readProductHtmlOffer(plusHtml);
  assert.equal(offer.coinAmount, 551);
  assert.equal(offer.bannerText, '551 SuperCoins cashback with Plus');
  assert.equal(offer.price, 546);
});

test('prefers loot banner text when both loot and Plus cashback appear', () => {
  const html = '551 SuperCoins cashback with Plus 2567 SuperCoins cashback on this product';
  const offer = readProductHtmlOffer(html);
  assert.equal(offer.bannerText, '2567 SuperCoins cashback on this product');
  assert.equal(offer.coinAmount, 2567);
});

test('finds a SuperCoins JSON path without retaining complex response data', () => {
  const evidence = findSuperCoinEvidence({ page: { benefits: [{ title: '100% SuperCoins cashback', coins: 4365, secret: { ignored: true } }] } });
  assert.equal(evidence[0].path, '$.page.benefits[0].title');
  assert.equal(evidence[0].explicitPercentage, 100);
  assert.deepEqual(evidence[0].context, { title: '100% SuperCoins cashback', coins: 4365 });
});

test('does not claim 100 percent when the observed amount is lower than price', () => {
  assert.equal(deriveSuperCoinPercentage(4365, 4409), 99);
});

test('reads the SuperCoins banner and price from logged-in product HTML', () => {
  const html = '{"isLoggedIn":true}<meta property="og:image" content="//rukminim1.flixcart.com/image/300/300/watch.jpeg"/><script type="application/ld+json">{"@type":"Product","offers":{"price":"2592"}}</script>2567 SuperCoins cashback on this product';
  assert.deepEqual(readProductHtmlOffer(html), {
    loggedIn: true,
    session: 'in',
    coinAmount: 2567,
    bannerText: '2567 SuperCoins cashback on this product',
    price: 2592,
    mrp: null,
    nepPrice: null,
    imageUrl: 'https://rukminim1.flixcart.com/image/300/300/watch.jpeg',
    seller: null,
  });
  assert.equal(readProductHtmlOffer('<html>{"isLoggedIn":false}</html>').session, 'out');
  assert.equal(readProductHtmlOffer('<html>blocked page</html>').session, 'unknown');
  const sellingPricePage = '{"isLoggedIn":true}"ppd":{"fsp":7796,"finalPrice":7796,"mrp":12995}7719 SuperCoins cashback on this product';
  const sellingOffer = readProductHtmlOffer(sellingPricePage);
  assert.equal(sellingOffer.coinAmount, 7719);
  assert.equal(sellingOffer.price, 7796);
  assert.equal(sellingOffer.bannerText, '7719 SuperCoins cashback on this product');
  assert.equal(sellingOffer.imageUrl, null);
  assert.equal(sellingOffer.seller, null);
});

test('reads Fulfilled by seller from product HTML for banner-seller locking', () => {
  assert.equal(
    readProductPageSeller('9102 SuperCoins cashback on this product Fulfilled by Wizrob Fashion</div>'),
    'Wizrob Fashion',
  );
  assert.equal(readProductPageSeller('"sellerName":"BappaAssociates"'), 'BappaAssociates');
  assert.equal(readProductPageSeller('Fulfilled by See other sellers'), null);
});

test('normalizes a product URL without retaining affiliate tracking', () => {
  assert.equal(
    normalizeFlipkartProductUrl('https://www.flipkart.com/watch/p/itm123?pid=WATCH1&affid=private'),
    'https://www.flipkart.com/watch/p/itm123?pid=WATCH1',
  );
  assert.equal(
    normalizeFlipkartProductUrl('https://www.flipkart.com/watch/p/itm123?pid=WATHGWHZWXTHNDHP&lid=LSTWATHGWHZWXTHNDHPUUHTK1&affid=adminnxtify'),
    'https://www.flipkart.com/watch/p/itm123?pid=WATHGWHZWXTHNDHP&lid=LSTWATHGWHZWXTHNDHPUUHTK1',
  );
  assert.equal(
    normalizeFlipkartProductUrl('https://www.flipkart.com/x/p/x?pid=WATHF4D5ZTD4RXBZ&affid=rohanpouri&affExtParam1=ENKR'),
    'https://www.flipkart.com/x/p/x?pid=WATHF4D5ZTD4RXBZ',
  );
  assert.equal(normalizeFlipkartProductUrl('https://example.com/watch/p/itm123'), null);
  assert.equal(
    withFlipkartListingId('https://www.flipkart.com/watch/p/itm123?pid=WATHGWHZWXTHNDHP', 'LSTWATHGWHZWXTHNDHPUUHTK1'),
    'https://www.flipkart.com/watch/p/itm123?pid=WATHGWHZWXTHNDHP&lid=LSTWATHGWHZWXTHNDHPUUHTK1',
  );
  assert.equal(
    withFlipkartListingId(
      'https://www.flipkart.com/watch/p/itm123?pid=WATHGWHZWXTHNDHP&lid=OLD',
      'LSTWATHGWHZWXTHNDHPUUHTK1',
      { force: true },
    ),
    'https://www.flipkart.com/watch/p/itm123?pid=WATHGWHZWXTHNDHP&lid=LSTWATHGWHZWXTHNDHPUUHTK1',
  );
});

test('resolves every Manual SuperCoins fetch URL with pid + stored lid', () => {
  assert.equal(
    resolveFlipkartWatchPageUrl({
      productUrl: 'https://www.flipkart.com/sonata/p/itm8eb8f533ce0b6?pid=WATHGWHZWXTHNDHP',
      listingId: 'LSTWATHGWHZWXTHNDHPUUHTK1',
    }),
    'https://www.flipkart.com/sonata/p/itm8eb8f533ce0b6?pid=WATHGWHZWXTHNDHP&lid=LSTWATHGWHZWXTHNDHPUUHTK1',
  );
  assert.equal(
    resolveFlipkartWatchPageUrl({
      productId: 'WATHGWHZWXTHNDHP',
      listingId: 'LSTWATHGWHZWXTHNDHPUUHTK1',
    }),
    'https://www.flipkart.com/product/p/itmwathgwhzwxthndhp?pid=WATHGWHZWXTHNDHP&lid=LSTWATHGWHZWXTHNDHPUUHTK1',
  );
});
