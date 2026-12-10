/**
 * One-table catalogue poll for the Tapworthy extension.
 * Reads flipkart_manual_supercoin_watches from Neon. Does not scan Flipkart.
 */
import http from 'node:http';
import pg from 'pg';
import {
  CATALOG_MAX_BYTES,
  CATALOG_PUBLIC_PATH,
  bearerFromAuthorization,
  catalogTokenMatches,
  readCatalogFile,
  writeCatalogFile,
} from '../src/lib/tapworthy-public-catalog.mjs';

const { Pool, Client } = pg;
const port = Number(process.env.CATALOGUE_POLL_PORT || 8092);
const token = String(process.env.EXTENSION_API_TOKEN || '').trim();
const AUTO_BUY_NOTIFY_CHANNEL = 'extension_auto_buy';
const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  max: 4,
  idleTimeoutMillis: 30_000,
});

/** @type {Set<import('node:http').ServerResponse>} */
const autoBuySseClients = new Set();

const LID = /[?&]lid=([^&#]+)/i;

/** Indian 24K IBJA rate — cached so Android Gold Deals can poll safely. */
const GOLD_MARKET_API = 'https://api.dharun.dev/v1/bullion';
const GOLD_GST_RATE = 0.03;
const GOLD_MARKET_CACHE_TTL_MS = 5 * 60 * 1000;
const GOLD_MARKET_MAX_STALE_MS = 6 * 60 * 60 * 1000;
/** @type {{ atMs: number, payload: Record<string, unknown> } | null} */
let goldMarketCache = null;

function goldMarketPublicFromBullion(body, fetchedAt, cached, stale) {
  const rates = Array.isArray(body?.data?.rates) ? body.data.rates : [];
  const row = rates.find((item) =>
    String(item?.metal || '').toLowerCase() === 'gold'
    && (String(item?.purity || '') === '999' || String(item?.karat || '').toUpperCase() === '24K'),
  );
  if (!row) return null;
  let perGram = Number(row.perGram);
  if (!(perGram > 0) && Number(row.rupees) > 0 && String(row.unit || '').toLowerCase().includes('10')) {
    perGram = Number(row.rupees) / 10;
  }
  if (!(perGram >= 8000 && perGram <= 30000)) return null;
  const exGst = Math.round(perGram * 10) / 10;
  const withGst = Math.round(exGst * (1 + GOLD_GST_RATE) * 10) / 10;
  return {
    ok: true,
    ratePerGram: withGst,
    ratePerGramExGst: exGst,
    gstRate: GOLD_GST_RATE,
    gstPct: 3,
    purity: String(row.purity || '999'),
    karat: String(row.karat || '24K'),
    currency: 'INR',
    rateDate: typeof body?.data?.date === 'string' ? body.data.date : null,
    session: typeof row.session === 'string' ? row.session : null,
    fetchedAt,
    cached,
    stale,
    source: {
      name: 'IBJA + 3% GST',
      url: 'https://ibjarates.com/',
      api: GOLD_MARKET_API,
      attribution:
        'IBJA 24K benchmark (ibjarates.com) + 3% GST for retail comparison. Making charges not included.',
    },
  };
}

async function loadGoldMarketRate() {
  const now = Date.now();
  if (goldMarketCache && now - goldMarketCache.atMs <= GOLD_MARKET_CACHE_TTL_MS) {
    return { ...goldMarketCache.payload, cached: true, stale: false };
  }

  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 8000);
    try {
      const response = await fetch(GOLD_MARKET_API, {
        signal: controller.signal,
        headers: {
          accept: 'application/json',
          'user-agent': 'DealRadar/0.1 (+catalogue-gold-market-rate)',
        },
      });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const body = await response.json();
      const fetchedAt = new Date().toISOString();
      const payload = goldMarketPublicFromBullion(body, fetchedAt, false, false);
      if (!payload) throw new Error('24K IBJA rate missing');
      goldMarketCache = { atMs: Date.now(), payload };
      return payload;
    } finally {
      clearTimeout(timer);
    }
  } catch (error) {
    if (goldMarketCache && now - goldMarketCache.atMs <= GOLD_MARKET_MAX_STALE_MS) {
      return {
        ...goldMarketCache.payload,
        cached: true,
        stale: true,
      };
    }
    return {
      ok: false,
      ratePerGram: null,
      error: error instanceof Error ? error.message : String(error),
      note: 'Live rate could not be loaded — not showing a fabricated price.',
    };
  }
}

