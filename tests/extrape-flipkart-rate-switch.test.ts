import assert from 'node:assert/strict';
import test from 'node:test';
import { chooseAffiliateProviderFromExtrapeRate } from '../src/lib/extrape-flipkart-rate-switch';

test('ExtraPe Flipkart rate chooses extrape only above 5%', () => {
  assert.equal(chooseAffiliateProviderFromExtrapeRate({ offerValue: 7 }), 'extrape');
  assert.equal(chooseAffiliateProviderFromExtrapeRate({ offerValue: 5.1 }), 'extrape');
  assert.equal(chooseAffiliateProviderFromExtrapeRate({ offerValue: 5 }), 'earnly');
  assert.equal(chooseAffiliateProviderFromExtrapeRate({ offerValue: 4 }), 'earnly');
  assert.equal(chooseAffiliateProviderFromExtrapeRate({ offerValue: null }), 'earnly');
});
