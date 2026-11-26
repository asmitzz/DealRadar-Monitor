import assert from 'node:assert/strict';
import test from 'node:test';
import {
  manualSupercoinLastPinsCallbackData,
  manualSupercoinLastPinsHtmlCallbackData,
  manualSupercoinPinsCallbackData,
  manualSupercoinPinsHtmlCallbackData,
  manualSupercoinStockInlineKeyboard,
} from '../src/lib/manual-supercoin-notify';
import {
  buildManualSupercoinPinsFilterHtml,
  manualSupercoinPinsHtmlFilename,
} from '../src/lib/manual-supercoin-pins-html';
import {
  formatManualSupercoinLastPinsTelegramPage,
  manualSupercoinLastPinsPagerKeyboard,
  manualSupercoinPinsPagerKeyboard,
  parseManualSupercoinLastPinsCallback,
  parseManualSupercoinPinsCallback,
} from '../src/lib/manual-supercoin-telegram-pins';

const PID = 'WATGX34ABY8V5GUU';

test('pins callback parses page and html modes', () => {
  assert.deepEqual(parseManualSupercoinPinsCallback(manualSupercoinPinsCallbackData(PID, 2)), {
    productId: PID,
    mode: 'page',
    page: 2,
  });
  assert.deepEqual(parseManualSupercoinPinsCallback(manualSupercoinPinsHtmlCallbackData(PID)), {
    productId: PID,
    mode: 'html',
    page: 0,
  });
  assert.equal(parseManualSupercoinPinsCallback('other:x'), null);
});

test('last pins callback parses page and html modes', () => {
  assert.deepEqual(parseManualSupercoinLastPinsCallback(manualSupercoinLastPinsCallbackData(PID, 3)), {
    productId: PID,
    mode: 'page',
    page: 3,
  });
  assert.deepEqual(parseManualSupercoinLastPinsCallback(manualSupercoinLastPinsHtmlCallbackData(PID)), {
    productId: PID,
    mode: 'html',
    page: 0,
  });
  assert.equal(parseManualSupercoinLastPinsCallback(manualSupercoinPinsCallbackData(PID, 0)), null);
});

test('locations keyboard hides Filter at ≤25 pins and pages at 25/page', () => {
  const few = manualSupercoinPinsPagerKeyboard(PID, 0, 1, 20);
  assert.deepEqual(few, []);

  const exactPage = manualSupercoinPinsPagerKeyboard(PID, 0, 1, 25);
  assert.deepEqual(exactPage, []);

  const many = manualSupercoinPinsPagerKeyboard(PID, 0, 6, 138);
  assert.equal(many.length, 2);
  assert.equal(many[0]?.some(button => button.text.includes('Next')), true);
  assert.equal(many[1]?.[0]?.text, '🔍 Filter in browser');
  assert.equal(many[1]?.[0]?.callback_data, manualSupercoinPinsHtmlCallbackData(PID));
});

test('last pins pager uses msclast callbacks and HTML filter (not live URL)', () => {
  const many = manualSupercoinLastPinsPagerKeyboard(PID, 1, 6, 138);
  assert.equal(many.length, 2);
  assert.equal(many[0]?.[0]?.callback_data, manualSupercoinLastPinsCallbackData(PID, 0));
  assert.equal(many[0]?.[2]?.callback_data, manualSupercoinLastPinsCallbackData(PID, 2));
  assert.equal(many[1]?.[0]?.callback_data, manualSupercoinLastPinsHtmlCallbackData(PID));
});

test('stock keyboard is locations only (no Buy on Flipkart — link is in body)', () => {
  const rows = manualSupercoinStockInlineKeyboard('https://fkrt.co/x', PID);
  assert.equal(rows.length, 1);
  assert.equal(rows[0]?.length, 2);
  assert.equal(rows[0]?.[0]?.text, '📍 View locations');
  assert.equal(rows[0]?.[0]?.callback_data, manualSupercoinPinsCallbackData(PID, 0));
  assert.equal(rows[0]?.[1]?.text, '📍 Last known locations');
  assert.equal(rows[0]?.[1]?.callback_data, manualSupercoinLastPinsCallbackData(PID, 0));
  assert.ok(!JSON.stringify(rows).includes('Buy on Flipkart'));
});

test('last pins page copy labels snapshot + seller + as-of', () => {
  const pins = Array.from({ length: 30 }, (_, i) => ({
    pincode: String(400001 + i),
    place: `City ${i}`,
    seller: 'RetailNet',
    price: 100,
    delivery: null,
  }));
  const page = formatManualSupercoinLastPinsTelegramPage({
    label: 'Timex',
    title: 'Timex Analog Watch',
    seller: 'RetailNet',
    pins,
    page: 0,
    asOf: '2026-11-15T08:00:00.000Z',
  });
  assert.match(page.text, /<b>Last known locations<\/b>/);
  assert.match(page.text, /Page 1\/2 · 30 locations/);
  assert.match(page.text, /Seller: RetailNet/);
  assert.match(page.text, /As of /);
  assert.equal(page.totalPages, 2);
});

test('isPublicAppBaseUrl rejects localhost and private hosts', async () => {
  const { isPublicAppBaseUrl } = await import('../src/lib/manual-supercoin-telegram-pins');
  assert.equal(isPublicAppBaseUrl('http://127.0.0.1:3000'), false);
  assert.equal(isPublicAppBaseUrl('http://localhost:3000'), false);
  assert.equal(isPublicAppBaseUrl('https://deals.example.com'), true);
});

test('filter HTML embeds compact pins, Tapworthy mark, green theme, no PID', () => {
  const html = buildManualSupercoinPinsFilterHtml({
    productId: PID,
    label: 'Timex',
    title: 'Unltd. by TIMEX Group Analog Watch - For Women',
    seller: 'RetailNet',
    pins: [
      { pincode: '400001', place: 'Mumbai', seller: 'RetailNet', price: 2109, delivery: '17 Nov, Tuesday' },
      { pincode: '560001', place: 'Bengaluru', seller: 'RetailNet', price: 2109, delivery: '18 Nov, Wednesday' },
    ],
  });
  assert.match(html, /const D=/);
  assert.match(html, /400001/);
  assert.match(html, /Bengaluru/);
  assert.match(html, /#C6FF00/);
  assert.match(html, /#0B0D17/);
  assert.match(html, /Tapworthy/);
  assert.match(html, /viewBox="0 0 128 128"/);
  assert.match(html, /class="cards"/);
  assert.match(html, /Search pincode, city, seller/);
  assert.doesNotMatch(html, /PID ·/);
  assert.doesNotMatch(html, new RegExp(PID));
});

test('HTML filename uses nanoid-style id, not product id', () => {
  const name = manualSupercoinPinsHtmlFilename();
  assert.match(name, /^locations-[A-Za-z0-9_-]{12}\.html$/);
  assert.doesNotMatch(name, new RegExp(PID));
  assert.notEqual(manualSupercoinPinsHtmlFilename(), name);
});
