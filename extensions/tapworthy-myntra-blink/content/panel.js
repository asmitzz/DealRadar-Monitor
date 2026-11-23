const MARK = chrome.runtime.getURL('icons/tapworthy-mark.svg');
// Loaded via lib/flags.js (content_scripts). Default false = hide gram checkout block.
const ENABLE_SET_GRAMS = typeof FF_SET_GRAMS_CHECKOUT === 'boolean' ? FF_SET_GRAMS_CHECKOUT : false;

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
        <img class="mark" src="${MARK}" alt="" width="28" height="28" />
        <div>
          <h1>Tapworthy Blinkdeal</h1>
          <p class="sub">Cheapest 24K on Myntra</p>
        </div>
        <button class="sound" type="button" aria-pressed="true" aria-label="Sound on">♪</button>
        <button class="hide" type="button" aria-label="Hide panel">–</button>
      </header>

      <div class="strip" aria-live="polite">
        <div class="pill deal" data-state="unknown">
          <span class="dot" aria-hidden="true"></span>
          <div>
            <strong class="deal-title">Deal status</strong>
            <span class="meta deal-meta">Not checked yet</span>
          </div>
        </div>
        <div class="pill watch" data-state="off">
          <span class="dot" aria-hidden="true"></span>
          <div>
            <strong class="watch-title">Watch</strong>
            <span class="meta watch-meta">Off</span>
          </div>
        </div>
      </div>

      <section class="deals" aria-label="Top 5 cheapest gold deals">
        <div class="deals-head">
          <h2>Top 5 · ₹/g</h2>
          <span class="refresh" data-state="idle" aria-live="polite">
            <i class="refresh-dot" aria-hidden="true"></i>
            <span class="refresh-label">—</span>
          </span>
        </div>
        <ul class="deal-list"></ul>
        <p class="deals-empty">Checking gold deals…</p>
      </section>

      ${ENABLE_SET_GRAMS ? `
      <div class="or"><span>or set grams</span></div>
      <div class="grams-block">
        <label for="grams">How much gold?</label>
        <div class="grams">
          <button class="step" type="button" data-delta="-0.5" aria-label="Decrease by 0.5 grams">−</button>
          <div class="field">
            <input id="grams" type="number" min="0.5" step="0.5" inputmode="decimal" aria-label="Grams of gold to buy" />
            <span class="unit">g</span>
          </div>
          <button class="step" type="button" data-delta="0.5" aria-label="Increase by 0.5 grams">+</button>
        </div>
      </div>
      ` : ''}
      <div class="row">
        <span>Watch for a live deal</span>
        <button class="switch" type="button" role="switch" aria-checked="false" aria-label="Watch for a live deal">
          <i></i>
        </button>
      </div>
      ${ENABLE_SET_GRAMS ? `
      <button class="buy" type="button">Find cheapest &amp; checkout</button>
      <p class="hint">Buy a Top 5 pick, or match a gram target. We stop at payment — you enter the PIN.</p>
      ` : `
      <p class="hint">Tap Buy on a Top 5 pick. We stop at payment — you enter the PIN.</p>
      `}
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
  const dealList = shadow.querySelector('.deal-list');
  const dealsEmpty = shadow.querySelector('.deals-empty');
  const refreshEl = shadow.querySelector('.refresh');
  const refreshLabel = shadow.querySelector('.refresh-label');
  const dealSignal = shadow.querySelector('.pill.deal');
  const watchSignal = shadow.querySelector('.pill.watch');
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
  let buyingProductId = null;
  let openingProductId = null;

  function inr(value) {
    return new Intl.NumberFormat('en-IN', {
      style: 'currency',
      currency: 'INR',
      maximumFractionDigits: 0,
    }).format(Number(value) || 0);
  }

  const REFRESH_EVERY_MS = 3000;
  const REFRESHED_HOLD_MS = 1200;

  function paintRefresh(stored) {
    const now = Date.now();
    const at = Number(stored.lastStatus?.at || 0);
    const armed = Boolean(stored.armed);
    const startedAt = Number(stored.catalogueRefreshStartedAt || 0);
    const stuck = Boolean(stored.catalogueRefreshing)
      && startedAt > 0
      && now - startedAt > 90_000;
    const busy = Boolean(stored.catalogueRefreshing) && !stuck;
    const checked = timeAgo(at);

    // Watch OFF → no auto poll; only a static last-check label.
    if (!armed) {
      refreshEl.dataset.state = busy ? 'busy' : 'idle';
      if (busy && !at) {
        refreshLabel.textContent = 'Loading…';
        return;
      }
      refreshLabel.textContent = checked ? `Updated ${checked}` : 'Open to check';
      return;
    }

    if (stored.lastStatus?.scanError && !busy) {
      refreshEl.dataset.state = 'error';
      refreshLabel.textContent = 'Retrying…';
      return;
    }

    if (!at) {
      refreshEl.dataset.state = busy ? 'busy' : 'idle';
      refreshLabel.textContent = busy ? 'Refreshing…' : 'Waiting…';
      return;
    }

    const age = Math.max(0, now - at);

    if (age < REFRESHED_HOLD_MS) {
      refreshEl.dataset.state = 'done';
      refreshLabel.textContent = 'Refreshed';
      return;
    }

    const untilNext = REFRESH_EVERY_MS - age;
    if (untilNext > 0) {
      refreshEl.dataset.state = 'idle';
      refreshLabel.textContent = `Refresh in ${Math.ceil(untilNext / 1000)}s`;
      return;
    }

    if (busy) {
      refreshEl.dataset.state = 'busy';
      refreshLabel.textContent = 'Refreshing…';
      return;
    }

    refreshEl.dataset.state = 'idle';
    refreshLabel.textContent = 'Refresh due…';
  }

  function paintTopDeals(stored) {
    paintRefresh(stored);
    const driving = Boolean(stored.pendingCheckout?.lines?.length);
    const deals = Array.isArray(stored.lastStatus?.topDeals) ? stored.lastStatus.topDeals : [];
    dealList.replaceChildren();
    if (stored.catalogueRefreshing && !deals.length) {
      dealsEmpty.hidden = false;
      dealsEmpty.textContent = 'Updating gold deals…';
      return;
    }
    if (!stored.lastStatus) {
      dealsEmpty.hidden = false;
      dealsEmpty.textContent = 'Checking gold deals…';
      return;
    }
    if (!stored.lastStatus.loggedIn) {
      dealsEmpty.hidden = false;
      dealsEmpty.textContent = 'Log in to see Top 5 deals';
      return;
    }
    if (!deals.length) {
      dealsEmpty.hidden = false;
      dealsEmpty.textContent = 'No 24K deals yet — we’ll keep looking';
      return;
    }
    dealsEmpty.hidden = true;
    for (const deal of deals) {
      const li = document.createElement('li');
      li.className = 'deal-row';
      const brand = deal.brand || '24K';
      const weight = Number(deal.weightGrams);
      const weightLabel = Number.isFinite(weight) ? `${weight} g` : '';
      const rate = Number(deal.rate) || (weight > 0 ? Number(deal.price) / weight : 0);
      const name = String(deal.name || '').replace(/\s+/g, ' ').trim();
      const shortName = name && !name.toLowerCase().startsWith(brand.toLowerCase())
        ? name
        : name.replace(new RegExp(`^${brand.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*`, 'i'), '').trim();

      const copy = document.createElement('button');
      copy.className = 'deal-copy';
      copy.type = 'button';
      copy.title = 'Open product link';
      copy.disabled = openingProductId != null;
      const title = document.createElement('strong');
      title.textContent = weightLabel ? `${brand} · ${weightLabel}` : brand;
      const priceRow = document.createElement('div');
      priceRow.className = 'deal-price-row';
      const price = document.createElement('span');
      price.className = 'deal-price';
      price.textContent = inr(deal.price);
      priceRow.append(price);
      if (rate > 0) {
        const rateEl = document.createElement('span');
        rateEl.className = 'deal-rate';
        rateEl.textContent = `${inr(rate)}/g`;
        priceRow.append(rateEl);
      }
      copy.append(title, priceRow);
      if (shortName) {
        const nameEl = document.createElement('span');
        nameEl.className = 'deal-name';
        nameEl.textContent = shortName;
        copy.append(nameEl);
      }
      copy.addEventListener('click', () => void openAffiliateProduct(deal.productId));

      const button = document.createElement('button');
      button.className = 'deal-buy';
      button.type = 'button';
      button.dataset.productId = String(deal.productId);
      button.textContent = buyingProductId != null && Number(buyingProductId) === Number(deal.productId)
        ? '…'
        : 'Buy';
      button.disabled = driving || buyingProductId != null || openingProductId != null;
      button.addEventListener('click', () => void buyDeal(deal.productId));

      li.append(copy, button);
      dealList.append(li);
    }
  }

  async function openAffiliateProduct(productId) {
    openingProductId = productId;
    statusEl.className = 'status live';
    statusEl.textContent = 'Opening product link…';
    detailEl.className = 'detail';
    detailEl.textContent = 'Loading this coin.';
    paintTopDeals(await chrome.storage.local.get({
      armed: false,
      lastStatus: null,
      pendingCheckout: null,
      catalogueRefreshing: false,
      catalogueRefreshStartedAt: 0,
    }));
    const result = await chrome.runtime.sendMessage({
      type: 'OPEN_AFFILIATE_PRODUCT',
      productId,
    });
    openingProductId = null;
    if (!result?.ok) {
      statusEl.className = 'status';
      statusEl.textContent = 'Couldn’t open product link';
      detailEl.className = 'detail bad';
      detailEl.textContent = result?.error || 'Try again in a moment.';
      paintTopDeals(await chrome.storage.local.get({
        armed: false,
        lastStatus: null,
        pendingCheckout: null,
        catalogueRefreshing: false,
        catalogueRefreshStartedAt: 0,
      }));
      return;
    }
    statusEl.className = 'status live';
    statusEl.textContent = 'Opened product link';
    detailEl.className = 'detail';
    detailEl.textContent = 'Product page is open.';
    paintTopDeals(await chrome.storage.local.get({
      armed: false,
      lastStatus: null,
      pendingCheckout: null,
      catalogueRefreshing: false,
      catalogueRefreshStartedAt: 0,
    }));
  }

  async function buyDeal(productId) {
    play('on');
    buyingProductId = productId;
    if (buyButton) buyButton.disabled = true;
    statusEl.className = 'status live';
    statusEl.textContent = 'Opening your pick…';
    detailEl.className = 'detail';
    detailEl.textContent = 'Adding this coin to your bag, then checkout.';
    paintTopDeals(await chrome.storage.local.get({
      armed: false,
      lastStatus: null,
      pendingCheckout: null,
      catalogueRefreshing: false,
      catalogueRefreshStartedAt: 0,
    }));
    const deliveryPincode = readPincode();
    if (deliveryPincode) await chrome.storage.local.set({ deliveryPincode });
    const result = await chrome.runtime.sendMessage({
      type: 'BUY_NOW',
      productId,
      deliveryPincode,
    });
    buyingProductId = null;
    if (!result?.ok) {
      statusEl.className = 'status';
      statusEl.textContent = 'Couldn’t start checkout';
      detailEl.className = 'detail bad';
      detailEl.textContent = result?.error || 'Stay logged in on Myntra and try again.';
      if (buyButton) buyButton.disabled = false;
      paintTopDeals(await chrome.storage.local.get({
      armed: false,
      lastStatus: null,
      pendingCheckout: null,
      catalogueRefreshing: false,
      catalogueRefreshStartedAt: 0,
    }));
      return;
    }
    paint(await chrome.storage.local.get({
      gramCap: 5,
      armed: false,
      lastStatus: null,
      pendingCheckout: null,
      catalogueRefreshing: false,
      catalogueRefreshStartedAt: 0,
    }));
  }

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
      dealMeta.textContent = checked ? `Checked ${checked}` : 'Cheapest 24K ready';
    }

    if (driving) {
      watchSignal.dataset.state = 'busy';
      watchTitle.textContent = 'Buying';
      watchMeta.textContent = 'Bag → payment';
    } else if (armed) {
      watchSignal.dataset.state = 'on';
      watchTitle.textContent = 'Watching';
      watchMeta.textContent = 'Blinkdeal alert on';
    } else {
      watchSignal.dataset.state = 'off';
      watchTitle.textContent = 'Watch off';
      watchMeta.textContent = 'Tap toggle below';
    }

    card.classList.toggle('watching', armed);
    card.classList.toggle('live', live);
    chipTitle.textContent = live ? 'LIVE' : armed ? 'Watching' : 'Gold';
    chipMeta.textContent = live
      ? 'Deal on'
      : armed
        ? 'Watching…'
        : 'Open';
  }

  function paint(stored) {
    const armed = Boolean(stored.armed);
    if (grams && document.activeElement !== grams) grams.value = stored.gramCap ?? 5;
    toggle?.setAttribute('aria-checked', armed ? 'true' : 'false');
    const status = stored.lastStatus;
    const live = Boolean(status?.blinkActive);
    if (live && !heardLive) play('live');
    heardLive = live;
    paintSignals(stored);
    paintTopDeals(stored);
    if (buyButton) {
      buyButton.disabled = Boolean(stored.pendingCheckout?.lines?.length) || buyingProductId != null;
    }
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
          title: 'Adding the best deal',
          detail: `Putting ${only} in your bag for ${cap} g. Your address stays as set.`,
        };
      }
      if (/\/checkout/.test(path)) {
        return {
          title: 'Almost at payment',
          detail: 'We stop on the QR. Enter the PIN yourself if you pay.',
        };
      }
      return {
        title: 'Finding your cheapest 24K',
        detail: `Matching about ${cap} g, then checkout.`,
      };
    }
    if (!ENABLE_SET_GRAMS) {
      if (/\/checkout\/cart/.test(path) || /\/checkout/.test(path)) {
        return {
          title: live ? 'A Blinkdeal is live' : 'Ready to buy gold',
          detail: 'Pick a Top 5 deal and tap Buy.',
        };
      }
      if (live) {
        return {
          title: 'Blinkdeal is live',
          detail: 'Tap Buy on a Top 5 pick to check out.',
        };
      }
      return {
        title: 'Buy 24K gold the smart way',
        detail: 'Top 5 cheapest by ₹/g — tap Buy on a pick.',
      };
    }
    if (/\/checkout\/cart/.test(path) || /\/checkout/.test(path)) {
      return {
        title: live ? 'A Blinkdeal is live' : 'Ready to buy gold',
        detail: `Tell us ${cap} g above, then tap Find cheapest & checkout.`,
      };
    }
    if (coin && path.includes(String(coin.productId))) {
      return {
        title: 'Best match for your grams',
        detail: `${only} is the cheapest fit for ${cap} g right now.`,
      };
    }
    if (live && coin) {
      return {
        title: 'Blinkdeal is live — cheapest ready',
        detail: `${only} for ${cap} g. Tap Find cheapest & checkout.`,
      };
    }
    if (live) {
      return {
        title: 'Blinkdeal is live',
        detail: `We’ll find the cheapest 24K for ${cap} g and check you out.`,
      };
    }
    if (stored.armed) {
      return {
        title: 'Watching for a better deal',
        detail: `Still shopping ${cap} g? Tap Find cheapest & checkout anytime.`,
      };
    }
    return {
      title: 'Buy 24K gold the smart way',
      detail: `Set how many grams you want (${cap} g). We’ll find the cheapest coin on Myntra and check you out.`,
    };
  }

  async function read() {
    const stored = await chrome.storage.local.get({
      gramCap: 5,
      armed: false,
      lastStatus: null,
      pendingCheckout: null,
      catalogueRefreshing: false,
      catalogueRefreshStartedAt: 0,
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

  toggle?.addEventListener('click', async () => {
    const armed = toggle.getAttribute('aria-checked') !== 'true';
    play(armed ? 'on' : 'off');
    const gramCap = Math.max(0.5, Number(grams?.value) || 5);
    await chrome.runtime.sendMessage({ type: 'SET_CONFIG', gramCap, armed });
    paint(await chrome.storage.local.get({ gramCap, armed, lastStatus: null, pendingCheckout: null }));
  });

  grams?.addEventListener('change', async () => {
    const gramCap = Math.max(0.5, Number(grams.value) || 5);
    grams.value = String(gramCap);
    const armed = toggle?.getAttribute('aria-checked') === 'true';
    await chrome.storage.local.set({ gramCap });
    if (armed) {
      await chrome.runtime.sendMessage({ type: 'SET_CONFIG', gramCap, armed: true });
    }
  });

  shadow.querySelectorAll('.step').forEach((button) => {
    button.addEventListener('click', () => {
      if (!grams) return;
      play('tick');
      const next = Math.max(0.5, (Number(grams.value) || 5) + Number(button.dataset.delta));
      grams.value = String(next);
      grams.dispatchEvent(new Event('change'));
    });
  });

  buyButton?.addEventListener('click', async () => {
    play('on');
    buyButton.disabled = true;
    statusEl.className = 'status live';
    statusEl.textContent = 'Finding the cheapest 24K…';
    detailEl.className = 'detail';
    detailEl.textContent = 'Comparing gold for your grams, then adding the best deal to your bag.';
    const deliveryPincode = readPincode();
    if (deliveryPincode) await chrome.storage.local.set({ deliveryPincode });
    const result = await chrome.runtime.sendMessage({
      type: 'BUY_NOW',
      gramCap: grams?.value,
      deliveryPincode,
    });
    if (!result?.ok) {
      statusEl.className = 'status';
      statusEl.textContent = 'Couldn’t start checkout';
      detailEl.className = 'detail bad';
      detailEl.textContent = result?.error || 'Stay logged in on Myntra and try again.';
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
    if (
      changes.lastStatus
      || changes.armed
      || changes.gramCap
      || changes.pendingCheckout
      || changes.catalogueRefreshing
    ) {
      void read();
    }
  });

  function requestScanOnce() {
    if (!chrome.runtime?.id) return;
    const deliveryPincode = readPincode();
    void chrome.runtime.sendMessage({
      type: 'SCAN',
      ...(deliveryPincode ? { deliveryPincode } : {}),
    }).catch(() => {});
  }

  // Auto 3s refresh only when Watch is ON (checkout.js TICK). Panel does one mount scan.
  const clockTimer = setInterval(() => {
    void chrome.storage.local.get({
      armed: false,
      lastStatus: null,
      catalogueRefreshing: false,
      catalogueRefreshStartedAt: 0,
    }).then(paintRefresh);
  }, 1000);

  const seenPin = readPincode();
  if (seenPin) void chrome.storage.local.set({ deliveryPincode: seenPin });
  void read().then(() => {
    play('open');
    requestScanOnce();
  });

  // Best-effort cleanup if the host node is removed.
  const observer = new MutationObserver(() => {
    if (document.getElementById('tapworthy-blinkdeal')) return;
    clearInterval(clockTimer);
    observer.disconnect();
  });
  observer.observe(document.documentElement, { childList: true, subtree: true });
}

mount();
