import assert from 'node:assert/strict';
import test from 'node:test';
import { deriveSuperCoinPercentage, findSuperCoinEvidence, normalizeFlipkartProductUrl, parseSuperCoinText } from '../src/lib/flipkart-supercoins';

test('parses verified SuperCoins cashback banner text', () => {
  assert.deepEqual(parseSuperCoinText('4365 SuperCoins cashback on this product'), { coinAmount: 4365, explicitPercentage: null });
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

test('normalizes a product URL without retaining affiliate tracking', () => {
  assert.equal(
    normalizeFlipkartProductUrl('https://www.flipkart.com/watch/p/itm123?pid=WATCH1&affid=private'),
    'https://www.flipkart.com/watch/p/itm123?pid=WATCH1',
  );
  assert.equal(normalizeFlipkartProductUrl('https://example.com/watch/p/itm123'), null);
});
