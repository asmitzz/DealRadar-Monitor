const DEFAULT_API_BASE = 'http://130.210.34.20:3000';
const LEGACY_LOCAL_API = 'http://127.0.0.1:3000';

async function getSettings() {
  const stored = await chrome.storage.sync.get({
    apiBaseUrl: DEFAULT_API_BASE,
    extensionToken: '',
  });
  const saved = String(stored.apiBaseUrl || DEFAULT_API_BASE).replace(/\/$/, '');
  return {
    apiBaseUrl: saved === LEGACY_LOCAL_API ? DEFAULT_API_BASE : saved,
    extensionToken: String(stored.extensionToken || '').trim(),
  };
}

async function fetchCatalogueWatches() {
  const { apiBaseUrl, extensionToken } = await getSettings();
  const headers = { Accept: 'application/json' };
  if (extensionToken) headers['x-dealradar-extension-token'] = extensionToken;

  const response = await fetch(`${apiBaseUrl}/catalogue`, {
    method: 'GET',
    headers,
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

async function fetchProbeScan(productIds) {
  const { apiBaseUrl, extensionToken } = await getSettings();
  const headers = {
    Accept: 'application/json',
    'Content-Type': 'application/json',
  };
  if (extensionToken) headers['x-dealradar-extension-token'] = extensionToken;

  const response = await fetch(`${apiBaseUrl}/catalogue`, {
    method: 'POST',
    headers,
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

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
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

  if (message.type === 'tapworthy.probeScan') {
    fetchProbeScan(message.productIds)
      .then(result => sendResponse({ ok: true, ...result }))
      .catch(error => sendResponse({ ok: false, error: error instanceof Error ? error.message : String(error) }));
    return true;
  }

  return undefined;
});
