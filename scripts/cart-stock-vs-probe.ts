/**
 * Compare FF OFF (classic page/fetch) vs FF ON (Hot cart hybrid) against DB in_stock.
 *
 * FF OFF: page/fetch → in_stock = banner && !Notify Me
 * FF ON:  cart OOS → false; cart IN → banner ∧ seller; cart error → skip (no score)
 *
 *   npx tsx --env-file=.env scripts/cart-stock-vs-probe.ts
 *   npx tsx --env-file=.env scripts/cart-stock-vs-probe.ts --limit 30
 *   npx tsx --env-file=.env scripts/cart-stock-vs-probe.ts --worker worker-10
 *   npx tsx --env-file=.env scripts/cart-stock-vs-probe.ts --no-cleanup
 */
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { query } from '../src/lib/db';
import {
  flipkartCanonicalProductUrl,
  readProductPageSeller,
} from '../src/lib/flipkart-supercoins';
import {
  isAvailableSomewhere,
  readAvailabilitySignals,
} from '../src/lib/manual-supercoin-availability-probe';
import { flipkartCookieHeader } from '../src/lib/manual-supercoin-watches';

const USER_AGENT =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const PAGE_FETCH_URL = 'https://www.flipkart.com/api/4/page/fetch';

type WatchRow = {
  productId: string;
  listingId: string;
  title: string | null;
  probeWorker: string | null;
  inStock: boolean | null;
  hasBanner: boolean | null;
  seller: string | null;
};

type CartResult = {
  ok: boolean;
  inStock: boolean;
  errorCode: string | null;
  errorMessage: string | null;
  ms: number;
  dc: string;
  statusCode: number | null;
  error?: string;
  reason?: string;
};

type ModeStats = {
  compared: number;
  match: number;
  mismatch: number;
  matchPercent: number;
  dbInStock: number;
  dbOos: number;
  /** When DB in_stock=true, prediction also true */
  inStockCorrect: number;
  inStockPercent: number;
  /** When DB in_stock=false, prediction also false */
  oosCorrect: number;
  oosPercent: number;
  predInStock: number;
  predOos: number;
};

function argValue(flag: string): string | null {
  const argv = process.argv.slice(2);
  const idx = argv.indexOf(flag);
  if (idx >= 0 && argv[idx + 1]) return argv[idx + 1];
  const pref = `${flag}=`;
  const hit = argv.find((a) => a.startsWith(pref));
  return hit ? hit.slice(pref.length) : null;
}

function hasFlag(flag: string) {
  return process.argv.includes(flag);
}

function pageUriFromProductUrl(url: string): string | null {
  try {
    const parsed = new URL(url);
    const uri = `${parsed.pathname}${parsed.search}`;
    return uri.length > 1 ? uri : null;
  } catch {
    return null;
  }
}

function emptyStats(): Omit<ModeStats, 'matchPercent' | 'inStockPercent' | 'oosPercent'> {
  return {
    compared: 0,
    match: 0,
    mismatch: 0,
    dbInStock: 0,
    dbOos: 0,
    inStockCorrect: 0,
    oosCorrect: 0,
    predInStock: 0,
    predOos: 0,
  };
}

function finalizeStats(
  raw: Omit<ModeStats, 'matchPercent' | 'inStockPercent' | 'oosPercent'>,
): ModeStats {
  const pct = (n: number, d: number) => (d > 0 ? Math.round((n / d) * 10000) / 100 : 0);
  return {
    ...raw,
    matchPercent: pct(raw.match, raw.compared),
    inStockPercent: pct(raw.inStockCorrect, raw.dbInStock),
    oosPercent: pct(raw.oosCorrect, raw.dbOos),
  };
}

function score(
  raw: Omit<ModeStats, 'matchPercent' | 'inStockPercent' | 'oosPercent'>,
  dbStock: boolean,
  pred: boolean,
) {
  raw.compared += 1;
  if (pred) raw.predInStock += 1;
  else raw.predOos += 1;
  if (dbStock) {
    raw.dbInStock += 1;
    if (pred) raw.inStockCorrect += 1;
  } else {
    raw.dbOos += 1;
    if (!pred) raw.oosCorrect += 1;
  }
  if (dbStock === pred) raw.match += 1;
  else raw.mismatch += 1;
}

