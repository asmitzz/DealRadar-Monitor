import assert from 'node:assert/strict';
import test from 'node:test';
import { calculatePostPotential, calculateTapworthyScore, emptyVerification } from '../src/lib/tapworthy';

test('Tapworthy score rewards fresh, complete and engaged source posts', () => {
  const now = Date.parse('2026-11-04T12:00:00Z');
  const score = calculateTapworthyScore({ createdAt: '2026-11-04T10:00:00Z', likes: 300, reposts: 80, replies: 20, text: 'A'.repeat(100), productLinks: ['https://example.com'], category: 'Fashion', isDemo: false }, now);
  assert.equal(score.total, 100);
});

test('Tapworthy score remains transparent and bounded for incomplete posts', () => {
  const now = Date.parse('2026-11-04T12:00:00Z');
  const score = calculateTapworthyScore({ createdAt: '2026-10-01T10:00:00Z', likes: 0, reposts: 0, replies: 0, text: 'Short', productLinks: [], category: 'Other', isDemo: true }, now);
  assert.deepEqual(score, { total: 5, freshness: 0, engagement: 0, completeness: 0, confidence: 5 });
});

test('verification starts with every required check incomplete', () => {
  assert.equal(Object.values(emptyVerification()).every(value => value === false), true);
});

test('Post Potential is independent from deal quality', () => {
  const score = calculatePostPotential({ visuallyAttractive: true, curiosity: true, relatablePrice: false, usefulOrGiftable: true, strongAudienceAngle: false, shareable: true });
  assert.equal(score.total, 65);
});
