/**
 * Always-on BlinkDeal cart probe.
 * One in-memory snapshot. Loop: coupon PUT → if bag empty, add one gold coin → PUT again → overwrite memory.
 * GET /status (and /) returns that memory. It does not call Myntra.
 *
 * Empty bag echoes the three codes with a blank status. That is not "disabled".
 * With a gold coin in the bag, a dead coupon comes back as status ERROR and
 * message "Sorry, this Coupon has been disabled." — that string is what the APK shows.
 */
import http from 'node:http';
import { Server } from 'socket.io';
import { loadTopGoldProducts, primaryCode } from './gold.js';

const UA =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const COUPON_URL =
  process.env.BLINKDEAL_CART_API_URL ||
  'https://www.myntra.com/gateway/v1/cart/default/coupon/edit?sendApplicableCoupons=true&unselected=true';
const CART_ADD_URL = 'https://www.myntra.com/gateway/v1/cart/default/add?unselected=true';
const GOLD_PAGE = 'https://www.myntra.com/gold-coin';
const CODES = (process.env.BLINKDEAL_CART_CODES || 'BLINKDEAL6,BLINKDEAL8,BLINKDEAL60')
  .split(',')
  .map((code) => code.trim().toUpperCase())
  .filter((code) => /^BLINKDEAL\d*$/.test(code));
const REJECT_RE = /ERROR|DISABLED|EXPIRED|INVALID/i;
const EMPTY_CART_DETAIL = 'Add eligible gold product to check coupon applicability';
const GOLD_CACHE_MS = 10 * 60 * 1000;
const ADD_COOLDOWN_MS = 15_000;
const FAIL_BACKOFF_MS = 2_000;

const pendingCoupons = () =>
  CODES.map((code) => ({
    code,
    eligibility: 'Unknown',
    detail: 'Pending',
    status: null,
  }));

/** Latest poll. Replaced as a whole after each cycle. */
let snapshot = {
  active: false,
  codes: [],
  checkedAt: null,
  stale: true,
  cartCount: null,
  cartEmpty: null,
  ensuredGold: false,
  error: null,
  reportError: null,
  coupons: pendingCoupons(),
};

let io = null;

function publish(next) {
  snapshot = next;
  io?.emit('status', snapshot);
}

let goldPick = null;
let goldPickedAt = 0;
let lastAddAt = 0;
let reportedKey = '';
let lastProductRefreshAt = 0;
let reporting = false;
let testRunning = false;
const PRODUCT_REFRESH_MS = 20_000;

function dealradarBase() {
  return String(process.env.DEALRADAR_API_BASE || 'https://api.tapworthy.in').trim().replace(/\/$/, '');
}

function dealradarToken() {
  return String(process.env.DEALRADAR_EXTENSION_TOKEN || process.env.EXTENSION_API_TOKEN || '').trim();
}

async function reportStatus(input) {
  const token = dealradarToken();
  if (!token) throw new Error('DEALRADAR_EXTENSION_TOKEN is not set');
  const response = await fetch(`${dealradarBase()}/api/extension/blinkdeal-status`, {
    method: 'POST',
    headers: {
      accept: 'application/json',
      'content-type': 'application/json',
      'x-dealradar-extension-token': token,
    },
    body: JSON.stringify({
      active: input.active,
      coupon_codes: input.codes,
      signature: input.signature,
      source: 'voroa',
      ...(input.event ? { event: input.event } : {}),
      ...(input.products ? { products: input.products } : {}),
    }),
    signal: AbortSignal.timeout(20_000),
  });
  const raw = await response.text();
  if (!response.ok) throw new Error(`DealRadar HTTP ${response.status}: ${raw.slice(0, 180)}`);
  return JSON.parse(raw);
}

async function topProducts(codes, { requireBlink }) {
  const preferred = primaryCode(codes);
  return loadTopGoldProducts({
    headers: headers({}),
    extractMyx,
    requireBlink,
    liveCodes: requireBlink ? codes : [],
    preferredCode: preferred,
    limit: 10,
  });
}

