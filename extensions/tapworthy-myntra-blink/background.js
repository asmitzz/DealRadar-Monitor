import {
  BLINK_CODES,
  chooseDeliverableCoin,
  deliveryDecision,
  extractMyxPayload,
  packUsesUnknownSku,
  piecesForCap,
  rankCheapestDeals,
  summarizeCatalogue,
} from './lib/gold.js';

function slimDeal(product) {
  if (!product) return null;
  const weightGrams = Number(product.weightGrams);
  const price = Number(product.price);
  return {
    productId: Number(product.productId),
    name: product.name || '',
    brand: product.brand || '',
    weightGrams,
    price,
    code: product.code || '',
    url: product.url || '',
    skuId: product.skuId ?? null,
    rate: weightGrams > 0 ? price / weightGrams : null,
  };
}

function packFromProduct(product, quantity = 1) {
  const qty = Math.max(1, Number(quantity) || 1);
  const line = { ...product, quantity: qty };
  return {
    lines: [line],
    total: Number(product.price) * qty,
    grams: Number(product.weightGrams) * qty,
    capGrams: Number(product.weightGrams) * qty,
    exact: true,
    mixed: false,
  };
}

const DEFAULT_API = 'https://api.tapworthy.in';
const POLL_MS = 3000;
let scanTail = Promise.resolve();
let lastStarted = 0;
let scanInFlight = false;
let pendingScanHint = null;
const trustedClickLocks = new Map();

async function settings() {
  return chrome.storage.local.get({
    gramCap: 5,
    armed: false,
    apiBaseUrl: DEFAULT_API,
    extensionToken: '',
    lastStatus: null,
    lastCheckoutKey: '',
    deliveryPincode: '',
    blockedSkuIds: [],
    pendingCheckout: null,
    watchTabId: null,
  });
}

async function checkServiceability(pincode, products, capGrams) {
  const quantities = new Map();
  for (const product of products) {
    const quantity = piecesForCap(product, capGrams);
    if (!product.skuId || quantity < 1) continue;
    const skuId = String(product.skuId);
    quantities.set(skuId, Math.max(quantities.get(skuId) || 0, quantity));
  }
  const skus = [...quantities.keys()];
  const entries = [];
  for (let index = 0; index < skus.length; index += 15) {
    const slice = skus.slice(index, index + 15);
    const response = await fetch('https://www.myntra.com/gateway/v2/serviceability/check', {
      method: 'POST',
      credentials: 'include',
      cache: 'no-store',
      headers: { accept: 'application/json', 'content-type': 'application/json' },
      body: JSON.stringify({
        pincode,
        clientReferenceId: 'tapworthy',
        paymentMode: 'ALL',
        serviceType: 'FORWARD',
        shippingMethod: 'NORMAL',
        items: slice.map((skuId, itemIndex) => ({
          itemReferenceId: String(itemIndex),
          skuId,
          quantity: quantities.get(skuId),
          procurementTimeInDays: 0,
        })),
      }),
    });
    if (!response.ok) throw new Error(`Delivery check returned HTTP ${response.status}`);
    const body = await response.json();
    entries.push(...(body.itemServiceabilityEntries || []));
  }
  return entries;
}

// SSR listing pages (gateway pagination can 500). Weight queries cover coins
// missing from the default first page — plain ?p=2 does not advance SSR.
const HTML_CATALOGUE_URLS = [
  'https://www.myntra.com/gold-coin',
  'https://www.myntra.com/gold-coin?rawQuery=0.5%20g%20gold',
  'https://www.myntra.com/gold-coin?rawQuery=1g%20gold%20coin',
  'https://www.myntra.com/gold-coin?rawQuery=2g%20gold%20coin',
  'https://www.myntra.com/gold-coin?rawQuery=4g%20gold',
  'https://www.myntra.com/gold-coin?rawQuery=5%20gram%2024k',
];

async function loadCatalogueFromHtml() {
  const settled = await Promise.allSettled(
    HTML_CATALOGUE_URLS.map(async (url) => {
      const response = await fetch(url, {
        credentials: 'include',
        cache: 'no-store',
        headers: { accept: 'text/html' },
      });
      if (!response.ok) {
        throw new Error(`Myntra gold page returned HTTP ${response.status}`);
      }
      return extractMyxPayload(await response.text());
    }),
  );
  const payloads = settled
    .filter((result) => result.status === 'fulfilled')
    .map((result) => result.value);
  if (!payloads.length) {
    const firstReject = settled.find((result) => result.status === 'rejected');
    const reason = firstReject && firstReject.status === 'rejected' ? firstReject.reason : null;
    throw reason instanceof Error ? reason : new Error('Myntra gold HTML catalogue unavailable');
  }
  return payloads;
}

