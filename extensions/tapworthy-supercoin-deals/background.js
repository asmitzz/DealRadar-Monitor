const DEFAULT_API_BASE = 'https://api.tapworthy.in';
const trustedClickLocks = new Map();

async function getSettings() {
  // Store build: fixed catalogue host. Ignore any leftover local settings.
  return {
    apiBaseUrl: DEFAULT_API_BASE,
    extensionToken: '',
  };
}

function authHeaders(extensionToken, extra = {}) {
  const headers = { Accept: 'application/json', ...extra };
  if (extensionToken) headers['x-dealradar-extension-token'] = extensionToken;
  return headers;
}

async function fetchCatalogueWatches() {
  const { apiBaseUrl, extensionToken } = await getSettings();
  const response = await fetch(`${apiBaseUrl}/catalogue`, {
    method: 'GET',
    headers: authHeaders(extensionToken),
    cache: 'no-store',
  });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new Error(body.error || 'Could not load deals right now. Try again in a moment.');
  }
  const watches = Array.isArray(body.watches) ? body.watches : [];
  return {
    watches,
    total: Number(body.total ?? watches.length) || watches.length,
    apiBaseUrl,
  };
}

const AUTO_BUY_CURSOR_KEY = 'tapworthyAutoBuyCursor';
let autoBuyPollLock = null;
let lastAutoBuyCancel = null;

async function pollAutoBuy() {
  if (autoBuyPollLock) return autoBuyPollLock;
  autoBuyPollLock = (async () => {
    const stored = await chrome.storage.local.get({ [AUTO_BUY_CURSOR_KEY]: 0 });
    const after = Number(stored[AUTO_BUY_CURSOR_KEY]) || 0;
    const { apiBaseUrl, extensionToken } = await getSettings();
    const response = await fetch(`${apiBaseUrl}/auto-buy?after=${after}`, {
      method: 'GET',
      headers: authHeaders(extensionToken),
      cache: 'no-store',
    });
    const body = await response.json().catch(() => ({}));
    if (!response.ok) {
      throw new Error(body.error || 'Could not check alerts right now.');
    }
    const events = Array.isArray(body.events) ? body.events : [];
    for (const event of events) {
      if (event && event.action === 'cancel') {
        lastAutoBuyCancel = { ...event, at: Date.now() };
      }
    }
    if (lastAutoBuyCancel && Date.now() - lastAutoBuyCancel.at > 30_000) {
      lastAutoBuyCancel = null;
    }
    // Do NOT advance tapworthyAutoBuyCursor here — the content script owns the
    // cursor and updates it only after each event is handled. Advancing on fetch
    // could skip buys if the tab dies before ingest/runAutoBuy.
    return { events, cancel: lastAutoBuyCancel };
  })().finally(() => {
    autoBuyPollLock = null;
  });
  return autoBuyPollLock;
}

async function fetchProbeScan(productIds) {
  const { apiBaseUrl, extensionToken } = await getSettings();
  const response = await fetch(`${apiBaseUrl}/catalogue`, {
    method: 'POST',
    headers: authHeaders(extensionToken, { 'Content-Type': 'application/json' }),
    cache: 'no-store',
    body: JSON.stringify({ productIds: Array.isArray(productIds) ? productIds : [] }),
  });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new Error('Could not check your deals right now. Try again in a moment.');
  }
  const matches = Array.isArray(body.matches) ? body.matches : [];
  return {
    matches,
    matched: Number(body.matched ?? matches.length) || matches.length,
    readyCount: Number(body.readyCount ?? 0) || 0,
    wishlistCount: Number(body.wishlistCount ?? productIds.length) || 0,
    apiBaseUrl,
  };
}

/** Trusted click — same sequence as 0.4.80 (press + release only). */
async function trustedClickAt(tabId, x, y) {
  const target = { tabId };
  try {
    try {
      await chrome.debugger.attach(target, '1.3');
    } catch (error) {
      if (!/already attached/i.test(String(error?.message || error))) throw error;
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
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (!message || typeof message !== 'object') return undefined;

  if (message.type === 'tapworthy.getSettings') {
    getSettings()
      .then(settings => sendResponse({ ok: true, settings }))
      .catch(error => sendResponse({ ok: false, error: error instanceof Error ? error.message : String(error) }));
    return true;
  }

  if (message.type === 'tapworthy.fetchWatches') {
    fetchCatalogueWatches()
      .then(result => sendResponse({ ok: true, ...result }))
      .catch(error => sendResponse({ ok: false, error: error instanceof Error ? error.message : String(error) }));
    return true;
  }

  if (message.type === 'tapworthy.autoBuyPoll') {
    pollAutoBuy()
      .then(result => sendResponse({ ok: true, ...result }))
      .catch(error => sendResponse({ ok: false, error: error instanceof Error ? error.message : String(error) }));
    return true;
  }

  if (message.type === 'tapworthy.probeScan') {
    fetchProbeScan(message.productIds)
      .then(result => sendResponse({ ok: true, ...result }))
      .catch(error => sendResponse({ ok: false, error: error instanceof Error ? error.message : String(error) }));
    return true;
  }

  if (message.type === 'tapworthy.trustedClick') {
    const tabId = sender?.tab?.id;
    const x = Number(message.x);
    const y = Number(message.y);
    if (!tabId || !Number.isFinite(x) || !Number.isFinite(y)) {
      sendResponse({ ok: false, error: 'bad click target' });
      return false;
    }
    const prior = trustedClickLocks.get(tabId) || Promise.resolve();
    const next = prior
      .catch(() => undefined)
      .then(() => trustedClickAt(tabId, x, y));
    trustedClickLocks.set(tabId, next.finally(() => {
      if (trustedClickLocks.get(tabId) === next) trustedClickLocks.delete(tabId);
    }));
    next
      .then(result => sendResponse(result))
      .catch(error => sendResponse({
        ok: false,
        error: error instanceof Error ? error.message : 'trusted click failed',
      }));
    return true;
  }

  return undefined;
});