function idsFrom(value) {
  const raw = Array.isArray(value) ? value : [];
  const seen = new Set();
  const ids = [];
  for (const item of raw) {
    const id = String(item || '').trim().toUpperCase();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    ids.push(id);
    if (ids.length >= 500) break;
  }
  return ids;
}

function listingId(row) {
  if (row.listingId) return String(row.listingId);
  const match = LID.exec(String(row.productUrl || ''));
  return match ? decodeURIComponent(match[1]) : null;
}

function buyUrl(row, preferred) {
  const earnlyReady = row.earnlyAffiliateStatus === 'ready' && row.earnlyAffiliateUrl;
  const extrapeReady = row.affiliateStatus === 'ready' && row.affiliateUrl;
  if (preferred === 'earnly') {
    if (earnlyReady) return { buyUrl: row.earnlyAffiliateUrl, affiliateProvider: 'earnly' };
    if (extrapeReady) return { buyUrl: row.affiliateUrl, affiliateProvider: 'extrape' };
  } else if (extrapeReady) {
    return { buyUrl: row.affiliateUrl, affiliateProvider: 'extrape' };
  } else if (earnlyReady) {
    return { buyUrl: row.earnlyAffiliateUrl, affiliateProvider: 'earnly' };
  }
  return {
    buyUrl: row.productUrl || row.sourceShortUrl || '',
    affiliateProvider: null,
  };
}

async function loadMatches(productIds) {
  const params = [];
  let filter = '';
  if (productIds.length) {
    params.push(productIds);
    filter = `AND product_id = ANY($${params.length}::text[])`;
  }
  const [rows, setting] = await Promise.all([
    pool.query(
      `SELECT product_id AS "productId",
              listing_id AS "listingId",
              product_url AS "productUrl",
              source_short_url AS "sourceShortUrl",
              label,
              title,
              image_url AS "imageUrl",
              in_stock AS "inStock",
              supercoin_percentage::float AS "supercoinPercentage",
              COALESCE(has_banner, false) AS "hasBanner",
              stock_checked_at AS "stockCheckedAt",
              COALESCE(scan_notify, true) AS "scanNotify",
              affiliate_url AS "affiliateUrl",
              affiliate_status AS "affiliateStatus",
              earnly_affiliate_url AS "earnlyAffiliateUrl",
              earnly_affiliate_status AS "earnlyAffiliateStatus"
       FROM flipkart_manual_supercoin_watches
       WHERE active = true
         ${filter}
       ORDER BY in_stock DESC NULLS LAST, product_id ASC`,
      params,
    ),
    pool.query(
      `SELECT value
       FROM app_settings
       WHERE key = 'manual_supercoin_affiliate_provider'
       LIMIT 1`,
    ),
  ]);
  const preferred = setting.rows[0]?.value === 'extrape' ? 'extrape' : 'earnly';
  return rows.rows.map((row) => {
    const link = buyUrl(row, preferred);
    return {
      productId: row.productId,
      listingId: listingId(row),
      productUrl: row.productUrl || '',
      label: row.label || '',
      title: row.title,
      imageUrl: row.imageUrl,
      inStock: row.inStock,
      supercoinPercentage: row.supercoinPercentage == null ? null : Number(row.supercoinPercentage),
      hasBanner: Boolean(row.hasBanner),
      scanNotify: row.scanNotify !== false,
      stockCheckedAt: row.stockCheckedAt ? new Date(row.stockCheckedAt).toISOString() : null,
      buyUrl: link.buyUrl,
      affiliateProvider: link.affiliateProvider,
    };
  });
}

function corsHeaders(extra = {}) {
  return {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': 'Content-Type, x-dealradar-extension-token, x-extension-token',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    ...extra,
  };
}

function send(response, status, body) {
  const json = JSON.stringify(body);
  response.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    ...corsHeaders(),
  });
  response.end(json);
}

/** Keep in sync with src/lib/extension-auto-buy-format.ts `mapAutoBuyEventRow`. */
function mapAutoBuyRow(row) {
  return {
    id: Number(row.id),
    action: row.action === 'cancel' ? 'cancel' : 'buy',
    productId: row.productId || '',
    messageId: row.messageId == null ? null : Number(row.messageId),
    buyUrl: row.buyUrl || '',
    label: row.label || '',
    createdAt: row.createdAt ? new Date(row.createdAt).toISOString() : null,
  };
}

