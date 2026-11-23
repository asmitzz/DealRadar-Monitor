const MARK = chrome.runtime.getURL('icons/tapworthy-mark.svg');

function readPincode() {
  const text = document.body?.innerText || '';
  const match = text.match(/Deliver to:[\s\S]{0,180}?(\d{6})/i);
  return match ? match[1] : '';
}

function timeAgo(at) {
  const ms = Date.now() - Number(at || 0);
  if (!(ms >= 0) || !Number.isFinite(ms)) return '';
  if (ms < 8_000) return 'just now';
  if (ms < 60_000) return `${Math.max(1, Math.round(ms / 1000))}s ago`;
  if (ms < 3_600_000) return `${Math.max(1, Math.round(ms / 60_000))}m ago`;
  return 'a while ago';
}

function mount() {
  if (document.getElementById('tapworthy-blinkdeal')) return;
  const host = document.createElement('div');
  host.id = 'tapworthy-blinkdeal';
  const shadow = host.attachShadow({ mode: 'open' });
  const style = document.createElement('link');
  style.rel = 'stylesheet';
  style.href = chrome.runtime.getURL('content/panel.css');
  shadow.append(style);

  const layer = document.createElement('div');
  layer.className = 'layer';
  layer.innerHTML = `
    <article class="card">
      <header class="head">
        <img class="mark" src="${MARK}" alt="" width="34" height="34" />
        <div>
          <h1>Tapworthy Blinkdeal</h1>
          <p class="sub">Drag to move</p>
        </div>
        <button class="sound" type="button" aria-pressed="true" aria-label="Sound on">♪</button>
        <button class="hide" type="button" aria-label="Hide panel">–</button>
      </header>

      <div class="signals" aria-live="polite">
        <div class="signal deal" data-state="unknown">
          <span class="dot" aria-hidden="true"></span>
          <div>
            <strong class="deal-title">Deal status</strong>
            <p class="deal-meta">Not checked yet</p>
          </div>
        </div>
        <div class="signal watch" data-state="off">
          <span class="dot" aria-hidden="true"></span>
          <div>
            <strong class="watch-title">Background check</strong>
            <p class="watch-meta">Off</p>
          </div>
        </div>
      </div>

      <label>
        Grams
        <div class="grams">
          <button class="step" type="button" data-delta="-0.5" aria-label="Decrease by 0.5 grams">−</button>
          <div class="field">
            <input id="grams" type="number" min="0.5" step="0.5" inputmode="decimal" aria-label="Grams to buy" />
            <span class="unit">g</span>
          </div>
          <button class="step" type="button" data-delta="0.5" aria-label="Increase by 0.5 grams">+</button>
        </div>
      </label>
      <div class="row">
        <span>Keep checking</span>
        <button class="switch" type="button" role="switch" aria-checked="false" aria-label="Keep checking">
          <i></i>
        </button>
      </div>
      <button class="buy" type="button">Buy now</button>
      <p class="hint">Finds gold for your grams, applies the best available coupon, and opens payment. You enter the PIN yourself.</p>
      <p class="status"></p>
      <p class="detail"></p>
    </article>
    <button class="chip" type="button">
      <img src="${MARK}" alt="" width="32" height="32" />
      <span class="chip-copy">
        <strong class="chip-title">Blinkdeal</strong>
        <span class="chip-meta">Open</span>
      </span>
    </button>
  `;
  shadow.append(layer);
  document.documentElement.append(host);

  const card = shadow.querySelector('.card');
  const grams = shadow.querySelector('#grams');
  const toggle = shadow.querySelector('.switch');
  const buyButton = shadow.querySelector('.buy');
  const statusEl = shadow.querySelector('.status');
  const detailEl = shadow.querySelector('.detail');
  const dealSignal = shadow.querySelector('.signal.deal');
  const watchSignal = shadow.querySelector('.signal.watch');
  const dealTitle = shadow.querySelector('.deal-title');
  const dealMeta = shadow.querySelector('.deal-meta');
  const watchTitle = shadow.querySelector('.watch-title');
  const watchMeta = shadow.querySelector('.watch-meta');
  const chipTitle = shadow.querySelector('.chip-title');
  const chipMeta = shadow.querySelector('.chip-meta');
  const head = shadow.querySelector('.head');
  const soundButton = shadow.querySelector('.sound');
  let audioCtx = null;
  let soundOn = true;
  let heardLive = false;

  function play(name) {
    if (!soundOn) return;
    try {
      if (!audioCtx) audioCtx = new AudioContext();
      const audio = audioCtx;
      void audio.resume();
      const note = (freq, start, dur, gain) => {
        const osc = audio.createOscillator();
        const amp = audio.createGain();
        osc.type = 'triangle';
        osc.frequency.value = freq;
        const at = audio.currentTime + start;
        amp.gain.setValueAtTime(0.0001, at);
        amp.gain.exponentialRampToValueAtTime(gain, at + 0.02);
        amp.gain.exponentialRampToValueAtTime(0.0001, at + dur);
        osc.connect(amp);
        amp.connect(audio.destination);
        osc.start(at);
        osc.stop(at + dur + 0.02);
      };
      if (name === 'on') note(680, 0, 0.09, 0.05);
      if (name === 'off') note(280, 0, 0.08, 0.04);
      if (name === 'tick') note(520, 0, 0.05, 0.03);
      if (name === 'open') {
        note(523, 0, 0.08, 0.035);
        note(784, 0.09, 0.12, 0.04);
      }
      if (name === 'live') {
        note(523, 0, 0.14, 0.07);
        note(659, 0.14, 0.14, 0.07);
        note(784, 0.28, 0.28, 0.08);
      }
    } catch {
      // The browser blocked audio until the next tap.
    }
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

    card.classList.toggle('watching', armed);
    card.classList.toggle('live', live);
    chipTitle.textContent = live ? 'LIVE' : armed ? 'Watching' : 'Blinkdeal';
    chipMeta.textContent = live
      ? 'Deal is on'
      : armed
        ? 'Checking…'
        : 'Open';
  }

  function paint(stored) {
    const armed = Boolean(stored.armed);
    if (document.activeElement !== grams) grams.value = stored.gramCap ?? 5;
    toggle.setAttribute('aria-checked', armed ? 'true' : 'false');
    const status = stored.lastStatus;
    const live = Boolean(status?.blinkActive);
    if (live && !heardLive) play('live');
    heardLive = live;
    paintSignals(stored);
    buyButton.disabled = Boolean(stored.pendingCheckout?.lines?.length);
    statusEl.className = 'status';
    detailEl.className = 'detail';
    const here = pageCopy(stored);
    if (!status) {
      statusEl.textContent = here.title;
      detailEl.textContent = here.detail;
      return;
    }
    if (!status.loggedIn) {
      statusEl.textContent = 'Log in to Myntra';
      detailEl.textContent = 'Use the account already open in this browser.';
      detailEl.classList.add('bad');
      return;
    }
    if (status.blinkActive) statusEl.classList.add('live');
    statusEl.textContent = here.title;
    detailEl.textContent = here.detail;
  }

  function pageCopy(stored) {
    const cap = Number(stored.gramCap) || 5;
    const path = location.pathname;
    const status = stored.lastStatus;
    const live = Boolean(status?.blinkActive);
    const coin = status?.pack?.lines?.[0];
    const only = coin ? `${coin.weightGrams} g × ${coin.quantity}` : `${cap} g`;
    const driving = Boolean(stored.pendingCheckout?.lines?.length);
    if (driving) {
      if (/\/checkout\/cart/.test(path)) {
        return {
          title: 'Preparing your bag',
          detail: `Adding ${only}. Your saved address stays selected.`,
        };
      }
      if (/\/checkout/.test(path)) {
        return {
          title: 'Opening payment',
          detail: 'We stop on the QR screen. Enter the PIN yourself if you pay.',
        };
      }
      return {
        title: 'Getting your gold ready',
        detail: 'Hang on — opening checkout next.',
      };
    }
    if (/\/checkout\/cart/.test(path) || /\/checkout/.test(path)) {
      return {
        title: live ? 'Blinkdeal is on' : 'Ready when you are',
        detail: `Buying up to ${cap} g. Tap Buy now to continue.`,
      };
    }
    if (coin && path.includes(String(coin.productId))) {
      return {
        title: 'This coin fits',
        detail: `${only} matches your ${cap} g target.`,
      };
    }
    if (live && coin) {
      return {
        title: 'Blinkdeal is on',
        detail: `${only} ready for ${cap} g. Tap Buy now.`,
      };
    }
    if (live) {
      return {
        title: 'Blinkdeal is on',
        detail: `Looking for up to ${cap} g. Tap Buy now when you’re ready.`,
      };
    }
    if (stored.armed) {
      return {
        title: 'Watching for Blinkdeal',
        detail: `Auto-check is on for ${cap} g. You can still tap Buy now anytime.`,
      };
    }
    return {
      title: 'Ready when you are',
      detail: `Set your grams (${cap} g) and tap Buy now.`,
    };
  }

  async function read() {
    const stored = await chrome.storage.local.get({
      gramCap: 5,
      armed: false,
      lastStatus: null,
      pendingCheckout: null,
      panelPos: null,
      soundOn: true,
    });
    soundOn = stored.soundOn !== false;
    soundButton.setAttribute('aria-pressed', soundOn ? 'true' : 'false');
    soundButton.setAttribute('aria-label', soundOn ? 'Sound on' : 'Sound off');
    soundButton.classList.toggle('off', !soundOn);
    if (stored.panelPos) {
      card.style.left = `${stored.panelPos.x}px`;
      card.style.top = `${stored.panelPos.y}px`;
      card.style.right = 'auto';
      card.style.bottom = 'auto';
    }
    paint(stored);
  }

  toggle.addEventListener('click', async () => {
    const armed = toggle.getAttribute('aria-checked') !== 'true';
    play(armed ? 'on' : 'off');
    const gramCap = Math.max(0.5, Number(grams.value) || 5);
    await chrome.runtime.sendMessage({ type: 'SET_CONFIG', gramCap, armed });
    paint(await chrome.storage.local.get({ gramCap, armed, lastStatus: null, pendingCheckout: null }));
  });

  grams.addEventListener('change', async () => {
    const gramCap = Math.max(0.5, Number(grams.value) || 5);
    grams.value = String(gramCap);
    const armed = toggle.getAttribute('aria-checked') === 'true';
    await chrome.storage.local.set({ gramCap });
    if (armed) {
      await chrome.runtime.sendMessage({ type: 'SET_CONFIG', gramCap, armed: true });
    }
  });

  shadow.querySelectorAll('.step').forEach((button) => {
    button.addEventListener('click', () => {
      play('tick');
      const next = Math.max(0.5, (Number(grams.value) || 5) + Number(button.dataset.delta));
      grams.value = String(next);
      grams.dispatchEvent(new Event('change'));
    });
  });

  buyButton.addEventListener('click', async () => {
    play('on');
    buyButton.disabled = true;
    statusEl.className = 'status live';
    statusEl.textContent = 'Starting…';
    detailEl.className = 'detail';
    detailEl.textContent = 'Finding gold for your grams, then opening checkout.';
    const deliveryPincode = readPincode();
    if (deliveryPincode) await chrome.storage.local.set({ deliveryPincode });
    const result = await chrome.runtime.sendMessage({
      type: 'BUY_NOW',
      gramCap: grams.value,
      deliveryPincode,
    });
    if (!result?.ok) {
      statusEl.className = 'status';
      statusEl.textContent = 'Buy now did not start';
      detailEl.className = 'detail bad';
      detailEl.textContent = result?.error || 'Stay logged in and try again.';
      buyButton.disabled = false;
      return;
    }
    paint(await chrome.storage.local.get({ gramCap: 5, armed: false, lastStatus: null, pendingCheckout: null }));
  });

  soundButton.addEventListener('click', async () => {
    soundOn = !soundOn;
    await chrome.storage.local.set({ soundOn });
    soundButton.setAttribute('aria-pressed', soundOn ? 'true' : 'false');
    soundButton.setAttribute('aria-label', soundOn ? 'Sound on' : 'Sound off');
    soundButton.classList.toggle('off', !soundOn);
    if (soundOn) play('on');
  });

  shadow.querySelector('.hide').addEventListener('click', () => {
    layer.classList.add('collapsed');
  });
  shadow.querySelector('.chip').addEventListener('click', () => {
    layer.classList.remove('collapsed');
  });

  let drag = null;
  head.addEventListener('pointerdown', (event) => {
    if (event.target.closest('button')) return;
    const rect = card.getBoundingClientRect();
    drag = { dx: event.clientX - rect.left, dy: event.clientY - rect.top };
    head.setPointerCapture(event.pointerId);
  });
  head.addEventListener('pointermove', (event) => {
    if (!drag) return;
    const x = Math.min(window.innerWidth - card.offsetWidth - 8, Math.max(8, event.clientX - drag.dx));
    const y = Math.min(window.innerHeight - card.offsetHeight - 8, Math.max(8, event.clientY - drag.dy));
    card.style.left = `${x}px`;
    card.style.top = `${y}px`;
    card.style.right = 'auto';
    card.style.bottom = 'auto';
  });
  head.addEventListener('pointerup', async () => {
    if (!drag) return;
    drag = null;
    const rect = card.getBoundingClientRect();
    await chrome.storage.local.set({ panelPos: { x: rect.left, y: rect.top } });
  });

  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'local') return;
    if (changes.lastStatus || changes.armed || changes.gramCap || changes.pendingCheckout) void read();
  });

  const seenPin = readPincode();
  if (seenPin) void chrome.storage.local.set({ deliveryPincode: seenPin });
  void read().then(() => play('open'));
}

mount();