async function romeCart(input: {
  productId: string;
  listingId: string;
  cookie: string;
}): Promise<CartResult> {
  const started = Date.now();
  const listingId = input.listingId.trim().toUpperCase();
  const productId = input.productId.trim().toUpperCase();
  let dc = '2';
  const referer = `https://www.flipkart.com/x/p/x?pid=${productId}&lid=${listingId}`;

  async function postCart(dcId: string, hops: number): Promise<{
    httpStatus: number;
    body: Record<string, unknown>;
  }> {
    const response = await fetch(`https://${dcId}.rome.api.flipkart.com/api/5/cart`, {
      method: 'POST',
      headers: {
        Accept: '*/*',
        'Content-Type': 'application/json',
        'User-Agent': USER_AGENT,
        'X-User-Agent': `${USER_AGENT} FKUA/website/42/website/Desktop`,
        Origin: 'https://www.flipkart.com',
        Referer: referer,
        Cookie: input.cookie,
      },
      body: JSON.stringify({
        cartContext: {
          [listingId]: {
            productId,
            quantity: 1,
            cashifyDiscountApplied: false,
            vulcanDiscountApplied: false,
          },
        },
      }),
      signal: AbortSignal.timeout(12_000),
    });
    const body = (await response.json().catch(() => ({}))) as Record<string, unknown>;
    const statusCode = Number(body.STATUS_CODE ?? response.status);
    const errorCode = Number(body.ERROR_CODE ?? 0);
    if ((statusCode === 406 || errorCode === 2000) && hops < 3) {
      const meta = body.META_INFO as { dcInfo?: { id?: string | number } } | undefined;
      const next = meta?.dcInfo?.id != null ? String(meta.dcInfo.id) : '';
      if (next) {
        dc = next;
        return postCart(next, hops + 1);
      }
    }
    return { httpStatus: response.status, body };
  }

  try {
    const { httpStatus, body } = await postCart(dc, 0);
    const bodyStatus = body.STATUS_CODE != null ? Number(body.STATUS_CODE) : NaN;
    const statusCode = Number.isFinite(bodyStatus) ? bodyStatus : httpStatus;

    if (statusCode === 429 || httpStatus === 429) {
      return {
        ok: false,
        inStock: false,
        errorCode: null,
        errorMessage: null,
        ms: Date.now() - started,
        dc,
        statusCode: 429,
        error: 'rate_limited',
        reason: 'rate_limited',
      };
    }
    if (statusCode === 401 || statusCode === 403 || httpStatus === 401 || httpStatus === 403) {
      return {
        ok: false,
        inStock: false,
        errorCode: null,
        errorMessage: null,
        ms: Date.now() - started,
        dc,
        statusCode: Number.isFinite(statusCode) ? statusCode : httpStatus,
        error: 'auth_error',
        reason: 'auth_error',
      };
    }
    if (statusCode >= 500 || httpStatus >= 500) {
      return {
        ok: false,
        inStock: false,
        errorCode: null,
        errorMessage: null,
        ms: Date.now() - started,
        dc,
        statusCode: Number.isFinite(statusCode) ? statusCode : httpStatus,
        error: `cart status ${Number.isFinite(statusCode) ? statusCode : httpStatus}`,
        reason: 'server_error',
      };
    }

    const response = (body.RESPONSE && typeof body.RESPONSE === 'object')
      ? (body.RESPONSE as Record<string, unknown>)
      : {};
    const cartResponse = (response.cartResponse && typeof response.cartResponse === 'object')
      ? (response.cartResponse as Record<string, Record<string, unknown>>)
      : {};
    const entry = cartResponse[listingId] || {};
    if (!entry || Object.keys(entry).length === 0) {
      return {
        ok: false,
        inStock: false,
        errorCode: null,
        errorMessage: null,
        ms: Date.now() - started,
        dc,
        statusCode: Number.isFinite(statusCode) ? statusCode : null,
        error: 'missing cart entry',
        reason: 'missing_entry',
      };
    }

    const present = entry.presentInCart === true;
    const errorCode = entry.errorCode != null ? String(entry.errorCode) : null;
    const errorMessage = entry.errorMessage != null ? String(entry.errorMessage) : null;

    if (errorCode === 'ERR_CO_007') {
      return {
        ok: true,
        inStock: false,
        errorCode,
        errorMessage,
        ms: Date.now() - started,
        dc,
        statusCode: Number.isFinite(statusCode) ? statusCode : null,
      };
    }
    if (!present) {
      return {
        ok: false,
        inStock: false,
        errorCode,
        errorMessage,
        ms: Date.now() - started,
        dc,
        statusCode: Number.isFinite(statusCode) ? statusCode : null,
        error: 'presentInCart=false',
        reason: 'missing_entry',
      };
    }
    const softOk = errorCode == null || errorCode === '1000' || errorCode === 'ERR_CO_008';
    if (!softOk) {
      return {
        ok: false,
        inStock: false,
        errorCode,
        errorMessage,
        ms: Date.now() - started,
        dc,
        statusCode: Number.isFinite(statusCode) ? statusCode : null,
        error: `unexpected cart code=${errorCode}`,
        reason: 'missing_entry',
      };
    }

    return {
      ok: true,
      inStock: true,
      errorCode,
      errorMessage,
      ms: Date.now() - started,
      dc,
      statusCode: Number.isFinite(statusCode) ? statusCode : null,
    };
  } catch (error) {
    return {
      ok: false,
      inStock: false,
      errorCode: null,
      errorMessage: null,
      ms: Date.now() - started,
      dc,
      statusCode: null,
      error: error instanceof Error ? error.message : String(error),
      reason: 'fetch_failed',
    };
  }
}

