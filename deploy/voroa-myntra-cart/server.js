import http from 'node:http';

const UA =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const COUPON_URL =
  process.env.BLINKDEAL_CART_API_URL ||
  'https://www.myntra.com/gateway/v1/cart/default/coupon/edit?sendApplicableCoupons=true&unselected=true';
const CODES = (process.env.BLINKDEAL_CART_CODES || 'BLINKDEAL6,BLINKDEAL8,BLINKDEAL60')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean);

async function probe() {
  const out = {
    ok: false,
    at: new Date().toISOString(),
    egress: null,
    myntraPage: null,
    cartCoupon: null,
  };

  try {
    const ipRes = await fetch('https://ipinfo.io/json', { signal: AbortSignal.timeout(10000) });
    out.egress = await ipRes.json();
  } catch (e) {
    out.egress = { error: String(e) };
  }

  try {
    const res = await fetch('https://www.myntra.com/gold-coin', {
      headers: {
        'user-agent': UA,
        accept: 'text/html,application/xhtml+xml',
        'accept-language': 'en-IN,en;q=0.9',
      },
      signal: AbortSignal.timeout(20000),
      redirect: 'follow',
    });
    const text = await res.text();
    out.myntraPage = {
      status: res.status,
      bytes: text.length,
      maintenance:
        /Site Maintenance/i.test(text) || /Oops! Something went wrong/i.test(text),
      hasMyx: /window\.__myx/i.test(text),
      title: (text.match(/<title>([^<]*)<\/title>/i) || [])[1] || null,
    };
  } catch (e) {
    out.myntraPage = { error: String(e) };
  }

  const cookie = String(process.env.BLINKDEAL_CART_COOKIE || '').trim();
  if (!cookie) {
    out.cartCoupon = { skipped: true, reason: 'BLINKDEAL_CART_COOKIE not set' };
  } else {
    try {
      const res = await fetch(COUPON_URL, {
        method: 'PUT',
        headers: {
          'user-agent': UA,
          accept: 'application/json',
          'content-type': 'application/json',
          'accept-language': 'en-IN,en;q=0.9',
          origin: 'https://www.myntra.com',
          referer: 'https://www.myntra.com/checkout/cart',
          cookie,
          'x-myntra-app': 'web',
          'x-requested-with': 'browser',
        },
        body: JSON.stringify(CODES.map((code) => ({ code, type: 'coupon' }))),
        signal: AbortSignal.timeout(20000),
      });
      const raw = await res.text();
      const maintenance =
        /Site Maintenance/i.test(raw) || /Oops! Something went wrong/i.test(raw);
      let payload = null;
      try {
        payload = JSON.parse(raw);
      } catch {
        payload = null;
      }
      const rows = [
        ...((payload && payload.applicableCoupons) || []),
        ...((payload && payload.coupons) || []),
        ...((payload && payload.potentialCoupons) || []),
      ];
      const blink = rows
        .filter((r) => r && typeof r === 'object')
        .filter((r) => /^BLINKDEAL/i.test(String(r.code || '')))
        .map((r) => ({
          code: String(r.code || '').toUpperCase(),
          status: r.status ?? null,
          description: r.description ?? null,
        }));
      out.cartCoupon = {
        status: res.status,
        bytes: raw.length,
        maintenance,
        blink,
        cartCount: payload && typeof payload.count === 'number' ? payload.count : null,
        head: raw.slice(0, 240),
      };
    } catch (e) {
      out.cartCoupon = { error: String(e) };
    }
  }

  out.ok =
    Boolean(out.myntraPage && out.myntraPage.maintenance === false && out.myntraPage.bytes > 2000) ||
    Boolean(out.cartCoupon && out.cartCoupon.status === 200 && !out.cartCoupon.maintenance);

  return out;
}

const server = http.createServer(async (req, res) => {
  if (req.url === '/health') {
    res.writeHead(200, { 'content-type': 'text/plain' });
    res.end('ok');
    return;
  }
  const result = await probe();
  res.writeHead(200, { 'content-type': 'application/json' });
  res.end(JSON.stringify(result, null, 2));
});

const port = Number(process.env.PORT || 3000);
server.listen(port, () => console.log(`myntra-smoke listening ${port}`));
