import assert from 'node:assert/strict';
import test from 'node:test';
import { isAffiliateCompliant, parseRewriteOutput, type DealAudience } from '../src/lib/ai-content-provider';

test('AI audience options remain an explicit closed set', () => {
  const values: DealAudience[] = ['broad', 'women', 'men', 'partner-gift'];
  assert.equal(new Set(values).size, 4);
});

test('parses JSON even when a local model wraps it in a code fence', () => {
  const parsed = parseRewriteOutput('```json\n{"variants":[{"angle":"Style","text":"A https://example.com #Affiliate"}]}\n```');
  assert.equal(parsed.variants[0].angle, 'Style');
});

const complianceInput = { originalText: 'Kurta at ₹1,299, 40% off', affiliateUrl: 'https://example.com/deal' };

test('accepts transparent affiliate copy with source-grounded prices', () => {
  assert.equal(isAffiliateCompliant('A versatile kurta at ₹1,299. Check price: https://example.com/deal #Affiliate', complianceInput), true);
});

test('rejects prohibited incentives and exploitative deal language', () => {
  assert.equal(isAffiliateCompliant('Cashback loot! https://example.com/deal #Affiliate', complianceInput), false);
  assert.equal(isAffiliateCompliant('Price bug! https://example.com/deal #Affiliate', complianceInput), false);
});

test('rejects retailer branding, comparison, resale and paid-ad language', () => {
  assert.equal(isAffiliateCompliant('Check price on Amazon: https://example.com/deal #Affiliate', complianceInput), false);
  assert.equal(isAffiliateCompliant('Compare prices here: https://example.com/deal #Affiliate', complianceInput), false);
  assert.equal(isAffiliateCompliant('Great for resale: https://example.com/deal #Affiliate', complianceInput), false);
  assert.equal(isAffiliateCompliant('Sponsored ad: https://example.com/deal #Affiliate', complianceInput), false);
});

test('allows a retailer domain in the required visible URL without naming it in the copy', () => {
  const input = { ...complianceInput, affiliateUrl: 'https://amazon.in/example' };
  assert.equal(isAffiliateCompliant('View product details: https://amazon.in/example #Affiliate', input), true);
});

test('rejects invented prices and discounts', () => {
  assert.equal(isAffiliateCompliant('Now ₹999 at 60% off. https://example.com/deal #Affiliate', complianceInput), false);
});

test('requires one visible affiliate URL and a disclosure at the end', () => {
  assert.equal(isAffiliateCompliant('Check price: https://example.com/deal', complianceInput), false);
  assert.equal(isAffiliateCompliant('https://example.com/deal https://example.com/deal #Affiliate', complianceInput), false);
});