function scheduleReport(parsed) {
  if (testRunning || reporting) return;
  const key = `${parsed.active ? '1' : '0'}:${parsed.codes.join(',')}`;
  const statusChanged = key !== reportedKey;
  const refreshDue = parsed.active && Date.now() - lastProductRefreshAt >= PRODUCT_REFRESH_MS;
  if (!statusChanged && !refreshDue) return;
  reporting = true;
  void (async () => {
    try {
      if (parsed.active) {
        const products = await topProducts(parsed.codes, { requireBlink: true });
        await reportStatus({
          active: true,
          codes: parsed.codes,
          signature: `voroa-${key}`,
          event: statusChanged ? 'Blinkdeal Live' : undefined,
          products,
        });
        lastProductRefreshAt = Date.now();
      } else if (statusChanged && reportedKey.startsWith('1:')) {
        await reportStatus({
          active: false,
          codes: [],
          signature: `voroa-end-${Date.now()}`,
          event: 'Blinkdeal End',
        });
      }
      reportedKey = key;
      publish({ ...snapshot, reportError: null });
    } catch (caught) {
      publish({
        ...snapshot,
        reportError: (caught instanceof Error ? caught.message : String(caught)).slice(0, 240),
      });
    } finally {
      reporting = false;
    }
  })();
}

async function runVoroaTest() {
  if (testRunning) return { ok: false, message: 'Test already running' };
  testRunning = true;
  const code = primaryCode(
    snapshot.coupons.filter((row) => row.eligibility === 'Eligible').map((row) => row.code),
  );
  try {
    let products = await topProducts([code], { requireBlink: false });
    if (!products.length) products = await topProducts([code], { requireBlink: true });
    const live = await reportStatus({
      active: true,
      codes: [code],
      signature: `voroa-test-live-${Date.now()}`,
      event: 'Blinkdeal Live',
      products,
    });
    await new Promise((resolve) => setTimeout(resolve, 10_000));
    const end = await reportStatus({
      active: false,
      codes: [],
      signature: `voroa-test-end-${Date.now()}`,
      event: 'Blinkdeal End',
    });
    const changed = Boolean(live.changed || end.changed);
    return {
      ok: true,
      code,
      products: products.length,
      message: changed
        ? `Test Live + End sent → Telegram (${code})`
        : 'Posted, but server reported unchanged',
    };
  } finally {
    testRunning = false;
    reportedKey = '';
  }
}

function cookieHeader() {
  return String(process.env.BLINKDEAL_CART_COOKIE || '').trim();
}

function headers(extra) {
  return {
    'user-agent': UA,
    accept: 'application/json, text/plain, */*',
    'accept-language': 'en-IN,en;q=0.9',
    origin: 'https://www.myntra.com',
    referer: 'https://www.myntra.com/checkout/cart',
    cookie: cookieHeader(),
    'x-myntra-app': 'web',
    ...extra,
  };
}

async function myntra(url, options) {
  const response = await fetch(url, { ...options, signal: AbortSignal.timeout(20_000) });
  const raw = await response.text();
  const maintenance = /Site Maintenance/i.test(raw) || /Oops! Something went wrong/i.test(raw);
  if (!response.ok || maintenance) {
    const error = new Error(
      maintenance
        ? `Myntra Site Maintenance (HTTP ${response.status})`
        : `Myntra HTTP ${response.status}: ${raw.slice(0, 180)}`,
    );
    error.status = response.status;
    throw error;
  }
  try {
    return JSON.parse(raw);
  } catch {
    const error = new Error(`Myntra returned non-JSON (HTTP ${response.status})`);
    error.status = response.status;
    throw error;
  }
}

function cartEmpty(payload) {
  if (!payload || typeof payload !== 'object') return true;
  if (Number(payload.count) === 0) return true;
  return Array.isArray(payload.products) && payload.products.length === 0;
}

async function putCoupons() {
  return myntra(COUPON_URL, {
    method: 'PUT',
    headers: headers({
      accept: 'application/json',
      'content-type': 'application/json',
      'x-myntra-public-endpoint': 'true',
    }),
    body: JSON.stringify(CODES.map((code) => ({ code, type: 'coupon' }))),
  });
}