function sseEncodeEvent(event) {
  return `id: ${event.id}\ndata: ${JSON.stringify(event)}\n\n`;
}

async function loadAutoBuyEventsAfter(after, limit = 20) {
  const result = await pool.query(
    `SELECT id,
            action,
            product_id AS "productId",
            message_id AS "messageId",
            buy_url AS "buyUrl",
            label,
            created_at AS "createdAt"
     FROM extension_auto_buy_events
     WHERE id > $1
     ORDER BY id ASC
     LIMIT $2`,
    [after, limit],
  );
  return result.rows.map(mapAutoBuyRow);
}

async function loadAutoBuyEventById(id) {
  const result = await pool.query(
    `SELECT id,
            action,
            product_id AS "productId",
            message_id AS "messageId",
            buy_url AS "buyUrl",
            label,
            created_at AS "createdAt"
     FROM extension_auto_buy_events
     WHERE id = $1
     LIMIT 1`,
    [id],
  );
  return result.rows[0] ? mapAutoBuyRow(result.rows[0]) : null;
}

function sseWrite(response, event) {
  if (response.writableEnded) return;
  response.write(sseEncodeEvent(event));
}

function broadcastAutoBuyEvent(event) {
  for (const client of [...autoBuySseClients]) {
    try {
      sseWrite(client, event);
    } catch {
      autoBuySseClients.delete(client);
      try { client.end(); } catch { /* ignore */ }
    }
  }
}

/** Single LISTEN client — error→end must not schedule two reconnects. */
let autoBuyListenClient = null;
let autoBuyListenTimer = null;
let autoBuyListenGen = 0;

async function startAutoBuyListen() {
  if (!process.env.DATABASE_URL) return;
  const gen = ++autoBuyListenGen;
  if (autoBuyListenTimer) {
    clearTimeout(autoBuyListenTimer);
    autoBuyListenTimer = null;
  }
  if (autoBuyListenClient) {
    const prev = autoBuyListenClient;
    autoBuyListenClient = null;
    try {
      prev.removeAllListeners();
      await prev.end();
    } catch { /* ignore */ }
  }
  const client = new Client({ connectionString: process.env.DATABASE_URL });
  const scheduleReconnect = () => {
    if (gen !== autoBuyListenGen) return;
    if (autoBuyListenTimer) return;
    autoBuyListenTimer = setTimeout(() => {
      autoBuyListenTimer = null;
      startAutoBuyListen().catch(() => undefined);
    }, 2000);
  };
  try {
    await client.connect();
    if (gen !== autoBuyListenGen) {
      try { await client.end(); } catch { /* ignore */ }
      return;
    }
    autoBuyListenClient = client;
    await client.query(`LISTEN ${AUTO_BUY_NOTIFY_CHANNEL}`);
    client.on('notification', async (msg) => {
      if (!msg || msg.channel !== AUTO_BUY_NOTIFY_CHANNEL) return;
      const id = Number(msg.payload);
      if (!Number.isFinite(id) || id <= 0) return;
      try {
        const event = await loadAutoBuyEventById(id);
        if (event) broadcastAutoBuyEvent(event);
      } catch {
        // ignore single notify failures
      }
    });
    let closed = false;
    const onClose = () => {
      if (closed) return;
      closed = true;
      if (autoBuyListenClient === client) autoBuyListenClient = null;
      scheduleReconnect();
    };
    client.on('error', () => {
      try { client.end(); } catch { /* ignore */ }
      onClose();
    });
    client.on('end', onClose);
    process.stdout.write(`auto-buy LISTEN on ${AUTO_BUY_NOTIFY_CHANNEL}\n`);
  } catch (error) {
    process.stderr.write(`auto-buy LISTEN failed: ${error instanceof Error ? error.message : String(error)}\n`);
    if (autoBuyListenClient === client) autoBuyListenClient = null;
    try { await client.end(); } catch { /* ignore */ }
    scheduleReconnect();
  }
}

function allowed(request) {
  if (!token) return true;
  const sent = String(request.headers['x-dealradar-extension-token'] || request.headers['x-extension-token'] || '').trim();
  return sent === token;
}

function emptyBlinkDealAppStatus() {
  return {
    status: 'inactive',
    last_active: null,
    last_ended_at: null,
    coupon_codes: [],
    signature: null,
    products: [],
    products_fetched_at: null,
  };
}

