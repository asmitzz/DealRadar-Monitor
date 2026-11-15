import assert from 'node:assert/strict';
import test from 'node:test';
import {
  isAvailableSomewhere,
  readAvailabilitySignals,
} from '../src/lib/manual-supercoin-availability-probe';

test('select delivery location is not the change button', () => {
  const html = `
    9102 SuperCoins cashback on this product
    "productActionButtonType":"NOTIFY_ME_V4"
    "text":"Notify Me"
    "text":"Select delivery location"
    "default_fk_pp_delivery_widget"
    "contentValue":"Change pincode to exchange item"
  `;
  const signals = readAvailabilitySignals(html);
  assert.equal(signals.banner, true);
  assert.equal(signals.notify, true);
  assert.equal(signals.addressControl, 'Select delivery location');
  assert.equal(signals.changeAddress, false);
});

test('a saved-address Change control is the change button', () => {
  const html = `
    1851 SuperCoins cashback on this product
    "productActionButtonType":"BUY_NOW"
    "text":"Change"
    default_fk_pp_delivery_widget
  `;
  const signals = readAvailabilitySignals(html);
  assert.equal(signals.notify, false);
  assert.equal(signals.addressControl, 'Change');
  assert.equal(signals.changeAddress, true);
  assert.equal(isAvailableSomewhere(signals), false);
});

test('banner + Buy Now without Change is available somewhere', () => {
  const html = `
    1851 SuperCoins cashback on this product
    "productActionButtonType":"BUY_NOW"
    "text":"Select delivery location"
    default_fk_pp_delivery_widget
  `;
  const signals = readAvailabilitySignals(html);
  assert.equal(signals.banner, true);
  assert.equal(signals.notify, false);
  assert.equal(signals.changeAddress, false);
  assert.equal(isAvailableSomewhere(signals), true);
});

test('Plus SuperCoins cashback counts as banner for availability', () => {
  const html = `
    551 SuperCoins cashback with Plus
    "productActionButtonType":"BUY_NOW"
    "text":"Select delivery location"
    default_fk_pp_delivery_widget
  `;
  const signals = readAvailabilitySignals(html);
  assert.equal(signals.banner, true);
  assert.match(signals.bannerText ?? '', /551 SuperCoins cashback with/i);
  assert.equal(isAvailableSomewhere(signals), true);
});
