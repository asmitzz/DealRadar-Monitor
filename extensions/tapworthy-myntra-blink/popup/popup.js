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

function setWatching(armed) {
  armButton.setAttribute('aria-checked', armed ? 'true' : 'false');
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
    dealTitle.textContent = 'Deal status';
    dealMeta.textContent = 'Open Myntra to check';
  } else if (!status.loggedIn) {
    dealSignal.dataset.state = 'off';
    dealTitle.textContent = 'Not signed in';
    dealMeta.textContent = 'Log in to Myntra first';
  } else if (live) {
    dealSignal.dataset.state = 'live';
    dealTitle.textContent = 'Blinkdeal is on';
    dealMeta.textContent = codes.length
      ? `Coupon ${codes[0]}${checked ? ` · ${checked}` : ''}`
      : `Live${checked ? ` · ${checked}` : ''}`;
  } else {
    dealSignal.dataset.state = 'off';
    dealTitle.textContent = 'Blinkdeal is off';
    dealMeta.textContent = checked ? `Last checked ${checked}` : 'No live deal right now';
  }

  if (driving) {
    watchSignal.dataset.state = 'busy';
    watchTitle.textContent = 'Checkout in progress';
    watchMeta.textContent = 'Taking you to payment';
  } else if (armed) {
    watchSignal.dataset.state = 'on';
    watchTitle.textContent = 'Auto-check on';
    watchMeta.textContent = 'Watching for a live deal';
  } else {
    watchSignal.dataset.state = 'off';
    watchTitle.textContent = 'Auto-check off';
    watchMeta.textContent = 'Turn on to watch for deals';
  }
}

function paint(stored) {
  gramCapInput.value = stored.gramCap ?? 5;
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
  buyButton.disabled = Boolean(stored.pendingCheckout?.lines?.length);
  statusEl.className = '';
  detailEl.className = '';
  if (!status) {
    statusEl.textContent = 'Ready when you are';
    detailEl.textContent = armed
      ? 'Auto-check is on. Keep Myntra open.'
      : 'Set your grams and tap Buy now.';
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
    statusEl.textContent = 'Checkout in progress';
    detailEl.textContent = 'Follow the steps on the Myntra tab.';
    return;
  }
  if (status.blinkActive) {
    statusEl.className = 'live';
    statusEl.textContent = 'Blinkdeal is on';
    detailEl.textContent = coin
      ? `${only} ready for ${cap} g. Tap Buy now.`
      : `Looking for up to ${cap} g. Tap Buy now when you’re ready.`;
    return;
  }
  statusEl.textContent = 'Blinkdeal is off';
  detailEl.textContent = armed
    ? `Auto-check is on for ${cap} g. You can still tap Buy now anytime.`
    : `Set your grams (${cap} g) and tap Buy now.`;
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

armButton.addEventListener('click', async () => {
  const armed = armButton.getAttribute('aria-checked') !== 'true';
  playSwitch(armed);
  const stored = await chrome.runtime.sendMessage({
    type: 'SET_CONFIG',
    gramCap: gramCapInput.value,
    armed,
  });
  paint(stored);
});

gramCapInput.addEventListener('change', async () => {
  const armed = armButton.getAttribute('aria-checked') === 'true';
  const stored = await chrome.runtime.sendMessage({
    type: 'SET_CONFIG',
    gramCap: gramCapInput.value,
    armed,
  });
  paint(stored);
});

buyButton.addEventListener('click', async () => {
  buyButton.disabled = true;
  statusEl.className = 'live';
  statusEl.textContent = 'Starting…';
  detailEl.className = '';
  detailEl.textContent = 'Finding gold for your grams, then opening checkout.';
  const result = await chrome.runtime.sendMessage({
    type: 'BUY_NOW',
    gramCap: gramCapInput.value,
  });
  if (!result?.ok) {
    statusEl.className = '';
    statusEl.textContent = 'Couldn’t start';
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