function parseBlinkDealAppStatus(raw) {
  if (!raw) return emptyBlinkDealAppStatus();
  try {
    const parsed = JSON.parse(raw);
    const status = parsed.status === 'active' ? 'active' : 'inactive';
    return {
      status,
      last_active: typeof parsed.last_active === 'string' ? parsed.last_active : null,
      last_ended_at: typeof parsed.last_ended_at === 'string' ? parsed.last_ended_at : null,
      coupon_codes: Array.isArray(parsed.coupon_codes)
        ? parsed.coupon_codes.filter((code) => typeof code === 'string')
        : [],
      signature: typeof parsed.signature === 'string' ? parsed.signature : null,
      products: Array.isArray(parsed.products) ? parsed.products : [],
      products_fetched_at: typeof parsed.products_fetched_at === 'string'
        ? parsed.products_fetched_at
        : null,
    };
  } catch {
    if (raw === 'active' || raw === 'inactive') {
      return { ...emptyBlinkDealAppStatus(), status: raw };
    }
    return emptyBlinkDealAppStatus();
  }
}

function publicBlinkDealStatus(state) {
  const active = state.status === 'active';
  return {
    status: state.status,
    coupon_codes: active ? state.coupon_codes : [],
    last_active: state.last_active,
    last_ended_at: state.last_ended_at,
    signature: state.signature,
  };
}

function signatureForCodes(codes) {
  const normalized = [...new Set(
    (codes || []).map((code) => String(code || '').trim().toUpperCase()).filter(Boolean),
  )].sort((a, b) => a.localeCompare(b));
  // Stable enough for change detection; Android may also send its own signature.
  return `codes:${normalized.join(',')}`;
}

function blinkDealStatusEqual(left, right) {
  return (
    left.status === right.status
    && left.last_active === right.last_active
    && left.last_ended_at === right.last_ended_at
    && left.signature === right.signature
    && left.coupon_codes.length === right.coupon_codes.length
    && left.coupon_codes.every((code, index) => code === right.coupon_codes[index])
  );
}

function nextBlinkDealAppStatus(previous, input) {
  const prior = previous || emptyBlinkDealAppStatus();
  const at = (input.at || new Date()).toISOString();
  const wasActive = prior.status === 'active';
  const isActive = input.active === true;
  const products = input.products !== undefined ? input.products : prior.products;
  const products_fetched_at = input.productsFetchedAt !== undefined
    ? input.productsFetchedAt
    : prior.products_fetched_at;

  if (!wasActive && isActive) {
    return {
      status: 'active',
      last_active: at,
      last_ended_at: null,
      coupon_codes: input.couponCodes,
      signature: input.signature,
      products,
      products_fetched_at,
    };
  }
  if (wasActive && isActive) {
    return {
      status: 'active',
      last_active: prior.last_active || at,
      last_ended_at: null,
      coupon_codes: input.couponCodes,
      signature: input.signature,
      products,
      products_fetched_at,
    };
  }
  if (wasActive && !isActive) {
    return {
      status: 'inactive',
      last_active: prior.last_active,
      last_ended_at: at,
      coupon_codes: input.couponCodes,
      signature: input.signature,
      products,
      products_fetched_at,
    };
  }
  return {
    status: 'inactive',
    last_active: prior.last_active,
    last_ended_at: prior.last_ended_at,
    coupon_codes: input.couponCodes,
    signature: input.signature,
    products,
    products_fetched_at,
  };
}

function normalizeReportedProducts(raw) {
  if (!Array.isArray(raw)) return undefined;
  const out = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const productId = Number(item.productId);
    const productName = typeof item.productName === 'string' ? item.productName.trim() : '';
    const productUrl = typeof item.productUrl === 'string' ? item.productUrl.trim() : '';
    const sellingPrice = Number(item.sellingPrice);
    const couponPrice = Number(item.couponPrice);
    if (!Number.isFinite(productId) || !productName || !productUrl) continue;
    if (!Number.isFinite(sellingPrice) || !Number.isFinite(couponPrice)) continue;
    out.push({
      productId,
      productName,
      brand: typeof item.brand === 'string' ? item.brand : null,
      productUrl,
      imageUrl: typeof item.imageUrl === 'string' ? item.imageUrl : null,
      weightGrams: Number.isFinite(Number(item.weightGrams)) ? Number(item.weightGrams) : null,
      purityFineness: Number.isFinite(Number(item.purityFineness)) ? Number(item.purityFineness) : null,
      purityLabel: typeof item.purityLabel === 'string' ? item.purityLabel : null,
      sellingPrice,
      couponPrice,
      couponCode: typeof item.couponCode === 'string' ? item.couponCode : '',
      couponDiscount: Number.isFinite(Number(item.couponDiscount)) ? Number(item.couponDiscount) : null,
      couponPercent: Number.isFinite(Number(item.couponPercent)) ? Number(item.couponPercent) : null,
      available: typeof item.available === 'boolean' ? item.available : null,
      inventoryCount: Number.isFinite(Number(item.inventoryCount)) ? Number(item.inventoryCount) : null,
      effectivePricePerFineGram: Number.isFinite(Number(item.effectivePricePerFineGram))
        ? Number(item.effectivePricePerFineGram)
        : null,
    });
    if (out.length >= 10) break;
  }
  return out;
}