async function loadCatalogue({ requireBlink = true } = {}) {
  const payloads = [];
  let gatewayError = null;
  for (let offset = 0; offset < 400; offset += 50) {
    try {
      const response = await fetch(
        `https://www.myntra.com/gateway/v2/search/gold-coin?rows=50&o=${offset}`,
        {
          credentials: 'include',
          cache: 'no-store',
          headers: {
            accept: 'application/json',
            'x-myntra-public-endpoint': 'true',
          },
        },
      );
      if (!response.ok) {
        gatewayError = new Error(`Myntra catalogue returned HTTP ${response.status}`);
        break;
      }
      const payload = await response.json();
      payloads.push(payload);
      const list = payload?.products || payload?.searchData?.results?.products || [];
      if (!Array.isArray(list) || list.length < 50) break;
    } catch (caught) {
      gatewayError = caught instanceof Error ? caught : new Error(String(caught));
      break;
    }
  }
  // Full gateway walk succeeded — trust it. On empty or mid-pagination failure,
  // merge SSR slices so later weights / cheap 1g–2g fills are not dropped.
  if (payloads.length && !gatewayError) {
    return summarizeCatalogue(payloads, { requireBlink });
  }
  try {
    const htmlPayloads = await loadCatalogueFromHtml();
    return summarizeCatalogue([...payloads, ...htmlPayloads], { requireBlink });
  } catch (fallbackError) {
    if (payloads.length) {
      return summarizeCatalogue(payloads, { requireBlink });
    }
    throw gatewayError || fallbackError;
  }
}

function couponFromPack(pack, { blinkActive = false, preferredCode = null } = {}) {
  if (blinkActive) {
    const preferred = String(preferredCode || '').toUpperCase();
    if (BLINK_CODES.includes(preferred)) return preferred;
    const fromLine = pack?.lines?.find((line) => BLINK_CODES.includes(String(line.code || '').toUpperCase()));
    return fromLine ? String(fromLine.code).toUpperCase() : null;
  }
  const fromLine = pack?.lines?.find((line) => {
    const code = String(line.code || '').trim().toUpperCase();
    return Boolean(code) && code !== 'TEST';
  });
  return fromLine ? String(fromLine.code).toUpperCase() : null;
}

async function hasAuthCookie() {
  try {
    const cookies = await chrome.cookies.getAll({ url: 'https://www.myntra.com/' });
    return cookies.some((cookie) => /^(uidx|at|rt)$/i.test(cookie.name) && cookie.value);
  } catch {
    return false;
  }
}

async function myntraSession(hint) {
  // Fail closed: never treat "no login prompt seen" as logged in.
  if (await hasAuthCookie()) return true;
  if (hint?.loggedIn === true && hint?.loginPrompt !== true) return true;
  const tabs = await chrome.tabs.query({ url: 'https://www.myntra.com/*' });
  for (const tab of tabs) {
    if (!tab.id) continue;
    try {
      const reply = await chrome.tabs.sendMessage(tab.id, { type: 'LOGIN_CHECK' });
      if (reply?.loggedIn) return true;
    } catch {
      // Tab may still be on an older content-script copy.
    }
  }
  return false;
}

async function assignWatchTab(preferredTabId = null) {
  const tabs = await chrome.tabs.query({ url: 'https://www.myntra.com/*' });
  const preferred = preferredTabId && tabs.find((tab) => tab.id === preferredTabId);
  const pick = preferred || tabs.find((tab) => tab.active && tab.id) || tabs.find((tab) => tab.id) || null;
  const watchTabId = pick?.id ?? null;
  await chrome.storage.local.set({ watchTabId });
  return watchTabId;
}

function packHasBlinkCodes(pack) {
  return Boolean(pack?.lines?.length)
    && pack.lines.every((line) => BLINK_CODES.includes(String(line.code || '').toUpperCase()));
}

function describePack(pack) {
  if (!pack) return 'No pack fits this gram cap.';
  const lines = pack.lines
    .map((line) => `${line.weightGrams}g x ${line.quantity} (${line.brand || line.name})`)
    .join(', ');
  const total = new Intl.NumberFormat('en-IN', {
    style: 'currency',
    currency: 'INR',
    maximumFractionDigits: 0,
  }).format(pack.total);
  return `${lines} · ${total}`;
}

function apiHeaders(stored, json = false) {
  return {
    accept: 'application/json',
    ...(json ? { 'content-type': 'application/json' } : {}),
    ...(stored.extensionToken
      ? { 'x-dealradar-extension-token': stored.extensionToken }
      : {}),
  };
}

