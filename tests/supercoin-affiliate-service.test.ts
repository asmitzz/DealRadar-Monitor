import assert from 'node:assert/strict';
import test from 'node:test';
import { convertSupercoinAffiliateLinks } from '../src/lib/supercoin-affiliate-service';
import type { WealthyDimesDeal } from '../src/lib/wealthydimes-provider';

const deal = (productId: string): WealthyDimesDeal => ({
  productId,
  category: 'mens_watches',
  title: `Watch ${productId}`,
  productUrl: `https://www.flipkart.com/p/${productId}`,
  imageUrl: null,
  mrp: null,
  listedPrice: 1000,
  effectivePrice: null,
  supercoinDiscount: null,
  coinsUsed: null,
  coinsNeeded: null,
  supercoinLabel: null,
  stockStatus: null,
  offerObservedAt: null,
});

test('converts only affiliate candidates and records failures without aborting the batch', async () => {
  const calls: string[] = [];
  const results = await convertSupercoinAffiliateLinks(
    [deal('one'), deal('two'), deal('existing')],
    new Set(['one', 'two']),
    async (url) => {
      calls.push(url);
      if (url.endsWith('/two')) throw new Error('temporary conversion failure');
      return 'https://fkrt.co/affiliate-one';
    },
  );

  assert.equal(calls.length, 2);
  assert.deepEqual(results.find((item) => item.productId === 'one'), {
    productId: 'one', affiliateUrl: 'https://fkrt.co/affiliate-one', error: null, attempted: true,
  });
  assert.match(results.find((item) => item.productId === 'two')?.error ?? '', /temporary conversion failure/);
  assert.equal(results.some((item) => item.productId === 'existing'), false);
});