async function readBlinkDealAppStatus() {
  const result = await pool.query(
    `SELECT value
     FROM app_settings
     WHERE key = 'blinkdeal_status'
     LIMIT 1`,
  );
  return parseBlinkDealAppStatus(result.rows[0]?.value);
}

async function writeBlinkDealAppStatus(state) {
  await pool.query(
    `INSERT INTO app_settings(key, value, updated_at)
     VALUES ($1, $2, now())
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`,
    ['blinkdeal_status', JSON.stringify(state)],
  );
  return state;
}

function readBody(request) {
  return readBodyLimited(request, 1_000_000);
}

function readBodyLimited(request, maxBytes) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let settled = false;
    const fail = (error) => {
      if (settled) return;
      settled = true;
      reject(error);
    };
    const ok = (value) => {
      if (settled) return;
      settled = true;
      resolve(value);
    };
    request.on('data', (chunk) => {
      size += chunk.length;
      if (size > maxBytes) {
        fail(new Error('body_too_large'));
        request.destroy();
        return;
      }
      chunks.push(chunk);
    });
    request.on('end', () => ok(Buffer.concat(chunks).toString('utf8')));
    request.on('error', (error) => fail(error));
  });
}

const urlPattern = /https?:\/\/[^\s"'<>]+/g;

function collectUrls(value, found = []) {
  if (typeof value === 'string') {
    const variants = [value];
    try {
      const decoded = decodeURIComponent(value);
      if (decoded !== value) variants.push(decoded);
    } catch {
      // not URI encoded
    }
    for (const variant of variants) {
      for (const candidate of variant.match(urlPattern) ?? []) {
        try {
          found.push(new URL(candidate.replace(/[),.;]+$/, '')).toString());
        } catch {
          // ignore malformed
        }
      }
    }
  } else if (Array.isArray(value)) {
    for (const item of value) collectUrls(item, found);
  } else if (value && typeof value === 'object') {
    for (const item of Object.values(value)) collectUrls(item, found);
  }
  return found;
}

function parseExtraPeResponse(payload, originalUrl) {
  if (payload && typeof payload === 'object' && typeof payload.errorMessage === 'string' && payload.errorMessage) {
    throw new Error(`ExtraPe: ${payload.errorMessage}`);
  }
  const original = new URL(originalUrl).toString();
  const urls = [...new Set(collectUrls(payload))];
  const converted = urls.find((candidate) => {
    const host = new URL(candidate).hostname.toLowerCase();
    return candidate !== original && (
      host.includes('extrape')
      || host.includes('bit.ly')
      || host.includes('fkrt.co')
      || host === 'myntr.in'
      || host.endsWith('.myntr.in')
    );
  }) ?? urls.find((candidate) => candidate !== original);
  if (!converted) {
    throw new Error('ExtraPe did not return a converted link');
  }
  return converted;
}

function looksLikeExtraPe(url, productUrl) {
  if (url === productUrl) return false;
  try {
    const host = new URL(url).hostname.toLowerCase();
    return host.includes('extrape')
      || host.includes('bit.ly')
      || host.includes('fkrt.co')
      || host === 'myntr.in'
      || host.endsWith('.myntr.in');
  } catch {
    return false;
  }
}

