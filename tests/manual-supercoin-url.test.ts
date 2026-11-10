import assert from 'node:assert/strict';
import test from 'node:test';
import {
  pidFromProductHtml,
  pidFromProductUrl,
  withFlipkartProductPid,
} from '../src/lib/manual-supercoin-watches';

test('recovers pid from Flipkart product HTML when the share URL omits ?pid=', () => {
  const html = '{"productId":"WATGX34AKBGH98PG","pid":"WATGX34AKBGH98PG"}/sellers?pid=WATGX34AKBGH98PG';
  assert.equal(pidFromProductHtml(html), 'WATGX34AKBGH98PG');
});

test('attaches pid to a /p/itm share link', () => {
  const share = 'https://www.flipkart.com/unltd-timex-group-analog-watch-women/p/itm9e8554bb459b9';
  assert.equal(pidFromProductUrl(share), null);
  assert.equal(
    withFlipkartProductPid(share, 'WATGX34AKBGH98PG'),
    'https://www.flipkart.com/unltd-timex-group-analog-watch-women/p/itm9e8554bb459b9?pid=WATGX34AKBGH98PG',
  );
});
