const ENABLE_SET_GRAMS = typeof FF_SET_GRAMS_CHECKOUT === 'boolean' ? FF_SET_GRAMS_CHECKOUT : false;
const gramsOnly = document.getElementById('gramsOnly');
const buyOnly = document.getElementById('buyOnly');
const gramsCheckoutOffHint = document.getElementById('gramsCheckoutOffHint');
const gramCapInput = document.getElementById('gramCap');
const armButton = document.getElementById('arm');
const buyButton = document.getElementById('buy');
const apiBaseUrlInput = document.getElementById('apiBaseUrl');
const extensionTokenInput = document.getElementById('extensionToken');
const saveApiButton = document.getElementById('saveApi');
const statusEl = document.getElementById('status');
const detailEl = document.getElementById('detail');
const dealSignal = document.getElementById('dealSignal');
const watchSignal = document.getElementById('watchSignal');
const dealTitle = document.getElementById('dealTitle');
const dealMeta = document.getElementById('dealMeta');
const watchTitle = document.getElementById('watchTitle');
const watchMeta = document.getElementById('watchMeta');

if (gramsOnly) gramsOnly.hidden = !ENABLE_SET_GRAMS;
if (buyOnly) buyOnly.hidden = !ENABLE_SET_GRAMS;
if (gramsCheckoutOffHint) gramsCheckoutOffHint.hidden = ENABLE_SET_GRAMS;

function setWatching(armed) {
  armButton?.setAttribute('aria-checked', armed ? 'true' : 'false');
}

function timeAgo(at) {
  const ms = Date.now() - Number(at || 0);
  if (!(ms >= 0) || !Number.isFinite(ms)) return '';
  if (ms < 8_000) return 'just now';
  if (ms < 60_000) return `${Math.max(1, Math.round(ms / 1000))}s ago`;
  if (ms < 3_600_000) return `${Math.max(1, Math.round(ms / 60_000))}m ago`;
  return 'a while ago';
}

function paintSignals(stored) {
  const armed = Boolean(stored.armed);
  const status = stored.lastStatus;
  const live = Boolean(status?.blinkActive);
  const codes = Array.isArray(status?.codes) ? status.codes.filter(Boolean) : [];
  const checked = timeAgo(status?.at);
  const driving = Boolean(stored.pendingCheckout?.lines?.length);

  if (!status) {
    dealSignal.dataset.state = 'unknown';
    dealTitle.textContent = 'Today’s gold deals';
    dealMeta.textContent = 'Open Myntra to start';
  } else if (!status.loggedIn) {
    dealSignal.dataset.state = 'off';
    dealTitle.textContent = 'Sign in needed';
    dealMeta.textContent = 'Log in to Myntra in this browser';
  } else if (live) {
    dealSignal.dataset.state = 'live';
    dealTitle.textContent = 'Blinkdeal is live';
    dealMeta.textContent = codes.length
      ? `Extra savings with ${codes[0]}${checked ? ` · ${checked}` : ''}`
      : `Special deal is on${checked ? ` · ${checked}` : ''}`;
  } else {
    dealSignal.dataset.state = 'off';
    dealTitle.textContent = 'Regular prices';
    dealMeta.textContent = checked
      ? `Still finds the cheapest 24K · checked ${checked}`
      : 'We’ll still pick the cheapest 24K for you';
  }

  if (driving) {
    watchSignal.dataset.state = 'busy';
    watchTitle.textContent = 'Buying for you';
    watchMeta.textContent = 'Best deal → bag → payment';
  } else if (armed) {
    watchSignal.dataset.state = 'on';
    watchTitle.textContent = 'Watching deals';
    watchMeta.textContent = 'We’ll notice when Blinkdeal goes live';
  } else {
    watchSignal.dataset.state = 'off';
    watchTitle.textContent = 'Deal watch off';
    watchMeta.textContent = 'Turn on to get notified when a deal goes live';
  }
}

