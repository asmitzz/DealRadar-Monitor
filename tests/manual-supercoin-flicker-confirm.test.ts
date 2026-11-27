import assert from 'node:assert/strict';
import test from 'node:test';
import {
  formatFlickerLiveDuration,
  formatManualSupercoinFlickerGoneMessage,
  maybeConfirmOrRetractManualSupercoinFlicker,
  resetManualSupercoinFlickerConfirmForTests,
} from '../src/lib/manual-supercoin-flicker-confirm';

test('OOS copy: title → affiliate → Price → SuperCoins → Seller → Tap → timing', () => {
  const early = formatManualSupercoinFlickerGoneMessage({
    label: 'Titan Analog Watch',
    productId: 'WAT123',
    buyUrl: 'https://fkrt.co/exampleBuy',
    price: 1495,
    coinAmount: 1481,
    supercoinPercentage: 99.06,
    seller: 'BrillareScience',
    blinkedMs: 9_400,
  });
  assert.equal(
    early,
    [
      '<b>Titan Analog Watch</b>',
      '',
      'Affiliate link: https://fkrt.co/exampleBuy',
      '',
      'Price: ₹1,495 | SuperCoins back: ₹1,481 (99.06%)',
      '',
      'Seller: BrillareScience',
      '',
      'Tap View locations for delivery pincodes.',
      '',
      '⏱️ False alert · Went out of stock in 9s',
    ].join('\n'),
  );
  assert.doesNotMatch(early, /<b>Out of stock<\/b>|Went OOS in/i);

  const sustained = formatManualSupercoinFlickerGoneMessage({
    label: 'Titan Analog Watch',
    buyUrl: 'https://fkrt.co/exampleBuy',
    price: 2499,
    blinkedMs: 135_000,
  });
  assert.match(sustained, /⏱️ Went out of stock in 2min 15s/);
  assert.doesNotMatch(sustained, /False alert/i);

  const boundary = formatManualSupercoinFlickerGoneMessage({
    label: 'Boundary',
    blinkedMs: 10_000,
  });
  assert.match(boundary, /⏱️ Went out of stock in 10s/);
  assert.doesNotMatch(boundary, /False alert/i);
});

test('formatFlickerLiveDuration uses 1s / 2min 4s / 1hr 2min 2s', () => {
  assert.equal(formatFlickerLiveDuration(500), '1s');
  assert.equal(formatFlickerLiveDuration(2_000), '2s');
  assert.equal(formatFlickerLiveDuration(60_000), '1min');
  assert.equal(formatFlickerLiveDuration(62_000), '1min 2s');
  assert.equal(formatFlickerLiveDuration(124_000), '2min 4s');
  assert.equal(formatFlickerLiveDuration(135_000), '2min 15s');
  assert.equal(formatFlickerLiveDuration(3_722_000), '1hr 2min 2s');
  assert.equal(formatFlickerLiveDuration(7_445_000), '2hrs 4min 5s');
});

test('in-stock does nothing; OOS edits via messageId + liveAt (any age)', async () => {
  resetManualSupercoinFlickerConfirmForTests();
  process.env.AVAILABILITY_PROBE_FLICKER_CONFIRM = 'on';
  delete process.env.TELEGRAM_BOT_TOKEN;
  delete process.env.TELEGRAM_CHAT_ID;
  const t0 = Date.parse('2026-11-22T07:00:00.000Z');

  const still = await maybeConfirmOrRetractManualSupercoinFlicker({
    productId: 'WAT1',
    inStock: true,
    nowMs: t0 + 5_000,
    fallbackMessageId: 99,
    fallbackLiveAtMs: t0,
  });
  assert.equal(still.action, 'none');

  const early = await maybeConfirmOrRetractManualSupercoinFlicker({
    productId: 'WAT2',
    inStock: false,
    label: 'Early',
    nowMs: t0 + 3_000,
    fallbackMessageId: 42,
    fallbackLiveAtMs: t0,
  });
  assert.equal(early.action, 'retracted');
  if (early.action === 'retracted') {
    assert.equal(early.mode, 'edited');
    assert.equal(early.messageId, 42);
    assert.equal(early.blinkedMs, 3_000);
    assert.equal(early.ok, false); // telegram not configured
  }

  const noLive = await maybeConfirmOrRetractManualSupercoinFlicker({
    productId: 'WAT3',
    inStock: false,
    nowMs: t0 + 90_000,
    fallbackMessageId: 43,
    fallbackLiveAtMs: null,
  });
  assert.equal(noLive.action, 'none');
});
