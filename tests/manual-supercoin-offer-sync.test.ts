import assert from 'node:assert/strict';
import test from 'node:test';
import { buildAvailabilityProbeOfferSync, nextHotBannerClear } from '../src/lib/manual-supercoin-offer-sync';

test('no high-SC banner clears sticky has_banner/eligible to false', () => {
  const sync = buildAvailabilityProbeOfferSync({
    liveHighScBanner: false,
    offer: {
      session: 'unknown',
      price: null,
      coinAmount: null,
      bannerText: null,
    },
    watch: {
      session: 'in',
      price: 3793,
      coinAmount: 3014,
    },
  });
  assert.equal(sync.hasBanner, false);
  assert.equal(sync.eligible, false);
  assert.equal(sync.writeBannerText, true);
  assert.equal(sync.bannerText, null);
  assert.equal(sync.session, null);
  assert.equal(sync.price, null);
  assert.equal(sync.coinAmount, null);
});

test('high-SC banner uses watch session when offer session is unknown', () => {
  const sync = buildAvailabilityProbeOfferSync({
    liveHighScBanner: true,
    offer: {
      session: 'unknown',
      price: 3793,
      coinAmount: 3014,
      bannerText: '3014 SuperCoins cashback with Plus Gold',
    },
    watch: {
      session: 'in',
      price: 0,
      coinAmount: null,
    },
  });
  assert.equal(sync.hasBanner, true);
  assert.equal(sync.eligible, true);
  assert.equal(sync.writeBannerText, true);
  assert.match(String(sync.bannerText), /3014 SuperCoins/);
  assert.equal(sync.session, null); // do not write unknown
  assert.equal(sync.price, 3793);
  assert.equal(sync.coinAmount, 3014);
  assert.ok(sync.supercoinPercentage != null && sync.supercoinPercentage > 50);
});

test('high-SC banner without price/coins cannot flip eligible false', () => {
  const sync = buildAvailabilityProbeOfferSync({
    liveHighScBanner: true,
    offer: {
      session: 'in',
      price: null,
      coinAmount: null,
      bannerText: null,
    },
    watch: {
      session: 'in',
      price: null,
      coinAmount: null,
    },
  });
  assert.equal(sync.hasBanner, true);
  assert.equal(sync.eligible, null);
  assert.equal(sync.writeBannerText, false);
});

test('offer session in is written; out-of-login offer does not promote eligible via watch', () => {
  const sync = buildAvailabilityProbeOfferSync({
    liveHighScBanner: true,
    offer: {
      session: 'out',
      price: 1000,
      coinAmount: 900,
      bannerText: '900 SuperCoins',
    },
    watch: { session: 'in' },
  });
  assert.equal(sync.session, 'out');
  assert.equal(sync.hasBanner, true);
  assert.equal(sync.eligible, false);
});

test('hot banner clear waits for two consecutive misses', () => {
  const first = nextHotBannerClear({ sawBanner: false, streak: 0 });
  assert.equal(first.clearBanner, false);
  assert.equal(first.streak, 1);
  const second = nextHotBannerClear({ sawBanner: false, streak: first.streak });
  assert.equal(second.clearBanner, true);
  assert.equal(second.streak, 2);
  const back = nextHotBannerClear({ sawBanner: true, streak: second.streak });
  assert.equal(back.clearBanner, false);
  assert.equal(back.streak, 0);
});
