import assert from 'node:assert/strict';
import test from 'node:test';
import { parseEarnlyResponse } from '../src/lib/earnly-provider';
import { buyUrlForManualSupercoinWatch } from '../src/lib/manual-supercoin-watches';

test('parses Earnly income-link response', () => {
  assert.equal(parseEarnlyResponse({ link: 'https://fkrtt.in/en/rUI3TI' }), 'https://fkrtt.in/en/rUI3TI');
});

test('prefers Earnly then falls back to ExtraPe for Telegram buy URLs', () => {
  const watch = {
    affiliateUrl: 'https://fkrt.co/extrape',
    affiliateStatus: 'ready' as const,
    earnlyAffiliateUrl: 'https://fkrtt.in/earnly',
    earnlyAffiliateStatus: 'ready' as const,
    productUrl: 'https://www.flipkart.com/x/p/itm?pid=WATCHPID1234567',
    sourceShortUrl: null,
  };
  assert.equal(buyUrlForManualSupercoinWatch(watch, 'earnly'), 'https://fkrtt.in/earnly');
  assert.equal(buyUrlForManualSupercoinWatch(watch, 'extrape'), 'https://fkrt.co/extrape');
  assert.equal(
    buyUrlForManualSupercoinWatch({ ...watch, earnlyAffiliateStatus: 'skipped', earnlyAffiliateUrl: null }, 'earnly'),
    'https://fkrt.co/extrape',
  );
});