async function probePageFetch(url: string, cookie: string): Promise<{ raw: string; ms: number }> {
  const started = Date.now();
  const pageUri = pageUriFromProductUrl(url);
  if (!pageUri) throw new Error('bad pageUri');
  const response = await fetch(PAGE_FETCH_URL, {
    method: 'POST',
    headers: {
      Accept: '*/*',
      'Content-Type': 'application/json',
      'User-Agent': USER_AGENT,
      'X-User-Agent': `${USER_AGENT} FKUA/website/42/website/Desktop`,
      Origin: 'https://www.flipkart.com',
      Referer: url,
      Cookie: cookie,
    },
    body: JSON.stringify({
      pageUri,
      pageContext: { trackingContext: { context: {} }, networkSpeed: 10000 },
    }),
    signal: AbortSignal.timeout(25_000),
  });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  const payload = await response.json() as unknown;
  if (!payload || typeof payload !== 'object') throw new Error('empty page/fetch');
  const raw = JSON.stringify(payload);
  if (!raw.includes('productActionButtonType')) {
    throw new Error('page/fetch missing buy-box signals');
  }
  return { raw, ms: Date.now() - started };
}

async function resolveSeller(pageBlob: string, pageUrl: string, cookie: string, dbSeller: string | null) {
  let seller = readProductPageSeller(pageBlob) || dbSeller || null;
  if (seller) return seller;
  try {
    const response = await fetch(pageUrl, {
      headers: { Accept: 'text/html', 'User-Agent': USER_AGENT, Cookie: cookie },
      redirect: 'follow',
      signal: AbortSignal.timeout(12_000),
    });
    if (response.ok) {
      seller = readProductPageSeller(await response.text()) || dbSeller || null;
    }
  } catch {
    /* ignore */
  }
  return seller;
}

async function cartRemove(input: {
  productId: string;
  listingId: string;
  cookie: string;
  dc: string;
}) {
  const listingId = input.listingId.trim().toUpperCase();
  const productId = input.productId.trim().toUpperCase();
  await fetch(`https://${input.dc}.rome.api.flipkart.com/api/1/action/view`, {
    method: 'POST',
    headers: {
      Accept: '*/*',
      'Content-Type': 'application/json',
      'User-Agent': USER_AGENT,
      'X-User-Agent': `${USER_AGENT} FKUA/website/42/website/Desktop`,
      Origin: 'https://www.flipkart.com',
      Referer: 'https://www.flipkart.com/viewcart',
      Cookie: input.cookie,
    },
    body: JSON.stringify({
      actionRequestContext: {
        pageUri: '/viewcart?exploreMode=true&marketplace=FLIPKART',
        type: 'CART_REMOVE',
        pageNumber: 1,
        items: [{ listingId, productId }],
      },
    }),
    signal: AbortSignal.timeout(8_000),
  });
}