function preferLiveCoupon(codes = []) {
  const live = [...new Set(
    (codes || [])
      .map((code) => String(code || '').trim().toUpperCase())
      .filter((code) => BLINK_CODES.includes(code)),
  )];
  for (const code of BLINK_CODES) {
    if (live.includes(code)) return code;
  }
  return live[0] || null;
}

/** Live signal comes from Neon app_settings.blinkdeal_status via the DealRadar API. */
async function fetchBlinkDealStatus() {
  const stored = await settings();
  const base = String(stored.apiBaseUrl || DEFAULT_API).replace(/\/$/, '');
  const paths = ['/blinkdeal-status', '/api/extension/blinkdeal-status'];
  let lastError = 'status unreachable';
  for (const path of paths) {
    try {
      const response = await fetch(`${base}${path}`, {
        cache: 'no-store',
        headers: apiHeaders(stored),
      });
      if (response.status === 404) {
        lastError = `HTTP 404 at ${path}`;
        continue;
      }
      if (!response.ok) {
        lastError = `HTTP ${response.status}`;
        break;
      }
      const body = await response.json();
      const status = body?.status === 'active' ? 'active' : 'inactive';
      const couponCodes = Array.isArray(body?.coupon_codes)
        ? body.coupon_codes
          .map((code) => String(code || '').trim().toUpperCase())
          .filter((code) => BLINK_CODES.includes(code))
        : [];
      return {
        status,
        couponCodes: status === 'active' ? couponCodes : [],
        preferredCode: status === 'active' ? preferLiveCoupon(couponCodes) : null,
        ok: true,
      };
    } catch (error) {
      lastError = error instanceof Error ? error.message : 'status fetch failed';
    }
  }
  return {
    status: 'inactive',
    couponCodes: [],
    preferredCode: null,
    ok: false,
    error: lastError,
  };
}

async function fetchExtraPeBuyUrl(productId) {
  const stored = await settings();
  const base = String(stored.apiBaseUrl || DEFAULT_API).replace(/\/$/, '');
  const paths = ['/api/extension/myntra-blink', '/myntra-blink'];
  let lastError = 'Deal link unavailable';
  for (const path of paths) {
    try {
      const response = await fetch(`${base}${path}`, {
        method: 'POST',
        headers: apiHeaders(stored, true),
        body: JSON.stringify({ productId }),
      });
      if (response.status === 404) {
        lastError = 'Deal link API not deployed yet';
        continue;
      }
      if (!response.ok) {
        lastError = `Deal link failed (HTTP ${response.status})`;
        break;
      }
      const body = await response.json();
      const buyUrl = String(body?.buyUrl || '').trim();
      if (!/^https?:\/\//i.test(buyUrl)) {
        lastError = 'Deal link missing from API';
        continue;
      }
      if (body?.affiliateProvider !== 'extrape') {
        lastError = body?.affiliateError || 'Affiliate link not ready';
        continue;
      }
      return buyUrl;
    } catch (error) {
      lastError = error instanceof Error ? error.message : 'Deal link request failed';
    }
  }
  throw new Error(lastError);
}

async function startCheckout(pack, {
  skipCoupon = false,
  force = false,
  affiliateUrl = null,
  couponCode = null,
} = {}) {
  if (!pack.lines.length) return;
  const key = pack.lines.map((line) => `${line.productId}x${line.quantity}:${line.code}`).join('|');
  const stored = await settings();
  // force (Buy now) must replace a stuck/failed pending job.
  if (!force && stored.pendingCheckout && Date.now() - stored.pendingCheckout.createdAt < 2 * 60 * 1000) return;
  if (!force && stored.lastCheckoutKey === key) return;
  const lines = pack.lines.map((line) => ({ ...line, added: false }));
  const now = Date.now();
  const hop = String(affiliateUrl || '').trim();
  const useAffiliate = Boolean(hop);
  const resolvedCoupon = skipCoupon
    ? ''
    : String(couponCode || couponFromPack({ lines }) || '').trim().toUpperCase();
  // Prefer the active Myntra tab so the checkout banner stays visible.
  const tabs = await chrome.tabs.query({ url: 'https://www.myntra.com/*' });
  const active = tabs.find((tab) => tab.active && tab.id) || tabs.find((tab) => tab.id);
  const checkoutTabId = active?.id ?? null;
  await chrome.storage.local.set({
    lastCheckoutKey: key,
    pendingCheckout: {
      lines,
      couponCode: resolvedCoupon,
      skipCoupon: skipCoupon || !resolvedCoupon,
      phase: useAffiliate ? 'affiliate' : 'clear',
      affiliateUrl: useAffiliate ? hop : null,
      expectAt: now,
      createdAt: now,
      checkoutTabId,
    },
  });
  const startUrl = useAffiliate
    ? hop
    : `https://www.myntra.com/checkout/cart?blinkclear=${now}`;
  if (checkoutTabId) {
    const alreadyCart = !useAffiliate && /\/checkout\/cart/i.test(String(active.url || ''));
    await chrome.tabs.update(checkoutTabId, { url: startUrl, active: true });
    if (alreadyCart) {
      try {
        await chrome.tabs.sendMessage(checkoutTabId, { type: 'RUN_CHECKOUT' });
      } catch {
        // Content script will pick up storage on the next tick / navigation.
      }
    }
    return;
  }
  const created = await chrome.tabs.create({
    url: startUrl,
    active: true,
  });
  if (created?.id) {
    const live = await settings();
    if (live.pendingCheckout) {
      live.pendingCheckout.checkoutTabId = created.id;
      await chrome.storage.local.set({ pendingCheckout: live.pendingCheckout });
    }
  }
}

