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
