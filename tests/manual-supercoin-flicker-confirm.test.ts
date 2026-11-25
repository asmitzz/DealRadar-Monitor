import assert from 'node:assert/strict';
import test from 'node:test';
import {
  armManualSupercoinFlickerConfirm,
  availabilityProbeFlickerConfirmMs,
  availabilityProbeFlickerDeleteMs,
  clearManualSupercoinFlickerPending,
  formatManualSupercoinFlickerGoneMessage,
  getManualSupercoinFlickerPending,
  maybeConfirmOrRetractManualSupercoinFlicker,
  resetManualSupercoinFlickerConfirmForTests,
} from '../src/lib/manual-supercoin-flicker-confirm';

test('false-alert copy is user-facing English', () => {
  const text = formatManualSupercoinFlickerGoneMessage({
    label: 'Titan Analog Watch',
    productId: 'WAT123',
    buyUrl: 'https://fkrt.co/exampleBuy',
    blinkedMs: 9_400,
  });
  assert.match(text, /False alert/);
  assert.match(text, /blinked for 9 seconds/);
  assert.match(text, /Titan Analog Watch/);
  assert.match(
    text,
    /Affiliate link: <a href="https:\/\/fkrt\.co\/exampleBuy">https:\/\/fkrt\.co\/exampleBuy<\/a>/,
  );
  assert.doesNotMatch(text, /sorry|Notify Me|OOS|false blink|few seconds/i);

  const singular = formatManualSupercoinFlickerGoneMessage({
    label: 'Titan',
    blinkedMs: 1_200,
  });
  assert.match(singular, /blinked for 1 second /);

  const fallback = formatManualSupercoinFlickerGoneMessage({ label: 'Titan' });
  assert.match(fallback, /blinked for a few seconds/);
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

test('delete Ms treats unset/blank as 8s default (Number(\"\") must not win)', () => {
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

test('OOS under 8s deletes; OOS at/after 8s edits; Telegram fail keeps pending for retry', async () => {
  resetManualSupercoinFlickerConfirmForTests();
  process.env.AVAILABILITY_PROBE_FLICKER_CONFIRM = 'on';
  delete process.env.TELEGRAM_BOT_TOKEN;
  delete process.env.TELEGRAM_CHAT_ID;
  const t0 = Date.parse('2026-11-22T07:00:00.000Z');

  armManualSupercoinFlickerConfirm({
    productId: 'WAT2',
    messageId: 42,
    label: 'Early blink',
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
    assert.equal(early.mode, 'deleted');
    assert.equal(early.messageId, 42);
    assert.equal(early.ok, false);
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
  }
  assert.equal(getManualSupercoinFlickerPending('WAT3')?.messageId, 43);
  clearManualSupercoinFlickerPending('WAT3');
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