/**
 * Buy now (canonical):
 * Live → active Blinkdeal coupon → ExtraPe → PhonePe
 * Off  → listing pe jo coupon hai woh → ExtraPe → PhonePe
 * Koi coupon nahi → skip → ExtraPe → PhonePe
 */
async function buyNowLive({ gramCap = null, deliveryPincode = null, productId = null } = {}) {
  if (/^\d{6}$/.test(String(deliveryPincode || ''))) {
    const pin = String(deliveryPincode);
    const stored = await settings();
    await chrome.storage.local.set({
      deliveryPincode: pin,
      ...(pin !== stored.deliveryPincode ? { blockedSkuIds: [] } : {}),
    });
  }
  if (Number.isFinite(Number(gramCap)) && Number(gramCap) >= 0.5) {
    await chrome.storage.local.set({ gramCap: Number(gramCap) });
  }
  const pin = /^\d{6}$/.test(String(deliveryPincode || ''))
    ? String(deliveryPincode)
    : await readPincodeFromTabs();
  const wantedId = Number(productId);
  const status = await runScan({
    deliveryPincode: pin || undefined,
    forBuy: true,
  });
  if (!status.loggedIn) {
    throw new Error('Log in to Myntra first');
  }

  let pack = status.pack;
  if (Number.isFinite(wantedId) && wantedId > 0) {
    const deal = status.topDeals?.find((row) => Number(row.productId) === wantedId)
      || status.ranked?.find((row) => Number(row.productId) === wantedId);
    const product = deal
      ? {
        ...deal,
        quantity: 1,
      }
      : null;
    // Prefer a live catalogue match so skuId / coupon stay current.
    const fromScan = (status.pool || []).find((row) => Number(row.productId) === wantedId);
    const picked = fromScan || product;
    if (!picked?.productId) {
      throw new Error('That deal is no longer in the Top 5. Refresh and try again.');
    }
    pack = packFromProduct(picked, 1);
    if (status.blinkActive && status.preferredCode) {
      pack = {
        ...pack,
        lines: pack.lines.map((line) => ({ ...line, code: status.preferredCode })),
      };
    }
  }

  if (!pack?.lines?.length) {
    throw new Error(status.detail || 'No deliverable pack for your gram cap');
  }
  const couponCode = couponFromPack(pack, {
    blinkActive: status.blinkActive,
    preferredCode: status.preferredCode,
  });
  const primary = pack.lines[0];
  const affiliateUrl = await fetchExtraPeBuyUrl(primary.productId);
  await startCheckout(pack, {
    skipCoupon: !couponCode,
    couponCode,
    force: true,
    affiliateUrl,
  });
  status.pack = pack;
  status.detail = Number.isFinite(wantedId) && wantedId > 0
    ? 'Opening your pick, then checkout.'
    : 'Opening the best deal, then checkout.';
  await chrome.storage.local.set({ lastStatus: status });
  return status;
}

async function runScan(input = {}) {
  const opts = input && typeof input === 'object' ? input : {};
  const {
    testRun = false,
    forBuy = false,
    loggedIn: hintedLogin = null,
    loginPrompt = false,
    deliveryPincode: hintedPin = null,
  } = opts;
  await chrome.storage.local.set({
    catalogueRefreshing: true,
    catalogueRefreshStartedAt: Date.now(),
  });
  try {
    return await runScanBody({
      testRun,
      forBuy,
      loggedIn: hintedLogin,
      loginPrompt,
      deliveryPincode: hintedPin,
    });
  } catch (error) {
    const prev = (await chrome.storage.local.get({ lastStatus: null })).lastStatus || {};
    const detail = error instanceof Error ? error.message : 'Scan failed';
    await chrome.storage.local.set({
      lastStatus: {
        ...prev,
        at: Date.now(),
        detail,
        scanError: true,
      },
    });
    throw error;
  } finally {
    await chrome.storage.local.set({
      catalogueRefreshing: false,
      catalogueRefreshStartedAt: 0,
    });
  }
}