function sleep(ms: number) {
  return new Promise((r) => setTimeout(r, ms));
}

async function main() {
  const limitRaw = Number(argValue('--limit') || '');
  const limit = Number.isFinite(limitRaw) && limitRaw > 0 ? Math.trunc(limitRaw) : null;
  const worker = (argValue('--worker') || '').trim().toLowerCase() || null;
  const delayMs = Math.max(0, Number(argValue('--delay-ms') || '150') || 150);
  const doCleanup = !hasFlag('--no-cleanup');
  const cookie = await flipkartCookieHeader();
  if (!cookie) throw new Error('FLIPKART_COOKIE missing');

  const params: unknown[] = [];
  let filter = `WHERE active = true
      AND scan_notify = true
      AND listing_id IS NOT NULL
      AND btrim(listing_id) <> ''
      AND listing_id ~* '^LST'`;
  if (worker) {
    params.push(worker);
    filter += ` AND probe_worker = $${params.length}`;
  }
  filter += ` ORDER BY probe_worker NULLS LAST, product_id`;
  if (limit != null) {
    params.push(limit);
    filter += ` LIMIT $${params.length}`;
  }

  const result = await query<WatchRow>(
    `SELECT product_id AS "productId",
            listing_id AS "listingId",
            title,
            probe_worker AS "probeWorker",
            in_stock AS "inStock",
            has_banner AS "hasBanner",
            seller
     FROM flipkart_manual_supercoin_watches
     ${filter}`,
    params,
  );

  const watches = result.rows;
  console.log(JSON.stringify({
    event: 'cart_vs_probe_start',
    mode: 'ff_off_vs_ff_on',
    count: watches.length,
    worker,
    limit,
    delayMs,
    cleanup: doCleanup,
  }));

  const ffOffRaw = emptyStats();
  const ffOnRaw = emptyStats();
  let cartOk = 0;
  let cartIn = 0;
  let cartOos = 0;
  let cartErrors = 0;
  let pageErrors = 0;
  let removed = 0;
  const mismatches: Array<Record<string, unknown>> = [];
  const rowsOut: Array<Record<string, unknown>> = [];

  for (const watch of watches) {
    const dbStock = watch.inStock === true;
    const productUrl = flipkartCanonicalProductUrl(watch.productId, watch.listingId);

    let cart: CartResult;
    try {
      cart = await romeCart({
        productId: watch.productId,
        listingId: watch.listingId,
        cookie,
      });
    } catch (error) {
      cart = {
        ok: false,
        inStock: false,
        errorCode: null,
        errorMessage: null,
        ms: 0,
        dc: '?',
        statusCode: null,
        error: error instanceof Error ? error.message : String(error),
        reason: 'fetch_failed',
      };
    }

    if (!cart.ok) {
      cartErrors += 1;
      if (cart.statusCode === 429 || cart.reason === 'rate_limited') {
        console.log(JSON.stringify({ event: 'rate_limited', pid: watch.productId, backingOffMs: 2000 }));
        await sleep(2000);
      }
    } else {
      cartOk += 1;
      if (cart.inStock) cartIn += 1;
      else cartOos += 1;
    }

    let liveBanner: boolean | null = null;
    let liveNotify: boolean | null = null;
    let liveSeller: string | null = null;
    let pageMs = 0;
    let pageError: string | null = null;
    let ffOff: boolean | null = null;
    let ffOn: boolean | null = null;
    let ffOnSource: 'cart_oos' | 'cart_page' | 'cart_skip' | 'page_error' = 'page_error';

    // FF ON: cart error → skip this SKU (prod leaves DB unchanged; next pass retries).
    if (!cart.ok) {
      ffOnSource = 'cart_skip';
    }

    try {
      const probed = await probePageFetch(productUrl, cookie);
      pageMs = probed.ms;
      const signals = readAvailabilitySignals(probed.raw);
      liveBanner = signals.banner;
      liveNotify = signals.notify;
      liveSeller = await resolveSeller(probed.raw, productUrl, cookie, watch.seller);
      ffOff = isAvailableSomewhere(signals);

      if (cart.ok && !cart.inStock) {
        ffOn = false;
        ffOnSource = 'cart_oos';
      } else if (cart.ok && cart.inStock) {
        ffOn = Boolean(liveBanner && liveSeller);
        ffOnSource = 'cart_page';
      }
    } catch (error) {
      pageErrors += 1;
      pageError = error instanceof Error ? error.message : String(error);
      if (cart.ok && !cart.inStock) {
        ffOn = false;
        ffOnSource = 'cart_oos';
      }
    }

    if (ffOff != null) score(ffOffRaw, dbStock, ffOff);
    if (ffOn != null) score(ffOnRaw, dbStock, ffOn);

    const ffOffMatch = ffOff == null ? null : ffOff === dbStock;
    const ffOnMatch = ffOn == null ? null : ffOn === dbStock;
    if (ffOffMatch === false || ffOnMatch === false) {
      mismatches.push({
        productId: watch.productId,
        title: (watch.title || '').slice(0, 50),
        probeWorker: watch.probeWorker,
        dbInStock: dbStock,
        ffOff,
        ffOn,
        ffOnSource,
        cartOk: cart.ok,
        cartInStock: cart.ok ? cart.inStock : null,
        liveBanner,
        liveNotify,
        liveSeller,
        pageError,
      });
    }

    if (cart.ok && cart.inStock && doCleanup) {
      try {
        await cartRemove({
          productId: watch.productId,
          listingId: watch.listingId,
          cookie,
          dc: cart.dc,
        });
        removed += 1;
      } catch {
        /* ignore */
      }
    }

    rowsOut.push({
      productId: watch.productId,
      listingId: watch.listingId,
      probeWorker: watch.probeWorker,
      dbInStock: dbStock,
      cartOk: cart.ok,
      cartInStock: cart.ok ? cart.inStock : null,
      cartReason: cart.reason ?? null,
      liveBanner,
      liveNotify,
      liveSeller,
      ffOff,
      ffOn,
      ffOnSource,
      ffOffMatch,
      ffOnMatch,
      cartMs: cart.ms,
      pageMs,
      pageError,
      dc: cart.dc,
    });

    console.log(
      `${watch.productId} db=${dbStock} ffOff=${ffOff ?? '-'}(${ffOffMatch == null ? '-' : ffOffMatch ? 'OK' : 'DIFF'}) ffOn=${ffOn ?? '-'}(${ffOnMatch == null ? '-' : ffOnMatch ? 'OK' : 'DIFF'}) src=${ffOnSource} cart=${cart.ok ? cart.inStock : cart.reason} banner=${liveBanner ?? '-'} seller=${liveSeller ? 'y' : 'n'}`,
    );
    await sleep(delayMs);
  }

  const ffOff = finalizeStats(ffOffRaw);
  const ffOn = finalizeStats(ffOnRaw);
  const summary = {
    event: 'cart_vs_probe_done',
    mode: 'ff_off_vs_ff_on',
    scanned: watches.length,
    cartOk,
    cartIn,
    cartOos,
    cartErrors,
    pageErrors,
    removedCleanup: removed,
    ffOff,
    ffOn,
    mismatches: mismatches.slice(0, 40),
    mismatchCount: mismatches.length,
  };
  console.log(JSON.stringify(summary, null, 2));

  const outDir = path.join(process.cwd(), '.tmp/cart-vs-probe');
  await mkdir(outDir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const outFile = path.join(outDir, `run-${stamp}.json`);
  await writeFile(outFile, `${JSON.stringify({ summary, rows: rowsOut }, null, 2)}\n`);
  console.log(JSON.stringify({ event: 'wrote', path: outFile }));
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