function extractMyx(html) {
  const marker = 'window.__myx';
  const at = html.indexOf(marker);
  if (at < 0) throw new Error('Gold page has no __myx');
  const brace = html.indexOf('{', at);
  if (brace < 0) throw new Error('Gold page __myx is not JSON');
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = brace; i < html.length; i += 1) {
    const char = html[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (char === '\\') escaped = true;
      else if (char === '"') inString = false;
      continue;
    }
    if (char === '"') {
      inString = true;
      continue;
    }
    if (char === '{') depth += 1;
    else if (char === '}') {
      depth -= 1;
      if (depth === 0) return JSON.parse(html.slice(brace, i + 1));
    }
  }
  throw new Error('Gold page __myx JSON did not close');
}

function collectProducts(node, out, depth = 0) {
  if (depth > 9 || !node) return;
  if (Array.isArray(node)) {
    for (const child of node) collectProducts(child, out, depth + 1);
    return;
  }
  if (typeof node !== 'object') return;
  if (node.productId != null && (node.buyButtonWinnerSkuId || node.inventoryInfo)) {
    out.push(node);
    return;
  }
  for (const value of Object.values(node)) collectProducts(value, out, depth + 1);
}

async function pickGold() {
  if (goldPick && Date.now() - goldPickedAt < GOLD_CACHE_MS) return goldPick;
  const response = await fetch(GOLD_PAGE, {
    headers: headers({ accept: 'text/html' }),
    signal: AbortSignal.timeout(20_000),
  });
  const html = await response.text();
  if (!response.ok || /Site Maintenance/i.test(html)) {
    throw new Error(`Gold catalogue HTTP ${response.status}`);
  }
  const products = [];
  collectProducts(extractMyx(html), products);
  const ranked = products
    .map((product) => {
      const inventories = Array.isArray(product.inventoryInfo) ? product.inventoryInfo : [];
      const available = inventories.length
        ? inventories.some((row) => row && row.available === true && (row.inventory ?? 1) > 0)
        : true;
      const skuId = Number(product.buyButtonWinnerSkuId)
        || Number(inventories.find((row) => row && row.skuId)?.skuId)
        || 0;
      const styleId = Number(product.productId) || 0;
      const price = Number(product.price) || Number.MAX_SAFE_INTEGER;
      return { available, skuId, styleId, price };
    })
    .filter((row) => row.available && row.skuId > 0 && row.styleId > 0)
    .sort((a, b) => a.price - b.price);
  if (!ranked.length) throw new Error('No in-stock gold coin on the catalogue');
  goldPick = ranked[0];
  goldPickedAt = Date.now();
  return goldPick;
}

async function ensureGold() {
  const pick = await pickGold();
  const payload = await myntra(CART_ADD_URL, {
    method: 'POST',
    headers: headers({
      accept: 'application/json',
      'content-type': 'application/json',
      'x-myntra-public-endpoint': 'path=/cart/default/add;method=POST',
      referer: 'https://www.myntra.com/gold-coin',
    }),
    // Verified live: {id: styleId, skuId, quantity:1} → cart count 1.
    body: JSON.stringify({ id: pick.styleId, skuId: pick.skuId, quantity: 1 }),
  });
  lastAddAt = Date.now();
  return payload;
}

function harvest(rows, requireStatus, eligible, rejected, seen) {
  for (const row of rows || []) {
    if (!row || typeof row !== 'object') continue;
    const code = String(row.code || '').trim().toUpperCase();
    if (!CODES.includes(code)) continue;
    seen.add(code);
    const status = String(row.status || '').trim();
    if (requireStatus && !status) continue;
    if (status && REJECT_RE.test(status)) {
      const message = String(row.message || '').trim() || status;
      rejected.set(code, { status, message });
      continue;
    }
    eligible.add(code);
    rejected.delete(code);
  }
}