async function runScanBody({
  testRun = false,
  forBuy = false,
  loggedIn: hintedLogin = null,
  loginPrompt = false,
  deliveryPincode: hintedPin = null,
} = {}) {
  const stored = await settings();
  if (/^\d{6}$/.test(String(hintedPin || ''))) {
    const pin = String(hintedPin);
    if (pin !== stored.deliveryPincode) {
      await chrome.storage.local.set({ deliveryPincode: pin, blockedSkuIds: [] });
      stored.deliveryPincode = pin;
      stored.blockedSkuIds = [];
    }
  }
  const loggedIn = await myntraSession({ loggedIn: hintedLogin, loginPrompt });
  if (!loggedIn) {
    const lastStatus = {
      at: Date.now(),
      loggedIn: false,
      blinkActive: false,
      detail: 'Log in to Myntra in this browser, then check again.',
    };
    await chrome.storage.local.set({ lastStatus });
    return lastStatus;
  }

  const deal = testRun
    ? { status: 'active', couponCodes: [...BLINK_CODES], preferredCode: BLINK_CODES[0], ok: true }
    : await fetchBlinkDealStatus();
  const blinkActive = deal.status === 'active';
  // Live → Blinkdeal-tagged coins only. Off / Buy when off → any 24K coin (keep listing coupon).
  const catalogue = await loadCatalogue({ requireBlink: blinkActive && !testRun });
  let pool = catalogue.blink;
  if (blinkActive && !testRun && deal.couponCodes.length) {
    const matched = pool.filter((product) => deal.couponCodes.includes(String(product.code || '').toUpperCase()));
    pool = matched.length ? matched : pool;
  }
  if (blinkActive && !testRun && deal.preferredCode && pool.length) {
    pool = pool.map((product) => ({ ...product, code: deal.preferredCode }));
  }

  const pincode = String(stored.deliveryPincode || '');
  let pack = null;
  let topPool = pool;
  let detail = !deal.ok && !testRun && !forBuy
    ? `Could not check Blinkdeal status (${deal.error || 'failed'}).`
    : `No combination up to ${stored.gramCap} g is in stock.`;
  if (pool.length && !/^\d{6}$/.test(pincode)) {
    detail = 'Set a delivery address on Myntra first. The pincode decides which coin can be added.';
  } else if (pool.length) {
    try {
      const entries = await checkServiceability(pincode, pool, stored.gramCap);
      const requestedSkuIds = pool.map((product) => product.skuId).filter(Boolean);
      const decision = deliveryDecision(entries, stored.blockedSkuIds, requestedSkuIds);
      const choice = chooseDeliverableCoin(pool, stored.gramCap, decision.allowed, {
        requireBlink: blinkActive && !testRun,
      });
      pack = choice.pack;
      topPool = pool.filter((product) => product.skuId && decision.allowed.has(String(product.skuId)));
      if (!topPool.length) topPool = pool;
      if (pack && blinkActive && deal.preferredCode && !testRun) {
        pack = {
          ...pack,
          lines: pack.lines.map((line) => ({ ...line, code: deal.preferredCode })),
        };
      }
      const coupon = couponFromPack(pack, {
        blinkActive: blinkActive && !testRun,
        preferredCode: deal.preferredCode,
      });
      const packUncertain = packUsesUnknownSku(pack, decision.unknown);
      if (!pack) {
        detail = `No combination up to ${stored.gramCap} g delivers to ${pincode}.`;
      } else if (packUncertain) {
        detail = `${describePack(pack)} Delivery to ${pincode} will be verified on the bag${coupon ? ` · ${coupon}` : ' · no coupon'}.`;
      } else if (choice.skipped.length) {
        detail = `A cheaper coin does not deliver to ${pincode}. ${describePack(pack)}${coupon ? ` · ${coupon}` : ' · no coupon'}.`;
      } else {
        detail = `${describePack(pack)} Delivers to ${pincode}${coupon ? ` · ${coupon}` : ' · no coupon'}.`;
      }
    } catch {
      detail = `Could not check delivery to ${pincode}.`;
    }
  } else if (blinkActive) {
    detail = deal.couponCodes.length
      ? `Blinkdeal is live (${deal.couponCodes.join(', ')}), but Myntra search has no matching gold coin yet.`
      : 'Blinkdeal is live, but no Blink-tagged gold coin was found on Myntra.';
  } else {
    detail = 'No 24K gold coin found on Myntra right now.';
  }
  if (pack && blinkActive && !testRun && !packHasBlinkCodes(pack)) {
    pack = null;
    detail = 'Skipped a pack without a live Blinkdeal coupon code.';
  }
  const topDeals = rankCheapestDeals(topPool, 5).map(slimDeal).filter(Boolean);
  const lastStatus = {
    at: Date.now(),
    loggedIn: true,
    blinkActive,
    testRun,
    pincode,
    codes: deal.couponCodes.length
      ? deal.couponCodes
      : catalogue.blink.map((product) => product.code).filter((code, index, all) => code && all.indexOf(code) === index),
    preferredCode: deal.preferredCode,
    detail,
    pack,
    topDeals,
    // Slim pool for Top-5 Buy (avoid huge storage); enough fields for checkout.
    pool: topPool.slice(0, 40).map(slimDeal).filter(Boolean),
  };
  await chrome.storage.local.set({ lastStatus });

  if (testRun && pack) {
    await startCheckout(pack, { skipCoupon: true, force: true });
    return lastStatus;
  }

  if (pack && !testRun) {
    lastStatus.detail = blinkActive
      ? `${lastStatus.detail} Tap Buy now.`
      : `${lastStatus.detail} Blinkdeal off — Buy now still works.`;
    await chrome.storage.local.set({ lastStatus });
  }
  return lastStatus;
}

