import assert from 'node:assert/strict';
import test from 'node:test';
import { chooseAffiliateProviderFromExtrapeRate } from '../src/lib/extrape-flipkart-rate-switch';

test('ExtraPe Flipkart rate chooses earnly below 8% else extrape', () => {
  assert.equal(chooseAffiliateProviderFromExtrapeRate({ offerValue: 8 }), 'extrape');
  assert.equal(chooseAffiliateProviderFromExtrapeRate({ offerValue: 10 }), 'extrape');
  assert.equal(chooseAffiliateProviderFromExtrapeRate({ offerValue: 7.9 }), 'earnly');
  assert.equal(chooseAffiliateProviderFromExtrapeRate({ offerValue: null }), 'earnly');
});
