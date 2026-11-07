import assert from 'node:assert/strict';
import test from 'node:test';
import { isSupercoinCashbackAboveThreshold } from '../src/lib/flipkart-supercoin-watch-snapshot';

test('includes cashback strictly above 50 percent of product price', () => {
  assert.equal(isSupercoinCashbackAboveThreshold(500, 459), true);
});

test('excludes cashback below 50 percent of product price', () => {
  assert.equal(isSupercoinCashbackAboveThreshold(500, 249), false);
});

test('excludes cashback exactly equal to 50 percent', () => {
  assert.equal(isSupercoinCashbackAboveThreshold(500, 250), false);
});
