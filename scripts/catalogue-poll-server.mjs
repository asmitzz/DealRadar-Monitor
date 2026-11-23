/**
 * One-table catalogue poll for the Tapworthy extension.
 * Reads flipkart_manual_supercoin_watches from Neon. Does not scan Flipkart.
 */
import http from 'node:http';
import pg from 'pg';

const { Pool } = pg;
const port = Number(process.env.CATALOGUE_POLL_PORT || 8092);
const token = String(process.env.EXTENSION_API_TOKEN || '').trim();
const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  max: 4,
  idleTimeoutMillis: 30_000,
});

const LID = /[?&]lid=([^&#]+)/i;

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

function send(response, status, body) {
  const json = JSON.stringify(body);
  response.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': 'Content-Type, x-dealradar-extension-token, x-extension-token',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  });
  response.end(json);
}

function allowed(request) {
  if (!token) return true;
  const sent = String(request.headers['x-dealradar-extension-token'] || request.headers['x-extension-token'] || '').trim();
  return sent === token;
}

function readBody(request) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    request.on('data', (chunk) => chunks.push(chunk));
    request.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    request.on('error', reject);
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
  if (request.method === 'GET' && (url.pathname === '/blinkdeal-status' || url.pathname === '/api/extension/blinkdeal-status')) {
    if (!allowed(request)) {
      send(response, 401, { error: 'Unauthorized' });
      return;
    }
    try {
      const result = await pool.query(
        `SELECT value, updated_at
         FROM app_settings
         WHERE key = 'blinkdeal_status'
         LIMIT 1`,
      );
      const raw = result.rows[0]?.value;
      let parsed = {};
      try {
        parsed = raw ? JSON.parse(raw) : {};
      } catch {
        parsed = raw === 'active' || raw === 'inactive' ? { status: raw } : {};
      }
      const status = parsed.status === 'active' ? 'active' : 'inactive';
      const couponCodes = Array.isArray(parsed.coupon_codes)
        ? parsed.coupon_codes.filter((code) => typeof code === 'string').map((code) => code.trim().toUpperCase())
        : [];
      send(response, 200, {
        status,
        coupon_codes: status === 'active' ? couponCodes : [],
        last_active: typeof parsed.last_active === 'string' ? parsed.last_active : null,
        last_ended_at: typeof parsed.last_ended_at === 'string' ? parsed.last_ended_at : null,
        signature: typeof parsed.signature === 'string' ? parsed.signature : null,
        updated_at: result.rows[0]?.updated_at ? new Date(result.rows[0].updated_at).toISOString() : null,
      });
    } catch {
      send(response, 500, { error: 'Could not read blinkdeal_status' });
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
  if (request.method === 'GET' && url.pathname === '/auto-buy') {
    if (!allowed(request)) {
      send(response, 401, { error: 'Unauthorized' });
      return;
    }
    const afterRaw = Number(url.searchParams.get('after') || '0');
    const after = Number.isFinite(afterRaw) && afterRaw > 0 ? Math.trunc(afterRaw) : 0;
    try {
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
         LIMIT 20`,
        [after],
      );
      send(response, 200, {
        events: result.rows.map((row) => ({
          id: Number(row.id),
          action: row.action === 'cancel' ? 'cancel' : 'buy',
          productId: row.productId,
          messageId: row.messageId == null ? null : Number(row.messageId),
          buyUrl: row.buyUrl || '',
          label: row.label || '',
          createdAt: row.createdAt ? new Date(row.createdAt).toISOString() : null,
        })),
      });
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
});