async function convertWithExtraPe(originalUrl) {
  const input = new URL(originalUrl);
  if (!['http:', 'https:'].includes(input.protocol)) {
    throw new Error('Only HTTP product links can be converted');
  }
  const accessToken = String(process.env.EXTRAPE_ACCESS_TOKEN || '').trim();
  if (!accessToken) {
    throw new Error('ExtraPe is not configured on the catalogue server');
  }
  const remember = String(process.env.EXTRAPE_REMEMBER_ME_TOKEN || '').trim();
  const convertUrl = String(process.env.EXTRAPE_CONVERT_URL || 'https://www.extrape.com/handler/convertText').trim();
  const cookie = String(process.env.EXTRAPE_COOKIE || '').trim() || [
    `accessToken=${accessToken}`,
    remember ? `rm=${remember}` : '',
  ].filter(Boolean).join('; ');
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 20_000);
  try {
    const response = await fetch(convertUrl, {
      method: 'POST',
      headers: {
        accept: 'application/json, text/plain, */*',
        'content-type': 'application/json',
        accesstoken: accessToken,
        ...(remember ? { remembermetoken: remember } : {}),
        ...(cookie ? { cookie } : {}),
        origin: 'https://www.extrape.com',
        referer: 'https://www.extrape.com/link-converter',
      },
      body: JSON.stringify({
        inputText: encodeURIComponent(input.toString()),
        bitlyConvert: false,
        advanceMode: false,
      }),
      signal: controller.signal,
    });
    if (response.status === 401 || response.status === 403) {
      throw new Error('ExtraPe authentication expired');
    }
    if (!response.ok) {
      throw new Error(`ExtraPe conversion failed (${response.status})`);
    }
    const text = await response.text();
    let payload = text;
    try {
      payload = JSON.parse(text);
    } catch {
      // plain text
    }
    return parseExtraPeResponse(payload, input.toString());
  } catch (error) {
    if (error instanceof Error && error.name === 'AbortError') {
      throw new Error('ExtraPe conversion timed out');
    }
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

const server = http.createServer(async (request, response) => {
  const url = new URL(request.url || '/', 'http://127.0.0.1');
  if (request.method === 'OPTIONS') {
    send(response, 204, {});
    return;
  }
  if (request.method === 'GET' && url.pathname === '/health') {
    send(response, 200, { ok: true });
    return;
  }
  if (
    request.method === 'GET'
    && (url.pathname === '/gold-market-rate' || url.pathname === '/api/gold-market-rate')
  ) {
    const payload = await loadGoldMarketRate();
    send(response, payload.ok === false ? 502 : 200, payload);
    return;
  }
  if (
    (request.method === 'GET' || request.method === 'POST')
    && (url.pathname === '/blinkdeal-status' || url.pathname === '/api/extension/blinkdeal-status')
  ) {
    if (!allowed(request)) {
      send(response, 401, { error: 'Unauthorized' });
      return;
    }
    try {
      if (request.method === 'GET') {
        const result = await pool.query(
          `SELECT value, updated_at
           FROM app_settings
           WHERE key = 'blinkdeal_status'
           LIMIT 1`,
        );
        const state = parseBlinkDealAppStatus(result.rows[0]?.value);
        send(response, 200, {
          ...publicBlinkDealStatus(state),
          updated_at: result.rows[0]?.updated_at
            ? new Date(result.rows[0].updated_at).toISOString()
            : null,
        });
        return;
      }

      // Android / clients report cart applicability (+ optional Live top-10 products).
      const text = await readBody(request);
      const body = text ? JSON.parse(text) : {};
      const codes = [...new Set(
        (Array.isArray(body.coupon_codes) ? body.coupon_codes : [])
          .map((code) => String(code || '').trim().toUpperCase())
          .filter((code) => /^BLINKDEAL\d*$/i.test(code)),
      )].sort((a, b) => a.localeCompare(b));
      const active = body.active === true && codes.length > 0;
      const reportedProducts = normalizeReportedProducts(body.products);
      const previous = await readBlinkDealAppStatus();
      const next = nextBlinkDealAppStatus(previous, {
        active,
        couponCodes: active ? codes : [],
        signature: typeof body.signature === 'string' && body.signature.trim()
          ? body.signature.trim()
          : signatureForCodes(active ? codes : []),
        at: new Date(),
        ...(reportedProducts !== undefined
          ? {
              products: reportedProducts,
              productsFetchedAt: reportedProducts.length
                ? new Date().toISOString()
                : previous.products_fetched_at,
            }
          : {}),
      });
      const changed = !blinkDealStatusEqual(previous, next);
      const productsUpdated = reportedProducts !== undefined
        && JSON.stringify(previous.products) !== JSON.stringify(next.products);
      if (changed || productsUpdated) {
        await writeBlinkDealAppStatus(next);
      }
      send(response, 200, {
        ok: true,
        changed,
        event: typeof body.event === 'string' && body.event.trim()
          ? body.event.trim()
          : (changed
            ? (next.status === 'active' ? 'Blinkdeal Live' : 'Blinkdeal End')
            : null),
        ...publicBlinkDealStatus(next),
        product_count: Array.isArray(next.products) ? next.products.length : 0,
        source: typeof body.source === 'string' ? body.source : null,
      });
    } catch {
      send(response, 500, {
        error: request.method === 'GET'
          ? 'Could not read blinkdeal_status'
          : 'Could not write blinkdeal_status',
      });
    }
    return;
  }
  if (
    request.method === 'POST'
    && (url.pathname === '/myntra-blink' || url.pathname === '/api/extension/myntra-blink')
  ) {
    if (!allowed(request)) {
      send(response, 401, { error: 'Unauthorized' });
      return;
    }
    try {
      const text = await readBody(request);
      const body = text ? JSON.parse(text) : {};
      const productId = Number(body.productId);
      if (!Number.isInteger(productId) || productId <= 0) {
        send(response, 400, { error: 'productId required' });
        return;
      }
      const productUrl = `https://www.myntra.com/${productId}`;
      let buyUrl = productUrl;
      let affiliateProvider = null;
      let affiliateError = null;
      try {
        const converted = await convertWithExtraPe(productUrl);
        buyUrl = converted;
        affiliateProvider = looksLikeExtraPe(converted, productUrl) ? 'extrape' : null;
        if (!affiliateProvider) affiliateError = 'converted_url_not_recognized_as_extrape';
      } catch (error) {
        buyUrl = productUrl;
        affiliateError = error instanceof Error ? error.message : 'extrape_convert_failed';
      }
      send(response, 200, {
        ok: true,
        buyUrl,
        productUrl,
        affiliateProvider,
        affiliateError,
      });
    } catch {
      send(response, 500, { error: 'Could not convert Myntra link' });
    }
    return;
  }
  // Extension affiliate hop — catalogue PID first; else generic ExtraPe/Earnly short link.
  if (
    request.method === 'GET'
    && (url.pathname === '/affiliate-link' || url.pathname === '/api/extension/affiliate-link')
  ) {
    if (!allowed(request)) {
      send(response, 401, { error: 'Unauthorized' });
      return;
    }
    const productId = String(url.searchParams.get('productId') || '').trim().toUpperCase();
    if (!/^[A-Z0-9]{16}$/.test(productId)) {
      send(response, 400, { error: 'productId must be a 16-character Flipkart PID.' });
      return;
    }
    const FALLBACK = {
      extrape: 'https://fkrt.co/ZjEnSN',
      earnly: 'https://fkrtt.in/en/fLI2Fj',
    };
    try {
      const [result, setting] = await Promise.all([
        pool.query(
          `SELECT affiliate_url AS "affiliateUrl",
                  affiliate_status AS "affiliateStatus",
                  earnly_affiliate_url AS "earnlyAffiliateUrl",
                  earnly_affiliate_status AS "earnlyAffiliateStatus"
           FROM flipkart_manual_supercoin_watches
           WHERE product_id = $1
             AND active = true
           LIMIT 1`,
          [productId],
        ),
        pool.query(
          `SELECT value
           FROM app_settings
           WHERE key = 'manual_supercoin_affiliate_provider'
           LIMIT 1`,
        ),
      ]);
      const preferred = setting.rows[0]?.value === 'extrape' ? 'extrape' : 'earnly';
      const row = result.rows[0];
      let hopUrl = null;
      let provider = null;
      let fallback = false;
      if (row) {
        const link = buyUrl(row, preferred);
        if (link.affiliateProvider && /^https?:\/\//i.test(String(link.buyUrl || ''))) {
          hopUrl = link.buyUrl;
          provider = link.affiliateProvider;
        }
      }
      if (!hopUrl) {
        hopUrl = FALLBACK[preferred];
        provider = preferred;
        fallback = true;
      }
      send(response, 200, {
        productId,
        url: hopUrl,
        provider,
        preferred,
        ready: Boolean(hopUrl),
        fallback,
      });
    } catch (error) {
      send(response, 500, {
        error: error instanceof Error ? error.message : 'affiliate_link_failed',
      });
    }
    return;
  }

  if (request.method === 'GET' && url.pathname === '/auto-buy') {
    if (!allowed(request)) {
      send(response, 401, { error: 'Unauthorized' });
      return;
    }
    const afterRaw = Number(url.searchParams.get('after') || '0');
    const after = Number.isFinite(afterRaw) && afterRaw > 0 ? Math.trunc(afterRaw) : 0;
    try {
      const events = await loadAutoBuyEventsAfter(after, 20);
      send(response, 200, { events });
    } catch (error) {
      const code = error && typeof error === 'object' ? error.code : '';
      if (code === '42P01') {
        send(response, 200, { events: [] });
        return;
      }
      send(response, 500, { error: 'Could not read auto-buy events' });
    }
    return;
  }
  // Instant push for current extension (EventSource). Legacy clients keep /auto-buy.
  if (request.method === 'GET' && url.pathname === '/auto-buy/stream') {
    if (!allowed(request)) {
      send(response, 401, { error: 'Unauthorized' });
      return;
    }
    const afterRaw = Number(url.searchParams.get('after') || '0');
    let after = Number.isFinite(afterRaw) && afterRaw > 0 ? Math.trunc(afterRaw) : 0;
    response.writeHead(200, corsHeaders({
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    }));
    response.write(': ok\n\n');
    autoBuySseClients.add(response);
    const heartbeat = setInterval(() => {
      if (response.writableEnded) return;
      try { response.write(`: ping ${Date.now()}\n\n`); } catch { /* ignore */ }
    }, 15000);
    const onClose = () => {
      clearInterval(heartbeat);
      autoBuySseClients.delete(response);
    };
    request.on('close', onClose);
    response.on('close', onClose);
    try {
      const missed = await loadAutoBuyEventsAfter(after, 50);
      for (const event of missed) {
        sseWrite(response, event);
        after = Math.max(after, event.id);
      }
    } catch {
      // table missing / transient — live NOTIFY still works
    }
    return;
  }
  if (url.pathname === CATALOG_PUBLIC_PATH) {
    if (request.method === 'GET') {
      const file = readCatalogFile();
      if (!file) {
        send(response, 404, { error: 'catalog_not_published' });
        return;
      }
      response.writeHead(200, {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'public, max-age=60',
        ...corsHeaders({ 'Access-Control-Allow-Methods': 'GET, PUT, OPTIONS' }),
      });
      response.end(file);
      return;
    }
    if (request.method === 'PUT') {
      const presented = bearerFromAuthorization(request.headers.authorization)
        || String(request.headers['x-catalog-token'] || '').trim();
      if (!catalogTokenMatches(presented)) {
        send(response, 401, { error: 'Unauthorized' });
        return;
      }
      try {
        const text = await readBodyLimited(request, CATALOG_MAX_BYTES);
        const payload = JSON.parse(text || '');
        const saved = writeCatalogFile(payload);
        send(response, 200, { ok: true, hits: saved.hits });
      } catch (error) {
        const message = error instanceof Error ? error.message : 'bad_catalog';
        const status = message === 'body_too_large' ? 413 : 400;
        send(response, status, { error: message });
      }
      return;
    }
    send(response, 405, { error: 'Method not allowed' });
    return;
  }
  if (url.pathname !== '/catalogue') {
    send(response, 404, { error: 'Not found' });
    return;
  }
  if (!allowed(request)) {
    send(response, 401, { error: 'Unauthorized' });
    return;
  }
  try {
    let productIds = [];
    if (request.method === 'GET') {
      productIds = idsFrom((url.searchParams.get('productIds') || '').split(','));
    } else if (request.method === 'POST') {
      const text = await readBody(request);
      const body = text ? JSON.parse(text) : {};
      productIds = idsFrom(body.productIds);
    } else {
      send(response, 405, { error: 'Method not allowed' });
      return;
    }
    const matches = await loadMatches(productIds);
    send(response, 200, {
      wishlistCount: productIds.length,
      matched: matches.length,
      readyCount: matches.filter((row) => row.inStock === true).length,
      matches,
    });
  } catch (error) {
    send(response, 500, { error: 'Could not read the catalogue' });
  }
});

server.listen(port, '0.0.0.0', () => {
  process.stdout.write(`catalogue poll listening on ${port}\n`);
  startAutoBuyListen().catch(() => undefined);
});
