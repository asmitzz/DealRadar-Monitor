import assert from 'node:assert/strict';
import test from 'node:test';
import {
  blinkDealEndedNtfyMessage,
  blinkDealEndingSoonNtfyMessage,
  blinkDealLiveNtfyMessage,
  blinkDealLiveNtfyTitle,
  blinkDealEndedNtfyTitle,
  blinkDealPrimaryCode,
  shouldNotifyBlinkDealEndingSoon,
} from '../src/lib/blinkdeal-ntfy-alerts';
import { emptyBlinkDealAppStatus } from '../src/lib/blinkdeal-status';

test('primary code prefers BLINKDEAL60 over 8/6', () => {
  assert.equal(blinkDealPrimaryCode(['BLINKDEAL6', 'BLINKDEAL60', 'BLINKDEAL8']), 'BLINKDEAL60');
  assert.equal(blinkDealLiveNtfyTitle(), '⚡ Myntra Blinkdeal is LIVE!');
  assert.match(blinkDealLiveNtfyMessage(['BLINKDEAL8']), /⚡ Myntra Blinkdeal is LIVE!/);
  assert.match(blinkDealLiveNtfyMessage(['BLINKDEAL8']), /BLINKDEAL8 is live/);
  assert.equal(blinkDealEndingSoonNtfyMessage(['BLINKDEAL60']), 'BLINKDEAL60 ends in 2 mins!');
  assert.equal(blinkDealEndedNtfyTitle(), '⏹️ Myntra Blinkdeal Ended');
  assert.match(blinkDealEndedNtfyMessage(['BLINKDEAL60']), /Myntra Blinkdeal Ended/);
  assert.match(blinkDealEndedNtfyMessage(['BLINKDEAL60']), /window has ended/);
  assert.doesNotMatch(blinkDealLiveNtfyMessage(['BLINKDEAL8']), /goodreturns/i);
});

test('ending-soon fires once inside the 2-minute lead window', () => {
  const started = Date.parse('2026-11-26T12:00:00.000Z');
  const status = {
    ...emptyBlinkDealAppStatus(),
    status: 'active' as const,
    last_active: new Date(started).toISOString(),
    coupon_codes: ['BLINKDEAL60'],
    signature: 'sig-60',
  };
  const expectedLiveMs = 10 * 60_000;

  assert.equal(
    shouldNotifyBlinkDealEndingSoon({
      status,
      nowMs: started + 7 * 60_000,
      expectedLiveMs,
    }),
    false,
  );
  assert.equal(
    shouldNotifyBlinkDealEndingSoon({
      status,
      nowMs: started + 8 * 60_000,
      expectedLiveMs,
    }),
    true,
  );
  assert.equal(
    shouldNotifyBlinkDealEndingSoon({
      status,
      nowMs: started + 8 * 60_000,
      expectedLiveMs,
      alreadyNotifiedSignature: 'sig-60',
    }),
    false,
  );
  assert.equal(
    shouldNotifyBlinkDealEndingSoon({
      status,
      nowMs: started + 10 * 60_000,
      expectedLiveMs,
    }),
    false,
  );
});