function voidScan(hint = {}) {
  const opts = hint && typeof hint === 'object' ? hint : {};
  // Single-flight: coalesce hints while a catalogue walk is already running.
  if (scanInFlight) {
    pendingScanHint = { ...(pendingScanHint || {}), ...opts };
    return scanTail;
  }
  const now = Date.now();
  if (now - lastStarted < POLL_MS - 200) return scanTail;
  lastStarted = now;
  scanInFlight = true;
  const runHint = { ...(pendingScanHint || {}), ...opts };
  pendingScanHint = null;
  scanTail = Promise.resolve()
    .then(() => runScan(runHint))
    .catch(() => null)
    .finally(() => {
      scanInFlight = false;
      if (!pendingScanHint) return;
      const next = pendingScanHint;
      pendingScanHint = null;
      // Allow the coalesced follow-up immediately after a slow scan.
      lastStarted = Math.min(lastStarted, Date.now() - (POLL_MS - 200));
      voidScan(next);
    });
  return scanTail;
}

async function ensureWatchTab() {
  const tabs = await chrome.tabs.query({ url: 'https://www.myntra.com/*' });
  if (!tabs.length) {
    const created = await chrome.tabs.create({ url: 'https://www.myntra.com/gold-coin', active: false });
    await assignWatchTab(created?.id ?? null);
    return;
  }
  const stored = await settings();
  if (!stored.watchTabId || !tabs.some((tab) => tab.id === stored.watchTabId)) {
    await assignWatchTab();
  }
}