function paint(stored) {
  if (gramCapInput) gramCapInput.value = stored.gramCap ?? 5;
  if (document.activeElement !== apiBaseUrlInput) {
    apiBaseUrlInput.value = stored.apiBaseUrl || 'https://api.tapworthy.in';
  }
  if (document.activeElement !== extensionTokenInput) {
    extensionTokenInput.value = stored.extensionToken || '';
  }
  const armed = Boolean(stored.armed);
  setWatching(armed);
  paintSignals(stored);
  const status = stored.lastStatus;
  const cap = Number(stored.gramCap) || 5;
  const coin = status?.pack?.lines?.[0];
  const only = coin ? `${coin.weightGrams} g × ${coin.quantity}` : `${cap} g`;
  if (buyButton) buyButton.disabled = Boolean(stored.pendingCheckout?.lines?.length);
  statusEl.className = '';
  detailEl.className = '';
  if (!ENABLE_SET_GRAMS) {
    if (!status) {
      statusEl.textContent = 'Buy 24K gold the smart way';
      detailEl.textContent = 'Open Myntra and tap Buy on a Top 5 pick.';
      return;
    }
    if (!status.loggedIn) {
      statusEl.textContent = 'Log in to Myntra';
      detailEl.textContent = 'Use this same browser, then try again.';
      detailEl.className = 'bad';
      return;
    }
    if (stored.pendingCheckout?.lines?.length) {
      statusEl.className = 'live';
      statusEl.textContent = 'Buying for you';
      detailEl.textContent = 'Follow along on the Myntra tab — best deal to payment.';
      return;
    }
    statusEl.textContent = status.blinkActive ? 'Blinkdeal is live' : 'Top 5 ready on Myntra';
    detailEl.textContent = 'Tap Buy on a Top 5 pick in the panel.';
    return;
  }
  if (!status) {
    statusEl.textContent = 'Buy 24K gold the smart way';
    detailEl.textContent = armed
      ? 'Deal watch is on. Keep a Myntra tab open.'
      : `Set how many grams you want (${cap} g), then tap Find cheapest & checkout.`;
    return;
  }
  if (!status.loggedIn) {
    statusEl.textContent = 'Log in to Myntra';
    detailEl.textContent = 'Use this same browser, then try again.';
    detailEl.className = 'bad';
    return;
  }
  if (stored.pendingCheckout?.lines?.length) {
    statusEl.className = 'live';
    statusEl.textContent = 'Buying for you';
    detailEl.textContent = 'Follow along on the Myntra tab — best deal to payment.';
    return;
  }
  if (status.blinkActive) {
    statusEl.className = 'live';
    statusEl.textContent = 'Blinkdeal is live — cheapest ready';
    detailEl.textContent = coin
      ? `${only} fits ${cap} g. Tap Find cheapest & checkout.`
      : `We’ll find the cheapest 24K for ${cap} g and check you out.`;
    return;
  }
  statusEl.textContent = 'Ready to find the cheapest 24K';
  detailEl.textContent = armed
    ? `Watching for a live deal. You can still checkout ${cap} g anytime.`
    : `Set ${cap} g above. We’ll pick the cheapest coin and take you to payment.`;
}

async function load() {
  const stored = await chrome.runtime.sendMessage({ type: 'GET_STATE' });
  paint(stored);
}

function playSwitch(on) {
  try {
    const audio = new AudioContext();
    const osc = audio.createOscillator();
    const amp = audio.createGain();
    osc.type = 'triangle';
    osc.frequency.value = on ? 680 : 280;
    amp.gain.setValueAtTime(0.0001, audio.currentTime);
    amp.gain.exponentialRampToValueAtTime(0.05, audio.currentTime + 0.02);
    amp.gain.exponentialRampToValueAtTime(0.0001, audio.currentTime + 0.09);
    osc.connect(amp);
    amp.connect(audio.destination);
    osc.start();
    osc.stop(audio.currentTime + 0.1);
  } catch {
    // Popup audio can be blocked until the click is trusted.
  }
}

armButton?.addEventListener('click', async () => {
  const armed = armButton.getAttribute('aria-checked') !== 'true';
  playSwitch(armed);
  const stored = await chrome.runtime.sendMessage({
    type: 'SET_CONFIG',
    gramCap: gramCapInput?.value,
    armed,
  });
  paint(stored);
});

gramCapInput?.addEventListener('change', async () => {
  const armed = armButton?.getAttribute('aria-checked') === 'true';
  const stored = await chrome.runtime.sendMessage({
    type: 'SET_CONFIG',
    gramCap: gramCapInput.value,
    armed,
  });
  paint(stored);
});

buyButton?.addEventListener('click', async () => {
  buyButton.disabled = true;
  statusEl.className = 'live';
  statusEl.textContent = 'Finding the cheapest 24K…';
  detailEl.className = '';
  detailEl.textContent = 'Comparing gold for your grams, then adding the best deal to your bag.';
  const result = await chrome.runtime.sendMessage({
    type: 'BUY_NOW',
    gramCap: gramCapInput?.value,
  });
  if (!result?.ok) {
    statusEl.className = '';
    statusEl.textContent = 'Couldn’t start checkout';
    detailEl.className = 'bad';
    detailEl.textContent = result?.error || 'Stay logged in on Myntra and try again.';
    buyButton.disabled = false;
    return;
  }
  paint(await chrome.runtime.sendMessage({ type: 'GET_STATE' }));
});

saveApiButton.addEventListener('click', async () => {
  saveApiButton.disabled = true;
  const stored = await chrome.runtime.sendMessage({
    type: 'SET_API_CONFIG',
    apiBaseUrl: apiBaseUrlInput.value,
    extensionToken: extensionTokenInput.value,
  });
  saveApiButton.disabled = false;
  paint(stored);
  statusEl.className = 'live';
  statusEl.textContent = 'Settings saved';
  detailEl.className = '';
  detailEl.textContent = 'You’re set.';
});

void load();
