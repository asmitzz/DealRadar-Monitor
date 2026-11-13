import assert from 'node:assert/strict';
import test from 'node:test';

/** Mirror of scan policy: no yellow banner → skip 144-pin stock and clear flags. */
function planStockAfterProbe(check: { hasBanner: boolean; eligible: boolean }) {
  if (!check.hasBanner) {
    return {
      runPincodeStock: false,
      clearStockFlags: true,
      inStock: false,
      previouslyInStock: false,
    };
  }
  if (check.eligible) {
    return {
      runPincodeStock: true,
      clearStockFlags: false,
      phase: 'eligible' as const,
    };
  }
  return {
    runPincodeStock: true,
    clearStockFlags: false,
    phase: 'non_eligible' as const,
  };
}

test('banner missing skips 144-pin stock and clears in_stock + previously_in_stock', () => {
  assert.deepEqual(planStockAfterProbe({ hasBanner: false, eligible: false }), {
    runPincodeStock: false,
    clearStockFlags: true,
    inStock: false,
    previouslyInStock: false,
  });
});

test('eligible with banner still runs pincode stock', () => {
  assert.deepEqual(planStockAfterProbe({ hasBanner: true, eligible: true }), {
    runPincodeStock: true,
    clearStockFlags: false,
    phase: 'eligible',
  });
});