/** Same gates as the APK CartCouponParser. */
function parseCoupons(payload) {
  const empty = cartEmpty(payload);
  const eligible = new Set();
  const rejected = new Map();
  const seen = new Set();
  harvest(payload.applicableCoupons, false, eligible, rejected, seen);
  harvest(payload.coupons, true, eligible, rejected, seen);
  for (const row of payload.potentialCoupons || []) {
    const code = String(row && row.code || '').trim().toUpperCase();
    if (CODES.includes(code)) seen.add(code);
  }
  const codes = [...eligible].sort();
  const coupons = CODES.map((code) => {
    if (eligible.has(code)) {
      return { code, eligibility: 'Eligible', detail: 'Applicable', status: null };
    }
    if (rejected.has(code)) {
      const hit = rejected.get(code);
      return { code, eligibility: 'Rejected', detail: hit.message, status: hit.status };
    }
    if (empty) {
      return { code, eligibility: 'Unknown', detail: EMPTY_CART_DETAIL, status: null };
    }
    if (seen.has(code)) {
      return { code, eligibility: 'NotEligible', detail: 'Not applicable', status: null };
    }
    return { code, eligibility: 'NotEligible', detail: 'Not available', status: null };
  });
  return {
    active: codes.length > 0,
    codes,
    cartCount: Number(payload.count ?? (payload.products || []).length ?? 0),
    cartEmpty: empty,
    coupons,
  };
}

async function cycle() {
  let payload = await putCoupons();
  let ensuredGold = false;
  if (cartEmpty(payload) && Date.now() - lastAddAt > ADD_COOLDOWN_MS) {
    await ensureGold();
    ensuredGold = true;
    payload = await putCoupons();
  }
  const parsed = parseCoupons(payload);
  publish({
    ...parsed,
    checkedAt: new Date().toISOString(),
    stale: false,
    ensuredGold,
    error: null,
    reportError: snapshot.reportError,
  });
  scheduleReport(parsed);
}

async function loop() {
  let failures = 0;
  while (true) {
    if (!cookieHeader()) {
      publish({
        ...snapshot,
        stale: true,
        error: 'BLINKDEAL_CART_COOKIE not set',
        checkedAt: new Date().toISOString(),
      });
      await new Promise((resolve) => setTimeout(resolve, FAIL_BACKOFF_MS));
      continue;
    }
    try {
      await cycle();
      failures = 0;
    } catch (caught) {
      failures += 1;
      const message = caught instanceof Error ? caught.message : String(caught);
      publish({
        ...snapshot,
        stale: true,
        error: message.slice(0, 300),
      });
      const status = caught && caught.status;
      const delay = status === 403 || status === 429
        ? Math.min(30_000, FAIL_BACKOFF_MS * 2 ** Math.min(failures, 4))
        : FAIL_BACKOFF_MS;
      await new Promise((resolve) => setTimeout(resolve, delay));
    }
  }
}

function sendJson(res, status, body) {
  res.writeHead(status, {
    'content-type': 'application/json',
    'cache-control': 'no-store',
  });
  res.end(JSON.stringify(body));
}

const server = http.createServer(async (req, res) => {
  const path = (req.url || '/').split('?')[0];
  if (path === '/health') {
    res.writeHead(200, { 'content-type': 'text/plain' });
    res.end('ok');
    return;
  }
  if (req.method === 'POST' && path === '/test-live') {
    const expected = String(process.env.VOROA_TEST_TOKEN || '').trim();
    const given = String(req.headers['x-voroa-test-token'] || '').trim();
    if (!expected || given !== expected) {
      sendJson(res, 401, { ok: false, message: 'Unauthorized' });
      return;
    }
    try {
      sendJson(res, 200, await runVoroaTest());
    } catch (caught) {
      sendJson(res, 500, {
        ok: false,
        message: (caught instanceof Error ? caught.message : String(caught)).slice(0, 180),
      });
    }
    return;
  }
  sendJson(res, 200, snapshot);
});

io = new Server(server, {
  cors: { origin: true },
});
io.on('connection', (socket) => {
  socket.emit('status', snapshot);
});

const port = Number(process.env.PORT || 3000);
server.listen(port, () => {
  console.log(`blinkdeal-cart listening ${port}`);
  void loop();
});