async function readPincodeFromTabs() {
  const tabs = await chrome.tabs.query({ url: 'https://www.myntra.com/*' });
  for (const tab of tabs) {
    if (!tab.id) continue;
    try {
      const reply = await chrome.tabs.sendMessage(tab.id, { type: 'READ_PINCODE' });
      if (/^\d{6}$/.test(String(reply?.pincode || ''))) return String(reply.pincode);
    } catch {
      // ignore
    }
  }
  return '';
}

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (message?.type === 'GET_STATE') {
    settings().then((stored) => sendResponse(stored));
    return true;
  }
  if (message?.type === 'WHO_AM_I') {
    sendResponse({ tabId: _sender?.tab?.id ?? null });
    return false;
  }
  if (message?.type === 'IS_CHECKOUT_LEADER') {
    const tabId = _sender?.tab?.id;
    settings().then(async (stored) => {
      const job = stored.pendingCheckout;
      if (!job?.lines?.length || !tabId) {
        sendResponse({ ok: false });
        return;
      }
      if (!job.checkoutTabId) {
        job.checkoutTabId = tabId;
        await chrome.storage.local.set({ pendingCheckout: job });
        sendResponse({ ok: true, claimed: true });
        return;
      }
      sendResponse({ ok: job.checkoutTabId === tabId });
    });
    return true;
  }
  if (message?.type === 'SET_API_CONFIG') {
    const apiBaseUrl = String(message.apiBaseUrl || '').trim().replace(/\/$/, '') || DEFAULT_API;
    const extensionToken = String(message.extensionToken || '').trim();
    chrome.storage.local.set({ apiBaseUrl, extensionToken })
      .then(async () => sendResponse(await settings()))
      .catch((error) => sendResponse({
        ok: false,
        error: error instanceof Error ? error.message : 'Could not save API settings',
      }));
    return true;
  }
  if (message?.type === 'SET_CONFIG') {
    const gramCap = Number(message.gramCap);
    const armed = Boolean(message.armed);
    chrome.storage.local.set({
      gramCap: Number.isFinite(gramCap) && gramCap >= 0.5 ? gramCap : 5,
      armed,
      blockedSkuIds: [],
      // Turning watch off must kill a stuck Test my setup / clear loop.
      ...(armed ? {} : { pendingCheckout: null, watchTabId: null }),
    }).then(async () => {
      if (armed) {
        await ensureWatchTab();
        await voidScan({});
      }
      sendResponse(await settings());
    });
    return true;
  }
  if (message?.type === 'TICK') {
    settings().then(async (stored) => {
      if (!stored.armed) {
        sendResponse({ ok: true, skipped: true });
        return;
      }
      const senderTabId = _sender?.tab?.id ?? null;
      if (!stored.watchTabId && senderTabId) {
        await assignWatchTab(senderTabId);
        stored = await settings();
      }
      // Only the elected watch tab may poll — stop duplicate timers.
      if (stored.watchTabId && senderTabId && stored.watchTabId !== senderTabId) {
        sendResponse({ ok: true, skipped: true, watchTabId: stored.watchTabId });
        return;
      }
      try {
        const status = await voidScan({
          loggedIn: message.loggedIn,
          loginPrompt: message.loginPrompt,
          deliveryPincode: message.deliveryPincode,
        });
        sendResponse({ ok: true, status });
      } catch (error) {
        sendResponse({
          ok: false,
          error: error instanceof Error ? error.message : 'Scan failed',
        });
      }
    });
    return true;
  }
  if (message?.type === 'TEST_FLOW') {
    const gramCap = Number(message.gramCap);
    const run = async () => {
      let deliveryPincode = /^\d{6}$/.test(String(message.deliveryPincode || ''))
        ? String(message.deliveryPincode)
        : '';
      if (!deliveryPincode) deliveryPincode = await readPincodeFromTabs();
      const stored = await settings();
      await chrome.storage.local.set({
        gramCap: Number.isFinite(gramCap) && gramCap >= 0.5 ? gramCap : 5,
        ...(deliveryPincode ? { deliveryPincode } : {}),
        ...(deliveryPincode && deliveryPincode !== stored.deliveryPincode ? { blockedSkuIds: [] } : {}),
      });
      return runScan({ testRun: true, deliveryPincode: deliveryPincode || undefined });
    };
    run()
      .then((status) => sendResponse({ ok: true, status }))
      .catch((error) => sendResponse({
        ok: false,
        error: error instanceof Error ? error.message : 'Practice run failed',
      }));
    return true;
  }
  if (message?.type === 'DELIVERY_REJECTED') {
    const skuId = String(message.skuId || '');
    settings().then(async (stored) => {
      const blocked = new Set((stored.blockedSkuIds || []).map(String));
      if (skuId) blocked.add(skuId);
      const wasPractice = Boolean(message.testRun);
      await chrome.storage.local.set({
        blockedSkuIds: [...blocked],
        pendingCheckout: null,
      });
      const status = await runScan({
        testRun: wasPractice,
      });
      if (status.pack && (wasPractice || message.restartCheckout)) {
        let affiliateUrl = null;
        if (!wasPractice) {
          try {
            affiliateUrl = await fetchExtraPeBuyUrl(status.pack.lines[0].productId);
          } catch {
            affiliateUrl = null;
          }
        }
        const couponCode = wasPractice
          ? null
          : couponFromPack(status.pack, {
            blinkActive: status.blinkActive,
            preferredCode: status.preferredCode,
          });
        await startCheckout(status.pack, {
          skipCoupon: wasPractice || !couponCode,
          couponCode,
          force: true,
          affiliateUrl,
        });
      }
      sendResponse({ ok: true, status });
    }).catch((error) => sendResponse({
      ok: false,
      error: error instanceof Error ? error.message : 'Could not try the next coin',
    }));
    return true;
  }
  if (message?.type === 'SCAN') {
    const run = async () => {
      const hinted = /^\d{6}$/.test(String(message.deliveryPincode || ''))
        ? String(message.deliveryPincode)
        : '';
      const pin = hinted || (await readPincodeFromTabs());
      // Shared throttle with TICK so panel + watch don't pile concurrent scans.
      return voidScan({
        deliveryPincode: pin || undefined,
      });
    };
    run()
      .then((status) => sendResponse({ ok: true, status }))
      .catch((error) => sendResponse({
        ok: false,
        error: error instanceof Error ? error.message : 'Scan failed',
      }));
    return true;
  }
  if (message?.type === 'BUY_NOW') {
    buyNowLive({
      gramCap: message.gramCap,
      deliveryPincode: message.deliveryPincode,
      productId: message.productId,
    })
      .then((status) => sendResponse({ ok: true, status }))
      .catch((error) => sendResponse({
        ok: false,
        error: error instanceof Error ? error.message : 'Buy now failed',
      }));
    return true;
  }
  if (message?.type === 'OPEN_AFFILIATE_PRODUCT') {
    const productId = Number(message.productId);
    if (!Number.isFinite(productId) || productId <= 0) {
      sendResponse({ ok: false, error: 'Missing product' });
      return false;
    }
    (async () => {
      const affiliateUrl = await fetchExtraPeBuyUrl(productId);
      const tabs = await chrome.tabs.query({ url: 'https://www.myntra.com/*' });
      const active = tabs.find((tab) => tab.active && tab.id) || tabs.find((tab) => tab.id);
      if (active?.id) {
        await chrome.tabs.update(active.id, { url: affiliateUrl, active: true });
        return { ok: true, buyUrl: affiliateUrl };
      }
      const created = await chrome.tabs.create({ url: affiliateUrl, active: true });
      return { ok: true, buyUrl: affiliateUrl, tabId: created?.id ?? null };
    })()
      .then((result) => sendResponse(result))
      .catch((error) => sendResponse({
        ok: false,
        error: error instanceof Error ? error.message : 'Affiliate open failed',
      }));
    return true;
  }
  if (message?.type === 'TRUSTED_CLICK') {
    const tabId = _sender?.tab?.id;
    const x = Number(message.x);
    const y = Number(message.y);
    if (!tabId || !Number.isFinite(x) || !Number.isFinite(y)) {
      sendResponse({ ok: false, error: 'bad click target' });
      return false;
    }
    const target = { tabId };
    const prior = trustedClickLocks.get(tabId) || Promise.resolve();
    const click = async () => {
      try {
        try {
          await chrome.debugger.attach(target, '1.3');
        } catch (error) {
          if (!/already attached/i.test(String(error?.message || error))) throw error;
          // Another owner holds the debugger — detach then re-attach for our click.
          try {
            await chrome.debugger.detach(target);
          } catch {
            // ignore
          }
          await chrome.debugger.attach(target, '1.3');
        }
        const base = {
          x: Math.round(x),
          y: Math.round(y),
          button: 'left',
          clickCount: 1,
          pointerType: 'mouse',
        };
        await chrome.debugger.sendCommand(target, 'Input.dispatchMouseEvent', {
          ...base,
          type: 'mousePressed',
        });
        await chrome.debugger.sendCommand(target, 'Input.dispatchMouseEvent', {
          ...base,
          type: 'mouseReleased',
        });
        return { ok: true };
      } finally {
        try {
          await chrome.debugger.detach(target);
        } catch {
          // ignore
        }
      }
    };
    const next = prior.catch(() => {}).then(click);
    trustedClickLocks.set(tabId, next.finally(() => {
      if (trustedClickLocks.get(tabId) === next) trustedClickLocks.delete(tabId);
    }));
    next
      .then((result) => sendResponse(result))
      .catch((error) => sendResponse({
        ok: false,
        error: error instanceof Error ? error.message : 'trusted click failed',
      }));
    return true;
  }
  return false;
});

chrome.tabs.onRemoved.addListener((tabId) => {
  void settings().then(async (stored) => {
    if (stored.watchTabId === tabId) {
      await assignWatchTab();
    }
    if (stored.pendingCheckout?.checkoutTabId === tabId) {
      await chrome.storage.local.set({ pendingCheckout: null });
    }
  });
});

function clearTransientScanFlags() {
  void chrome.storage.local.set({
    pendingCheckout: null,
    watchTabId: null,
    catalogueRefreshing: false,
    catalogueRefreshStartedAt: 0,
  });
}
chrome.runtime.onInstalled.addListener(clearTransientScanFlags);
chrome.runtime.onStartup.addListener(clearTransientScanFlags);
// MV3 SW wake: clear a stuck "Updating…" left by a killed worker.
void chrome.storage.local.set({ catalogueRefreshing: false, catalogueRefreshStartedAt: 0 });
