import assert from 'node:assert/strict';
import test from 'node:test';
import {
  armManualSupercoinFlickerConfirm,
  availabilityProbeFlickerConfirmMs,
  availabilityProbeFlickerDeleteMs,
  clearManualSupercoinFlickerPending,
  formatFlickerLiveDuration,
  formatManualSupercoinFlickerGoneMessage,
  getManualSupercoinFlickerPending,
  maybeConfirmOrRetractManualSupercoinFlicker,
  resetManualSupercoinFlickerConfirmForTests,
} from '../src/lib/manual-supercoin-flicker-confirm';

test('OOS copy: 1s/2min 4s + Price + title/affiliate gap; <12s False alert', () => {
  const early = formatManualSupercoinFlickerGoneMessage({
    label: 'Titan Analog Watch',
    productId: 'WAT123',
    buyUrl: 'https://fkrt.co/exampleBuy',
    price: 1999,
    coinAmount: 1481,
    supercoinPercentage: 99.06,
    seller: 'BrillareScience',
    blinkedMs: 9_400,
    falseAlertMs: 12_000,
  });
  assert.match(early, /False alert/);
  assert.match(early, /⏱️ Went OOS in 9s/);
  assert.match(early, /<b>Titan Analog Watch<\/b>/);
  assert.match(early, /Price: ₹1,999/);
  assert.match(early, /SuperCoins back: ₹1,481 \(99\.06%\)/);
  assert.match(early, /Seller: BrillareScience/);
  assert.match(early, /Tap View locations for delivery pincodes\./);
  assert.match(
    early,
    /Seller: BrillareScience\n\nTap View locations for delivery pincodes\.\n\n⏱️ Went OOS in 9s/,
  );
  assert.match(
    early,
    /Affiliate link: <a href="https:\/\/fkrt\.co\/exampleBuy">https:\/\/fkrt\.co\/exampleBuy<\/a>/,
  );
  // One blank line between bold title and Affiliate link.
  assert.match(
    early,
    /<b>Titan Analog Watch<\/b>\n\nAffiliate link:/,
  );
  assert.doesNotMatch(early, /Out of stock|Went out of stock|blinked for|sorry|a few seconds/i);

  const atEight = formatManualSupercoinFlickerGoneMessage({
    label: 'Titan',
    blinkedMs: 8_000,
    falseAlertMs: 12_000,
  });
  assert.match(atEight, /False alert/);
  assert.match(atEight, /⏱️ Went OOS in 8s/);

  const sustained = formatManualSupercoinFlickerGoneMessage({
    label: 'Titan Analog Watch',
    buyUrl: 'https://fkrt.co/exampleBuy',
    price: 2499,
    blinkedMs: 135_000,
    falseAlertMs: 12_000,
  });
  assert.match(sustained, /Out of stock/);
  assert.match(sustained, /⏱️ Went out of stock in 2min 15s/);
  assert.match(sustained, /Price: ₹2,499/);
  assert.doesNotMatch(sustained, /False alert|Went OOS in/i);

  const singular = formatManualSupercoinFlickerGoneMessage({
    label: 'Titan',
    blinkedMs: 1_200,
    falseAlertMs: 12_000,
  });
  assert.match(singular, /⏱️ Went OOS in 1s$/m);

  const fallback = formatManualSupercoinFlickerGoneMessage({ label: 'Titan', falseAlertMs: 12_000 });
  assert.match(fallback, /Out of stock/);
  assert.match(fallback, /⏱️ Went out of stock$/m);
  assert.doesNotMatch(fallback, /False alert|Went OOS in|8s|1s/i);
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

test('confirm Ms rejects 0 / clamps to min', () => {
  assert.equal(availabilityProbeFlickerConfirmMs({} as NodeJS.ProcessEnv), 12_000);
  assert.equal(
    availabilityProbeFlickerConfirmMs({ AVAILABILITY_PROBE_FLICKER_CONFIRM_MS: '0' } as NodeJS.ProcessEnv),
    12_000,
  );
  assert.equal(
    availabilityProbeFlickerConfirmMs({ AVAILABILITY_PROBE_FLICKER_CONFIRM_MS: '500' } as NodeJS.ProcessEnv),
    1_000,
  );
});

test('delete Ms env kept for compat (retract no longer deletes)', () => {
  assert.equal(availabilityProbeFlickerDeleteMs({} as NodeJS.ProcessEnv), 8_000);
  assert.equal(
    availabilityProbeFlickerDeleteMs({ AVAILABILITY_PROBE_FLICKER_DELETE_MS: '' } as NodeJS.ProcessEnv),
    8_000,
  );
  assert.equal(
    availabilityProbeFlickerDeleteMs({ AVAILABILITY_PROBE_FLICKER_DELETE_MS: '   ' } as NodeJS.ProcessEnv),
    8_000,
  );
  assert.equal(
    availabilityProbeFlickerDeleteMs({ AVAILABILITY_PROBE_FLICKER_DELETE_MS: '8000' } as NodeJS.ProcessEnv),
    8_000,
  );
});

test('flicker pending arms and confirms after window while still buyable', async () => {
  resetManualSupercoinFlickerConfirmForTests();
  process.env.AVAILABILITY_PROBE_FLICKER_CONFIRM = 'on';
  const t0 = Date.parse('2026-11-22T07:00:00.000Z');
  armManualSupercoinFlickerConfirm({
    productId: 'WAT1',
    messageId: 99,
    label: 'Demo',
    nowMs: t0,
  });
  assert.equal(getManualSupercoinFlickerPending('WAT1')?.messageId, 99);

  const mid = await maybeConfirmOrRetractManualSupercoinFlicker({
    productId: 'WAT1',
    inStock: true,
    nowMs: t0 + 5_000,
    confirmMs: 12_000,
  });
  assert.equal(mid.action, 'none');
  assert.ok(getManualSupercoinFlickerPending('WAT1'));

  const done = await maybeConfirmOrRetractManualSupercoinFlicker({
    productId: 'WAT1',
    inStock: true,
    nowMs: t0 + 13_000,
    confirmMs: 12_000,
  });
  assert.equal(done.action, 'confirmed');
  assert.equal(getManualSupercoinFlickerPending('WAT1'), null);
  clearManualSupercoinFlickerPending('WAT1');
});

test('OOS under 8s edits (never deletes); Telegram fail keeps pending for retry', async () => {
  resetManualSupercoinFlickerConfirmForTests();
  process.env.AVAILABILITY_PROBE_FLICKER_CONFIRM = 'on';
  delete process.env.TELEGRAM_BOT_TOKEN;
  delete process.env.TELEGRAM_CHAT_ID;
  const t0 = Date.parse('2026-11-22T07:00:00.000Z');

  armManualSupercoinFlickerConfirm({
    productId: 'WAT2',
    messageId: 42,
    label: 'Early blink',
    price: 999,
    nowMs: t0,
  });
  const early = await maybeConfirmOrRetractManualSupercoinFlicker({
    productId: 'WAT2',
    inStock: false,
    label: 'Early blink',
    nowMs: t0 + 6_000,
    confirmMs: 12_000,
    deleteMs: 8_000,
  });
  assert.equal(early.action, 'retracted');
  if (early.action === 'retracted') {
    assert.equal(early.mode, 'edited');
    assert.equal(early.messageId, 42);
    assert.equal(early.ok, false);
    assert.equal(early.blinkedMs, 6_000);
  }
  // Failed Telegram → still pending so a later pass can retry.
  assert.equal(getManualSupercoinFlickerPending('WAT2')?.messageId, 42);
  clearManualSupercoinFlickerPending('WAT2');

  armManualSupercoinFlickerConfirm({
    productId: 'WAT3',
    messageId: 43,
    label: 'Late blink',
    nowMs: t0,
  });
  const late = await maybeConfirmOrRetractManualSupercoinFlicker({
    productId: 'WAT3',
    inStock: false,
    label: 'Late blink',
    nowMs: t0 + 9_000,
    confirmMs: 12_000,
    deleteMs: 8_000,
  });
  assert.equal(late.action, 'retracted');
  if (late.action === 'retracted') {
    assert.equal(late.mode, 'edited');
    assert.equal(late.messageId, 43);
    assert.equal(late.ok, false);
    assert.equal(late.blinkedMs, 9_000);
  }
  assert.equal(getManualSupercoinFlickerPending('WAT3')?.messageId, 43);
  clearManualSupercoinFlickerPending('WAT3');
});

test('OOS without pending uses fallbackMessageId only with liveAt (real stock notify)', async () => {
  resetManualSupercoinFlickerConfirmForTests();
  process.env.AVAILABILITY_PROBE_FLICKER_CONFIRM = 'on';
  delete process.env.TELEGRAM_BOT_TOKEN;
  delete process.env.TELEGRAM_CHAT_ID;
  const t0 = Date.parse('2026-11-22T07:00:00.000Z');

  const out = await maybeConfirmOrRetractManualSupercoinFlicker({
    productId: 'WAT_FALLBACK',
    inStock: false,
    label: 'Stuck alert',
    price: 1500,
    nowMs: t0 + 90_000,
    fallbackMessageId: 1912,
    fallbackLiveAtMs: t0,
  });
  assert.equal(out.action, 'retracted');
  if (out.action === 'retracted') {
    assert.equal(out.mode, 'edited');
    assert.equal(out.via, 'fallback');
    assert.equal(out.messageId, 1912);
    assert.equal(out.blinkedMs, 90_000);
    assert.equal(out.ok, false); // telegram not configured in test
  }

  // Message id alone (post-retract / no live stamp) must NOT re-edit.
  const skip = await maybeConfirmOrRetractManualSupercoinFlicker({
    productId: 'WAT_NO_LIVE',
    inStock: false,
    label: 'Already gone',
    nowMs: t0 + 90_000,
    fallbackMessageId: 1913,
    fallbackLiveAtMs: null,
  });
  assert.equal(skip.action, 'none');
});

test('OOS after confirm window still retries retract and keeps pending on fail', async () => {
  resetManualSupercoinFlickerConfirmForTests();
  process.env.AVAILABILITY_PROBE_FLICKER_CONFIRM = 'on';
  const t0 = Date.parse('2026-11-22T07:00:00.000Z');
  armManualSupercoinFlickerConfirm({
    productId: 'WAT4',
    messageId: 44,
    label: 'Late OOS',
    nowMs: t0,
  });
  const out = await maybeConfirmOrRetractManualSupercoinFlicker({
    productId: 'WAT4',
    inStock: false,
    nowMs: t0 + 13_000,
    confirmMs: 12_000,
    deleteMs: 8_000,
  });
  assert.equal(out.action, 'retracted');
  if (out.action === 'retracted') {
    assert.equal(out.mode, 'edited');
    assert.equal(out.ok, false);
    assert.equal(out.messageId, 44);
  }
  // Keep pending so Notify Me clear cannot open a duplicate send while unretracted.
  assert.equal(getManualSupercoinFlickerPending('WAT4')?.messageId, 44);
});
