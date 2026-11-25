(() => {
  // Chrome does not reinject content scripts after an extension reload.
  // Any old copy left on the tab must die quietly and ask for a refresh.
  if (typeof window.__tapworthySupercoinTeardown === 'function') {
    try {
      window.__tapworthySupercoinTeardown();
    } catch (_error) {
      /* ignore stale teardown errors */
    }
  }

  const VERSION = '0.5.0';
  /** Master extension power (top-right). Modes below are separate. */
  const POWER_KEY = 'tapworthyExtensionPower';
  const ENABLED_KEY = 'tapworthySupercoinEnabled';
  const AUTO_CHECKOUT_KEY = 'tapworthyAutoCheckout';
  const AUTO_BUY_KEY = 'tapworthyAutoBuy';
  const AUTO_BUY_ALLOW_KEY = 'tapworthyAutoBuyAllow';
  const AUTO_BUY_CURSOR_KEY = 'tapworthyAutoBuyCursor';
  const ACTIVE_AUTO_BUY_KEY = 'tapworthyActiveAutoBuy';
  const ONBOARD_KEY = 'tapworthyOnboardedV1';
  const NOTIFY_KEY = 'tapworthyNotifyEnabled';
  const SOUND_KEY = 'tapworthyAlertSound';
  const PAUSE_UNTIL_KEY = 'tapworthyPauseUntil';
  const LAST_EVENT_KEY = 'tapworthyLastEventV1';
  const WHY_NOT_KEY = 'tapworthyWhyNotLogV1';
  const UI_TAB_KEY = 'tapworthyUiTab';
  const AUTO_BUY_API_BASE = 'https://api.tapworthy.in';
  /** User-facing name for alert-driven buy (storage key stays AutoBuy). */
  const BUY_ON_ALERT_LABEL = 'Buy on Alert';
  const MY_WATCHES_LABEL = 'My watches';
  const CHECKOUT_STAGES = [
    'idle',
    'alert',
    'offer',
    'checkout',
    'payment',
    'otp',
    'done',
    'failed',
    'cancelled',
  ];
  /**
   * Only act on buy events newer than this. Reload / toggle must not replay
   * hours-old rows from extension_auto_buy_events (looks like “alert bina trigger”).
   */
  const AUTO_BUY_FRESH_MS = 2 * 60 * 1000;
  /** Card details stay on this Flipkart tab only (localStorage). */
  const CARD_LOCAL_KEY = 'tapworthyFkCardV1';
  const LAST_STATUS_KEY = 'tapworthyProbeScanLastStatus';
  const LEGACY_STATUS_KEY = 'tapworthyWishlistLastStatus';
  const LAYOUT_KEY = 'tapworthyPanelLayout';
  /** Only one Flipkart tab should poll wishlist/probe at a time. */
  const PROBE_LEADER_KEY = 'tapworthyProbeLeaderV1';
  /** Must cover a slow wishlist+probe tick; renewed while poll is in flight. */
  const PROBE_LEADER_TTL_MS = 12_000;
  const PROBE_LEADER_HEARTBEAT_MS = 2_500;
  const TAB_ID = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 9)}`;
  const PENDING_CHECKOUT_KEY = 'tapworthyPendingCheckout';
  const CHECKOUT_ASSIST_KEY = 'tapworthyCheckoutAssist';
  const PAYMENT_OPENED_KEY = 'tapworthyPaymentOpened';
  const ADDRESS_SWITCH_KEY = 'tapworthyAddressSwitched';
  const PAYMENT_ORDER_KEY = 'tapworthyPaymentOrder';
  const WISHLIST_URL = 'https://www.flipkart.com/api/2/ugc/wishlist';
  const CONTACTS_URL = 'https://www.flipkart.com/api/1/contacts';
  const SELLERS_URL = 'https://www.flipkart.com/api/3/page/dynamic/product-sellers';
  // Same calls the yellow Buy button makes. Host prefix is the Flipkart DC.
  const BUY_CART_PATH = '/api/5/cart';
  const BUY_CHECKOUT_PATH = '/api/5/checkout?infoLevel=order_summary';
  const VIEW_CHECKOUT_URL = 'https://www.flipkart.com/viewcheckout?loginFlow=false&checkoutInitiated=true';
  /** Delay after each watch-scan finishes before the next (was 4000). */
  const POLL_MS = 1000;
  const HEARTBEAT_MS = 1500;
  const ADDRESS_CACHE_MS = 5 * 60 * 1000;
  const SERVICEABILITY_CONCURRENCY = 3;
  const PENDING_CHECKOUT_MS = 90 * 1000;
  const CHECKOUT_ASSIST_MS = 30 * 60 * 1000;
  const BUY_ALERT_MS = 5000;
  // After ExtraPe/Earnly hop lands on Flipkart, open that deal's checkout.
  const AUTO_CHECKOUT_AFTER_AFFILIATE = true;
  /**
   * Auto Pay uses Chrome debugger trusted clicks (same approach as Blinkdeal).
   * Synthetic DOM clicks are often blocked by Flipkart ("unable to place your order").
   */
  const AUTO_CLICK_PAY = true;

  let powerOn = false;
  /** Wishlist-watch mode (Config). Independent of master power. */
  let enabled = false;
  /** When on, start checkout as soon as a ready deal has a deliverable saved address. */
  let autoCheckout = false;
  let autoBuy = false;
  let autoBuyTimer = 0;
  /** @type {EventSource | null} */
  let autoBuySource = null;
  let activeAutoBuy = null;
  /** Last Buy-on-Alert attempt kept briefly so cancel can clear address-fail / banner-fail copy. */
  let lastAutoBuyNotice = null;
  /** Empty Set = watch none (new default). null = watch all. */
  let autoBuyAllow = new Set();
  let autoBuyCatalogue = [];
  const seenAutoBuyIds = new Set();
  let lastAutoBuyCancel = null;
  let notifyEnabled = false;
  let alertSoundOn = false;
  let pauseUntil = 0;
  let checkoutStage = 'idle';
  let checkoutStageDetail = '';
  let lastEventCard = null;
  /** @type {{ at: number, reason: string, productId?: string, title?: string }[]} */
  let whyNotLog = [];
  let uiTab = 'listen';
  let onboarded = false;
  let stageEl = null;
  let lastEventEl = null;
  let whyNotEl = null;
  let busy = false;
  let abortWork = false;
  let dead = false;
  let pollTimer = 0;
  let pollInFlight = false;
  let checkoutBusy = false;
  /** Product ids already auto-started this session (avoid repeat fires). */
  const autoCheckoutStartedFor = new Set();
  /** First time each product became buyable this wave — earliest wins for wishlist multi. */
  const autoCheckoutAvailableAt = new Map();
  /**
   * Live >50% banner missing on this Flipkart account (pid → { until, reason, title }).
   * Stops “Ready to buy” / auto-retry spam when DB still says in stock.
   */
  const liveBannerFailByPid = new Map();
  const LIVE_BANNER_FAIL_COOLDOWN_MS = 60_000;
  /** Keep toggle feedback visible briefly so the next poll doesn’t wipe it. */
  let statusHoldUntil = 0;
  let paymentCardFillBusy = false;
  let paymentCardFillDone = false;
  let paymentCardTimer = 0;
  let paymentCardOptionClickedAt = 0;
  /** Last Flipkart Pay/checkout API failure captured by MAIN-world pay-probe.js */
  let lastPayProbe = null;
  /** FlashCart-style fkpay (skip Flipkart Pay button UI). */
  let fkpayBusy = false;
  let fkpayDone = false;
  let statusBusyTimer = 0;
  let statusBusyBase = '';
  let statusBusyPhase = 0;
  let isProbeLeader = false;
  let forceProbeClaim = false;
  let probeLeaderHeartbeatTimer = 0;
  let statusEl = null;
  let powerEl = null;
  let switchEl = null;
  let autoCheckoutEl = null;
  let autoBuyEl = null;
  let cardFormEl = null;
  let cardFormEditing = false;
  let scanEl = null;
  let readyEl = null;
  let rootEl = null;
  let collapseEl = null;
  let panelTop = null;
  let panelLeft = null;
  let panelCollapsed = false;
  let onResize = null;
  let heartbeatTimer = 0;
  let lastReadyIds = [];
  let lastReadyItems = [];
  let savedAddressesCache = null;
  let savedAddressesAt = 0;
  let addressResolveToken = 0;
  let addressResolveInFlight = false;
  let lastSeenPath = '';
  let audioCtx = null;
  let buyAlertTimer = 0;
  let deliverHereTimer = 0;
  let deliverHereAttempts = 0;
  let continueTimer = 0;
  let continueAttempts = 0;
  let paymentHoldTimer = 0;
  let paymentHoldChecks = 0;
  let continueClicked = false;
  let addressSwitchTried = false;
  let addressSwitchPromise = null;
  let addressSwitchGen = 0;
  let resumeInFlight = false;
  let affiliateReferrerPid = '';
  let navigatingToBuy = false;
  let landingWatch = null;
  let landingOfferedPid = '';
  let romeDc = '2';
  const serviceabilityCache = new Map();
  const listingIdCache = new Map();

  function extensionAlive() {
    if (dead) return false;
    try {
      // chrome.runtime.id can still be set after the context dies.
      // getURL throws "Extension context invalidated" in that state.
      if (!chrome || !chrome.runtime || !chrome.runtime.id) return false;
      chrome.runtime.getURL('');
      return true;
    } catch (_error) {
      return false;
    }
  }

  function isContextError(error) {
    const message = error instanceof Error ? error.message : String(error || '');
    return /Extension context invalidated|context invalidated/i.test(message);
  }

  function stopStatusBusyAnim() {
    if (statusBusyTimer) {
      clearInterval(statusBusyTimer);
      statusBusyTimer = 0;
    }
    statusBusyBase = '';
    statusBusyPhase = 0;
  }

  function paintBusyStatus(text, phase) {
    if (!statusEl) return;
    const dots = '.'.repeat((phase % 3) + 1);
    const body = escapeHtml(String(text || '')).replace(/\n/g, '<br>');
    statusEl.className = 'tsc-status busy';
    statusEl.innerHTML = `
      <div class="tsc-busy-row">
        <span class="tsc-spinner" aria-hidden="true"></span>
        <div class="tsc-busy-copy">
          <div class="tsc-busy-text">${body}</div>
          <div class="tsc-busy-pulse">Working${dots} this can take a few seconds</div>
        </div>
      </div>
    `;
  }

  function setStatus(text, tone) {
    if (!statusEl) return;
    stopStatusBusyAnim();
    if (tone === 'busy') {
      statusBusyBase = String(text || '');
      paintBusyStatus(statusBusyBase, 0);
      statusBusyTimer = window.setInterval(() => {
        if (dead || !statusEl) {
          stopStatusBusyAnim();
          return;
        }
        statusBusyPhase = (statusBusyPhase + 1) % 3;
        paintBusyStatus(statusBusyBase, statusBusyPhase);
      }, 650);
      return;
    }
    statusEl.className = tone ? `tsc-status ${tone}` : 'tsc-status';
    statusEl.textContent = text;
  }

  function isPaused() {
    return Number(pauseUntil) > Date.now();
  }

  function listeningActive() {
    return Boolean(powerOn && !isPaused() && (autoBuy || autoCheckout));
  }

  function stageLabel(stage) {
    switch (stage) {
      case 'alert': return 'Alert received';
      case 'offer': return 'Checking offer';
      case 'checkout': return 'Opening checkout';
      case 'payment': return 'Payment';
      case 'otp': return 'Enter OTP';
      case 'done': return 'Ready for OTP';
      case 'failed': return 'Couldn’t buy';
      case 'cancelled': return 'Alert cancelled';
      default: return 'Listening';
    }
  }

  function setCheckoutStage(stage, detail) {
    const next = CHECKOUT_STAGES.includes(stage) ? stage : 'idle';
    checkoutStage = next;
    checkoutStageDetail = String(detail || '').trim();
    renderStageStrip();
    publishUiSnapshot();
  }

  function renderStageStrip() {
    if (!stageEl) return;
    const steps = ['alert', 'offer', 'checkout', 'payment', 'otp'];
    const activeIdx = steps.indexOf(checkoutStage === 'done' ? 'otp' : checkoutStage);
    const failed = checkoutStage === 'failed' || checkoutStage === 'cancelled';
    stageEl.innerHTML = `
      <div class="tsc-stage-head">
        <b>${stageLabel(checkoutStage)}</b>
        <small>${checkoutStageDetail || (listeningActive() ? watchingSummary() : 'Turn Listening on when ready')}</small>
      </div>
      <div class="tsc-stage-track" role="list">
        ${steps.map((id, i) => {
          let cls = 'tsc-stage-dot';
          if (failed && i === Math.max(0, activeIdx)) cls += ' bad';
          else if (activeIdx >= 0 && i < activeIdx) cls += ' done';
          else if (activeIdx >= 0 && i === activeIdx) cls += ' on';
          return `<span class="${cls}" title="${stageLabel(id)}" role="listitem"></span>`;
        }).join('')}
      </div>
    `;
    stageEl.hidden = false;
  }

  function watchingSummary() {
    if (isPaused()) {
      const mins = Math.max(1, Math.ceil((pauseUntil - Date.now()) / 60000));
      return `Paused · ${mins}m left`;
    }
    if (!powerOn) return 'Extension off';
    if (autoBuy) {
      const n = autoBuyAllow === null
        ? autoBuyCatalogue.length
        : autoBuyAllow.size;
      if (!n) return `${MY_WATCHES_LABEL}: pick deals to buy`;
      return autoBuyAllow === null
        ? `Watching all ${autoBuyCatalogue.length || ''} deals`.trim()
        : `Watching ${n} deal${n === 1 ? '' : 's'}`;
    }
    if (autoCheckout) return 'Wishlist Auto-checkout on';
    return 'Pick Auto-buy my watches or Wishlist';
  }

  function pushWhyNot(reason, meta) {
    const row = {
      at: Date.now(),
      reason: String(reason || '').trim() || 'Skipped',
      productId: meta && meta.productId ? String(meta.productId) : '',
      title: meta && meta.title ? String(meta.title) : '',
    };
    whyNotLog = [row, ...whyNotLog].slice(0, 5);
    storageSet('local', { [WHY_NOT_KEY]: whyNotLog }).catch(() => undefined);
    renderWhyNot();
  }

  function renderWhyNot() {
    if (!whyNotEl) return;
    if (!whyNotLog.length) {
      whyNotEl.innerHTML = '<div class="tsc-why-empty">No skipped alerts yet.</div>';
      return;
    }
    whyNotEl.innerHTML = whyNotLog.map((row) => {
      const when = new Date(row.at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
      const title = row.title || row.productId || 'Deal';
      return `<div class="tsc-why-row"><b>${when}</b> <span>${escapeHtml(title)}</span><small>${escapeHtml(row.reason)}</small></div>`;
    }).join('');
  }

  function escapeHtml(value) {
    return String(value || '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function rememberLastEvent(card) {
    lastEventCard = card;
    storageSet('local', { [LAST_EVENT_KEY]: card }).catch(() => undefined);
    renderLastEvent();
    publishUiSnapshot();
  }

  function renderLastEvent() {
    if (!lastEventEl) return;
    if (!lastEventCard) {
      lastEventEl.hidden = true;
      lastEventEl.innerHTML = '';
      return;
    }
    lastEventEl.hidden = false;
    const when = new Date(lastEventCard.at || Date.now()).toLocaleTimeString([], {
      hour: '2-digit',
      minute: '2-digit',
    });
    lastEventEl.innerHTML = `
      <div class="tsc-last-event-head">Last alert · ${when}</div>
      <b>${escapeHtml(lastEventCard.title || lastEventCard.productId || 'Deal')}</b>
      <small>${escapeHtml(lastEventCard.outcome || '')}</small>
    `;
  }

  function expandPanelForAlert() {
    if (!rootEl || !panelCollapsed) return;
    panelCollapsed = false;
    applyLayout();
    saveLayout();
  }

  function maybeNotify(title, body) {
    if (!notifyEnabled || typeof Notification === 'undefined') return;
    if (Notification.permission !== 'granted') return;
    try {
      const n = new Notification(title || 'Tapworthy', {
        body: body || '',
        silent: !alertSoundOn,
        tag: 'tapworthy-alert',
      });
      setTimeout(() => {
        try { n.close(); } catch (_e) {}
      }, 8000);
    } catch (_e) {}
    if (alertSoundOn) playBuyReadySound();
  }

  async function requestNotifyPermission() {
    if (typeof Notification === 'undefined') return false;
    if (Notification.permission === 'granted') {
      notifyEnabled = true;
      await storageSet('local', { [NOTIFY_KEY]: true });
      return true;
    }
    if (Notification.permission === 'denied') return false;
    const result = await Notification.requestPermission();
    notifyEnabled = result === 'granted';
    await storageSet('local', { [NOTIFY_KEY]: notifyEnabled });
    return notifyEnabled;
  }

  async function setPauseForMs(ms) {
    pauseUntil = Date.now() + Math.max(0, Number(ms) || 0);
    await storageSet('local', { [PAUSE_UNTIL_KEY]: pauseUntil });
    if (isPaused()) {
      pauseWorkers();
      setCheckoutStage('idle', watchingSummary());
      await rememberStatus(`Paused for 1 hour.\nYour ${MY_WATCHES_LABEL} stay saved.`, '', { force: true });
    } else {
      abortWork = false;
      if (powerOn) await resumeActiveMode();
      await rememberStatus(watchingSummary(), 'ok', { force: true });
    }
    renderListenChrome();
    publishUiSnapshot();
  }

  function publishUiSnapshot() {
    storageSet('local', {
      tapworthyUiSnapshot: {
        version: VERSION,
        powerOn,
        autoBuy,
        autoCheckout,
        paused: isPaused(),
        pauseUntil,
        stage: checkoutStage,
        stageDetail: checkoutStageDetail,
        watching: watchingSummary(),
        watchCount: autoBuyAllow === null
          ? (autoBuyCatalogue.length || null)
          : autoBuyAllow.size,
        lastEvent: lastEventCard,
        at: Date.now(),
      },
    }).catch(() => undefined);
  }

  function switchUiTab(tab) {
    uiTab = tab === 'checkout' || tab === 'help' ? tab : 'listen';
    storageSet('local', { [UI_TAB_KEY]: uiTab }).catch(() => undefined);
    const root = rootEl;
    if (!root) return;
    root.querySelectorAll('[data-tsc-tab]').forEach((btn) => {
      btn.classList.toggle('on', btn.getAttribute('data-tsc-tab') === uiTab);
    });
    root.querySelectorAll('[data-tsc-panel]').forEach((panel) => {
      panel.hidden = panel.getAttribute('data-tsc-panel') !== uiTab;
    });
  }

  function renderListenChrome() {
    const pill = document.getElementById('tsc-state-pill');
    const hint = document.getElementById('tsc-state-hint');
    if (pill) {
      if (isPaused()) {
        pill.textContent = 'Paused';
        pill.className = 'tsc-pill warn';
      } else if (listeningActive()) {
        pill.textContent = 'Listening';
        pill.className = 'tsc-pill on';
      } else if (powerOn) {
        pill.textContent = 'On';
        pill.className = 'tsc-pill';
      } else {
        pill.textContent = 'Off';
        pill.className = 'tsc-pill';
      }
    }
    if (hint) hint.textContent = watchingSummary();
    const pauseBtn = document.getElementById('tsc-pause-btn');
    if (pauseBtn) pauseBtn.textContent = isPaused() ? 'Resume now' : 'Pause 1 hour';
    renderStageStrip();
  }

  function markDead(reason) {
    if (dead) return;
    dead = true;
    abortWork = true;
    busy = false;
    stopBuyAlertLoop();
    stopDeliverHereLoop();
    stopContinueLoop();
    stopPaymentCardLoop();
    stopStatusBusyAnim();
    stopProbeScanLoop();
    if (heartbeatTimer) {
      clearInterval(heartbeatTimer);
      heartbeatTimer = 0;
    }
    setStatus(
      reason || 'Extension was reloaded. Refresh this Flipkart tab to continue.',
      'bad',
    );
    if (powerEl) powerEl.disabled = true;
    if (switchEl) switchEl.disabled = true;
    if (scanEl) scanEl.disabled = true;
    clearReady();
    const hint = document.getElementById('tsc-state-hint');
    if (hint) hint.textContent = 'Refresh this tab';
  }

  // Promise form only. Passing a callback still returns a Promise in current
  // Chrome, and that extra Promise rejects uncaught with
  // "Extension context invalidated" (the extensions error page).
  function storageGet(area, defaults) {
    return new Promise(resolve => {
      let settled = false;
      const finish = (value) => {
        if (settled) return;
        settled = true;
        resolve(value);
      };
      try {
        if (!extensionAlive()) {
          markDead();
          finish(defaults);
          return;
        }
        const pending = chrome.storage[area].get(defaults);
        pending.then(
          (data) => finish(data || defaults),
          (error) => {
            if (isContextError(error)) markDead();
            finish(defaults);
          },
        );
      } catch (error) {
        if (isContextError(error)) markDead();
        finish(defaults);
      }
    });
  }

  function storageSet(area, values) {
    return new Promise(resolve => {
      let settled = false;
      const finish = (value) => {
        if (settled) return;
        settled = true;
        resolve(value);
      };
      try {
        if (!extensionAlive()) {
          markDead();
          finish(false);
          return;
        }
        const pending = chrome.storage[area].set(values);
        pending.then(
          () => finish(true),
          (error) => {
            if (isContextError(error)) markDead();
            finish(false);
          },
        );
      } catch (error) {
        if (isContextError(error)) markDead();
        finish(false);
      }
    });
  }

  async function readPowerPreference() {
    const synced = await storageGet('sync', { [POWER_KEY]: null });
    if (typeof synced[POWER_KEY] === 'boolean') return synced[POWER_KEY];
    const local = await storageGet('local', { [POWER_KEY]: null });
    if (typeof local[POWER_KEY] === 'boolean') return local[POWER_KEY];
    return null;
  }

  async function writePowerPreference(value) {
    const payload = { [POWER_KEY]: value === true };
    const [syncOk, localOk] = await Promise.all([
      storageSet('sync', payload),
      storageSet('local', payload),
    ]);
    return syncOk || localOk;
  }

  async function readEnabledPreference() {
    const synced = await storageGet('sync', { [ENABLED_KEY]: null });
    if (typeof synced[ENABLED_KEY] === 'boolean') return synced[ENABLED_KEY];
    const local = await storageGet('local', { [ENABLED_KEY]: null });
    if (typeof local[ENABLED_KEY] === 'boolean') return local[ENABLED_KEY];
    return false;
  }

  async function writeEnabledPreference(value) {
    const payload = { [ENABLED_KEY]: value === true };
    const [syncOk, localOk] = await Promise.all([
      storageSet('sync', payload),
      storageSet('local', payload),
    ]);
    return syncOk || localOk;
  }

  async function readAutoBuyPreference() {
    const synced = await storageGet('sync', { [AUTO_BUY_KEY]: null });
    if (typeof synced[AUTO_BUY_KEY] === 'boolean') return synced[AUTO_BUY_KEY];
    const local = await storageGet('local', { [AUTO_BUY_KEY]: null });
    if (typeof local[AUTO_BUY_KEY] === 'boolean') return local[AUTO_BUY_KEY];
    return false;
  }

  async function writeAutoBuyPreference(value) {
    const payload = { [AUTO_BUY_KEY]: value === true };
    const [syncOk, localOk] = await Promise.all([
      storageSet('sync', payload),
      storageSet('local', payload),
    ]);
    return syncOk || localOk;
  }

  async function readAutoCheckoutPreference() {
    const synced = await storageGet('sync', { [AUTO_CHECKOUT_KEY]: null });
    if (typeof synced[AUTO_CHECKOUT_KEY] === 'boolean') return synced[AUTO_CHECKOUT_KEY];
    const local = await storageGet('local', { [AUTO_CHECKOUT_KEY]: null });
    if (typeof local[AUTO_CHECKOUT_KEY] === 'boolean') return local[AUTO_CHECKOUT_KEY];
    return false;
  }

  async function writeAutoCheckoutPreference(value) {
    const payload = { [AUTO_CHECKOUT_KEY]: value === true };
    const [syncOk, localOk] = await Promise.all([
      storageSet('sync', payload),
      storageSet('local', payload),
    ]);
    return syncOk || localOk;
  }

  function autoCheckoutWatchStatus() {
    const card = readSavedCard();
    const cardNote = card && card.number
      ? `\nCard ending ${card.number.slice(-4)} is ready on this device.`
      : '\nSave a card below first — then turn auto-checkout on.';
    return `Auto-checkout on (only this mode).\nAdd deals to your Flipkart wishlist — we’ll open payment when one goes live.${cardNote}`;
  }

  async function shutdownWishlistWatch() {
    if (!enabled) {
      renderSwitch();
      renderScan();
      return;
    }
    await writeEnabledPreference(false);
    enabled = false;
    abortWork = true;
    stopProbeScanLoop();
    busy = false;
    pollInFlight = false;
    landingOfferedPid = '';
    landingWatch = null;
    await releaseProbeLeadership();
    clearReady();
    clearPendingCheckout();
    renderSwitch();
    renderScan();
  }

  async function shutdownAutoCheckout() {
    if (!autoCheckout) {
      renderAutoCheckout();
      return;
    }
    await writeAutoCheckoutPreference(false);
    autoCheckout = false;
    autoCheckoutStartedFor.clear();
    autoCheckoutAvailableAt.clear();
    renderAutoCheckout();
  }

  async function shutdownAutoBuy() {
    if (!autoBuy) {
      renderAutoBuy();
      return;
    }
    await writeAutoBuyPreference(false);
    autoBuy = false;
    stopAutoBuyLoop();
    activeAutoBuy = null;
    lastAutoBuyNotice = null;
    rememberActiveAutoBuy();
    renderAutoBuy();
  }

  async function exclusiveMode(mode) {
    if (mode !== 'watch') await shutdownWishlistWatch();
    if (mode !== 'autoCheckout') await shutdownAutoCheckout();
    if (mode !== 'autoBuy') await shutdownAutoBuy();
  }

  function pauseWorkers() {
    abortWork = true;
    stopProbeScanLoop();
    stopAutoBuyLoop();
    stopPaymentCardLoop();
    stopContinueLoop();
    stopDeliverHereLoop();
    stopPaymentHold();
    busy = false;
    pollInFlight = false;
    checkoutBusy = false;
    navigatingToBuy = false;
    releaseProbeLeadership().catch(() => undefined);
    clearReady();
  }

  function modeNeedsPowerStatus(modeLabel) {
    return `${modeLabel} selected.\nTurn the top-right switch on to run it.`;
  }

  async function resumeActiveMode() {
    if (!powerOn || dead) return;
    if (isPaused()) {
      pauseWorkers();
      renderListenChrome();
      await rememberStatus(watchingSummary(), '', { force: true });
      return;
    }
    abortWork = false;
    if (autoBuy) {
      startAutoBuyLoop();
      setCheckoutStage('idle', watchingSummary());
      await rememberStatus(
        `${watchingSummary()}.\nListening for Tapworthy alerts. OTP stays yours.`,
        'ok',
        { force: true },
      );
      renderListenChrome();
      return;
    }
    if (autoCheckout) {
      startProbeScanLoop(true);
      setCheckoutStage('idle', watchingSummary());
      await rememberStatus(autoCheckoutWatchStatus(), 'ok', { force: true });
      maybeAutoCheckout();
      renderListenChrome();
      return;
    }
    setCheckoutStage('idle', watchingSummary());
    await rememberStatus(
      `Extension on.\nTurn on Auto-buy my watches and pick ${MY_WATCHES_LABEL}.`,
      '',
      { force: true },
    );
    renderListenChrome();
  }

  function readSavedCard() {
    try {
      const raw = localStorage.getItem(CARD_LOCAL_KEY);
      if (!raw) return null;
      const parsed = JSON.parse(raw);
      if (!parsed || typeof parsed !== 'object') return null;
      const number = String(parsed.number || '').replace(/\D/g, '');
      const expiry = String(parsed.expiry || '').trim();
      const cvv = String(parsed.cvv || '').replace(/\D/g, '');
      if (number.length < 12 || !expiry || cvv.length < 3) return null;
      return { number, expiry, cvv };
    } catch (_error) {
      return null;
    }
  }

  function writeSavedCard(card) {
    const number = String(card && card.number || '').replace(/\D/g, '');
    const expiry = String(card && card.expiry || '').trim();
    const cvv = String(card && card.cvv || '').replace(/\D/g, '');
    if (number.length < 12 || !expiry || cvv.length < 3) {
      throw new Error('Enter a valid card number, expiry, and CVV.');
    }
    localStorage.setItem(CARD_LOCAL_KEY, JSON.stringify({ number, expiry, cvv, at: Date.now() }));
    return { number, expiry, cvv };
  }

  function clearSavedCard() {
    try {
      localStorage.removeItem(CARD_LOCAL_KEY);
    } catch (_error) {
      /* ignore */
    }
  }

  function maskCardNumber(number) {
    const digits = String(number || '').replace(/\D/g, '');
    if (digits.length < 4) return '••••';
    return `•••• •••• •••• ${digits.slice(-4)}`;
  }

  function setNativeInputValue(input, value) {
    if (!input) return;
    const proto = input instanceof HTMLTextAreaElement
      ? HTMLTextAreaElement.prototype
      : HTMLInputElement.prototype;
    const desc = Object.getOwnPropertyDescriptor(proto, 'value');
    if (desc && desc.set) desc.set.call(input, value);
    else input.value = value;
    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.dispatchEvent(new Event('change', { bubbles: true }));
    input.dispatchEvent(new Event('blur', { bubbles: true }));
  }

  function visibleEl(el) {
    if (!el || !(el instanceof Element)) return false;
    const style = window.getComputedStyle(el);
    if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') return false;
    const rect = el.getBoundingClientRect();
    return rect.width > 2 && rect.height > 2;
  }

  function clickLikeUser(el) {
    if (!el) return false;
    try {
      el.scrollIntoView({ block: 'center', inline: 'nearest' });
    } catch (_error) {
      /* ignore */
    }
    const rect = el.getBoundingClientRect();
    const x = Math.round(rect.left + Math.min(Math.max(rect.width / 2, 8), 40));
    const y = Math.round(rect.top + Math.min(Math.max(rect.height / 2, 8), 24));
    const base = {
      bubbles: true,
      cancelable: true,
      view: window,
      clientX: x,
      clientY: y,
      screenX: x,
      screenY: y,
      button: 0,
      buttons: 1,
      pointerId: 1,
      pointerType: 'mouse',
      isPrimary: true,
    };
    try {
      el.dispatchEvent(new PointerEvent('pointerdown', base));
      el.dispatchEvent(new PointerEvent('pointerup', { ...base, buttons: 0 }));
    } catch (_error) {
      /* older engines */
    }
    el.dispatchEvent(new MouseEvent('mousedown', base));
    el.dispatchEvent(new MouseEvent('mouseup', { ...base, buttons: 0 }));
    el.dispatchEvent(new MouseEvent('click', { ...base, buttons: 0 }));
    try {
      const top = document.elementFromPoint(x, y);
      if (top && top !== el && el.contains(top) && typeof top.click === 'function') {
        top.click();
      }
    } catch (_error) {
      /* ignore */
    }
    if (typeof el.click === 'function') el.click();
    return true;
  }

  /** Single activation for Flipkart payment accordion/rail — multi-click toggles closed again. */
  function activatePaymentOption(el) {
    if (!el) return false;
    try {
      el.scrollIntoView({ block: 'center', inline: 'nearest' });
    } catch (_error) {
      /* ignore */
    }
    if (typeof el.click === 'function') {
      el.click();
      return true;
    }
    el.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, view: window }));
    return true;
  }

  function paymentDocs() {
    const docs = [document];
    for (const frame of Array.from(document.querySelectorAll('iframe'))) {
      try {
        if (frame.contentDocument) docs.push(frame.contentDocument);
      } catch (_error) {
        /* cross-origin */
      }
    }
    return docs;
  }

  function resolveClickablePaymentRow(node) {
    let best = null;
    let el = node;
    for (let depth = 0; depth < 10 && el; depth += 1) {
      const role = el.getAttribute && el.getAttribute('role');
      const tag = el.tagName;
      const rect = el.getBoundingClientRect();
      const cls = String(el.className || '');

      // Revamped Flipkart payments: AccordionItem header is the real click target.
      // Only accept mid-height headers — not the expanded Saved Cards panel.
      // Prefer the inner node with onclick — container.click() often no-ops.
      if (/AccordionItem-module_container/i.test(cls) && rect.height >= 40 && rect.height <= 160) {
        const withHandler = Array.from(el.querySelectorAll('div, span, button, a')).find((child) => {
          if (typeof child.onclick !== 'function') return false;
          const cr = child.getBoundingClientRect();
          return cr.width > 80 && cr.height >= 36 && cr.height <= 200;
        });
        return withHandler || el;
      }

      if (tag === 'BUTTON' || tag === 'A' || tag === 'LABEL' || role === 'button' || role === 'radio' || role === 'tab') {
        return el;
      }
      if (tag === 'INPUT' && el.type === 'radio') {
        return el.closest('label') || el;
      }

      // Direct-child radio only. Deep querySelector on shared parents steals
      // SAVED_CARD_0 when resolving "Credit / Debit / ATM Card" accordion rows.
      const childRadio = Array.from(el.children || []).find((child) => {
        if (!child || !child.matches) return false;
        if (child.matches('input[type="radio"]')) return true;
        return child.matches('label') && Boolean(child.querySelector('input[type="radio"]'));
      });
      if (childRadio) {
        const radio = childRadio.matches('input[type="radio"]')
          ? childRadio
          : childRadio.querySelector('input[type="radio"]');
        if (radio) return radio.closest('label') || radio;
      }

      // Header wrappers often expose an onclick (Flipkart accordion).
      if (typeof el.onclick === 'function' && rect.width > 100 && rect.height >= 36 && rect.height <= 200) {
        return el;
      }

      // Left payment-method rail rows are usually mid-width / mid-height.
      if (rect.width > 160 && rect.width < 560 && rect.height >= 40 && rect.height <= 160) {
        best = el;
      }
      el = el.parentElement;
    }
    return best || node;
  }

  function firstLineText(node) {
    const raw = String(node && node.innerText || '');
    const line = raw.split('\n').map(s => s.trim()).find(Boolean) || '';
    return line.replace(/\s+/g, ' ').trim();
  }

  function isInsideTapworthyUi(node) {
    return Boolean(node && typeof node.closest === 'function' && node.closest('#tapworthy-supercoin-root'));
  }

  function findCreditDebitOption() {
    const titleRe = /^credit\s*\/\s*debit(?:\s*\/\s*atm)?(?:\s*card)?$/i;
    const softRe = /credit\s*\/\s*debit(?:\s*\/\s*atm)?(?:\s*card)?/i;
    const rbiHint = /add and secure cards|rbi guidelines/i;
    const nodes = Array.from(document.querySelectorAll(
      'button, [role="button"], label, div, span, li, a, p, h1, h2, h3, h4, section, b, strong',
    ));
    const candidates = [];
    for (const node of nodes) {
      if (!visibleEl(node) || isInsideTapworthyUi(node)) continue;
      const first = firstLineText(node);
      const full = String(node.innerText || '').replace(/\s+/g, ' ').trim();
      if (!first || first.length > 120) continue;
      const titleHit = titleRe.test(first) || softRe.test(first);
      const rbiHit = rbiHint.test(full) && softRe.test(full);
      if (!titleHit && !rbiHit) continue;
      // Skip giant wrappers that also contain UPI / COD etc.
      if (/upi|cash on delivery|gift card|recommended for you|price details|saved cards/i.test(full)
        && !titleRe.test(first)
        && !(rbiHit && full.length < 140)) {
        continue;
      }
      const clickTarget = resolveClickablePaymentRow(node);
      if (!clickTarget || !visibleEl(clickTarget) || isInsideTapworthyUi(clickTarget)) continue;
      // Never "open Credit/Debit" by clicking a saved-card radio.
      if (clickTarget.tagName === 'INPUT' && clickTarget.type === 'radio') continue;
      if (/SAVED_CARD/i.test(String(clickTarget.id || clickTarget.getAttribute?.('aria-label') || ''))) continue;
      const rect = clickTarget.getBoundingClientRect();
      const cls = String(clickTarget.className || '');
      // Prefer left payment rail / accordion, not the center panel.
      const leftBonus = rect.left < Math.min(520, window.innerWidth * 0.48) ? 80 : -40;
      const titleBonus = titleRe.test(first) ? 70 : (softRe.test(first) ? 40 : 15);
      const rbiBonus = rbiHit ? 35 : 0;
      const shortBonus = Math.max(0, 60 - first.length);
      const sizeBonus = rect.width > 140 && rect.height >= 36 && rect.height <= 180 ? 25 : 0;
      const accordionBonus = /AccordionItem-module_container/i.test(cls) ? 60 : 0;
      candidates.push({
        clickTarget,
        score: leftBonus + titleBonus + rbiBonus + shortBonus + sizeBonus + accordionBonus,
        first,
      });
    }
    candidates.sort((a, b) => b.score - a.score);
    return candidates[0] ? candidates[0].clickTarget : null;
  }

  function findAddNewCardControl() {
    const nodes = Array.from(document.querySelectorAll('button, [role="button"], a, span, div, label, p, b'));
    for (const node of nodes) {
      if (!visibleEl(node) || isInsideTapworthyUi(node)) continue;
      const text = firstLineText(node);
      if (!/^(add\s+(a\s+)?new\s+card|enter\s+card\s+details|add\s+card|add\s+and\s+secure)/i.test(text)
        && !/^add\s+(a\s+)?new\s+card$/i.test(text)) {
        continue;
      }
      if (/add and secure cards as per rbi/i.test(text)) continue; // rail subtitle, not form CTA
      return resolveClickablePaymentRow(node);
    }
    return null;
  }

  /** Saved Flipkart card UI: CVV (+ Pay) only — no number/expiry form. */
  function isSavedCardCvvOnlyMode() {
    const numberInput = findBestCardInput('number');
    const expiryInput = findBestCardInput('expiry');
    const cvvInput = findBestCardInput('cvv');
    return Boolean(cvvInput && (!numberInput || !expiryInput));
  }

  function isRecommendedSavedCardMode() {
    const body = String(document.body && document.body.innerText || '');
    if (!/recommended for you/i.test(body)) return false;
    return isSavedCardCvvOnlyMode();
  }

  function wantsPaymentCardAssist() {
    // Master power must be on — mode selected alone must not auto-fill / Pay.
    return Boolean(powerOn && (autoCheckout || autoBuy));
  }

  function cardLast4(number) {
    const digits = String(number || '').replace(/\D/g, '');
    return digits.length >= 4 ? digits.slice(-4) : '';
  }

  /** Flipkart shows saved cards like "Axis Bank Credit Card • 5808". */
  function findFlipkartSavedCardLast4NearPay() {
    const pay = findPayButton();
    const roots = [];
    if (pay && !isInsideTapworthyUi(pay)) {
      let el = pay.parentElement;
      for (let i = 0; i < 8 && el; i += 1) {
        if (!isInsideTapworthyUi(el)) roots.push(el);
        el = el.parentElement;
      }
    }
    // Prefer Flipkart payment column — never scrape our panel (it shows our last4).
    const main = document.querySelector('#container') || document.querySelector('body > div') || document.body;
    if (main && !isInsideTapworthyUi(main)) roots.push(main);
    const seen = new Set();
    const ourRoot = document.getElementById('tapworthy-supercoin-root');
    for (const root of roots) {
      if (!root || seen.has(root)) continue;
      seen.add(root);
      let text = String(root.innerText || '');
      if (ourRoot && root.contains(ourRoot)) {
        const panelText = String(ourRoot.innerText || '');
        if (panelText) text = text.split(panelText).join(' ');
      }
      const matches = text.match(/(?:••••?\s*|•\s*|card\s*[•·\-:]?\s*)(\d{4})\b/gi) || [];
      for (const m of matches) {
        const digits = String(m).replace(/\D/g, '');
        if (digits.length === 4) return digits;
      }
      const loose = text.match(/\b(\d{4})\b/g) || [];
      for (const m of loose) {
        // Prefer digits next to "card" / bullet in the same chunk.
        if (new RegExp(`(?:card|•|·).{0,12}${m}|${m}.{0,8}(?:cvv|pay)`, 'i').test(text)) {
          return m;
        }
      }
    }
    return '';
  }

  function findSavedCardRowByLast4(last4) {
    if (!last4) return null;
    const re = new RegExp(`(?:card\\s*)?(?:•|·|-)?\\s*${last4}\\b`, 'i');
    const nodes = Array.from(document.querySelectorAll('button, [role="button"], label, div, span, li, a'));
    const candidates = [];
    for (const node of nodes) {
      if (!visibleEl(node) || isInsideTapworthyUi(node)) continue;
      const text = String(node.innerText || '').replace(/\s+/g, ' ').trim();
      if (!text || text.length > 160 || !re.test(text)) continue;
      if (/price details|total amount|upi|cash on delivery/i.test(text)) continue;
      const clickTarget = resolveClickablePaymentRow(node);
      if (!clickTarget || isInsideTapworthyUi(clickTarget)) continue;
      const rect = clickTarget.getBoundingClientRect();
      candidates.push({
        clickTarget,
        score: Math.max(0, 120 - text.length) + (rect.width > 120 && rect.height >= 36 ? 20 : 0),
      });
    }
    candidates.sort((a, b) => b.score - a.score);
    return candidates[0] ? candidates[0].clickTarget : null;
  }

  async function tryPayWithSavedCard(card) {
    if (!isSavedCardCvvOnlyMode()) return false;
    const want = cardLast4(card.number);
    if (!want) return false;

    const row = findSavedCardRowByLast4(want);
    if (row) {
      clickLikeUser(row);
      await new Promise(resolve => setTimeout(resolve, 500));
    }

    const shown = findFlipkartSavedCardLast4NearPay();
    if (shown && shown !== want) {
      setStatus(
        `Flipkart’s saved card • ${shown} ≠ your card • ${want}.\nOpening Credit / Debit to use your card…`,
        'busy',
      );
      return false;
    }
    // Prefer an explicit last4 match. If scrape fails but we already found/clicked
    // our saved-card row (or only CVV is on screen after that click), fill CVV.
    if (!shown && !row) {
      return false;
    }

    const cvvInput = findBestCardInput('cvv');
    if (!cvvInput) return false;

    setStatus(
      shown
        ? `Saved card • ${want} already on Flipkart.\nFilling CVV…`
        : `Saved card selected.\nFilling CVV for • ${want}…`,
      'busy',
    );
    setNativeInputValue(cvvInput, card.cvv);
    await new Promise(resolve => setTimeout(resolve, 700));
    return maybeClickPayAfterFill();
  }

  async function tryPayWithRecommendedSavedCard(card) {
    return tryPayWithSavedCard(card);
  }

  function scoreCardInput(input, kind) {
    const blob = [
      input.name,
      input.id,
      input.placeholder,
      input.getAttribute('aria-label'),
      input.getAttribute('autocomplete'),
      input.className,
      input.getAttribute('data-testid'),
    ].join(' ').toLowerCase();
    if (kind === 'number') {
      if (/card.?number|cc-number|cardnumber|enter.?card|pan/.test(blob)) return 10;
      if (input.autocomplete === 'cc-number') return 12;
      if (input.inputMode === 'numeric' && (input.maxLength === 16 || input.maxLength === 19 || input.maxLength === 23)) return 4;
      return 0;
    }
    if (kind === 'expiry') {
      if (/expir|mm\s*\/\s*yy|valid.?thru|validity/.test(blob)) return 10;
      if (input.autocomplete === 'cc-exp' || input.autocomplete === 'cc-exp-month') return 12;
      if (/^(mm\s*\/\s*yy|mm\/yy)$/i.test(String(input.placeholder || '').trim())) return 9;
      return 0;
    }
    if (kind === 'cvv') {
      if (/cvv|cvc|security.?code|cc-csc/.test(blob)) return 10;
      if (input.autocomplete === 'cc-csc') return 12;
      if (input.maxLength === 3 || input.maxLength === 4) return 3;
      return 0;
    }
    return 0;
  }

  function findBestCardInput(kind) {
    const inputs = [];
    for (const doc of paymentDocs()) {
      inputs.push(...Array.from(doc.querySelectorAll('input, textarea')));
    }
    return inputs
      .filter(input => visibleEl(input) && !isInsideTapworthyUi(input))
      .map(input => ({ input, score: scoreCardInput(input, kind) }))
      .filter(row => row.score > 0)
      .sort((a, b) => b.score - a.score)[0]?.input || null;
  }

  function findPayButton() {
    const buttons = [];
    for (const doc of paymentDocs()) {
      buttons.push(...Array.from(doc.querySelectorAll('button, [role="button"], a')));
    }
    for (const button of buttons) {
      if (!visibleEl(button) || button.disabled || isInsideTapworthyUi(button)) continue;
      const text = String(button.innerText || button.textContent || '').replace(/\s+/g, ' ').trim();
      if (/^pay(\s|$)|pay\s*₹|pay\s*rs|place order|pay now|complete payment/i.test(text)) {
        return button;
      }
    }
    return null;
  }

  /** Flipkart modal after blocked / failed Pay — same as 0.4.80 (includes Retry payment). */
  function flipkartOrderBlockedModal() {
    const body = String(document.body && document.body.innerText || '');
    if (!/unable to place your order|try again later|retry payment/i.test(body)) return false;
    const nodes = Array.from(document.querySelectorAll('button, [role="button"], div, span, p, h1, h2, h3'));
    for (const node of nodes) {
      if (!visibleEl(node)) continue;
      const text = String(node.innerText || '').replace(/\s+/g, ' ').trim();
      if (/unable to place your order|retry payment/i.test(text) && text.length < 120) {
        return true;
      }
    }
    return /unable to place your order/i.test(body);
  }

  function summarizePayProbe(probe) {
    if (!probe) return '';
    const body = String(probe.body || '');
    let code = '';
    const codeMatch = body.match(/"(?:errorCode|error_code|code|errorType|error_type|messageCode)"\s*:\s*"([^"]{2,80})"/i)
      || body.match(/"(?:errorMessage|error_message|message|description)"\s*:\s*"([^"]{3,160})"/i);
    if (codeMatch) code = codeMatch[1];
    if (!code && /out of stock or not deliverable/i.test(body)) {
      code = 'OOS_OR_UNDELIVERABLE_COPY';
    }
    const path = String(probe.url || '').replace(/^https?:\/\/[^/]+/i, '').slice(0, 90);
    return [
      code ? `API: ${code}` : (probe.status ? `HTTP ${probe.status}` : ''),
      path ? `→ ${path}` : '',
    ].filter(Boolean).join('\n');
  }

  function blockedPayStatus(fallback) {
    const detail = summarizePayProbe(lastPayProbe);
    if (detail) return `${fallback}\n${detail}`;
    return `${fallback}\n(no Pay API body captured — reload ext + refresh tab)`;
  }

  function installPayProbeListener() {
    window.addEventListener('message', (event) => {
      if (event.source !== window) return;
      const data = event.data;
      if (!data || data.source !== 'tsc-pay-probe') return;
      lastPayProbe = data;
      try {
        console.info('[Tapworthy pay-probe]', data.status, data.url, String(data.body || '').slice(0, 400));
      } catch (_error) {
        /* ignore */
      }
      if (!onPaymentsPage()) return;
      if (!/out of stock|undeliverable|retry payment|unable to place|PAYMENT_FAILED|INVALID_/i.test(String(data.body || ''))) {
        return;
      }
      // Surface real Flipkart reason while modal is up (don't stop loops here).
      setStatus(blockedPayStatus('Flipkart rejected Pay (API probe).'), 'bad');
    });
  }

  function findSecureCardCheckbox() {
    const inputs = [];
    for (const doc of paymentDocs()) {
      inputs.push(...Array.from(doc.querySelectorAll('input[type="checkbox"]')));
    }
    for (const input of inputs) {
      if (!visibleEl(input) && !visibleEl(input.closest('label') || input)) continue;
      const label = input.closest('label');
      const blob = [
        label && label.innerText,
        input.getAttribute('aria-label'),
        input.name,
        input.id,
        input.parentElement && input.parentElement.innerText,
      ].join(' ').toLowerCase();
      if (/secure\s+my\s+card|rbi\s+guidelines|secure.?card/i.test(blob)) {
        return input;
      }
    }
    // Label-first fallback (custom checkbox UI).
    const labels = Array.from(document.querySelectorAll('label, div, span'));
    for (const node of labels) {
      if (!visibleEl(node)) continue;
      const text = firstLineText(node);
      if (!/^secure my card as per rbi/i.test(text) && !/secure my card as per rbi guidelines/i.test(text)) {
        continue;
      }
      const box = (node.closest('label') || node).querySelector('input[type="checkbox"]')
        || node.parentElement && node.parentElement.querySelector('input[type="checkbox"]');
      if (box) return box;
      return node.closest('label') || node;
    }
    return null;
  }

  function findSecureCardYesButton() {
    const buttons = [];
    for (const doc of paymentDocs()) {
      buttons.push(...Array.from(doc.querySelectorAll('button, [role="button"], a, div, span')));
    }
    for (const button of buttons) {
      if (!visibleEl(button)) continue;
      const text = firstLineText(button);
      if (/^yes,?\s*secure my card$/i.test(text)) return resolveClickablePaymentRow(button) || button;
    }
    return null;
  }

  async function ensureRbiSecureCardConsent() {
    // New-card form: tick “Secure my card as per RBI guidelines”.
    const box = findSecureCardCheckbox();
    if (box) {
      const alreadyOn = (box instanceof HTMLInputElement)
        ? box.checked
        : /checked|selected|aria-checked="true"/i.test(
          `${box.getAttribute('aria-checked') || ''} ${box.className || ''}`,
        );
      if (!alreadyOn) {
        setStatus('Securing card (RBI)…\nTicking “Secure my card”.', 'busy');
        if (box instanceof HTMLInputElement) {
          if (!box.checked) {
            box.click();
            if (!box.checked) {
              box.checked = true;
              box.dispatchEvent(new Event('input', { bubbles: true }));
              box.dispatchEvent(new Event('change', { bubbles: true }));
            }
          }
        } else {
          const trusted = await trustedClickEl(box);
          if (!trusted) clickLikeUser(box);
        }
        await new Promise(resolve => setTimeout(resolve, 350));
      }
    }

    // First-time modal after Pay / save: “Yes, secure my card”.
    const yes = findSecureCardYesButton();
    if (yes) {
      setStatus('Securing card (RBI)…\nConfirming “Yes, secure my card”.', 'busy');
      const trusted = await trustedClickEl(yes);
      if (!trusted) clickLikeUser(yes);
      await new Promise(resolve => setTimeout(resolve, 700));
      return true;
    }
    return Boolean(box);
  }

  function markPaymentFillDone(statusText, tone) {
    paymentCardFillDone = true;
    stopPaymentCardLoop();
    setStatus(statusText, tone || 'ok');
  }

  async function trustedClickEl(el) {
    if (!el) return false;
    try {
      el.scrollIntoView({ block: 'center', inline: 'nearest' });
    } catch (_error) {
      /* ignore */
    }
    await new Promise(resolve => setTimeout(resolve, 120));
    const rect = el.getBoundingClientRect();
    if (rect.width < 2 || rect.height < 2) return false;
    const x = rect.left + Math.min(Math.max(rect.width / 2, 8), Math.max(rect.width - 8, 8));
    const y = rect.top + Math.min(Math.max(rect.height / 2, 8), Math.max(rect.height - 8, 8));
    const result = await askBackground('tapworthy.trustedClick', { x, y });
    return Boolean(result && result.ok);
  }

  /** Pay path restored from 0.4.80 — one trusted click, no Retry/Pay spam. */
  async function maybeClickPayAfterFill() {
    if (flipkartOrderBlockedModal()) {
      markPaymentFillDone(
        blockedPayStatus('Flipkart blocked placing this order.\nClose the error, refresh payment, then tap Pay yourself.'),
        'bad',
      );
      return true;
    }

    // New card: tick RBI secure checkbox before Pay (and handle Yes modal if already open).
    await ensureRbiSecureCardConsent();

    if (!AUTO_CLICK_PAY) {
      markPaymentFillDone(
        'Card details filled (RBI secure ticked if shown).\nTap Pay on Flipkart, then enter OTP.',
        'ok',
      );
      return true;
    }
    const pay = findPayButton();
    if (!pay) {
      setStatus('Card filled.\nTap Pay on Flipkart, then enter OTP.', 'busy');
      return false;
    }
    if (pay.disabled) {
      setStatus('Waiting for Pay to enable…\nFlipkart is validating the card.', 'busy');
      return false;
    }

    setStatus('Tapping Pay (trusted click)…\nEnter OTP when Flipkart asks.', 'busy');
    // Short pause so Flipkart can finish client-side validation.
    await new Promise(resolve => setTimeout(resolve, 900));
    if (flipkartOrderBlockedModal()) {
      markPaymentFillDone(
        blockedPayStatus('Flipkart blocked placing this order.\nTap Retry / Pay yourself — we stop here.'),
        'bad',
      );
      return true;
    }

    lastPayProbe = null;
    const trusted = await trustedClickEl(pay);
    if (!trusted) {
      // Fallback: synthetic click (often blocked — user can still tap Pay).
      clickLikeUser(pay);
    }
    await new Promise(resolve => setTimeout(resolve, 1200));

    // First-time RBI modal often appears right after Pay.
    await ensureRbiSecureCardConsent();
    await new Promise(resolve => setTimeout(resolve, 500));

    if (flipkartOrderBlockedModal()) {
      markPaymentFillDone(
        blockedPayStatus('Flipkart still blocked auto-Pay.\nTap Pay yourself on Flipkart, then enter OTP.'),
        'bad',
      );
      return true;
    }

    markPaymentFillDone(
      'Pay clicked.\nEnter the OTP on Flipkart to finish — we stop here.',
      'ok',
    );
    return true;
  }

  function stopPaymentCardLoop() {
    if (paymentCardTimer) {
      clearInterval(paymentCardTimer);
      paymentCardTimer = 0;
    }
    paymentCardOptionClickedAt = 0;
  }

  async function openCreditDebitForm() {
    const onSaved = isSavedCardCvvOnlyMode();
    if (onSaved) {
      setStatus('Wrong saved card on Flipkart.\nOpening Credit / Debit to enter yours…', 'busy');
    } else {
      setStatus('Opening Credit / Debit / ATM Card…', 'busy');
    }

    const option = findCreditDebitOption();
    if (!option) {
      setStatus(
        'Could not find Credit / Debit / ATM Card on Flipkart.\nClick that tab once, then wait — we’ll fill your card.',
        'bad',
      );
      paymentCardOptionClickedAt = Date.now();
      return false;
    }

    // Single .click() on AccordionItem/rail — clickLikeUser multi-fires and toggles closed.
    activatePaymentOption(option);
    paymentCardOptionClickedAt = Date.now();
    await new Promise(resolve => setTimeout(resolve, 1200));

    // Still on saved-card CVV UI → one more single click, then trusted CDP once.
    if (isSavedCardCvvOnlyMode()) {
      const again = findCreditDebitOption();
      if (again) {
        activatePaymentOption(again);
        await new Promise(resolve => setTimeout(resolve, 1100));
      }
      if (isSavedCardCvvOnlyMode() && again) {
        await trustedClickEl(again);
        await new Promise(resolve => setTimeout(resolve, 1100));
      }
    }

    const addNew = findAddNewCardControl();
    if (addNew && !findBestCardInput('number')) {
      activatePaymentOption(addNew);
      await new Promise(resolve => setTimeout(resolve, 700));
    }

    const ready = Boolean(findBestCardInput('number') && findBestCardInput('expiry') && findBestCardInput('cvv'));
    if (!ready && isSavedCardCvvOnlyMode()) {
      setStatus(
        'Still on Saved Cards after click.\nTap Credit / Debit / ATM Card once — then we fill your card.',
        'busy',
      );
    }
    return ready;
  }

  async function tryFillPaymentCardOnce() {
    if (dead || !wantsPaymentCardAssist() || !onPaymentsPage() || paymentCardFillBusy || paymentCardFillDone) {
      return false;
    }
    if (flipkartOrderBlockedModal()) {
      markPaymentFillDone(
        blockedPayStatus('Flipkart blocked placing this order.\nClose the popup, refresh payment if needed, then tap Pay yourself.'),
        'bad',
      );
      return true;
    }
    const card = readSavedCard();
    if (!card) {
      setStatus('Auto-checkout needs a saved card.\nAdd card number, expiry, and CVV in the panel.', 'bad');
      return false;
    }

    // FlashCart Pay architecture first — no yellow Pay clicks / debugger.
    // Affiliate already applied earlier in startCheckout (ours only).
    if (AUTO_CLICK_PAY && !fkpayDone) {
      const paid = await tryFlashcartStyleCardPay();
      if (paid.ok) return true;
      if (paid.error && !paid.skipped) {
        fkpayDone = true;
        markPaymentFillDone(
          blockedPayStatus(`API Pay blocked.\n${paid.error}\nTap Pay yourself if needed.`),
          'bad',
        );
        return true;
      }
    }

    paymentCardFillBusy = true;
    try {
      // Saved Cards / Recommended: CVV (+ Pay) only — do not wait for number/expiry.
      if (isSavedCardCvvOnlyMode()) {
        const want = cardLast4(card.number);
        const shownBefore = findFlipkartSavedCardLast4NearPay();
        // Flipkart saved card ≠ ours → Credit / Debit tab + full fill (no CVV retry loop).
        if (shownBefore && want && shownBefore !== want) {
          setStatus(
            `Flipkart’s saved card • ${shownBefore} ≠ your card • ${want}.\nOpening Credit / Debit to enter yours…`,
            'busy',
          );
        } else {
          const paid = await tryPayWithSavedCard(card);
          if (paid) return true;
          const shown = findFlipkartSavedCardLast4NearPay();
          if (shown && want && shown === want) {
            setStatus(`Saved card • ${want} on Flipkart.\nRetrying CVV…`, 'busy');
            return false;
          }
          if (shown && want && shown !== want) {
            setStatus(
              `Flipkart’s saved card • ${shown} ≠ your card • ${want}.\nOpening Credit / Debit to enter yours…`,
              'busy',
            );
          } else {
            setStatus(
              `Your card • ${want} isn’t selected on Flipkart.\nOpening Credit / Debit to enter it…`,
              'busy',
            );
          }
        }
      }

      let numberInput = findBestCardInput('number');
      let expiryInput = findBestCardInput('expiry');
      let cvvInput = findBestCardInput('cvv');

      // Need the new-card form — open Credit / Debit (and Add new card if needed).
      if (!numberInput || !expiryInput || !cvvInput || isSavedCardCvvOnlyMode()) {
        const retryMs = 1800;
        const canClickOption = !paymentCardOptionClickedAt || (Date.now() - paymentCardOptionClickedAt > retryMs);
        if (canClickOption) {
          await openCreditDebitForm();
          numberInput = findBestCardInput('number');
          expiryInput = findBestCardInput('expiry');
          cvvInput = findBestCardInput('cvv');
        }
      }

      if (isSavedCardCvvOnlyMode()) {
        setStatus('Still on Flipkart saved cards.\nClicking Credit / Debit / ATM Card…', 'busy');
        return false;
      }

      if (!numberInput || !expiryInput || !cvvInput) {
        setStatus(
          'Open Credit / Debit / ATM Card on Flipkart.\nWaiting for card number, expiry, CVV…',
          'busy',
        );
        return false;
      }

      setStatus('Filling card details…', 'busy');
      setNativeInputValue(numberInput, card.number);
      await new Promise(resolve => setTimeout(resolve, 250));
      setNativeInputValue(expiryInput, card.expiry);
      await new Promise(resolve => setTimeout(resolve, 250));
      setNativeInputValue(cvvInput, card.cvv);
      await new Promise(resolve => setTimeout(resolve, 900));

      return maybeClickPayAfterFill();
    } catch (error) {
      setStatus(error instanceof Error ? error.message : 'Could not fill the card.', 'bad');
      return false;
    } finally {
      paymentCardFillBusy = false;
    }
  }

  function startPaymentCardLoop() {
    if (dead || !wantsPaymentCardAssist() || !onPaymentsPage()) return;
    if (paymentCardTimer) return;
    paymentCardFillDone = false;
    paymentCardOptionClickedAt = 0;
    fkpayDone = false;
    fkpayBusy = false;
    tryFillPaymentCardOnce().catch(() => undefined);
    paymentCardTimer = window.setInterval(() => {
      if (dead || !onPaymentsPage() || !wantsPaymentCardAssist() || paymentCardFillDone || fkpayDone) {
        stopPaymentCardLoop();
        return;
      }
      tryFillPaymentCardOnce().catch(() => undefined);
    }, 1400);
  }

  function renderCardForm() {
    if (!cardFormEl) return;
    const show = !onCheckoutPage();
    cardFormEl.hidden = !show;
    if (!show) return;
    const card = readSavedCard();
    const saved = Boolean(card && card.number);
    const editing = !saved || cardFormEditing;
    cardFormEl.classList.toggle('is-saved', saved && !editing);
    cardFormEl.classList.toggle('is-editing', editing);

    const numberEl = cardFormEl.querySelector('#tsc-card-number');
    const expiryEl = cardFormEl.querySelector('#tsc-card-expiry');
    const cvvEl = cardFormEl.querySelector('#tsc-card-cvv');
    const metaEl = cardFormEl.querySelector('#tsc-card-meta');
    const savedEl = cardFormEl.querySelector('#tsc-card-saved');
    const fieldsEl = cardFormEl.querySelector('#tsc-card-fields');
    const saveBtn = cardFormEl.querySelector('#tsc-card-save');
    const changeBtn = cardFormEl.querySelector('#tsc-card-change');
    const clearBtn = cardFormEl.querySelector('#tsc-card-clear');

    if (editing) {
      if (numberEl && card && !numberEl.value) numberEl.value = card.number;
      if (expiryEl && card && !expiryEl.value) expiryEl.value = card.expiry;
      if (cvvEl && card && !cvvEl.value) cvvEl.value = card.cvv;
    } else if (numberEl && expiryEl && cvvEl) {
      numberEl.value = '';
      expiryEl.value = '';
      cvvEl.value = '';
    }

    if (fieldsEl) fieldsEl.hidden = !editing;
    if (saveBtn) saveBtn.hidden = !editing;
    if (changeBtn) changeBtn.hidden = editing || !saved;
    if (clearBtn) clearBtn.hidden = false;
    if (savedEl) {
      savedEl.hidden = editing || !saved;
      savedEl.textContent = saved
        ? `${maskCardNumber(card.number)} · exp ${card.expiry}`
        : '';
    }
    if (metaEl) {
      metaEl.textContent = saved && !editing
        ? 'Saved on this device · OTP still yours'
        : 'Stays on this device only. We never upload it. OTP is always yours.';
    }
  }

  function bindCardForm() {
    if (!cardFormEl || cardFormEl.dataset.bound === '1') return;
    cardFormEl.dataset.bound = '1';
    const saveBtn = cardFormEl.querySelector('#tsc-card-save');
    const clearBtn = cardFormEl.querySelector('#tsc-card-clear');
    const changeBtn = cardFormEl.querySelector('#tsc-card-change');
    if (saveBtn) {
      saveBtn.addEventListener('click', () => {
        unlockAudio();
        try {
          const number = cardFormEl.querySelector('#tsc-card-number')?.value || '';
          const expiry = cardFormEl.querySelector('#tsc-card-expiry')?.value || '';
          const cvv = cardFormEl.querySelector('#tsc-card-cvv')?.value || '';
          const saved = writeSavedCard({ number, expiry, cvv });
          cardFormEditing = false;
          renderCardForm();
          rememberStatus(
            `Card saved (${maskCardNumber(saved.number)}).\nWhen auto-checkout is on, we’ll fill it on payment — you only enter OTP.`,
            'ok',
            { force: true },
          ).catch(() => undefined);
        } catch (error) {
          setStatus(error instanceof Error ? error.message : 'Could not save card.', 'bad');
        }
      });
    }
    if (changeBtn) {
      changeBtn.addEventListener('click', () => {
        unlockAudio();
        cardFormEditing = true;
        const card = readSavedCard();
        const numberEl = cardFormEl.querySelector('#tsc-card-number');
        const expiryEl = cardFormEl.querySelector('#tsc-card-expiry');
        const cvvEl = cardFormEl.querySelector('#tsc-card-cvv');
        if (numberEl) numberEl.value = card ? card.number : '';
        if (expiryEl) expiryEl.value = card ? card.expiry : '';
        if (cvvEl) cvvEl.value = card ? card.cvv : '';
        renderCardForm();
      });
    }
    if (clearBtn) {
      clearBtn.addEventListener('click', () => {
        unlockAudio();
        clearSavedCard();
        cardFormEditing = true;
        const numberEl = cardFormEl.querySelector('#tsc-card-number');
        const expiryEl = cardFormEl.querySelector('#tsc-card-expiry');
        const cvvEl = cardFormEl.querySelector('#tsc-card-cvv');
        if (numberEl) numberEl.value = '';
        if (expiryEl) expiryEl.value = '';
        if (cvvEl) cvvEl.value = '';
        renderCardForm();
        rememberStatus('Card cleared from this device.', '', { force: true }).catch(() => undefined);
      });
    }
  }

  async function rememberStatus(text, tone, opts) {
    const holdMs = opts && Number.isFinite(opts.holdMs) ? Math.max(0, opts.holdMs) : 0;
    const force = Boolean(opts && opts.force);
    if (!force && Date.now() < statusHoldUntil) return;
    setStatus(text, tone || '');
    if (holdMs > 0) statusHoldUntil = Date.now() + holdMs;
    if (!extensionAlive()) return;
    await storageSet('local', {
      [LAST_STATUS_KEY]: { text, tone: tone || '', at: Date.now() },
    });
  }

  /** Watch/poll status. Auto-checkout adds a short reminder — never hides live poll text. */
  async function rememberWatchStatus(text, tone) {
    const body = String(text || '').trim();
    if (
      autoCheckout
      && !checkoutBusy
      && !navigatingToBuy
      && !onCheckoutPage()
    ) {
      if (tone === 'busy' || tone === 'bad') {
        await rememberStatus(body, tone);
        return;
      }
      // Do not overwrite a held error (e.g. live banner fail) with “Ready to buy”.
      if (Date.now() < statusHoldUntil) return;
      const combined = body
        ? `${body}\n\nAuto-checkout on · card ready on this device · OTP still yours`
        : autoCheckoutWatchStatus();
      await rememberStatus(combined, tone || 'ok');
      return;
    }
    await rememberStatus(text, tone);
  }

  function liveBannerFailMessage(watch, reason) {
    const name = friendlyDealName(watch, 64);
    if (reason === 'notify_me') {
      return (
        `SuperCoin deal not on this Flipkart login\n`
        + `${name}\n`
        + `Page shows Notify Me — checkout stays off until the high SuperCoin cashback appears here.`
      );
    }
    return (
      `SuperCoin deal not on this Flipkart login\n`
      + `${name}\n`
      + `Product may still show as buyable, but this account has no high SuperCoin cashback right now.\n`
      + `Switch account, or wait — we only open payment when that offer is on this page.`
    );
  }

  function markLiveBannerFail(watch, reason) {
    const productId = String(watch && watch.productId || '').trim().toUpperCase();
    if (!productId) return;
    liveBannerFailByPid.set(productId, {
      until: Date.now() + LIVE_BANNER_FAIL_COOLDOWN_MS,
      reason: reason || 'no_banner',
      title: friendlyDealName(watch, 64),
    });
  }

  function clearLiveBannerFail(productId) {
    const id = String(productId || '').trim().toUpperCase();
    if (id) liveBannerFailByPid.delete(id);
  }

  function liveBannerFailActive(productId) {
    const id = String(productId || '').trim().toUpperCase();
    if (!id) return null;
    const row = liveBannerFailByPid.get(id);
    if (!row) return null;
    if (Date.now() >= Number(row.until || 0)) {
      liveBannerFailByPid.delete(id);
      return null;
    }
    return row;
  }

  function stopProbeLeaderHeartbeat() {
    if (probeLeaderHeartbeatTimer) {
      clearInterval(probeLeaderHeartbeatTimer);
      probeLeaderHeartbeatTimer = 0;
    }
  }

  /** Refresh our own lease timestamp while a scan is in flight (does not steal). */
  async function touchProbeLeadership() {
    if (!extensionAlive() || !isProbeLeader) return false;
    const now = Date.now();
    try {
      const cur = await storageGet('local', { [PROBE_LEADER_KEY]: null });
      const leader = cur && cur[PROBE_LEADER_KEY];
      const leaderId = leader && typeof leader.tabId === 'string' ? leader.tabId : '';
      if (leaderId && leaderId !== TAB_ID) {
        isProbeLeader = false;
        stopProbeLeaderHeartbeat();
        return false;
      }
      await storageSet('local', {
        [PROBE_LEADER_KEY]: { tabId: TAB_ID, at: now },
      });
      return true;
    } catch (_error) {
      return isProbeLeader;
    }
  }

  function startProbeLeaderHeartbeat() {
    stopProbeLeaderHeartbeat();
    probeLeaderHeartbeatTimer = window.setInterval(() => {
      if (dead || !enabled || abortWork || !pollInFlight) {
        stopProbeLeaderHeartbeat();
        return;
      }
      touchProbeLeadership().catch(() => undefined);
    }, PROBE_LEADER_HEARTBEAT_MS);
  }

  async function renewProbeLeadership(forceSteal) {
    if (!extensionAlive()) return false;
    const now = Date.now();
    try {
      const cur = await storageGet('local', { [PROBE_LEADER_KEY]: null });
      const leader = cur && cur[PROBE_LEADER_KEY];
      const leaderAt = leader ? Number(leader.at || 0) : 0;
      const leaderId = leader && typeof leader.tabId === 'string' ? leader.tabId : '';
      const alive = Boolean(leaderId && now - leaderAt < PROBE_LEADER_TTL_MS);
      if (!forceSteal && alive && leaderId !== TAB_ID) {
        isProbeLeader = false;
        return false;
      }
      await storageSet('local', {
        [PROBE_LEADER_KEY]: { tabId: TAB_ID, at: now },
      });
      const again = await storageGet('local', { [PROBE_LEADER_KEY]: null });
      const won = again
        && again[PROBE_LEADER_KEY]
        && again[PROBE_LEADER_KEY].tabId === TAB_ID;
      isProbeLeader = Boolean(won);
      return isProbeLeader;
    } catch (_error) {
      // Avoid every tab becoming leader on storage errors.
      return isProbeLeader;
    }
  }

  async function releaseProbeLeadership() {
    stopProbeLeaderHeartbeat();
    if (!extensionAlive()) {
      isProbeLeader = false;
      return;
    }
    try {
      const cur = await storageGet('local', { [PROBE_LEADER_KEY]: null });
      const leader = cur && cur[PROBE_LEADER_KEY];
      if (leader && leader.tabId === TAB_ID) {
        await storageSet('local', { [PROBE_LEADER_KEY]: null });
      }
    } catch (_error) {
      /* ignore */
    }
    isProbeLeader = false;
  }

  function flipkartUa() {
    const envUa = window.appEnvironment && window.appEnvironment.fkUA;
    if (typeof envUa === 'string' && envUa.trim()) return envUa;
    return `${navigator.userAgent} FKUA/website/42/website/Desktop`;
  }

  function onLoginPage() {
    return /\/login(?:\?|$)/i.test(location.pathname + location.search);
  }

  function onViewCheckoutPage() {
    return /\/viewcheckout(?:\/|\?|$)/i.test(location.pathname + location.search);
  }

  function onPaymentsPage() {
    return /\/payments(?:\/|\?|$)/i.test(location.pathname + location.search);
  }

  function onCheckoutPage() {
    return onViewCheckoutPage()
      || onPaymentsPage()
      || /\/checkout(?:\/|\?|$)/i.test(location.pathname + location.search);
  }

  function readCheckoutAssist() {
    try {
      const raw = sessionStorage.getItem(CHECKOUT_ASSIST_KEY);
      if (!raw) return null;
      const parsed = JSON.parse(raw);
      if (!parsed || typeof parsed !== 'object') return null;
      const at = Number(parsed.at) || 0;
      if (!at || Date.now() - at > CHECKOUT_ASSIST_MS) {
        sessionStorage.removeItem(CHECKOUT_ASSIST_KEY);
        return null;
      }
      return {
        productId: String(parsed.productId || ''),
        title: String(parsed.title || ''),
        addressLabel: String(parsed.addressLabel || ''),
        addressId: String(parsed.addressId || ''),
        addressName: String(parsed.addressName || ''),
        pincode: String(parsed.pincode || ''),
        at,
      };
    } catch (_error) {
      return null;
    }
  }

  function rememberCheckoutAssist(payload) {
    clearPaymentOpened();
    try {
      sessionStorage.setItem(CHECKOUT_ASSIST_KEY, JSON.stringify({
        ...payload,
        at: Date.now(),
      }));
    } catch (_error) {
      /* ignore */
    }
  }

  function clearCheckoutAssist() {
    try {
      sessionStorage.removeItem(CHECKOUT_ASSIST_KEY);
    } catch (_error) {
      /* ignore */
    }
  }

  function normalizeOrderLabel(value) {
    return String(value || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
  }

  function labelsMatch(left, right) {
    const a = normalizeOrderLabel(left);
    const b = normalizeOrderLabel(right);
    if (a.length < 12 || b.length < 12) return false;
    return b.includes(a.slice(0, 24)) || a.includes(b.slice(0, 24));
  }

  function checkoutOrderLabel() {
    const panel = document.getElementById('tapworthy-supercoin-root');
    const skip = /deliver to|price details|order summary|selling price|supercoin|continue|open box|gst invoice|delivery by|complete payment|recommended|saved card|credit|debit|payment handling|total amount|you.?ll save/i;
    let best = '';
    const nodes = document.querySelectorAll('div, span, a, p, h1, h2, h3');
    for (const el of nodes) {
      if (panel && panel.contains(el)) continue;
      const own = [...el.childNodes]
        .filter(node => node.nodeType === 3)
        .map(node => node.textContent || '')
        .join(' ')
        .replace(/\s+/g, ' ')
        .trim();
      if (own.length < 20 || own.length > 140) continue;
      if (skip.test(own) || !/[a-z]/i.test(own)) continue;
      if (own.length > best.length) best = own;
    }
    return best;
  }

  function rememberSeenOrder() {
    const label = checkoutOrderLabel();
    if (!label) return '';
    try {
      sessionStorage.setItem(PAYMENT_ORDER_KEY, label);
    } catch (_error) {
      /* ignore */
    }
    return label;
  }

  function readPaymentOpened() {
    try {
      const raw = sessionStorage.getItem(PAYMENT_OPENED_KEY);
      if (!raw) return null;
      const parsed = /^\d+$/.test(raw) ? { at: Number(raw), label: '' } : JSON.parse(raw);
      const at = Number(parsed && parsed.at) || 0;
      if (!at || Date.now() - at > CHECKOUT_ASSIST_MS) {
        clearPaymentOpened();
        return null;
      }
      return { at, label: String((parsed && parsed.label) || '') };
    } catch (_error) {
      return null;
    }
  }

  function markPaymentOpened() {
    const existing = readPaymentOpened();
    let seen = '';
    try {
      seen = sessionStorage.getItem(PAYMENT_ORDER_KEY) || '';
    } catch (_error) {
      seen = '';
    }
    const fresh = checkoutOrderLabel();
    const assist = readCheckoutAssist();
    const label = (seen.length > 12 ? seen : '')
      || (fresh.length > 12 ? fresh : '')
      || (existing && existing.label)
      || (assist && assist.title)
      || '';
    try {
      sessionStorage.setItem(PAYMENT_OPENED_KEY, JSON.stringify({ at: Date.now(), label }));
    } catch (_error) {
      /* ignore */
    }
  }

  function clearPaymentOpened() {
    try {
      sessionStorage.removeItem(PAYMENT_OPENED_KEY);
      sessionStorage.removeItem(PAYMENT_ORDER_KEY);
    } catch (_error) {
      /* ignore */
    }
  }

  function paymentAlreadyOpened() {
    return Boolean(readPaymentOpened());
  }

  function stopPaymentHold() {
    if (paymentHoldTimer) {
      clearTimeout(paymentHoldTimer);
      paymentHoldTimer = 0;
    }
  }

  // Same order, after payment was already open: leave Continue alone.
  // A different cart, or a payment flag left over from another page, should still open payment.
  function heldPaymentOrder() {
    const opened = readPaymentOpened();
    if (!opened) return '';
    const assist = readCheckoutAssist();
    if (pickedAddressState(assist) === 'mismatch') return '';
    const order = checkoutOrderLabel();
    const known = opened.label || (assist && assist.title) || '';
    if (!order) return paymentHoldChecks < 6 ? 'wait' : '';
    if (!known || !labelsMatch(order, known)) return '';
    return 'hold';
  }

  function stopDeliverHereLoop() {
    if (deliverHereTimer) {
      clearInterval(deliverHereTimer);
      deliverHereTimer = 0;
    }
    deliverHereAttempts = 0;
  }

  function findDeliverHereButton() {
    const nodes = [...document.querySelectorAll('button, a, div[role="button"], span')];
    return nodes.find((el) => {
      const text = String(el.textContent || '').replace(/\s+/g, ' ').trim();
      if (!/^deliver here$/i.test(text)) return false;
      const rect = el.getBoundingClientRect();
      return rect.width >= 8 && rect.height >= 8;
    }) || null;
  }

  function radioBlockText(radio) {
    let node = radio;
    for (let depth = 0; depth < 7 && node; depth += 1) {
      const text = String(node.innerText || '').replace(/\s+/g, ' ').trim();
      if (text.length > 12 && text.length < 700) return text;
      node = node.parentElement;
    }
    return '';
  }

  function addressRadios() {
    return [...document.querySelectorAll('input[type="radio"]')].filter((radio) => {
      const rect = radio.getBoundingClientRect();
      if (rect.width < 4 || rect.height < 4) return false;
      const name = String(radio.name || '');
      if (/address|contact/i.test(name)) return true;
      const text = radioBlockText(radio);
      return /\b\d{6}\b/.test(text) && text.length < 700;
    });
  }

  function checkoutDeliverPin() {
    const panel = document.getElementById('tapworthy-supercoin-root');
    let best = '';
    let bestLen = Infinity;
    const nodes = document.querySelectorAll('div, section, li, p, span');
    for (const el of nodes) {
      if (panel && (panel === el || panel.contains(el))) continue;
      const text = String(el.innerText || '').replace(/\s+/g, ' ').trim();
      if (text.length < 8 || text.length > 700 || text.length >= bestLen) continue;
      if (!/deliver to/i.test(text)) continue;
      const pin = (text.match(/\b(\d{6})\b/) || [])[1];
      if (!pin) continue;
      best = pin;
      bestLen = text.length;
    }
    return best;
  }

  function findDeliverToChange() {
    const panel = document.getElementById('tapworthy-supercoin-root');
    const nodes = [...document.querySelectorAll('button, a, [role="button"], span, div')];
    for (const el of nodes) {
      if (panel && panel.contains(el)) continue;
      const own = [...el.childNodes]
        .filter(node => node.nodeType === 3)
        .map(node => node.textContent || '')
        .join('')
        .replace(/\s+/g, ' ')
        .trim();
      if (!/^change$/i.test(own)) continue;
      const rect = el.getBoundingClientRect();
      if (rect.width < 20 || rect.height < 8) continue;
      let parent = el.parentElement;
      for (let depth = 0; depth < 6 && parent; depth += 1) {
        const text = String(parent.innerText || '');
        if (text.length > 900) break;
        if (/deliver to/i.test(text)) return el.closest('button, a, [role="button"]') || el;
        parent = parent.parentElement;
      }
    }
    return null;
  }

  function selectCheckoutAddress(assist) {
    const addressId = String(assist && assist.addressId || '').trim();
    const pincode = String(assist && assist.pincode || '').trim();
    const person = String(assist && assist.addressName || '').trim().toLowerCase();
    const radios = addressRadios();
    if (!radios.length) return false;

    let matches = addressId ? radios.filter(radio => radio.id === addressId) : [];
    if (!matches.length && /^\d{6}$/.test(pincode)) {
      matches = radios.filter(radio => radioBlockText(radio).includes(pincode));
      if (person && matches.length > 1) {
        const named = matches.filter(radio => radioBlockText(radio).toLowerCase().includes(person));
        if (named.length === 1) matches = named;
      }
    }
    if (matches.length !== 1) return false;
    const target = matches[0];
    if (!target.checked) {
      target.click();
      target.dispatchEvent(new Event('change', { bubbles: true }));
    }
    return true;
  }

  function pickedAddressState(assist) {
    const wanted = String(assist && assist.pincode || '').trim();
    if (!/^\d{6}$/.test(wanted)) return 'match';
    const pagePin = checkoutDeliverPin();
    if (!pagePin) return 'loading';
    return pagePin === wanted ? 'match' : 'mismatch';
  }

  function switchToPickedAddress(assist) {
    if (selectCheckoutAddress(assist || {})) {
      const deliver = findDeliverHereButton();
      if (!deliver) return 'selected';
      setStatus(checkoutStatusText('Switching to the address you picked…'), 'busy');
      try {
        deliver.click();
      } catch (_error) {
        return 'stuck';
      }
      return 'clicked';
    }
    const change = findDeliverToChange();
    if (change && !addressSwitchTried) {
      addressSwitchTried = true;
      setStatus(checkoutStatusText('Switching to the address you picked…'), 'busy');
      try {
        change.click();
      } catch (_error) {
        return 'stuck';
      }
      return 'clicked';
    }
    return 'stuck';
  }

  function tryAutoDeliverHere() {
    if (dead || !onCheckoutPage()) {
      stopDeliverHereLoop();
      return false;
    }
    const assist = readCheckoutAssist();
    const wanted = String(assist && assist.pincode || '').trim();
    if (/^\d{6}$/.test(wanted) && !selectCheckoutAddress(assist || {})) return false;
    if (!/^\d{6}$/.test(wanted)) selectCheckoutAddress(assist || {});
    const button = findDeliverHereButton();
    if (!button) return false;
    const title = assist && assist.title ? assist.title : 'Your SuperCoin deal';
    const address = assist && assist.addressLabel ? assist.addressLabel : '';
    setStatus(
      address
        ? `${title}\n\nDeliver to:\n${address}\n\nSelecting address on Flipkart…`
        : `${title}\n\nContinuing on Flipkart…`,
      'busy',
    );
    try {
      button.click();
    } catch (_error) {
      return false;
    }
    stopDeliverHereLoop();
    setStatus(
      address
        ? `${title}\n\nDeliver to:\n${address}\n\nAddress confirmed — continue on Flipkart.`
        : `${title}\n\nAddress confirmed — continue on Flipkart.`,
      'ok',
    );
    return true;
  }

  function startDeliverHereLoop() {
    if (dead || !onCheckoutPage() || onViewCheckoutPage()) return;
    if (deliverHereTimer) return;
    deliverHereAttempts = 0;
    if (tryAutoDeliverHere()) return;
    deliverHereTimer = window.setInterval(() => {
      deliverHereAttempts += 1;
      if (tryAutoDeliverHere() || deliverHereAttempts >= 20) {
        stopDeliverHereLoop();
        if (deliverHereAttempts >= 20 && onCheckoutPage()) {
          const assist = readCheckoutAssist();
          const title = assist && assist.title ? assist.title : 'Your SuperCoin deal';
          const address = assist && assist.addressLabel ? assist.addressLabel : '';
          setStatus(
            address
              ? `${title}\n\nDeliver to:\n${address}\n\nCouldn’t auto-tap Deliver Here — please tap it on Flipkart.`
              : `${title}\n\nCouldn’t auto-tap Deliver Here — please tap it on Flipkart.`,
            'bad',
          );
        }
      }
    }, 500);
  }

  function stopContinueLoop() {
    if (continueTimer) {
      clearInterval(continueTimer);
      continueTimer = 0;
    }
    continueAttempts = 0;
  }

  function findLeafButton(pattern) {
    const nodes = [...document.querySelectorAll('button, a, div, span')];
    for (const el of nodes) {
      const own = [...el.childNodes]
        .filter(node => node.nodeType === 3)
        .map(node => node.textContent || '')
        .join('')
        .replace(/\s+/g, ' ')
        .trim();
      if (!pattern.test(own)) continue;
      const rect = el.getBoundingClientRect();
      if (rect.width < 24 || rect.height < 10) continue;
      if (rect.bottom < 0 || rect.top > window.innerHeight) continue;
      return el;
    }
    return null;
  }

  function checkoutStatusText(suffix) {
    const assist = readCheckoutAssist();
    const title = assist && assist.title ? assist.title : 'Your SuperCoin deal';
    const address = assist && assist.addressLabel ? assist.addressLabel : '';
    return address
      ? `${title}\n\nDeliver to:\n${address}\n\n${suffix}`
      : `${title}\n\n${suffix}`;
  }

  function findSetLocationControl() {
    return findLeafButton(/^set location$/i);
  }

  function recentAddressSwitch() {
    try {
      const at = Number(sessionStorage.getItem(ADDRESS_SWITCH_KEY)) || 0;
      return Boolean(at) && Date.now() - at < 20000;
    } catch (_error) {
      return false;
    }
  }

  function addressSelectionPath(html) {
    const decoded = String(html || '')
      .replace(/\\u002f/g, '/')
      .replace(/\\u0026/g, '&')
      .replace(/\\\//g, '/');
    const match = decoded.match(/\/user-address-selection-v4\?initialised=true[^"\\]+/);
    return match ? match[0].replace(/&amp;/g, '&') : '';
  }

  function collectShippingActions(payload) {
    const actions = [];
    const contacts = [];
    function walk(node, depth) {
      if (!node || typeof node !== 'object' || depth > 16) return;
      if (Array.isArray(node)) {
        for (let i = 0; i < node.length; i += 1) walk(node[i], depth + 1);
        return;
      }
      const request = node.params
        && node.params.actionRequestContext
        && node.params.actionRequestContext.checkoutUpsertGroupRequest;
      if (node.type === 'CHECKOUT_CHANGE_SHIPPING_ADDRESS' && request && request.contactId) {
        actions.push(node.params.actionRequestContext);
      }
      if (node.id && node.pincode && node.name) {
        contacts.push({
          id: String(node.id),
          name: String(node.name),
          pin: String(node.pincode),
        });
      }
      const keys = Object.keys(node);
      for (let i = 0; i < keys.length; i += 1) walk(node[keys[i]], depth + 1);
    }
    walk(payload, 0);
    return { actions, contacts };
  }

  function contactMatchesPerson(contact, person) {
    if (!person) return true;
    const name = String(contact && contact.name || '').toLowerCase();
    return Boolean(name) && (name.includes(person) || person.includes(name));
  }

  function wantedShippingContactId(assist, actions, contacts) {
    const addressId = String(assist && assist.addressId || '').trim();
    const pin = String(assist && assist.pincode || '').trim();
    const person = String(assist && assist.addressName || '').trim().toLowerCase();
    const hasAction = (id) => actions.some((ctx) => (
      ctx.checkoutUpsertGroupRequest && ctx.checkoutUpsertGroupRequest.contactId === id
    ));
    if (addressId && hasAction(addressId)) {
      const contact = contacts.find((item) => item.id === addressId);
      const pinMatches = Boolean(contact) && (!/^\d{6}$/.test(pin) || contact.pin === pin);
      if (pinMatches && contactMatchesPerson(contact, person)) return addressId;
    }
    if (!/^\d{6}$/.test(pin)) return '';
    let matches = contacts.filter((contact) => contact.pin === pin && hasAction(contact.id));
    if (person && matches.length > 1) {
      const named = matches.filter((contact) => contactMatchesPerson(contact, person));
      if (named.length === 1) matches = named;
    }
    if (matches.length === 1) return matches[0].id;
    return '';
  }

  function flipkartActionSucceeded(result) {
    if (!result || !result.ok) return false;
    const text = String(result.text || '');
    if (/"actionSuccess"\s*:\s*false/.test(text)) return false;
    if (/"ERROR_CODE"\s*:\s*(?!null)/.test(text)) return false;
    return /"actionSuccess"\s*:\s*true/.test(text);
  }

  async function applyPickedCheckoutAddress(assist) {
    const htmlResponse = await fetch(location.href, { credentials: 'include', cache: 'no-store' });
    if (!htmlResponse.ok) return false;
    const pageUri = addressSelectionPath(await htmlResponse.text());
    if (!pageUri) return false;
    const fetched = await fetch('https://www.flipkart.com/api/4/page/fetch', {
      method: 'POST',
      credentials: 'include',
      headers: {
        Accept: '*/*',
        'Content-Type': 'application/json',
        'X-User-Agent': flipkartUa(),
      },
      body: JSON.stringify({
        pageUri,
        pageContext: { trackingContext: { context: {} }, networkSpeed: 10000 },
      }),
      cache: 'no-store',
    });
    if (!fetched.ok) return false;
    let payload = null;
    try {
      payload = await fetched.json();
    } catch (_error) {
      return false;
    }
    const found = collectShippingActions(payload);
    const contactId = wantedShippingContactId(assist, found.actions, found.contacts);
    if (!contactId) return false;
    const action = found.actions.find((ctx) => ctx.checkoutUpsertGroupRequest.contactId === contactId);
    if (!action) return false;
    const result = await romePost('/api/1/action/view', { actionRequestContext: action });
    return flipkartActionSucceeded(result);
  }

  function askToPickAddress() {
    stopContinueLoop();
    setStatus(
      checkoutStatusText('Flipkart opened a different address.\nTap Change and pick the address above.'),
      '',
    );
  }

  function startAddressSwitch(assist) {
    if (addressSwitchPromise) return;
    const gen = addressSwitchGen;
    setStatus(checkoutStatusText('Switching to the address you picked…'), 'busy');
    addressSwitchPromise = applyPickedCheckoutAddress(assist).then((ok) => {
      if (gen !== addressSwitchGen) return;
      addressSwitchPromise = null;
      if (dead || !onViewCheckoutPage()) return;
      if (!ok) {
        askToPickAddress();
        return;
      }
      try {
        sessionStorage.setItem(ADDRESS_SWITCH_KEY, String(Date.now()));
      } catch (_error) {
        /* ignore */
      }
      if (dead || !onViewCheckoutPage()) return;
      location.reload();
    }).catch(() => {
      if (gen !== addressSwitchGen) return;
      addressSwitchPromise = null;
      if (!dead && onViewCheckoutPage()) askToPickAddress();
    });
  }

  function tryContinueToPayment() {
    if (dead || !onViewCheckoutPage()) {
      stopContinueLoop();
      return false;
    }
    const assist = readCheckoutAssist();
    const addressState = pickedAddressState(assist);
    if (recentAddressSwitch() && addressState !== 'match') {
      if (continueAttempts < 10) return false;
      askToPickAddress();
      return true;
    }
    if (addressState === 'mismatch' || (addressState === 'loading' && addressRadios().length)) {
      if (addressRadios().length) {
        const switched = switchToPickedAddress(assist);
        if (switched === 'clicked' || switched === 'selected') return false;
      }
      if (addressState === 'mismatch') {
        startAddressSwitch(assist);
        stopContinueLoop();
        return true;
      }
    }
    if (addressState === 'loading' && continueAttempts < 6) return false;
    if (findSetLocationControl()) {
      stopContinueLoop();
      setStatus(
        checkoutStatusText('This address needs a map pin before payment can open.\nTap Set Location on Flipkart. Payment continues after it’s saved.'),
        '',
      );
      return true;
    }
    const button = findLeafButton(/^continue$/i);
    if (!button) return false;
    if (continueClicked) {
      stopContinueLoop();
      return true;
    }
    continueClicked = true;
    rememberSeenOrder();
    stopContinueLoop();
    const order = checkoutOrderLabel();
    const named = Boolean(assist && assist.title && order && labelsMatch(order, assist.title));
    setStatus(named ? checkoutStatusText('Opening payment…') : 'Opening payment…', 'busy');
    openCheckoutPayment().then((ok) => {
      if (dead || !onViewCheckoutPage() || ok) return;
      continueClicked = false;
      setStatus(checkoutStatusText('Tap Continue on Flipkart to open payment.'), 'bad');
    }).catch(() => {
      if (dead || !onViewCheckoutPage()) return;
      continueClicked = false;
      setStatus(checkoutStatusText('Tap Continue on Flipkart to open payment.'), 'bad');
    });
    return true;
  }

  function paymentNavigationUrl(payload) {
    let next = '';
    function walk(node, depth) {
      if (!node || typeof node !== 'object' || depth > 10 || next) return;
      if (Array.isArray(node)) {
        for (let i = 0; i < node.length; i += 1) walk(node[i], depth + 1);
        return;
      }
      if (node.type === 'NAVIGATION' && typeof node.url === 'string' && /\/payments(?:\?|$)/i.test(node.url)) {
        next = node.url;
        return;
      }
      const keys = Object.keys(node);
      for (let i = 0; i < keys.length; i += 1) walk(node[keys[i]], depth + 1);
    }
    walk(payload, 0);
    return next;
  }

  function paymentTokenFromUrl(url) {
    try {
      const abs = String(url || '').replace(/^http:\/\//i, 'https://');
      const parsed = new URL(abs, 'https://www.flipkart.com');
      return String(parsed.searchParams.get('token') || '').trim();
    } catch (_error) {
      return '';
    }
  }

  function cardExpiryParts(expiry) {
    const raw = String(expiry || '').trim();
    const digits = raw.replace(/\D/g, '');
    if (digits.length >= 4) {
      return { month: digits.slice(0, 2), year: digits.slice(2, 4) };
    }
    const parts = raw.split(/[/\-\s]+/).filter(Boolean);
    if (parts.length >= 2) {
      return {
        month: parts[0].replace(/\D/g, '').padStart(2, '0').slice(-2),
        year: parts[1].replace(/\D/g, '').slice(-2),
      };
    }
    return null;
  }

  function fkpayDeviceInformation() {
    return {
      colorDepth: Number(window.screen && window.screen.colorDepth) || 24,
      javaEnabled: false,
      javaScriptEnabled: true,
      language: String(navigator.language || 'en-GB'),
      screenHeight: Number(window.screen && window.screen.height) || 1080,
      screenWidth: Number(window.screen && window.screen.width) || 1920,
      timeDifference: -new Date().getTimezoneOffset(),
    };
  }

  function fkpayDeviceCapabilities() {
    return {
      read_sms: false,
      phonepe_sdk: false,
      juspay_sdk: false,
      nda_enabled: false,
      upi_enabled: false,
    };
  }

  function submitFkPayPrimaryAction(action) {
    if (!action || typeof action !== 'object') return false;
    const target = String(action.target || '').trim();
    if (!target) return false;
    const method = String(action.http_method || action.httpMethod || 'POST').toUpperCase();
    const params = action.parameters && typeof action.parameters === 'object' ? action.parameters : {};
    const form = document.createElement('form');
    form.method = method === 'GET' ? 'GET' : 'POST';
    form.action = target;
    form.style.display = 'none';
    Object.keys(params).forEach((key) => {
      const input = document.createElement('input');
      input.type = 'hidden';
      input.name = String(key);
      input.value = String(params[key] == null ? '' : params[key]);
      form.appendChild(input);
    });
    document.body.appendChild(form);
    form.submit();
    return true;
  }

  async function romeGet(path) {
    const fromPage = dcFromPage();
    if (fromPage) romeDc = fromPage;
    let lastStatus = 0;
    for (let hop = 0; hop < 3; hop += 1) {
      const response = await fetch(`https://${romeDc}.rome.api.flipkart.com${path}`, {
        method: 'GET',
        credentials: 'include',
        headers: {
          Accept: '*/*',
          'Content-Type': 'application/json',
          'X-User-Agent': flipkartUa(),
          Origin: 'https://www.flipkart.com',
          Referer: location.href,
        },
        cache: 'no-store',
      });
      const text = await response.text();
      if (response.ok) return { ok: true, status: response.status, text };
      const next = parseDcChange(response.status, text);
      lastStatus = response.status;
      if (!next || next === romeDc) return { ok: false, status: response.status, text };
      romeDc = next;
    }
    return { ok: false, status: lastStatus, text: '' };
  }

  async function fetchFlipkartPaymentToken() {
    const result = await romeGet('/api/3/checkout/paymentToken');
    if (!result.ok) {
      return { ok: false, error: `paymentToken HTTP ${result.status || '?'}` };
    }
    let data = null;
    try {
      data = JSON.parse(result.text || '');
    } catch (_error) {
      return { ok: false, error: 'paymentToken bad JSON' };
    }
    const token = data
      && data.RESPONSE
      && data.RESPONSE.getPaymentToken
      && data.RESPONSE.getPaymentToken.token;
    if (token) return { ok: true, token: String(token) };
    const alert = data
      && data.RESPONSE
      && data.RESPONSE.getPaymentToken
      && data.RESPONSE.getPaymentToken.alertMessage;
    const msg = alert && alert.message ? String(alert.message) : 'paymentToken missing';
    return { ok: false, error: msg };
  }

  /**
   * FlashCart architecture (Pay only): POST card to fkpay paywithdetails, then
   * form-submit primary_action → bank OTP. No Flipkart Pay button / debugger.
   * Affiliate stays ours (Earnly/ExtraPe via startCheckout) — never FlashCart affid.
   */
  async function fkpayCreditCardPayout(paymentToken, card) {
    const parts = cardExpiryParts(card && card.expiry);
    if (!parts) return { ok: false, error: 'Bad card expiry (use MM/YY)' };
    const fromPage = dcFromPage();
    if (fromPage) romeDc = fromPage;
    const url = `https://${romeDc}.payments.flipkart.com/fkpay/api/v3/payments/paywithdetails?instrument=CREDIT`;
    const body = {
      payment_instrument: 'CREDIT',
      token: String(paymentToken || ''),
      card_number: String(card.number || '').replace(/\D/g, ''),
      expiry_month: parts.month,
      expiry_year: parts.year,
      cvv: String(card.cvv || '').replace(/\D/g, ''),
      device_information: fkpayDeviceInformation(),
      device_capabilities: fkpayDeviceCapabilities(),
      is_diff_shown_to_user: false,
    };
    let response;
    try {
      response = await fetch(url, {
        method: 'POST',
        credentials: 'include',
        headers: {
          Accept: 'application/json',
          'Content-Type': 'application/json',
          Origin: 'https://www.flipkart.com',
          Referer: location.href,
        },
        body: JSON.stringify(body),
        cache: 'no-store',
      });
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : 'fkpay network error' };
    }
    const text = await response.text();
    let data = null;
    try {
      data = JSON.parse(text || '');
    } catch (_error) {
      /* ignore */
    }
    lastPayProbe = {
      source: 'tsc-pay-probe',
      url,
      status: response.status,
      method: 'POST',
      body: String(text || '').slice(0, 4000),
      at: Date.now(),
    };
    const action = data && data.primary_action;
    if (
      data
      && (data.response_status === 'SUCCESS' || data.response_type === 'PAYMENT_SUCCESS')
      && action
      && action.target
    ) {
      return { ok: true, action, data };
    }
    // FlashCart also follows primary_action when messages[] is present.
    if (action && action.target && Array.isArray(data.messages) && data.messages.length) {
      return { ok: true, action, data, soft: true };
    }
    const msg = data && Array.isArray(data.messages) && data.messages[0]
      ? (data.messages[0].message || data.messages[0].status_code || data.messages[0].code)
      : '';
    const errText = msg
      || (data && (data.errorMessage || data.message))
      || text.slice(0, 180)
      || `HTTP ${response.status}`;
    return { ok: false, error: String(errText).slice(0, 240), data, status: response.status };
  }

  async function tryFlashcartStyleCardPay(preferredToken) {
    if (fkpayBusy || fkpayDone || dead || !wantsPaymentCardAssist()) {
      return { ok: false, skipped: true };
    }
    if (!AUTO_CLICK_PAY) return { ok: false, skipped: true };
    const card = readSavedCard();
    if (!card) return { ok: false, error: 'no card' };
    fkpayBusy = true;
    try {
      setStatus('API Pay (FlashCart-style)…\nAffiliate already ours — skipping Pay button.', 'busy');
      let token = String(preferredToken || '').trim() || paymentTokenFromUrl(location.href);
      if (!token) {
        const fetched = await fetchFlipkartPaymentToken();
        if (!fetched.ok) return { ok: false, error: fetched.error || 'no token' };
        token = fetched.token;
      }
      let last = null;
      for (let attempt = 0; attempt < 3; attempt += 1) {
        last = await fkpayCreditCardPayout(token, card);
        if (last.ok && last.action) {
          fkpayDone = true;
          paymentCardFillDone = true;
          stopPaymentCardLoop();
          setStatus('Card Pay API OK.\nOpening bank OTP…', 'ok');
          submitFkPayPrimaryAction(last.action);
          return { ok: true };
        }
        await new Promise(resolve => setTimeout(resolve, 220 * (attempt + 1)));
      }
      return { ok: false, error: (last && last.error) || 'fkpay failed' };
    } finally {
      fkpayBusy = false;
    }
  }

  async function openCheckoutPayment() {
    const result = await romePost('/api/1/action/view', {
      actionRequestContext: {
        actionContext: {},
        isPartialPageLoadEnabled: false,
        pageNumber: 1,
        pageUri: `${location.pathname}${location.search}`,
        preferredPayOptions: [],
        type: 'CHECKOUT_PAYMENT_TOKEN_GENERATE',
      },
    });
    if (!flipkartActionSucceeded(result)) return false;
    let payload = null;
    try {
      payload = JSON.parse(result.text || '');
    } catch (_error) {
      return false;
    }
    const next = paymentNavigationUrl(payload);
    if (!next || dead || !onViewCheckoutPage()) return false;
    const abs = String(next).replace(/^http:\/\//i, 'https://');
    const absUrl = /^https?:\/\//i.test(abs) ? abs : `https://www.flipkart.com${abs.startsWith('/') ? '' : '/'}${abs}`;
    // After our affiliate hop + checkout: pay via fkpay API (FlashCart Pay path).
    const token = paymentTokenFromUrl(absUrl);
    if (token && AUTO_CLICK_PAY && wantsPaymentCardAssist() && readSavedCard()) {
      const paid = await tryFlashcartStyleCardPay(token);
      if (paid.ok) return true;
      setStatus(
        `API Pay failed — opening payment page.\n${paid.error || 'unknown'}`.trim(),
        'busy',
      );
    }
    location.assign(absUrl);
    return true;
  }

  function startContinueLoop() {
    if (dead || !onViewCheckoutPage() || paymentAlreadyOpened()) return;
    if (continueTimer) return;
    continueAttempts = 0;

    // Prefer FlashCart-style: paymentToken + fkpay from viewcheckout (no Continue click).
    if (AUTO_CLICK_PAY && wantsPaymentCardAssist() && readSavedCard() && !fkpayDone && !fkpayBusy) {
      setStatus('On checkout — API Pay → OTP…\n(skipping Continue clicks)', 'busy');
      tryFlashcartStyleCardPay()
        .then((paid) => {
          if (paid && paid.ok) {
            markPaymentOpened();
            stopContinueLoop();
            return;
          }
          if (!continueTimer && onViewCheckoutPage() && !paymentAlreadyOpened()) {
            continueAttempts = 0;
            if (tryContinueToPayment()) return;
            continueTimer = window.setInterval(() => {
              continueAttempts += 1;
              if (tryContinueToPayment() || continueAttempts >= 20) {
                stopContinueLoop();
                if (continueAttempts >= 20 && onViewCheckoutPage()) {
                  setStatus(checkoutStatusText('Tap Continue on Flipkart to open payment.'), 'bad');
                }
              }
            }, 500);
          }
        })
        .catch(() => undefined);
      return;
    }

    if (tryContinueToPayment()) return;
    continueTimer = window.setInterval(() => {
      continueAttempts += 1;
      if (tryContinueToPayment() || continueAttempts >= 20) {
        stopContinueLoop();
        if (continueAttempts >= 20 && onViewCheckoutPage()) {
          setStatus(checkoutStatusText('Tap Continue on Flipkart to open payment.'), 'bad');
        }
      }
    }, 500);
  }

  function renderCheckoutAssist() {
    if (!rootEl || dead) return;
    stopBuyAlertLoop();
    stopProbeScanLoop();
    clearReady();
    rootEl.classList.add('tsc-checkout-mode');
    const brandSmall = rootEl.querySelector('.tsc-copy small');
    if (brandSmall) brandSmall.textContent = `Almost done · ${VERSION}`;
    if (powerEl) {
      powerEl.classList.toggle('on', powerOn);
      powerEl.setAttribute('aria-checked', powerOn ? 'true' : 'false');
      // Keep power usable so Off stays Off / user can arm assist mid-checkout.
      powerEl.disabled = dead;
      powerEl.title = powerOn ? 'Turn extension off' : 'Turn extension on for checkout assist';
    }
    if (switchEl) {
      switchEl.disabled = true;
      switchEl.title = 'Finish this order on Flipkart first';
    }
    if (scanEl) {
      scanEl.hidden = true;
      scanEl.disabled = true;
    }
    const pill = document.getElementById('tsc-state-pill');
    const hint = document.getElementById('tsc-state-hint');
    if (pill) {
      if (!powerOn) {
        pill.textContent = 'Off';
        pill.classList.remove('on');
      } else {
        pill.textContent = 'Checkout';
        pill.classList.add('on');
      }
    }
    if (hint) hint.textContent = powerOn ? 'Complete on Flipkart' : 'Extension off';

    // Power off: never auto Continue / Deliver here / card fill / Pay — even if a mode is selected.
    if (!powerOn) {
      stopContinueLoop();
      stopDeliverHereLoop();
      stopPaymentCardLoop();
      stopPaymentHold();
      setStatus(
        'Extension off.\nManual checkout only — turn the top-right switch on for auto-fill / Pay.',
        '',
      );
      return;
    }

    const assist = readCheckoutAssist();
    if (pickedAddressState(assist) === 'mismatch') clearPaymentOpened();
    const order = checkoutOrderLabel();
    const named = Boolean(assist && assist.title && order && labelsMatch(order, assist.title));
    const paymentLine = 'Payment is open. Tap Pay on Flipkart to place this.';
    const openingLine = 'Opening payment…';
    if (onPaymentsPage()) {
      markPaymentOpened();
      stopContinueLoop();
      stopDeliverHereLoop();
      stopPaymentHold();
      if (wantsPaymentCardAssist() && readSavedCard()) {
        setStatus(
          named
            ? checkoutStatusText('API Pay (our affiliate already applied)…\nOTP next if Flipkart accepts.')
            : 'API Pay (our affiliate already applied)…\nOTP next if Flipkart accepts.',
          'busy',
        );
        startPaymentCardLoop();
      } else if (wantsPaymentCardAssist()) {
        setStatus(
          'Auto-checkout needs a saved card.\nAdd card number, expiry, and CVV in the panel.',
          'bad',
        );
      } else {
        setStatus(named ? checkoutStatusText(paymentLine) : paymentLine, 'ok');
      }
      return;
    }
    const hold = heldPaymentOrder();
    if (hold === 'wait') {
      paymentHoldChecks += 1;
      stopContinueLoop();
      setStatus(openingLine, 'busy');
      if (!paymentHoldTimer) {
        paymentHoldTimer = window.setTimeout(() => {
          paymentHoldTimer = 0;
          renderCheckoutAssist();
        }, 400);
      }
      return;
    }
    stopPaymentHold();
    paymentHoldChecks = 0;
    if (hold === 'hold') {
      stopContinueLoop();
      stopDeliverHereLoop();
      setStatus(
        checkoutStatusText('You left payment. Stay here, or tap Continue on Flipkart if you still want to pay.'),
        'ok',
      );
      return;
    }
    clearPaymentOpened();
    rememberSeenOrder();
    if (pickedAddressState(assist) === 'mismatch') {
      setStatus(checkoutStatusText('Switching to the address you picked…'), 'busy');
    } else {
      setStatus(named ? checkoutStatusText(openingLine) : openingLine, 'busy');
    }
    if (onViewCheckoutPage()) startContinueLoop();
    else startDeliverHereLoop();
  }

  function renderWatchModeChrome() {
    if (!rootEl || dead) return;
    rootEl.classList.remove('tsc-checkout-mode');
    const brandSmall = rootEl.querySelector('.tsc-copy small');
    if (brandSmall) brandSmall.textContent = `SuperCoin · ${VERSION}`;
    if (scanEl) {
      scanEl.hidden = false;
    }
    if (powerEl) {
      powerEl.disabled = dead;
      powerEl.title = powerOn ? 'Turn listening off' : 'Turn listening on';
    }
    renderListenChrome();
  }

  function friendlyDealName(watch, maxLen) {
    const limit = Number.isFinite(maxLen) ? maxLen : 72;
    const title = String(watch && watch.title || '').trim();
    if (title) return title.length > limit ? `${title.slice(0, Math.max(0, limit - 1))}…` : title;
    const label = String(watch && watch.label || '').trim();
    if (label && !/^https?:\/\//i.test(label)) {
      return label.length > limit ? `${label.slice(0, Math.max(0, limit - 1))}…` : label;
    }
    return 'SuperCoin deal';
  }

  function formatWatchingStatus(matches) {
    const items = Array.isArray(matches) ? matches.filter(item => item && item.productId) : [];
    if (!items.length) {
      return 'No SuperCoin deals on your wishlist yet.\nAdd some, and we’ll watch them for you.';
    }
    const lines = items.map((watch, index) => `${index + 1}. ${friendlyDealName(watch, 48)}`);
    if (items.length === 1) {
      return `Watching this deal:\n${lines[0]}\n\nWe’ll tell you when it’s ready to buy.`;
    }
    return `Watching these ${items.length} deals:\n${lines.join('\n')}\n\nWe’ll tell you when they’re ready to buy.`;
  }

  function unlockAudio() {
    try {
      const Ctx = window.AudioContext || window.webkitAudioContext;
      if (!Ctx) return null;
      if (!audioCtx) audioCtx = new Ctx();
      if (audioCtx.state === 'suspended') {
        const resume = audioCtx.resume();
        if (resume && typeof resume.catch === 'function') resume.catch(() => {});
      }
      return audioCtx.state === 'running' ? audioCtx : null;
    } catch (_error) {
      return null;
    }
  }

  function armAudioUnlock() {
    const once = () => {
      document.removeEventListener('pointerdown', once, true);
      document.removeEventListener('keydown', once, true);
      unlockAudio();
    };
    document.addEventListener('pointerdown', once, true);
    document.addEventListener('keydown', once, true);
  }

  function playBuyReadySound() {
    try {
      // resume() outside a user gesture is logged on chrome://extensions even when caught.
      if (!audioCtx || audioCtx.state !== 'running') return;
      const ctx = audioCtx;
      const now = ctx.currentTime;
      const tones = [
        { at: 0, freq: 880, dur: 0.16 },
        { at: 0.14, freq: 1175, dur: 0.2 },
      ];
      for (const tone of tones) {
        const osc = ctx.createOscillator();
        const gain = ctx.createGain();
        osc.type = 'sine';
        osc.frequency.value = tone.freq;
        gain.gain.setValueAtTime(0.0001, now + tone.at);
        gain.gain.exponentialRampToValueAtTime(0.18, now + tone.at + 0.02);
        gain.gain.exponentialRampToValueAtTime(0.0001, now + tone.at + tone.dur);
        osc.connect(gain);
        gain.connect(ctx.destination);
        osc.start(now + tone.at);
        osc.stop(now + tone.at + tone.dur + 0.02);
      }
    } catch (_error) {
      /* ignore autoplay blocks */
    }
  }

  function pulseBuyButton(button) {
    if (!button) return;
    button.classList.remove('tsc-buy-alert');
    // Restart CSS animation if it already ran.
    void button.offsetWidth;
    button.classList.add('tsc-buy-alert');
    window.setTimeout(() => {
      button.classList.remove('tsc-buy-alert');
    }, 1600);
  }

  function enabledBuyButtons() {
    if (!readyEl) return [];
    return [...readyEl.querySelectorAll('.tsc-buy')].filter(button => !button.disabled);
  }

  function stopBuyAlertLoop() {
    if (buyAlertTimer) {
      clearInterval(buyAlertTimer);
      buyAlertTimer = 0;
    }
  }

  function fireBuyAlerts() {
    if (dead || checkoutBusy || onCheckoutPage()) return;
    const buttons = enabledBuyButtons();
    if (!buttons.length) {
      stopBuyAlertLoop();
      return;
    }
    playBuyReadySound();
    buttons.forEach(pulseBuyButton);
  }

  function syncBuyAlertLoop() {
    if (dead || checkoutBusy || navigatingToBuy || onCheckoutPage() || !enabledBuyButtons().length) {
      stopBuyAlertLoop();
      return;
    }
    if (buyAlertTimer) return;
    // Interval only — no immediate fire (avoids sound/animation on Buy click).
    buyAlertTimer = window.setInterval(fireBuyAlerts, BUY_ALERT_MS);
  }

  function listingIdFromUrl(url) {
    const value = String(url || '');
    const match = value.match(/[?&]lid=([^&#]+)/i);
    if (!match) return '';
    try {
      return decodeURIComponent(match[1]).trim().toUpperCase();
    } catch (_error) {
      return String(match[1] || '').trim().toUpperCase();
    }
  }

  function listingIdFromWatch(watch) {
    const direct = String(watch && watch.listingId || '').trim();
    if (direct) return direct;
    return listingIdFromUrl(watch && watch.productUrl)
      || listingIdFromUrl(watch && watch.buyUrl);
  }

  /**
   * Same gate as probe `readAvailabilitySignals`: yellow SC banner text + coins/price > 50%.
   * Fetched on this Flipkart login (account-specific offer), not DB.
   */
  const LIVE_BANNER_MIN_PERCENT = 50;
  const LIVE_LOOT_BANNER_RE = /(\d[\d,]*)\s*SuperCoins?\s+cashback\s+on\s+this\s+product/i;
  const LIVE_PLUS_CASHBACK_RE = /(\d[\d,]*)\s*SuperCoins?\s+cashback\s+with(?:\s+Plus)?/i;
  const LIVE_BUYBOX_ACTION_RE = /"productActionButtonData_\d+"\s*:\s*\{[\s\S]{0,500}?"productActionButtonType"\s*:\s*"([^"]+)"/g;
  const LIVE_ACTION_TYPE_RE = /"productActionButtonType"\s*:\s*"([^"]+)"/g;
  const LIVE_PRODUCT_PRICE_RE = /"@type"\s*:\s*"Product"[\s\S]{0,8000}?"price"\s*:\s*"?(\d+(?:\.\d+)?)"?/i;
  const LIVE_SELLING_PRICE_RE = /"ppd"\s*:\s*\{[^}]{0,240}?"finalPrice"\s*:\s*(\d+)/;

  function matchLiveSuperCoinBanner(html) {
    const text = String(html || '');
    return text.match(LIVE_LOOT_BANNER_RE) || text.match(LIVE_PLUS_CASHBACK_RE);
  }

  function deriveLiveScPercent(coinAmount, price) {
    if (!coinAmount || !price || price <= 0) return null;
    return Math.round((coinAmount / price) * 10_000) / 100;
  }

  function liveBuyboxActionTypes(html) {
    const text = String(html || '');
    const scoped = new Set();
    for (const match of text.matchAll(LIVE_BUYBOX_ACTION_RE)) {
      if (match[1]) scoped.add(match[1]);
    }
    if (scoped.size) return scoped;
    const fallback = new Set();
    for (const match of text.matchAll(LIVE_ACTION_TYPE_RE)) {
      if (match[1]) fallback.add(match[1]);
    }
    return fallback;
  }

  function htmlHasLiveHighScBanner(html) {
    const banner = matchLiveSuperCoinBanner(html);
    if (!banner) return false;
    const coinAmount = Number(String(banner[1] || '').replace(/,/g, ''));
    const priceMatch = String(html || '').match(LIVE_PRODUCT_PRICE_RE)
      || String(html || '').match(LIVE_SELLING_PRICE_RE);
    const price = priceMatch ? Number(priceMatch[1]) : null;
    const percent = deriveLiveScPercent(
      Number.isFinite(coinAmount) ? coinAmount : null,
      Number.isFinite(price) ? price : null,
    );
    return percent != null && percent > LIVE_BANNER_MIN_PERCENT;
  }

  function htmlHasLiveNotifyMe(html) {
    return [...liveBuyboxActionTypes(html)].some((action) => String(action).startsWith('NOTIFY_ME'));
  }

  function pdpUrlForLiveBanner(watch) {
    const productId = String(watch && watch.productId || '').trim().toUpperCase();
    if (!productId) return '';
    const listingId = listingIdFromWatch(watch);
    if (listingId) {
      return `https://www.flipkart.com/product/p/itm${productId.toLowerCase()}?pid=${encodeURIComponent(productId)}&lid=${encodeURIComponent(listingId)}`;
    }
    const existing = String(watch && watch.productUrl || '').trim();
    if (existing) return existing;
    return `https://www.flipkart.com/product/p/itm${productId.toLowerCase()}?pid=${encodeURIComponent(productId)}`;
  }

  /** Account-specific live PDP check — probe parity: banner && !Notify Me. */
  async function confirmLiveHighScBanner(watch) {
    if (watch && watch.liveBannerOk === true) return { ok: true, reason: 'cached' };
    const url = pdpUrlForLiveBanner(watch);
    if (!url || !extensionAlive()) return { ok: false, reason: 'no_url' };
    try {
      const response = await fetch(url, {
        method: 'GET',
        credentials: 'include',
        headers: {
          Accept: 'text/html',
          'X-User-Agent': flipkartUa(),
        },
        cache: 'no-store',
      });
      if (!response.ok) return { ok: false, reason: 'fetch_failed' };
      const html = await response.text();
      if (!htmlHasLiveHighScBanner(html)) return { ok: false, reason: 'no_banner' };
      if (htmlHasLiveNotifyMe(html)) return { ok: false, reason: 'notify_me' };
      if (watch) watch.liveBannerOk = true;
      return { ok: true, reason: 'banner' };
    } catch (error) {
      if (isContextError(error)) markDead();
      return { ok: false, reason: 'fetch_error' };
    }
  }

  async function resolveListingId(watch) {
    const existing = listingIdFromWatch(watch);
    if (existing) {
      const productId = String(watch && watch.productId || '').trim();
      if (productId) listingIdCache.set(productId, existing);
      return existing;
    }
    const productId = String(watch && watch.productId || '').trim();
    if (productId && listingIdCache.has(productId)) {
      return listingIdCache.get(productId);
    }
    const productUrl = String(watch && watch.productUrl || '').trim();
    if (!productUrl || !extensionAlive()) return '';
    try {
      const response = await fetch(productUrl, {
        method: 'GET',
        credentials: 'include',
        headers: {
          Accept: 'text/html',
          'X-User-Agent': flipkartUa(),
        },
        cache: 'no-store',
      });
      const html = await response.text();
      const fromJson = html.match(/"listingId"\s*:\s*"(LST[^"]+)"/);
      if (fromJson) {
        if (productId) listingIdCache.set(productId, fromJson[1]);
        return fromJson[1];
      }
      if (productId) {
        const fromPid = html.match(new RegExp(`(LST${productId}[A-Z0-9]+)`));
        if (fromPid) {
          listingIdCache.set(productId, fromPid[1]);
          return fromPid[1];
        }
      }
    } catch (error) {
      if (isContextError(error)) markDead();
    }
    return '';
  }

  function normalizeAddress(raw) {
    if (!raw || typeof raw !== 'object') return null;
    const pincode = String(raw.pincode || raw.pinCode || '').trim();
    if (!/^\d{6}$/.test(pincode)) return null;
    const id = String(raw.id || raw.addressId || `${pincode}:${raw.name || ''}`).trim();
    const name = String(raw.name || '').trim();
    const tag = String(
      raw.displayLabel || raw.locationTypeTag || raw.tag || raw.label || '',
    ).trim();
    const city = String(raw.city || '').trim();
    const label = tag || name || city || `PIN ${pincode}`;
    return { id, name, pincode, label, city, isDefault: Boolean(raw.isDefault) };
  }

  function parseAddressesFromPayload(payload) {
    const list = [];
    const seen = new Set();
    const push = (raw) => {
      const addr = normalizeAddress(raw);
      if (!addr || seen.has(addr.id)) return;
      seen.add(addr.id);
      list.push(addr);
    };
    const walk = (node, depth) => {
      if (!node || depth > 6 || list.length > 40) return;
      if (Array.isArray(node)) {
        for (const item of node) {
          if (item && typeof item === 'object' && (item.pincode || item.pinCode)) {
            push(item);
          } else {
            walk(item, depth + 1);
          }
        }
        return;
      }
      if (typeof node !== 'object') return;
      if (node.pincode || node.pinCode) push(node);
      for (const value of Object.values(node)) {
        if (value && typeof value === 'object') walk(value, depth + 1);
      }
    };
    if (Array.isArray(payload && payload.RESPONSE)) {
      for (const item of payload.RESPONSE) push(item);
    } else {
      walk(payload, 0);
    }
    list.sort((a, b) => Number(b.isDefault) - Number(a.isDefault));
    return list;
  }

  async function fetchSavedAddresses() {
    if (!extensionAlive()) return [];
    const now = Date.now();
    if (
      Array.isArray(savedAddressesCache)
      && now - savedAddressesAt < ADDRESS_CACHE_MS
    ) {
      return savedAddressesCache;
    }

    try {
      const response = await fetch(CONTACTS_URL, {
        method: 'GET',
        credentials: 'include',
        headers: {
          Accept: '*/*',
          'Content-Type': 'application/json',
          'X-User-Agent': flipkartUa(),
          Origin: 'https://www.flipkart.com',
          Referer: 'https://www.flipkart.com/account/addresses',
        },
        cache: 'no-store',
      });
      if (!extensionAlive()) return [];
      if (response.status === 401 || response.status === 403) return [];
      const text = await response.text();
      const payload = readJson(text);
      const addresses = parseAddressesFromPayload(payload);
      if (addresses.length) {
        savedAddressesCache = addresses;
        savedAddressesAt = now;
        return addresses;
      }
    } catch (error) {
      if (isContextError(error)) markDead();
    }
    return Array.isArray(savedAddressesCache) ? savedAddressesCache : [];
  }

  async function fetchAddressesFromCheckout(productId, listingId) {
    if (!productId || !listingId || !extensionAlive()) return [];
    try {
      const response = await fetch(checkoutUrlFor(productId, listingId), {
        method: 'GET',
        credentials: 'include',
        headers: {
          Accept: 'text/html',
          'X-User-Agent': flipkartUa(),
        },
        cache: 'no-store',
        redirect: 'follow',
      });
      if (!extensionAlive() || !response.ok) return [];
      const html = await response.text();
      const blobs = [];
      const stateMatch = html.match(/window\.__INITIAL_STATE__\s*=\s*(\{[\s\S]*?\});/);
      if (stateMatch) blobs.push(stateMatch[1]);
      const jsonMatches = html.match(/\{"type":"BillingAddressInfo"[\s\S]{0,1200}?\}/g) || [];
      for (const chunk of jsonMatches.slice(0, 12)) blobs.push(chunk);
      const found = [];
      const seen = new Set();
      for (const blob of blobs) {
        const payload = readJson(blob);
        if (payload) {
          for (const addr of parseAddressesFromPayload(payload)) {
            if (seen.has(addr.id)) continue;
            seen.add(addr.id);
            found.push(addr);
          }
          continue;
        }
        const pin = (blob.match(/"pincode"\s*:\s*"(\d{6})"/) || [])[1];
        const name = (blob.match(/"name"\s*:\s*"([^"]+)"/) || [])[1] || '';
        const label = (blob.match(/"displayLabel"\s*:\s*"([^"]+)"/) || [])[1]
          || (blob.match(/"locationTypeTag"\s*:\s*"([^"]+)"/) || [])[1]
          || name;
        const id = (blob.match(/"id"\s*:\s*"([^"]+)"/) || [])[1] || `${pin}:${name}`;
        if (pin && !seen.has(id)) {
          seen.add(id);
          found.push({ id, name, pincode: pin, label: label || `PIN ${pin}`, city: '', isDefault: false });
        }
      }
      return found;
    } catch (error) {
      if (isContextError(error)) markDead();
      return [];
    }
  }

  function interpretSellersPayload(payload, pincode) {
    const response = payload && payload.RESPONSE;
    if (!response || typeof response !== 'object') {
      return { deliverable: false, seller: null, eta: null, error: 'bad sellers response' };
    }
    const page = response.pageContext && typeof response.pageContext === 'object'
      ? response.pageContext
      : {};
    const tracking = page.trackingDataV2 && typeof page.trackingDataV2 === 'object'
      ? page.trackingDataV2
      : {};
    let serviceable = tracking.serviceable === true;
    let seller = typeof tracking.sellerName === 'string' ? tracking.sellerName : null;
    let eta = typeof tracking.slaText === 'string' ? tracking.slaText : null;
    const actionTypes = [];

    const visit = (node, depth) => {
      if (!node || depth > 8) return;
      if (Array.isArray(node)) {
        for (const item of node.slice(0, 40)) visit(item, depth + 1);
        return;
      }
      if (typeof node !== 'object') return;
      if (typeof node.productActionButtonType === 'string') {
        actionTypes.push(node.productActionButtonType);
      }
      const listing = node.npsListing && typeof node.npsListing === 'object' ? node.npsListing : null;
      if (listing) {
        if (listing.serviceable === true) serviceable = true;
        const promise = listing.promise && typeof listing.promise === 'object' ? listing.promise : {};
        for (const option of promise.serviceabilityOptions || []) {
          if (!option || typeof option !== 'object') continue;
          const flag = option.isServiceable && typeof option.isServiceable === 'object'
            ? option.isServiceable
            : {};
          if (flag.value === true) serviceable = true;
        }
      }
      if (node.value && typeof node.value === 'object') {
        if (node.value.errorCode) {
          /* explicit pincode widget error — leave serviceable as-is unless no positive hit */
        }
      }
      for (const value of Object.values(node)) {
        if (value && typeof value === 'object') visit(value, depth + 1);
      }
    };
    visit(response, 0);

    const buyableAction = actionTypes.some(type => type === 'BUY_NOW' || type === 'ADD_TO_CART');
    const deliverable = serviceable || buyableAction;
    return {
      deliverable,
      seller,
      eta,
      pincode,
      error: null,
    };
  }

  async function checkServiceability(productId, listingId, pincode) {
    const pid = String(productId || '').trim();
    const lid = String(listingId || '').trim();
    const pin = String(pincode || '').trim();
    if (!pid || !lid || !/^\d{6}$/.test(pin)) {
      return { deliverable: false, seller: null, eta: null, error: 'missing pid/lid/pin' };
    }
    const cacheKey = `${pid}|${pin}|${lid}`;
    if (serviceabilityCache.has(cacheKey)) {
      return serviceabilityCache.get(cacheKey);
    }
    if (!extensionAlive()) {
      return { deliverable: false, seller: null, eta: null, error: 'dead' };
    }

    try {
      const response = await fetch(
        `${SELLERS_URL}?pid=${encodeURIComponent(pid)}`,
        {
          method: 'POST',
          credentials: 'include',
          headers: {
            Accept: '*/*',
            'Content-Type': 'application/json',
            'X-User-Agent': flipkartUa(),
            Origin: 'https://www.flipkart.com',
            Referer: 'https://www.flipkart.com/',
          },
          body: JSON.stringify({
            requestContext: { productId: pid, listingId: lid },
            locationContext: { pincode: pin },
          }),
          cache: 'no-store',
        },
      );
      if (!extensionAlive()) {
        return { deliverable: false, seller: null, eta: null, error: 'dead' };
      }
      const text = await response.text();
      if (!response.ok) {
        const result = {
          deliverable: false,
          seller: null,
          eta: null,
          error: `sellers HTTP ${response.status}`,
        };
        serviceabilityCache.set(cacheKey, result);
        return result;
      }
      const payload = readJson(text);
      const result = interpretSellersPayload(payload, pin);
      serviceabilityCache.set(cacheKey, result);
      return result;
    } catch (error) {
      if (isContextError(error)) markDead();
      return {
        deliverable: false,
        seller: null,
        eta: null,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }

  async function mapPool(items, limit, worker) {
    const results = new Array(items.length);
    let next = 0;
    const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (next < items.length) {
        const index = next;
        next += 1;
        results[index] = await worker(items[index], index);
      }
    });
    await Promise.all(runners);
    return results;
  }

  async function resolveDeliverableAddresses(watch) {
    const productId = String(watch && watch.productId || '').trim();
    if (!productId) {
      return { ok: false, addresses: [], error: 'missing product' };
    }
    let addresses = await fetchSavedAddresses();
    const listingId = await resolveListingId(watch);
    if (!extensionAlive()) {
      return { ok: false, addresses: [], error: 'dead' };
    }
    if (!listingId) {
      return { ok: false, addresses: [], error: 'missing listing' };
    }
    if (!addresses.length) {
      addresses = await fetchAddressesFromCheckout(productId, listingId);
      if (addresses.length) {
        savedAddressesCache = addresses;
        savedAddressesAt = Date.now();
      }
    }
    if (!addresses.length) {
      return { ok: false, addresses: [], error: 'no saved addresses' };
    }

    const uniquePins = [...new Set(addresses.map(addr => addr.pincode))];
    const pinResults = await mapPool(
      uniquePins,
      SERVICEABILITY_CONCURRENCY,
      async (pincode) => {
        const result = await checkServiceability(productId, listingId, pincode);
        return { pincode, result };
      },
    );
    if (!extensionAlive()) {
      return { ok: false, addresses: [], error: 'dead' };
    }

    const deliverablePins = new Set(
      pinResults
        .filter(row => row && row.result && row.result.deliverable)
        .map(row => row.pincode),
    );
    const deliverable = addresses.filter(addr => deliverablePins.has(addr.pincode));
    const firstHit = pinResults.find(row => row && row.result && row.result.deliverable);
    return {
      ok: true,
      addresses: deliverable,
      seller: firstHit && firstHit.result ? firstHit.result.seller : null,
      eta: firstHit && firstHit.result ? firstHit.result.eta : null,
      checked: addresses.length,
    };
  }

  function watchCanBuy(watch) {
    return Boolean(
      watch
      && watch.inStock === true
      && watch.addressResolved
      && Array.isArray(watch.deliverableAddresses)
      && watch.deliverableAddresses.length
      && watch.selectedAddressId,
    );
  }

  function noteAutoCheckoutAvailability() {
    const now = Date.now();
    const buyableIds = new Set();
    for (const item of lastReadyItems) {
      if (!item || !item.productId) continue;
      if (!watchCanBuy(item)) {
        autoCheckoutAvailableAt.delete(item.productId);
        continue;
      }
      buyableIds.add(item.productId);
      if (!autoCheckoutAvailableAt.has(item.productId)) {
        autoCheckoutAvailableAt.set(item.productId, now);
      }
    }
    for (const pid of [...autoCheckoutAvailableAt.keys()]) {
      if (!buyableIds.has(pid)) autoCheckoutAvailableAt.delete(pid);
    }
    for (const pid of [...autoCheckoutStartedFor]) {
      if (!buyableIds.has(pid)) autoCheckoutStartedFor.delete(pid);
    }
    for (const pid of [...liveBannerFailByPid.keys()]) {
      if (!buyableIds.has(pid)) liveBannerFailByPid.delete(pid);
    }
  }

  function pickAutoCheckoutWatch() {
    noteAutoCheckoutAvailability();
    const candidates = lastReadyItems.filter((item) => {
      if (!watchCanBuy(item) || autoCheckoutStartedFor.has(item.productId)) return false;
      // Cooldown after live banner miss on this account — avoid stuck Checking loop.
      if (liveBannerFailActive(item.productId)) return false;
      return true;
    });
    if (!candidates.length) return null;

    // On a product page, that deal wins if it itself is buyable.
    const pagePid = currentPageProductId();
    if (pagePid) {
      const pageWatch = candidates.find(item => item.productId === pagePid);
      if (pageWatch) return pageWatch;
    }

    // Wishlist / multi-ready: the one that became buyable first.
    candidates.sort((a, b) => {
      const ta = autoCheckoutAvailableAt.get(a.productId) ?? Number.MAX_SAFE_INTEGER;
      const tb = autoCheckoutAvailableAt.get(b.productId) ?? Number.MAX_SAFE_INTEGER;
      if (ta !== tb) return ta - tb;
      return String(a.productId).localeCompare(String(b.productId));
    });
    return candidates[0] || null;
  }

  function maybeAutoCheckout() {
    if (dead || !powerOn || !enabled || !autoCheckout) return;
    if (checkoutBusy || navigatingToBuy || resumeInFlight) return;
    if (onCheckoutPage() || onLoginPage()) return;
    const watch = pickAutoCheckoutWatch();
    if (!watch || !watch.productId) return;
    autoCheckoutStartedFor.add(watch.productId);
    const name = friendlyDealName(watch, 48);
    rememberStatus(`Opening payment…\n${name}`, 'busy', { force: true }).catch(() => undefined);
    startCheckout(watch).then((opened) => {
      if (opened) return;
      // Banner/address fail returns false — clear so we are not stuck “started”.
      autoCheckoutStartedFor.delete(watch.productId);
    }).catch((error) => {
      autoCheckoutStartedFor.delete(watch.productId);
      if (isContextError(error)) markDead();
      else setStatus(error instanceof Error ? error.message : String(error), 'bad');
    });
  }

  function ensureSelectedAddress(watch) {
    const addresses = Array.isArray(watch && watch.deliverableAddresses)
      ? watch.deliverableAddresses
      : [];
    if (!addresses.length) {
      watch.selectedAddressId = '';
      return null;
    }
    const selected = addresses.find(addr => addr.id === watch.selectedAddressId);
    if (selected) return selected;
    const preferred = addresses.find(addr => addr.isDefault) || addresses[0];
    watch.selectedAddressId = preferred.id;
    return preferred;
  }

  function addressOptionLabel(addr) {
    const label = String(addr.label || 'Address').trim();
    const city = String(addr.city || '').trim();
    if (city && !label.toLowerCase().includes(city.toLowerCase())) {
      return `${label} · ${addr.pincode} · ${city}`;
    }
    return `${label} · ${addr.pincode}`;
  }

  function addressSlotInnerHtml(watch) {
    if (!watch.addressResolved || !Array.isArray(watch.deliverableAddresses)) {
      return `
        <div class="tsc-addr-msg busy">
          <span class="tsc-spinner tsc-spinner-sm" aria-hidden="true"></span>
          <span>Checking which addresses can take this…</span>
        </div>
        <div class="tsc-addr-skel" aria-hidden="true">
          <i></i><i></i><i></i>
        </div>
      `;
    }
    if (!watch.deliverableAddresses.length) {
      const message = watch.addressError
        || 'None of your saved addresses can take this.';
      return `<div class="tsc-addr-msg bad">${escapeHtml(message)}</div>`;
    }
    ensureSelectedAddress(watch);
    const group = `tsc-addr-${watch.productId}`;
    const options = watch.deliverableAddresses.map((addr) => {
      const checked = addr.id === watch.selectedAddressId ? 'checked' : '';
      return `
        <label class="tsc-addr-option">
          <input
            type="radio"
            name="${escapeHtml(group)}"
            value="${escapeHtml(addr.id)}"
            data-product-id="${escapeHtml(watch.productId)}"
            ${checked}
          />
          <span>${escapeHtml(addressOptionLabel(addr))}</span>
        </label>
      `;
    }).join('');
    return `
      <div class="tsc-addr-heading">Select delivery address</div>
      <div class="tsc-addr-list" role="radiogroup" aria-label="Select delivery address">
        ${options}
      </div>
    `;
  }

  function addressSlotHtml(watch) {
    const tone = !watch.addressResolved
      ? 'busy'
      : (watch.deliverableAddresses && watch.deliverableAddresses.length ? 'ok' : 'bad');
    return `
      <div class="tsc-addr ${tone}" data-product-id="${escapeHtml(watch.productId)}">
        ${addressSlotInnerHtml(watch)}
      </div>
    `;
  }

  function paintAddressSlot(watch) {
    if (!readyEl || !watch || !watch.productId) return;
    const slot = readyEl.querySelector(`.tsc-addr[data-product-id="${watch.productId}"]`);
    if (!slot) return;
    const tone = !watch.addressResolved
      ? 'busy'
      : (watch.deliverableAddresses && watch.deliverableAddresses.length ? 'ok' : 'bad');
    slot.className = `tsc-addr ${tone}`;
    slot.innerHTML = addressSlotInnerHtml(watch);
    bindAddressInputs(slot);
    updateBuyButtons();
    applyLayout();
  }

  function bindAddressInputs(root) {
    const scope = root || readyEl;
    if (!scope) return;
    scope.querySelectorAll('input[type="radio"][data-product-id]').forEach((input) => {
      if (input.dataset.bound === '1') return;
      input.dataset.bound = '1';
      input.addEventListener('change', () => {
        if (!input.checked) return;
        const productId = input.getAttribute('data-product-id');
        const watch = lastReadyItems.find(item => item.productId === productId);
        if (!watch) return;
        watch.selectedAddressId = input.value;
        updateBuyButtons();
      });
    });
  }

  function updateBuyButtons() {
    if (!readyEl) return;
    readyEl.querySelectorAll('.tsc-buy').forEach((button) => {
      const productId = button.getAttribute('data-product-id');
      const watch = lastReadyItems.find(item => item.productId === productId);
      const canBuy = watchCanBuy(watch);
      const enable = Boolean(canBuy && !checkoutBusy);
      const outOfStock = Boolean(watch && watch.inStock !== true);
      const resolvingAddr = Boolean(watch && !watch.addressResolved);
      button.disabled = !enable;
      if (checkoutBusy) {
        button.textContent = 'Opening…';
      } else if (button.classList.contains('solo')) {
        button.textContent = outOfStock ? 'Out of stock' : (resolvingAddr ? 'Checking…' : 'Buy now');
      } else {
        button.textContent = outOfStock ? 'Out of stock' : (resolvingAddr ? 'Checking…' : 'Buy');
      }
      button.title = enable
        ? (autoCheckout ? 'Opens Flipkart payment when ready' : 'Open Flipkart checkout')
        : (checkoutBusy
          ? 'Opening checkout — hang tight'
          : (outOfStock
            ? 'Out of stock'
            : (resolvingAddr
              ? 'Checking which addresses can take this…'
              : 'Not deliverable to any of your saved addresses')));
    });
    syncBuyAlertLoop();
    maybeAutoCheckout();
  }

  async function enrichReadyAddresses(readyItems, token) {
    const items = Array.isArray(readyItems) ? readyItems.filter(item => item && item.productId) : [];
    if (!items.length || dead) return;

    for (const watch of items) {
      paintAddressSlot(watch);
    }
    updateBuyButtons();

    const pending = items.filter(item => !item.addressResolved);
    if (pending.length && !checkoutBusy && !navigatingToBuy && !onCheckoutPage()) {
      await rememberWatchStatus(
        pending.length === 1
          ? 'Checking which address can take this deal…'
          : `Checking delivery for ${pending.length} deals…`,
        'busy',
      );
    }

    for (const watch of items) {
      if (token !== addressResolveToken || dead || !extensionAlive()) return;
      if (watch.addressResolved) continue;
      try {
        const result = await resolveDeliverableAddresses(watch);
        if (token !== addressResolveToken || dead) return;
        if (!result.ok && result.error === 'dead') return;
        watch.deliverableAddresses = result.addresses || [];
        watch.addressResolved = true;
        watch.addressError = !result.addresses || !result.addresses.length
          ? (result.error === 'no saved addresses'
            ? 'Could not load your Flipkart addresses.'
            : 'None of your saved addresses can take this.')
          : '';
        ensureSelectedAddress(watch);
        // Keep the panel's live copy in sync across poll re-renders.
        const live = lastReadyItems.find(item => item.productId === watch.productId);
        if (live) {
          live.deliverableAddresses = watch.deliverableAddresses;
          live.addressResolved = true;
          live.selectedAddressId = watch.selectedAddressId;
          live.addressError = watch.addressError;
        }
        paintAddressSlot(watch);
        updateBuyButtons();
      } catch (error) {
        if (isContextError(error)) {
          markDead();
          return;
        }
        if (token !== addressResolveToken) return;
        watch.deliverableAddresses = [];
        watch.addressResolved = true;
        watch.addressError = 'Could not check your addresses right now.';
        watch.selectedAddressId = '';
        const live = lastReadyItems.find(item => item.productId === watch.productId);
        if (live) {
          live.deliverableAddresses = [];
          live.addressResolved = true;
          live.addressError = watch.addressError;
          live.selectedAddressId = '';
        }
        paintAddressSlot(watch);
        updateBuyButtons();
      }
    }
    maybeAutoCheckout();
  }

  function checkoutUrlFor(productId, listingId) {
    const params = new URLSearchParams({
      pid: productId,
      lid: listingId,
      quantity: '1',
    });
    return `https://www.flipkart.com/checkout/init?${params.toString()}`;
  }

  function validDc(value) {
    const id = String(value || '').trim();
    return /^[A-Za-z0-9-]{1,16}$/.test(id) ? id : '';
  }

  function dcFromPage() {
    try {
      const env = window.appEnvironment || {};
      return validDc(env.dcId || env.dc || env.dataCenterId);
    } catch (_error) {
      return '';
    }
  }

  function parseDcChange(status, text) {
    if (status !== 406 || !text) return '';
    let payload = null;
    try {
      payload = JSON.parse(text);
    } catch (_error) {
      return '';
    }
    if (!payload || typeof payload !== 'object') return '';
    const code = payload.ERROR_CODE;
    const message = String(payload.ERROR_MESSAGE || '');
    if (code !== 2000 && String(code) !== '2000' && !/DC Change/i.test(message)) return '';
    const response = payload.RESPONSE;
    let id = response && typeof response === 'object' ? response.id : '';
    if (id == null || id === '') {
      const meta = payload.META_INFO;
      const info = meta && typeof meta === 'object' ? meta.dcInfo : null;
      id = info && typeof info === 'object' ? info.id : '';
    }
    return validDc(id);
  }

  async function romePost(path, body) {
    const fromPage = dcFromPage();
    if (fromPage) romeDc = fromPage;
    let lastStatus = 0;
    for (let hop = 0; hop < 3; hop += 1) {
      const response = await fetch(`https://${romeDc}.rome.api.flipkart.com${path}`, {
        method: 'POST',
        credentials: 'include',
        headers: {
          Accept: '*/*',
          'Content-Type': 'application/json',
          'X-User-Agent': flipkartUa(),
          Origin: 'https://www.flipkart.com',
          Referer: location.href,
        },
        body: JSON.stringify(body),
        cache: 'no-store',
      });
      const text = await response.text();
      if (response.ok) return { ok: true, status: response.status, text };
      const next = parseDcChange(response.status, text);
      lastStatus = response.status;
      if (!next || next === romeDc) return { ok: false, status: response.status, text };
      romeDc = next;
    }
    return { ok: false, status: lastStatus, text: '' };
  }

  function collectNepApplies(payload) {
    let nepContext = '';
    const offers = [];
    const seen = new Set();
    function walk(node, depth) {
      if (!node || depth > 18) return;
      if (Array.isArray(node)) {
        for (let i = 0; i < node.length; i += 1) walk(node[i], depth + 1);
        return;
      }
      if (typeof node !== 'object') return;
      if (
        !nepContext
        && typeof node.nepContext === 'string'
        && node.nepContext.indexOf('"l":') !== -1
      ) {
        nepContext = node.nepContext;
      }
      const cta = node.actionCta;
      const action = cta && cta.action;
      const ctaText = cta && cta.value && cta.value.ctaText;
      if (
        action
        && action.type === 'NEP_OFFER'
        && /^apply$/i.test(String(ctaText || ''))
        && node.applied !== true
        && action.params
        && typeof action.params.userSelectionContext === 'string'
      ) {
        const key = action.params.userSelectionContext;
        if (!seen.has(key)) {
          seen.add(key);
          offers.push(action.params);
        }
      }
      const values = Object.values(node);
      for (let i = 0; i < values.length; i += 1) {
        const value = values[i];
        if (value && typeof value === 'object') walk(value, depth + 1);
      }
    }
    walk(payload, 0);
    return { nepContext, offers };
  }

  function markOfferOperation(ctx) {
    if (!ctx || typeof ctx !== 'object') return false;
    if (ctx.offerContext && typeof ctx.offerContext === 'object') {
      ctx.offerContext.operation = 'ADD';
      return true;
    }
    if (!Array.isArray(ctx.offerContexts) || !ctx.offerContexts.length) return false;
    ctx.offerContexts = ctx.offerContexts.map(item => (
      item && typeof item === 'object' ? { ...item, operation: 'ADD' } : item
    ));
    return true;
  }

  async function fetchProductPage(pageUri) {
    const response = await fetch('https://www.flipkart.com/api/4/page/fetch', {
      method: 'POST',
      credentials: 'include',
      headers: {
        Accept: '*/*',
        'Content-Type': 'application/json',
        'X-User-Agent': flipkartUa(),
        Origin: 'https://www.flipkart.com',
        Referer: location.href,
      },
      body: JSON.stringify({
        pageUri,
        pageContext: { trackingContext: { context: {} }, networkSpeed: 10000 },
      }),
      cache: 'no-store',
    });
    if (!response.ok) return null;
    return response.json();
  }

  async function applyVisibleOffers(productId, listingId) {
    const onPage = location.href.indexOf(productId) !== -1;
    const pageUri = onPage
      ? `${location.pathname}${location.search}`
      : `/product/p/itm${String(productId).toLowerCase()}?pid=${encodeURIComponent(productId)}&lid=${encodeURIComponent(listingId)}`;
    const seen = new Set();
    let applied = 0;
    for (let pass = 0; pass < 3 && applied < 12; pass += 1) {
      const payload = await fetchProductPage(pageUri);
      if (!payload) break;
      const found = collectNepApplies(payload);
      if (!found.nepContext || !found.offers.length) break;
      let added = 0;
      for (let i = 0; i < found.offers.length && applied < 12; i += 1) {
        const params = found.offers[i];
        const key = params.userSelectionContext;
        if (seen.has(key)) continue;
        seen.add(key);
        let ctx = null;
        try {
          ctx = JSON.parse(key);
        } catch (_error) {
          continue;
        }
        if (!markOfferOperation(ctx)) continue;
        const result = await romePost('/api/1/action/view', {
          actionRequestContext: {
            ...params,
            type: 'NEP_OFFER',
            userSelectionContext: JSON.stringify(ctx),
            slotId: 13,
            nepContext: found.nepContext,
          },
        });
        if (result.ok && /"actionSuccess"\s*:\s*true/.test(result.text || '')) {
          applied += 1;
          added += 1;
        }
      }
      if (!added) break;
    }
    return applied;
  }

  /**
   * FlashCart-speed path after OUR affiliate hop:
   * cart → checkout → paymentToken → fkpay CREDIT → bank OTP form.
   * Skips viewcheckout Continue + payments Pay UI clicks.
   */
  async function runDirectApiCheckoutToOtp(productId, listingId) {
    const pid = String(productId || '').trim();
    const lid = String(listingId || '').trim();
    if (!pid || !lid) return { ok: false, error: 'Missing product for checkout' };
    if (!AUTO_CLICK_PAY || !wantsPaymentCardAssist() || !readSavedCard()) {
      return { ok: false, skipped: true };
    }

    fkpayDone = false;
    fkpayBusy = false;
    setStatus('Affiliate done.\nCart → checkout → API Pay → OTP…', 'busy');

    const cartContext = {
      [lid]: {
        productId: pid,
        quantity: 1,
        cashifyDiscountApplied: false,
        vulcanDiscountApplied: false,
        payWithEMISelected: false,
      },
    };
    const cart = await romePost(BUY_CART_PATH, { cartContext, pageType: 'ProductPage' });
    if (!cart.ok) return { ok: false, error: `cart HTTP ${cart.status}` };

    // FlashCart uses loginFlow=false&view=FLIPKART (not infoLevel=order_summary).
    let checkout = await romePost('/api/5/checkout?loginFlow=false&view=FLIPKART', {
      checkoutType: 'PHYSICAL',
      cartRequest: {
        cartContext: {
          [lid]: { quantity: 1, payWithEMISelected: false },
        },
      },
    });
    if (!checkout.ok || /"ERROR_CODE"\s*:\s*(?!null)/.test(checkout.text || '')) {
      checkout = await romePost(BUY_CHECKOUT_PATH, {
        checkoutType: 'PHYSICAL',
        cartRequest: { pageType: 'ProductPage', cartContext },
      });
    }
    if (!checkout.ok || /"ERROR_CODE"\s*:\s*(?!null)/.test(checkout.text || '')) {
      return { ok: false, error: `checkout HTTP ${checkout.status}` };
    }

    try {
      const data = JSON.parse(checkout.text || '');
      const item = data
        && data.RESPONSE
        && data.RESPONSE.orderSummary
        && data.RESPONSE.orderSummary.requestedStores
        && data.RESPONSE.orderSummary.requestedStores[0]
        && data.RESPONSE.orderSummary.requestedStores[0].buyableStateItems
        && data.RESPONSE.orderSummary.requestedStores[0].buyableStateItems[0];
      const promise = item && item.itemPromiseInfo;
      if (promise && promise.serviceable === false) {
        const text = String(promise.serviceabilityText || 'Not deliverable to default address');
        return { ok: false, error: text };
      }
    } catch (_error) {
      /* ignore parse — still try paymentToken */
    }

    return tryFlashcartStyleCardPay();
  }

  async function openBuyNowCheckout(productId, listingId) {
    const pid = String(productId || '').trim();
    const lid = String(listingId || '').trim();
    if (!pid || !lid) throw new Error('Missing product for checkout');

    // Fast path: our affiliate already landed → skip Continue/Pay UI → OTP.
    if (AUTO_CLICK_PAY && wantsPaymentCardAssist() && readSavedCard()) {
      try {
        const applied = await applyVisibleOffers(pid, lid);
        if (applied > 0) {
          setStatus(
            applied === 1
              ? 'Applied 1 offer.\nGoing straight to API Pay…'
              : `Applied ${applied} offers.\nGoing straight to API Pay…`,
            'busy',
          );
        }
      } catch (_error) {
        /* offers optional for FlashCart-speed path */
      }
      const direct = await runDirectApiCheckoutToOtp(pid, lid);
      if (direct.ok) return;
      setStatus(
        `Direct OTP path failed.\n${direct.error || 'unknown'}\nOpening checkout page…`,
        'busy',
      );
    } else {
      setStatus('Applying every offer on this account…', 'busy');
      try {
        const applied = await applyVisibleOffers(pid, lid);
        if (applied > 0) {
          setStatus(
            applied === 1
              ? 'Applied 1 offer.\nOpening Flipkart checkout…'
              : `Applied ${applied} offers.\nOpening Flipkart checkout…`,
            'busy',
          );
        } else {
          setStatus('Opening Flipkart checkout…\nMatching your delivery address next.', 'busy');
        }
      } catch (_error) {
        setStatus('Opening Flipkart checkout…\nMatching your delivery address next.', 'busy');
      }
      const cartContext = {
        [lid]: {
          productId: pid,
          quantity: 1,
          cashifyDiscountApplied: false,
          vulcanDiscountApplied: false,
          payWithEMISelected: false,
        },
      };
      const cart = await romePost(BUY_CART_PATH, { cartContext, pageType: 'ProductPage' });
      if (!cart.ok) {
        throw new Error(`Could not start this buy (${cart.status})`);
      }
      const checkout = await romePost(BUY_CHECKOUT_PATH, {
        checkoutType: 'PHYSICAL',
        cartRequest: { pageType: 'ProductPage', cartContext },
      });
      if (!checkout.ok || /"ERROR_CODE"\s*:\s*(?!null)/.test(checkout.text || '')) {
        throw new Error(`Could not open checkout (${checkout.status})`);
      }
    }
    location.assign(VIEW_CHECKOUT_URL);
  }

  function readPendingCheckout() {
    try {
      const raw = sessionStorage.getItem(PENDING_CHECKOUT_KEY);
      if (!raw) return null;
      const parsed = JSON.parse(raw);
      if (!parsed || typeof parsed !== 'object') return null;
      const checkoutUrl = String(parsed.checkoutUrl || '').trim();
      const at = Number(parsed.at) || 0;
      if (!checkoutUrl || !at) return null;
      if (Date.now() - at > PENDING_CHECKOUT_MS) {
        sessionStorage.removeItem(PENDING_CHECKOUT_KEY);
        return null;
      }
      return {
        checkoutUrl,
        productId: String(parsed.productId || ''),
        listingId: String(parsed.listingId || ''),
        buyUrl: String(parsed.buyUrl || ''),
        at,
      };
    } catch (_error) {
      return null;
    }
  }

  function clearPendingCheckout() {
    try {
      sessionStorage.removeItem(PENDING_CHECKOUT_KEY);
    } catch (_error) {
      /* ignore */
    }
  }

  function rememberPendingCheckout(payload) {
    try {
      sessionStorage.setItem(PENDING_CHECKOUT_KEY, JSON.stringify({
        ...payload,
        at: Date.now(),
      }));
    } catch (_error) {
      /* ignore quota / private mode */
    }
  }

  function isAffiliateBuyUrl(url) {
    const value = String(url || '').trim();
    if (!value) return false;
    try {
      const parsed = new URL(value, location.href);
      const host = parsed.hostname.toLowerCase();
      // ExtraPe sometimes lands as www.flipkart.com/...?affid=... (still a tracking hop).
      if (host === 'www.flipkart.com' || host === 'flipkart.com') {
        return Boolean(
          parsed.searchParams.get('affid')
          || /\/extrape\//i.test(parsed.pathname)
          || /(?:^|[?&])affid=/i.test(parsed.search),
        );
      }
      if (host.endsWith('.flipkart.com') && host !== 'dl.flipkart.com') return false;
      return true;
    } catch (_error) {
      return false;
    }
  }

  async function resolveAffiliateBuyUrl(watch) {
    const existing = String(watch && watch.buyUrl || '').trim();
    if (isAffiliateBuyUrl(existing)) {
      return {
        buyUrl: existing,
        affiliateProvider: watch.affiliateProvider || null,
      };
    }
    if (!watch || !watch.productId || !extensionAlive()) {
      return { buyUrl: '', affiliateProvider: null };
    }
    const scan = await askBackground('tapworthy.probeScan', {
      productIds: [watch.productId],
    });
    if (!scan || !scan.ok) {
      return { buyUrl: '', affiliateProvider: null };
    }
    const match = (Array.isArray(scan.matches) ? scan.matches : [])
      .find(item => item && item.productId === watch.productId);
    const buyUrl = String(match && match.buyUrl || '').trim();
    const affiliateProvider = match && match.affiliateProvider
      ? match.affiliateProvider
      : null;
    if (isAffiliateBuyUrl(buyUrl)) {
      watch.buyUrl = buyUrl;
      watch.affiliateProvider = affiliateProvider;
      const live = lastReadyItems.find(item => item.productId === watch.productId);
      if (live) {
        live.buyUrl = buyUrl;
        live.affiliateProvider = affiliateProvider;
      }
      return { buyUrl, affiliateProvider };
    }
    return { buyUrl: '', affiliateProvider: null };
  }

  function resumePendingCheckout() {
    if (!AUTO_CHECKOUT_AFTER_AFFILIATE) {
      clearPendingCheckout();
      return false;
    }
    if (dead || !powerOn || onLoginPage() || resumeInFlight) return false;
    if (onViewCheckoutPage() || onPaymentsPage()) {
      clearPendingCheckout();
      return false;
    }
    const pending = readPendingCheckout();
    if (!pending) return false;
    const pagePid = currentPageProductId();
    if (pagePid && pending.productId && pagePid !== pending.productId) return false;
    resumeInFlight = true;
    setStatus('Redirecting to the payment page…', 'busy');
    const lid = String(pending.listingId || '').trim()
      || listingIdFromUrl(pending.checkoutUrl)
      || listingIdFromUrl(pending.buyUrl);
    const open = lid && pending.productId
      ? openBuyNowCheckout(pending.productId, lid)
      : Promise.reject(new Error('Missing product for checkout'));
    open
      .then(() => {
        clearPendingCheckout();
      })
      .catch((error) => {
        if (isContextError(error)) {
          markDead();
          return;
        }
        // Last resort: Flipkart checkout/init URL (still better than sitting on PDP).
        const fallback = String(pending.checkoutUrl || '').trim();
        if (fallback && /\/checkout\/init/i.test(fallback)) {
          clearPendingCheckout();
          location.assign(fallback);
          return;
        }
        setStatus(
          error instanceof Error ? error.message : 'Could not open checkout.',
          'bad',
        );
      })
      .finally(() => {
        resumeInFlight = false;
      });
    return true;
  }

  /** @returns {Promise<boolean>} true when checkout navigation / open was accepted */
  async function startCheckout(watch) {
    if (dead || checkoutBusy || navigatingToBuy || !watch || !watch.productId) return false;
    const statusOpts = { force: true };
    if (!powerOn) {
      await rememberStatus(
        'Extension is off.\nTurn the top-right switch on to run checkout assist.',
        '',
        statusOpts,
      );
      return false;
    }
    if (!enabled && !watch.autoBuy) {
      await rememberStatus('Turn this on first.', '', statusOpts);
      return false;
    }
    if (watch.inStock !== true) {
      await rememberStatus('Out of stock now.\nBuy stays off until it’s back.', 'bad', statusOpts);
      updateBuyButtons();
      return false;
    }
    const name = friendlyDealName(watch, 64);
    // Live Flipkart (this account): >50% SC banner required — same as probe.
    setCheckoutStage('offer', name);
    await rememberStatus(`Checking SuperCoin banner…\n${name}`, 'busy', statusOpts);
    const bannerLive = await confirmLiveHighScBanner(watch);
    if (!extensionAlive()) return false;
    if (!bannerLive.ok) {
      markLiveBannerFail(watch, bannerLive.reason);
      setCheckoutStage('failed', bannerLive.reason || 'No SuperCoin on this login');
      pushWhyNot(bannerLive.reason || 'No high SuperCoin on this Flipkart login', {
        productId: watch.productId,
        title: name,
      });
      await rememberStatus(liveBannerFailMessage(watch, bannerLive.reason), 'bad', {
        force: true,
        holdMs: 15_000,
      });
      updateBuyButtons();
      return false;
    }
    clearLiveBannerFail(watch.productId);
    setCheckoutStage('checkout', name);
    ensureSelectedAddress(watch);
    if (!watchCanBuy(watch)) {
      await rememberStatus(
        watch && watch.addressResolved
          ? `None of your saved addresses can take this deal.\n${name}`
          : `Still checking your addresses…\n${name}`,
        'bad',
        { force: true, holdMs: 10_000 },
      );
      updateBuyButtons();
      return false;
    }
    checkoutBusy = true;
    navigatingToBuy = false;
    stopBuyAlertLoop();
    updateBuyButtons();
    renderScan();
    const selected = ensureSelectedAddress(watch);
    const selectedLabel = selected ? addressOptionLabel(selected) : '';

    try {
      if (onLoginPage()) {
        await rememberStatus('Please log into Flipkart first, then try again.', 'bad', statusOpts);
        return false;
      }
      const listingId = await resolveListingId(watch);
      if (!extensionAlive()) return false;
      if (!listingId) {
        await rememberStatus(
          `Could not open checkout for this deal yet.\n${name}`,
          'bad',
          statusOpts,
        );
        return false;
      }
      rememberCheckoutAssist({
        productId: watch.productId,
        title: name,
        addressLabel: selectedLabel,
        addressId: selected && selected.id ? selected.id : '',
        addressName: selected && selected.name ? selected.name : '',
        pincode: selected && selected.pincode ? selected.pincode : '',
      });
      // Telegram affiliate click already tracked this visit. Skip a second hop.
      if (watch.skipAffiliate) {
        clearPendingCheckout();
        setCheckoutStage('payment', name);
        await rememberStatus(`Opening Flipkart checkout…\n${name}`, 'busy', statusOpts);
        await openBuyNowCheckout(watch.productId, listingId);
        setCheckoutStage('otp', 'Enter OTP on this page — we never type it');
        rememberLastEvent({
          at: Date.now(),
          productId: watch.productId,
          title: name,
          outcome: 'Opened payment — enter OTP',
        });
        navigatingToBuy = true;
        stopBuyAlertLoop();
        return true;
      }
      setCheckoutStage('payment', name);
      await rememberStatus(`Redirecting to the payment page…\n${name}`, 'busy', statusOpts);
      const affiliate = await resolveAffiliateBuyUrl(watch);
      if (!extensionAlive()) return false;
      const buyUrl = affiliate.buyUrl;
      if (!isAffiliateBuyUrl(buyUrl)) {
        clearPendingCheckout();
        await rememberStatus(`Opening Flipkart checkout…\n${name}`, 'busy', statusOpts);
        await openBuyNowCheckout(watch.productId, listingId);
        navigatingToBuy = true;
        stopBuyAlertLoop();
        return true;
      }
      const checkoutUrl = checkoutUrlFor(watch.productId, listingId);
      rememberCheckoutAssist({
        productId: watch.productId,
        title: name,
        addressLabel: selectedLabel,
        addressId: selected && selected.id ? selected.id : '',
        addressName: selected && selected.name ? selected.name : '',
        pincode: selected && selected.pincode ? selected.pincode : '',
      });
      if (AUTO_CHECKOUT_AFTER_AFFILIATE) {
        rememberPendingCheckout({
          productId: watch.productId,
          listingId,
          checkoutUrl,
          buyUrl,
        });
      } else {
        clearPendingCheckout();
      }
      await rememberStatus(`Redirecting to the payment page…\n${name}`, 'busy', statusOpts);
      navigatingToBuy = true;
      stopBuyAlertLoop();
      location.assign(buyUrl);
      return true;
    } catch (error) {
      if (isContextError(error)) {
        markDead();
        return false;
      }
      await rememberStatus(error instanceof Error ? error.message : String(error), 'bad', statusOpts);
      return false;
    } finally {
      if (!navigatingToBuy) {
        checkoutBusy = false;
        updateBuyButtons();
        renderScan();
      }
    }
  }

  function clearReady() {
    addressResolveToken += 1;
    addressResolveInFlight = false;
    stopBuyAlertLoop();
    lastReadyItems = [];
    lastReadyIds = [];
    autoCheckoutStartedFor.clear();
    autoCheckoutAvailableAt.clear();
    liveBannerFailByPid.clear();
    if (!readyEl) return;
    readyEl.hidden = true;
    readyEl.innerHTML = '';
  }

  function sameReadyIdSet(nextIds, prevIds) {
    if (nextIds.length !== prevIds.length) return false;
    const prev = new Set(prevIds);
    return nextIds.every(id => prev.has(id));
  }

  function stabilizeReadyOrder(incoming, previous) {
    const byId = new Map(incoming.map(item => [item.productId, item]));
    const ordered = [];
    const seen = new Set();
    // Keep whatever order the user already saw — API sort flips on probe updates.
    for (const prev of previous) {
      const next = byId.get(prev.productId);
      if (!next || seen.has(next.productId)) continue;
      ordered.push(next);
      seen.add(next.productId);
    }
    for (const item of incoming) {
      if (seen.has(item.productId)) continue;
      ordered.push(item);
      seen.add(item.productId);
    }
    return ordered;
  }

  function renderReady(readyItems) {
    if (!readyEl || dead) return;
    const incomingRaw = Array.isArray(readyItems) ? readyItems.filter(item => item && item.productId) : [];
    const prevById = new Map(lastReadyItems.map(item => [item.productId, item]));
    const incoming = stabilizeReadyOrder(incomingRaw, lastReadyItems).map((watch) => {
      const prev = prevById.get(watch.productId);
      if (prev && Array.isArray(prev.deliverableAddresses)) {
        watch.deliverableAddresses = prev.deliverableAddresses;
        watch.addressResolved = prev.addressResolved;
        watch.selectedAddressId = prev.selectedAddressId;
        watch.addressError = prev.addressError;
      }
      if (!watch.buyUrl && prev && prev.buyUrl) watch.buyUrl = prev.buyUrl;
      if (!watch.affiliateProvider && prev && prev.affiliateProvider) {
        watch.affiliateProvider = prev.affiliateProvider;
      }
      watch.skipAffiliate = pageSkipsAffiliateHop(watch.productId);
      if (watch.addressResolved) ensureSelectedAddress(watch);
      return watch;
    });
    const items = incoming;
    const nextIds = items.map(item => item.productId);
    const idsChanged = !sameReadyIdSet(nextIds, lastReadyIds);
    lastReadyItems = items;
    lastReadyIds = nextIds;

    if (!items.length) {
      addressResolveToken += 1;
      addressResolveInFlight = false;
      readyEl.hidden = true;
      readyEl.innerHTML = '';
      return;
    }

    readyEl.hidden = false;
    const pagePid = currentPageProductId();
    const pageDeal = pagePid
      ? items.find(item => item.productId === pagePid && item.inStock === true) || null
      : (landingWatch && landingWatch.inStock === true
        ? items.find(item => item.productId === landingWatch.productId && item.inStock === true) || null
        : null);
    const moreDeals = pageDeal
      ? items.filter(item => item.productId !== pageDeal.productId)
      : items;
    const soloCard = (watch) => `
      <div class="tsc-ready-solo">
        ${addressSlotHtml(watch)}
        <button type="button" class="tsc-buy solo" data-product-id="${escapeHtml(watch.productId)}">
          Buy now
        </button>
      </div>
    `;
    const compactCard = (watch) => `
      <div class="tsc-ready-item">
        <div class="tsc-ready-top">
          <div class="tsc-ready-name">${escapeHtml(friendlyDealName(watch, 54))}</div>
          <button type="button" class="tsc-buy" data-product-id="${escapeHtml(watch.productId)}">Buy</button>
        </div>
        ${addressSlotHtml(watch)}
      </div>
    `;
    if (pageDeal && moreDeals.length) {
      readyEl.innerHTML = `
        <div class="tsc-page-deal">
          <div class="tsc-section-label">This page</div>
          <div class="tsc-ready-name">${escapeHtml(friendlyDealName(pageDeal, 72))}</div>
          ${addressSlotHtml(pageDeal)}
          <button type="button" class="tsc-buy solo" data-product-id="${escapeHtml(pageDeal.productId)}">
            Buy now
          </button>
        </div>
        <div class="tsc-more">
          <div class="tsc-section-label tsc-more-heading">More deals</div>
          ${moreDeals.map(compactCard).join('')}
        </div>
      `;
    } else if (pagePid && !pageDeal && items.length) {
      readyEl.innerHTML = `
        <div class="tsc-more">
          <div class="tsc-section-label tsc-more-heading">Wishlist deals</div>
          ${items.map(compactCard).join('')}
        </div>
      `;
    } else if (items.length === 1) {
      readyEl.innerHTML = soloCard(items[0]);
    } else {
      readyEl.innerHTML = items.map(compactCard).join('');
    }

    bindAddressInputs(readyEl);
    readyEl.querySelectorAll('.tsc-buy').forEach(button => {
      button.addEventListener('click', () => {
        const productId = button.getAttribute('data-product-id');
        const watch = lastReadyItems.find(item => item.productId === productId);
        if (!watch || !watchCanBuy(watch) || button.disabled) return;
        startCheckout(watch).catch(error => {
          if (isContextError(error)) markDead();
          else setStatus(error instanceof Error ? error.message : String(error), 'bad');
        });
      });
    });
    updateBuyButtons();
    applyLayout();

    const needsResolve = items.some(item => !item.addressResolved);
    if (idsChanged) {
      addressResolveToken += 1;
      addressResolveInFlight = false;
    }
    if (needsResolve && !addressResolveInFlight) {
      const token = addressResolveToken;
      addressResolveInFlight = true;
      enrichReadyAddresses(items, token)
        .catch(error => {
          if (isContextError(error)) markDead();
        })
        .finally(() => {
          if (token === addressResolveToken) addressResolveInFlight = false;
        });
    }
  }

  function readJson(text) {
    const raw = String(text || '').replace(/^\uFEFF/, '').trim().replace(/^\)\]\}',?\s*/, '');
    if (!raw || (raw[0] !== '{' && raw[0] !== '[')) return null;
    try {
      return JSON.parse(raw);
    } catch (_error) {
      return null;
    }
  }

  async function fetchWishlistProductIds() {
    if (!extensionAlive()) {
      return { ok: false, error: 'Extension was reloaded. Refresh this Flipkart tab.', productIds: [] };
    }

    let response;
    try {
      response = await fetch(WISHLIST_URL, {
        method: 'GET',
        credentials: 'include',
        headers: {
          Accept: '*/*',
          'X-User-Agent': flipkartUa(),
          Origin: 'https://www.flipkart.com',
          Referer: 'https://www.flipkart.com/wishlist',
        },
        cache: 'no-store',
      });
    } catch (error) {
      if (isContextError(error)) markDead();
      return { ok: false, error: error instanceof Error ? error.message : String(error), productIds: [] };
    }

    if (!extensionAlive()) {
      return { ok: false, error: 'Extension was reloaded. Refresh this Flipkart tab.', productIds: [] };
    }

    let text = '';
    try {
      text = await response.text();
    } catch (error) {
      if (isContextError(error)) markDead();
      return {
        ok: false,
        error: 'Could not read your Flipkart wishlist. Refresh the tab and try again.',
        productIds: [],
      };
    }

    if (response.status === 401 || response.status === 403) {
      return { ok: false, error: 'Please log into Flipkart in this browser, then try again.', productIds: [] };
    }
    if (!response.ok) {
      return { ok: false, error: `Wishlist HTTP ${response.status}`, productIds: [] };
    }

    const payload = readJson(text);
    if (!payload) {
      return {
        ok: false,
        error: 'Flipkart did not return your wishlist. Refresh the tab and try again.',
        productIds: [],
      };
    }

    const wishlist = (payload.RESPONSE && payload.RESPONSE.wishlist) || payload.wishlist || null;
    if (wishlist && wishlist.isSuccess === false) {
      return {
        ok: false,
        error: wishlist.errorMessage || 'Flipkart rejected the wishlist request.',
        productIds: [],
      };
    }

    const rawIds = Array.isArray(wishlist && wishlist.productIds) ? wishlist.productIds : [];
    const productIds = [...new Set(rawIds.map(id => String(id || '').trim()).filter(Boolean))];
    return { ok: true, productIds, total: Number(wishlist && wishlist.totalElements) || productIds.length };
  }

  function askBackground(type, extra) {
    return new Promise(resolve => {
      let settled = false;
      const finish = (value) => {
        if (settled) return;
        settled = true;
        resolve(value);
      };
      if (!extensionAlive()) {
        markDead();
        finish({ ok: false, error: 'Extension was reloaded. Refresh this Flipkart tab.' });
        return;
      }
      try {
        const pending = chrome.runtime.sendMessage({ type, ...(extra || {}) });
        pending.then(
          (response) => finish(response || { ok: false, error: 'No response from extension' }),
          (error) => {
            const message = error instanceof Error ? error.message : String(error || '');
            if (isContextError(message)) markDead();
            finish({ ok: false, error: message || 'Extension messaging failed' });
          },
        );
      } catch (error) {
        if (isContextError(error)) markDead();
        finish({
          ok: false,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    });
  }

  function stopProbeScanLoop() {
    if (pollTimer) {
      clearTimeout(pollTimer);
      pollTimer = 0;
    }
  }

  function scheduleProbeScan(delayMs) {
    stopProbeScanLoop();
    if (!powerOn || !enabled || dead || abortWork) return;
    pollTimer = setTimeout(() => {
      runProbeScanTick().catch(error => {
        if (isContextError(error)) markDead();
        else setStatus(error instanceof Error ? error.message : String(error), 'bad');
      });
    }, Math.max(0, delayMs == null ? POLL_MS : delayMs));
  }

  async function runProbeScanTick() {
    if (dead || !powerOn || !enabled || abortWork) return;
    if (onCheckoutPage()) {
      renderCheckoutAssist();
      return;
    }
    if (pollInFlight) {
      scheduleProbeScan(POLL_MS);
      return;
    }

    const forceClaim = forceProbeClaim;
    forceProbeClaim = false;
    const leader = await renewProbeLeadership(forceClaim);
    if (!leader) {
      // Another Flipkart tab owns the watch loop — avoid multi-tab API spam.
      if (!checkoutBusy && !navigatingToBuy) {
        await rememberStatus(
          'Another Flipkart tab is watching your wishlist.\nKeep one tab open, or tap Check now here to take over.',
          'busy',
        );
      }
      renderSwitch();
      renderScan();
      scheduleProbeScan(Math.min(PROBE_LEADER_TTL_MS, 4000));
      return;
    }

    pollInFlight = true;
    busy = true;
    startProbeLeaderHeartbeat();
    renderWatchModeChrome();
    renderSwitch();
    renderScan();

    try {
      if (onLoginPage()) {
        stopProbeScanLoop();
        await rememberStatus('Please log into Flipkart. The switch stays on and will watch after you log in.', 'bad');
        return;
      }
      if (affiliateLandingProductId() && affiliateLandingProductId() !== landingOfferedPid) {
        await offerAffiliateLanding();
      }

      const wishlist = await fetchWishlistProductIds();
      if (!extensionAlive() || !enabled || abortWork) return;
      if (!isProbeLeader) return;
      if (!wishlist.ok) {
        if (!(landingWatch && landingWatch.inStock === true)) {
          await rememberStatus(wishlist.error || 'Could not read your wishlist. Try again.', 'bad');
        }
        return;
      }

      const pagePid = currentPageProductId();
      const productIds = Array.isArray(wishlist.productIds) ? [...wishlist.productIds] : [];
      if (pagePid && !productIds.includes(pagePid)) productIds.push(pagePid);

      if (!productIds.length) {
        clearReady();
        await rememberStatus(
          'Your wishlist is empty. Add the SuperCoin deals you want, then keep this on.',
          '',
        );
        return;
      }

      await touchProbeLeadership();
      const scan = await askBackground('tapworthy.probeScan', { productIds });
      if (!extensionAlive() || !enabled || abortWork) return;
      if (!isProbeLeader) return;
      if (!scan.ok) {
        await rememberStatus(scan.error || 'Could not check your deals right now. Try again.', 'bad');
        return;
      }

      const matches = Array.isArray(scan.matches) ? scan.matches : [];
      const freshById = new Map(
        matches.filter(item => item && item.productId).map(item => [item.productId, item]),
      );
      if (pagePid && landingWatch && landingWatch.productId !== pagePid) {
        landingWatch = null;
        landingOfferedPid = '';
      }
      if (landingWatch && freshById.has(landingWatch.productId)) {
        const fresh = freshById.get(landingWatch.productId);
        landingWatch = {
          ...landingWatch,
          ...fresh,
          skipAffiliate: pageSkipsAffiliateHop(landingWatch.productId),
          inStock: fresh.inStock === true,
        };
      }
      const pageFresh = pagePid ? freshById.get(pagePid) : null;
      const pageReady = !!(pageFresh && pageFresh.inStock === true);
      const previouslyShown = new Set(lastReadyItems.map(item => item.productId));
      const shownIds = new Set();
      const shown = [];
      const pushShown = (item) => {
        if (!item || !item.productId || shownIds.has(item.productId)) return;
        shownIds.add(item.productId);
        shown.push(item);
      };
      for (const item of matches) {
        if (!item || item.inStock !== true) continue;
        if (pagePid && !pageReady && item.productId === pagePid) continue;
        pushShown(item);
      }
      for (const prev of lastReadyItems) {
        const fresh = freshById.get(prev.productId);
        if (!fresh || fresh.inStock === true) continue;
        if (pagePid && fresh.productId === pagePid) continue;
        fresh.skipAffiliate = pageSkipsAffiliateHop(fresh.productId);
        pushShown(fresh);
      }
      if (
        landingWatch
        && landingWatch.productId
        && landingWatch.inStock === true
        && (!pagePid || landingWatch.productId === pagePid || !pageReady)
      ) {
        pushShown(landingWatch);
      }

      if (!matches.length && !landingWatch) {
        clearReady();
        await rememberStatus(
          'Please add eligible SuperCoin deals to your wishlist.',
          'bad',
        );
        return;
      }

      const buyable = shown.filter(item => item.inStock === true);
      if (pagePid && !pageReady && !buyable.length) {
        clearReady();
        await rememberWatchStatus(
          pageFresh
            ? `${friendlyDealName(pageFresh, 64)} isn’t available to buy right now.`
            : 'Nothing to buy on this page.',
          '',
        );
        return;
      }
      if (shown.length && !buyable.length) {
        renderReady(shown);
        await rememberWatchStatus('Out of stock now.\nBuy stays off until it’s back.', 'bad');
        return;
      }

      if (shown.length) {
        renderReady(shown);
        if (pagePid && !pageReady) {
          const note = pageFresh
            ? `${friendlyDealName(pageFresh, 64)} isn’t available to buy right now.`
            : 'Nothing to buy on this page.';
          await rememberWatchStatus(
            buyable.length ? `${note}\nWishlist deals are below.` : note,
            '',
          );
          return;
        }
        // Account-specific live banner — DB “in stock” is not enough for Ready/auto.
        const focusWatch = (pagePid && pageReady)
          ? (buyable.find((item) => item.productId === pagePid) || pageFresh)
          : (landingWatch && landingWatch.inStock === true ? landingWatch : null)
            || (buyable.length === 1 ? buyable[0] : null);
        if (focusWatch && focusWatch.productId) {
          const cachedFail = liveBannerFailActive(focusWatch.productId);
          if (cachedFail) {
            await rememberWatchStatus(
              liveBannerFailMessage(focusWatch, cachedFail.reason),
              'bad',
            );
            return;
          }
          const live = await confirmLiveHighScBanner(focusWatch);
          if (!extensionAlive() || !enabled || abortWork) return;
          if (!live.ok) {
            markLiveBannerFail(focusWatch, live.reason);
            await rememberStatus(
              liveBannerFailMessage(focusWatch, live.reason),
              'bad',
              { force: true, holdMs: 15_000 },
            );
            return;
          }
          clearLiveBannerFail(focusWatch.productId);
        }
        if (landingWatch && landingWatch.inStock === true && (!pagePid || landingWatch.productId === pagePid)) {
          await rememberWatchStatus(
            `100% SuperCoin deal found\n${friendlyDealName(landingWatch)}`,
            'ok',
          );
        } else if (buyable.length === 1) {
          await rememberWatchStatus(
            `Ready to buy\n${friendlyDealName(buyable[0])}`,
            'ok',
          );
        } else {
          await rememberWatchStatus(
            `${buyable.length} deals ready — pick one to buy.`,
            'ok',
          );
        }
        return;
      }

      if (!shown.length && pagePid && !pageReady) {
        clearReady();
        await rememberWatchStatus(
          pageFresh
            ? `${friendlyDealName(pageFresh, 64)} isn’t available to buy right now.`
            : 'Nothing to buy on this page.',
          '',
        );
        return;
      }

      clearReady();
      await rememberWatchStatus(formatWatchingStatus(matches), 'busy');
    } catch (error) {
      if (isContextError(error)) {
        markDead();
        return;
      }
      await rememberStatus(error instanceof Error ? error.message : String(error), 'bad');
    } finally {
      stopProbeLeaderHeartbeat();
      if (isProbeLeader) {
        await touchProbeLeadership().catch(() => undefined);
      }
      pollInFlight = false;
      busy = false;
      renderSwitch();
      renderScan();
      if (enabled && !dead && !abortWork) scheduleProbeScan(POLL_MS);
    }
  }

  function startProbeScanLoop(immediate) {
    if (!powerOn || !enabled || dead) return;
    abortWork = false;
    stopProbeScanLoop();
    if (immediate) {
      runProbeScanTick().catch(error => {
        if (isContextError(error)) markDead();
        else setStatus(error instanceof Error ? error.message : String(error), 'bad');
      });
      return;
    }
    scheduleProbeScan(0);
  }

  function renderScan() {
    if (!scanEl || dead) return;
    const canScan = powerOn && enabled && autoCheckout;
    scanEl.disabled = !canScan || pollInFlight || checkoutBusy;
    scanEl.textContent = pollInFlight ? 'Checking…' : 'Check now';
    scanEl.title = !powerOn
      ? 'Turn the extension on first (top-right)'
      : canScan
        ? 'Check your wishlist again now'
        : 'Turn on Auto-checkout first';
  }

  function renderSwitch() {
    if (onCheckoutPage()) {
      renderCheckoutAssist();
      return;
    }
    if (powerEl) {
      powerEl.classList.toggle('on', powerOn);
      powerEl.setAttribute('aria-checked', powerOn ? 'true' : 'false');
      powerEl.disabled = dead;
      powerEl.title = powerOn ? 'Turn extension off' : 'Turn extension on';
    }
    const pill = document.getElementById('tsc-state-pill');
    const hint = document.getElementById('tsc-state-hint');
    if (pill) {
      if (!powerOn) {
        pill.textContent = 'Off';
        pill.classList.remove('on');
      } else if (autoBuy) {
        pill.textContent = BUY_ON_ALERT_LABEL;
        pill.classList.add('on');
      } else if (autoCheckout) {
        pill.textContent = 'Auto';
        pill.classList.add('on');
      } else {
        pill.textContent = 'On';
        pill.classList.add('on');
      }
    }
    if (hint) {
      if (dead) {
        hint.textContent = 'Refresh this tab';
      } else if (!powerOn) {
        hint.textContent = 'Extension off';
      } else if (autoBuy) {
        hint.textContent = 'Channel alerts only';
      } else if (pollInFlight) {
        hint.textContent = 'Checking…';
      } else if (autoCheckout && lastReadyIds.some((id) => liveBannerFailActive(id))) {
        hint.textContent = 'No SuperCoin offer here';
      } else if (autoCheckout && lastReadyIds.length) {
        hint.textContent = `${lastReadyIds.length} ready · auto`;
      } else if (autoCheckout) {
        hint.textContent = 'Auto-checkout mode';
      } else {
        hint.textContent = 'Pick a mode below';
      }
    }
    renderAutoCheckout();
    renderAutoBuy();
  }

  function renderAutoCheckout() {
    if (!autoCheckoutEl || dead) return;
    if (onCheckoutPage()) {
      autoCheckoutEl.disabled = true;
      return;
    }
    autoCheckoutEl.classList.toggle('on', autoCheckout);
    autoCheckoutEl.setAttribute('aria-checked', autoCheckout ? 'true' : 'false');
    autoCheckoutEl.disabled = dead;
    autoCheckoutEl.title = autoCheckout
      ? 'Turn off auto-checkout'
      : 'Turn on auto-checkout';
    renderCardForm();
  }

  async function onAutoCheckoutToggle() {
    if (dead || !extensionAlive()) {
      markDead();
      return;
    }
    const next = !autoCheckout;
    if (!next) {
      const saved = await writeAutoCheckoutPreference(false);
      if (!saved || dead) {
        renderAutoCheckout();
        if (!dead) setStatus('Could not save that. Try again.', 'bad');
        return;
      }
      autoCheckout = false;
      autoCheckoutStartedFor.clear();
      autoCheckoutAvailableAt.clear();
      // Auto-checkout owns `enabled` for its poller — turning it off must not
      // leave Wishlist watch looking ON (enabled && !autoCheckout).
      await writeEnabledPreference(false);
      enabled = false;
      stopProbeScanLoop();
      await releaseProbeLeadership();
      clearReady();
      clearPendingCheckout();
      renderAutoCheckout();
      renderSwitch();
      renderScan();
      statusHoldUntil = 0;
      await rememberStatus(
        powerOn
          ? 'Auto-checkout off.\nPick a mode, or leave extension on idle.'
          : 'Auto-checkout off.',
        '',
        { force: true },
      );
      return;
    }
    await exclusiveMode('autoCheckout');
    if (dead) return;
    const saved = await writeAutoCheckoutPreference(true);
    if (!saved || dead) {
      renderAutoCheckout();
      if (!dead) setStatus('Could not save that. Try again.', 'bad');
      return;
    }
    autoCheckout = true;
    // Auto-checkout still needs the wishlist poller under the hood.
    await writeEnabledPreference(true);
    enabled = true;
    renderAutoCheckout();
    renderSwitch();
    renderScan();
    statusHoldUntil = 0;
    if (powerOn) {
      abortWork = false;
      await rememberStatus(autoCheckoutWatchStatus(), 'ok', { force: true });
      startProbeScanLoop(true);
      maybeAutoCheckout();
    } else {
      await rememberStatus(modeNeedsPowerStatus('Auto-checkout'), '', { force: true });
    }
  }

  function renderAutoBuy() {
    if (!autoBuyEl || dead) return;
    autoBuyEl.classList.toggle('on', autoBuy);
    autoBuyEl.setAttribute('aria-checked', autoBuy ? 'true' : 'false');
    autoBuyEl.disabled = dead;
    autoBuyEl.title = autoBuy ? `Turn off ${BUY_ON_ALERT_LABEL}` : `Turn on ${BUY_ON_ALERT_LABEL}`;
  }

  function stopAutoBuyLoop() {
    if (autoBuyTimer) {
      clearInterval(autoBuyTimer);
      autoBuyTimer = 0;
    }
    if (autoBuySource) {
      try { autoBuySource.close(); } catch (_error) { /* ignore */ }
      autoBuySource = null;
    }
  }

  async function readAutoBuyCursor() {
    const stored = await storageGet('local', { [AUTO_BUY_CURSOR_KEY]: 0 });
    const after = Number(stored[AUTO_BUY_CURSOR_KEY]) || 0;
    return after > 0 ? Math.trunc(after) : 0;
  }

  async function writeAutoBuyCursor(id) {
    const next = Number(id) || 0;
    if (next <= 0) return;
    const current = await readAutoBuyCursor();
    if (next <= current) return;
    await storageSet('local', { [AUTO_BUY_CURSOR_KEY]: next });
  }

  async function ingestAutoBuyEvents(events, cancel) {
    if (cancel) {
      lastAutoBuyCancel = { ...cancel, at: Date.now() };
      await settleAutoBuyCancel(cancel).catch(() => undefined);
      const cancelId = Number(cancel && cancel.id) || 0;
      if (cancelId) await writeAutoBuyCursor(cancelId);
    }
    if (lastAutoBuyCancel && Date.now() - lastAutoBuyCancel.at > 30_000) {
      lastAutoBuyCancel = null;
    }
    const list = Array.isArray(events) ? events : [];
    // Cursor advances inside handleAutoBuyEvent after each event is handled —
    // never before (reload mid-batch must still see unhandled ids).
    await list.reduce(
      (chain, event) => chain.then(() => handleAutoBuyEvent(event)),
      Promise.resolve(),
    );
  }

  function pollAutoBuyOnce() {
    if (!powerOn || !autoBuy || dead) return;
    askBackground('tapworthy.autoBuyPoll').then((result) => {
      if (!result || !result.ok) return;
      ingestAutoBuyEvents(
        result.events,
        result.cancel || null,
      ).catch(() => undefined);
    }).catch(() => undefined);
  }

  function rememberActiveAutoBuy() {
    try {
      if (!activeAutoBuy) sessionStorage.removeItem(ACTIVE_AUTO_BUY_KEY);
      else sessionStorage.setItem(ACTIVE_AUTO_BUY_KEY, JSON.stringify(activeAutoBuy));
    } catch (_error) {
      /* ignore */
    }
  }

  function restoreActiveAutoBuy() {
    try {
      const raw = sessionStorage.getItem(ACTIVE_AUTO_BUY_KEY);
      if (!raw) return;
      const parsed = JSON.parse(raw);
      if (parsed && parsed.productId) activeAutoBuy = parsed;
    } catch (_error) {
      /* ignore */
    }
  }

  function sameAutoBuy(event, record) {
    const current = record || activeAutoBuy;
    if (!current || !event) return false;
    if (event.messageId != null && current.messageId != null) {
      return Number(event.messageId) === Number(current.messageId);
    }
    return String(event.productId || '').toUpperCase() === String(current.productId || '').toUpperCase();
  }

  function clearAutoBuyNotice() {
    activeAutoBuy = null;
    lastAutoBuyNotice = null;
    rememberActiveAutoBuy();
    checkoutBusy = false;
    navigatingToBuy = false;
  }

  async function settleAutoBuyCancel(event) {
    const record = activeAutoBuy || lastAutoBuyNotice;
    if (!sameAutoBuy(event, record)) return false;
    const leftPage = Boolean(navigatingToBuy || (record && record.phase === 'opening'));
    const title = String((record && record.title) || event.label || '').trim();
    clearAutoBuyNotice();
    setCheckoutStage('cancelled', title || 'False alert');
    rememberLastEvent({
      at: Date.now(),
      productId: String((record && record.productId) || event.productId || ''),
      title,
      outcome: 'Cancelled — alert blinked',
    });
    pushWhyNot('Alert cancelled (blink / false alert)', {
      productId: String((record && record.productId) || event.productId || ''),
      title,
    });
    maybeNotify('Tapworthy — alert cancelled', title || 'Not buying');
    if (leftPage) {
      const onHome = location.hostname === 'www.flipkart.com'
        && (location.pathname === '/' || location.pathname === '');
      if (!onHome) location.assign('https://www.flipkart.com/');
      return true;
    }
    await rememberStatus(
      title
        ? `Alert cancelled — not buying.\n${title}\nListening for the next one.`
        : 'Alert cancelled — not buying.\nListening for the next one.',
      'ok',
      { force: true },
    );
    return true;
  }

  async function runAutoBuy(event) {
    const productId = String(event.productId || '').trim().toUpperCase();
    if (!productId || activeAutoBuy) return;
    if (isPaused()) {
      pushWhyNot('Paused — alert ignored', { productId });
      if (event && event.id != null) await writeAutoBuyCursor(event.id);
      return;
    }
    // null=all, empty Set=none, else only checked ids (Clear must not fire checkout).
    if (!autoBuyListens(productId)) {
      pushWhyNot('Not in My watches', {
        productId,
        title: String(event.label || productId),
      });
      if (event && event.id != null) await writeAutoBuyCursor(event.id);
      return;
    }
    lastAutoBuyNotice = null;
    const buyUrl = String(event.buyUrl || '').trim();
    const listingId = listingIdFromUrl(buyUrl);
    const fromCatalogue = autoBuyCatalogue.find(
      (item) => String(item && item.productId || '').toUpperCase() === productId,
    );
    const title = String(
      event.label
      || (fromCatalogue && (fromCatalogue.title || fromCatalogue.label))
      || '',
    ).trim() || productId;
    // Same checkout path as Auto-checkout (`startCheckout`) — only the trigger differs
    // (Telegram event vs wishlist). Keep lid from alert buyUrl when present.
    const watch = {
      productId,
      listingId: listingId || null,
      productUrl: listingId
        ? `https://www.flipkart.com/product/p/itm${productId.toLowerCase()}?pid=${productId}&lid=${encodeURIComponent(listingId)}`
        : `https://www.flipkart.com/product/p/itm${productId.toLowerCase()}?pid=${productId}`,
      buyUrl,
      label: title,
      title,
      inStock: true,
      autoBuy: true,
    };
    activeAutoBuy = {
      eventId: event.id,
      messageId: event.messageId == null ? null : Number(event.messageId),
      productId,
      title,
      phase: 'checking',
    };
    rememberActiveAutoBuy();
    expandPanelForAlert();
    setCheckoutStage('alert', title);
    rememberLastEvent({ at: Date.now(), productId, title, outcome: 'Alert received' });
    maybeNotify('Tapworthy alert', title);
    // Commit cursor once checkout is accepted — before navigation can unload us.
    await writeAutoBuyCursor(event.id);
    setCheckoutStage('offer', title);
    await rememberStatus(`Checking SuperCoin banner…\n${title}`, 'busy', { force: true });
    const bannerLive = await confirmLiveHighScBanner(watch);
    if (!activeAutoBuy || activeAutoBuy.eventId !== event.id) return;
    if (!bannerLive.ok) {
      markLiveBannerFail(watch, bannerLive.reason);
      lastAutoBuyNotice = activeAutoBuy;
      activeAutoBuy = null;
      rememberActiveAutoBuy();
      setCheckoutStage('failed', bannerLive.reason || 'No SuperCoin on this login');
      rememberLastEvent({
        at: Date.now(),
        productId,
        title,
        outcome: 'Failed — no SuperCoin offer on this login',
      });
      pushWhyNot(bannerLive.reason || 'No high SuperCoin on this Flipkart login', {
        productId,
        title,
      });
      await rememberStatus(
        `${liveBannerFailMessage(watch, bannerLive.reason)}\nListening for the next alert…`,
        'bad',
        { force: true, holdMs: 15_000 },
      );
      return;
    }
    clearLiveBannerFail(productId);
    setCheckoutStage('checkout', title);
    await rememberStatus(`Opening payment…\n${title}`, 'busy', { force: true });
    const resolved = await resolveDeliverableAddresses(watch);
    if (!activeAutoBuy || activeAutoBuy.eventId !== event.id) return;
    watch.addressResolved = true;
    watch.deliverableAddresses = resolved && resolved.addresses ? resolved.addresses : [];
    watch.addressError = resolved && resolved.ok ? '' : (resolved && resolved.error) || 'no saved addresses';
    if (!watch.deliverableAddresses.length) {
      lastAutoBuyNotice = activeAutoBuy;
      activeAutoBuy = null;
      rememberActiveAutoBuy();
      setCheckoutStage('failed', 'No deliverable address');
      rememberLastEvent({
        at: Date.now(),
        productId,
        title,
        outcome: 'Failed — address not deliverable',
      });
      pushWhyNot('No saved address can take this deal', { productId, title });
      await rememberStatus(
        `None of your saved addresses can take this deal.\n${friendlyDealName(watch, 64)}\nListening for the next alert…`,
        'bad',
        { force: true },
      );
      return;
    }
    ensureSelectedAddress(watch);
    activeAutoBuy.phase = 'opening';
    rememberActiveAutoBuy();
    // Identical to maybeAutoCheckout → startCheckout (affiliate hop + pending resume).
    await startCheckout(watch);
  }

  function autoBuyEventAgeMs(event) {
    const raw = event && (event.createdAt || event.created_at);
    if (!raw) return 0;
    const t = Date.parse(String(raw));
    if (!Number.isFinite(t)) return 0;
    return Math.max(0, Date.now() - t);
  }

  function isStaleAutoBuyEvent(event) {
    return autoBuyEventAgeMs(event) > AUTO_BUY_FRESH_MS;
  }

  async function handleAutoBuyEvent(event) {
    if (!powerOn || !autoBuy || dead || !event || !event.id) return;
    const id = Number(event.id) || 0;
    if (seenAutoBuyIds.has(event.id)) {
      if (id) await writeAutoBuyCursor(id);
      return;
    }
    seenAutoBuyIds.add(event.id);
    try {
      if (event.action === 'cancel') {
        await settleAutoBuyCancel(event);
        return;
      }
      // Stale backlog (reload / cursor catch-up): consume id, do not open checkout.
      if (isStaleAutoBuyEvent(event)) {
        return;
      }
      await runAutoBuy(event);
    } catch (error) {
      if (activeAutoBuy && activeAutoBuy.eventId === event.id) activeAutoBuy = null;
      if (isContextError(error)) markDead();
      else setStatus(error instanceof Error ? error.message : String(error), 'bad');
    } finally {
      // Skip / cancel / failed buy: still consume the id so poll does not loop.
      // Active buy already wrote cursor when checkout was accepted.
      if (id) await writeAutoBuyCursor(id);
    }
  }

  function startAutoBuyFallbackPoll(ms) {
    if (autoBuyTimer || dead || !powerOn || !autoBuy) return;
    autoBuyTimer = setInterval(() => pollAutoBuyOnce(), ms);
    pollAutoBuyOnce();
  }

  /** Advance past stale backlog before SSE/poll so reload/toggle does not replay old buys. */
  async function catchUpStaleAutoBuyCursor() {
    try {
      const result = await askBackground('tapworthy.autoBuyPoll');
      const events = Array.isArray(result && result.events) ? result.events : [];
      let maxId = 0;
      for (const event of events) {
        if (!event || !event.id) continue;
        const id = Number(event.id) || 0;
        if (!id) continue;
        if (event.action === 'cancel' || isStaleAutoBuyEvent(event)) {
          seenAutoBuyIds.add(event.id);
          if (id > maxId) maxId = id;
        }
      }
      if (maxId) await writeAutoBuyCursor(maxId);
    } catch (_error) {
      /* ignore — live path still applies isStaleAutoBuyEvent */
    }
  }

  function startAutoBuyLoop() {
    if (autoBuyTimer || autoBuySource || dead || !powerOn || !autoBuy) return;
    // Prefer SSE (instant). Keep slow /auto-buy poll as legacy backup + catch-up.
    catchUpStaleAutoBuyCursor().then(() => {
      if (dead || !powerOn || !autoBuy || autoBuySource || autoBuyTimer) return;
      return readAutoBuyCursor().then((after) => {
        if (dead || !powerOn || !autoBuy || autoBuySource) return;
        try {
          const url = `${AUTO_BUY_API_BASE}/auto-buy/stream?after=${encodeURIComponent(String(after))}`;
          const source = new EventSource(url);
          autoBuySource = source;
          source.onmessage = (message) => {
            if (!powerOn || !autoBuy || dead) return;
            let event = null;
            try {
              event = JSON.parse(String(message.data || ''));
            } catch (_error) {
              return;
            }
            if (!event || !event.id) return;
            ingestAutoBuyEvents([event], null).catch(() => undefined);
          };
          source.onerror = () => {
            if (autoBuySource === source) {
              try { source.close(); } catch (_error) { /* ignore */ }
              autoBuySource = null;
            }
            if (!powerOn || !autoBuy || dead) return;
            // Prefer fast poll until the user toggles mode again (reconnects SSE).
            if (autoBuyTimer) {
              clearInterval(autoBuyTimer);
              autoBuyTimer = 0;
            }
            startAutoBuyFallbackPoll(1000);
          };
          startAutoBuyFallbackPoll(5000);
        } catch (_error) {
          startAutoBuyFallbackPoll(1000);
        }
      });
    }).catch(() => {
      startAutoBuyFallbackPoll(1000);
    });
  }

  function autoBuyPickTitle(watch) {
    return String((watch && (watch.title || watch.label)) || watch.productId || '').trim();
  }

  /** null = all deals. Empty Set = none (new-install default). Non-empty Set = some. */
  function autoBuyListens(productId) {
    if (autoBuyAllow === null) return true;
    if (!autoBuyAllow.size) return false;
    if (autoBuyCatalogue.length && autoBuyAllow.size >= autoBuyCatalogue.length) return true;
    return autoBuyAllow.has(productId);
  }

  function autoBuyPickSelected(productId) {
    if (autoBuyAllow === null) return true;
    return autoBuyAllow.has(productId);
  }

  function autoBuyPickLabel() {
    const total = autoBuyCatalogue.length;
    if (!total) return 'No deals yet';
    if (autoBuyAllow === null || autoBuyAllow.size >= total) return `All ${total} deals`;
    if (!autoBuyAllow.size) return '0 watching — pick 3–5';
    return `${autoBuyAllow.size} of ${total} watching`;
  }

  function updatePickChecks() {
    const count = document.getElementById('tsc-auto-buy-count');
    const list = document.getElementById('tsc-auto-buy-items');
    if (list) {
      list.querySelectorAll('input[data-pid]').forEach((input) => {
        input.checked = autoBuyPickSelected(input.dataset.pid);
      });
    }
    if (count) {
      count.textContent = autoBuyCatalogue.length ? autoBuyPickLabel() : '';
    }
  }

  function sortedAutoBuyCatalogue() {
    return [...autoBuyCatalogue].sort((a, b) => {
      const idA = String(a.productId || '').toUpperCase();
      const idB = String(b.productId || '').toUpperCase();
      const aOn = autoBuyPickSelected(idA) ? 0 : 1;
      const bOn = autoBuyPickSelected(idB) ? 0 : 1;
      if (aOn !== bOn) return aOn - bOn;
      return autoBuyPickTitle(a).localeCompare(autoBuyPickTitle(b));
    });
  }

  function renderAutoBuyPicks() {
    const list = document.getElementById('tsc-auto-buy-items');
    if (!list) return;
    if (!autoBuyCatalogue.length) {
      list.innerHTML = `<div class="tsc-pick-empty">No deals in the catalogue yet.<br/>Keep this tab open — we’ll load them shortly.</div>`;
      updatePickChecks();
      renderListenChrome();
      return;
    }
    const noneSelected = autoBuyAllow !== null && !autoBuyAllow.size;
    const rows = sortedAutoBuyCatalogue().map((watch) => {
      const id = String(watch.productId || '').toUpperCase();
      const title = autoBuyPickTitle(watch);
      const short = title.length > 72 ? `${title.slice(0, 69)}…` : title;
      return `<label class="tsc-pick-row" data-pid="${escapeHtml(id)}" data-title="${escapeHtml(title.toLowerCase())}"><input type="checkbox" data-pid="${escapeHtml(id)}" /><span title="${escapeHtml(title)}">${escapeHtml(short)}</span></label>`;
    }).join('');
    list.innerHTML = (noneSelected
      ? `<div class="tsc-pick-empty tsc-pick-hint">Pick 3–5 deals to watch. Nothing buys until you tick them. Most people start small.</div>`
      : '') + rows;
    updatePickChecks();
    filterPickRows();
    renderListenChrome();
  }

  function filterPickRows() {
    const list = document.getElementById('tsc-auto-buy-items');
    const search = document.getElementById('tsc-auto-buy-search');
    const count = document.getElementById('tsc-auto-buy-count');
    if (!list) return;
    const query = String(search && search.value || '').trim().toLowerCase();
    let visible = 0;
    list.querySelectorAll('.tsc-pick-row').forEach((row) => {
      const title = row.dataset.title || '';
      const id = String(row.dataset.pid || '').toLowerCase();
      const show = !query || title.includes(query) || id.includes(query);
      row.hidden = !show;
      if (show) visible += 1;
    });
    if (count && query) {
      count.textContent = `${visible} match${visible === 1 ? '' : 'es'}`;
    } else if (count) {
      count.textContent = autoBuyCatalogue.length ? autoBuyPickLabel() : '';
    }
  }

  async function loadAutoBuyCatalogue() {
    const scan = await askBackground('tapworthy.probeScan', { productIds: [] });
    const matches = scan && Array.isArray(scan.matches) ? scan.matches : [];
    autoBuyCatalogue = matches
      .filter(item => item && item.productId && item.scanNotify !== false)
      .sort((a, b) => autoBuyPickTitle(a).localeCompare(autoBuyPickTitle(b)));
    renderAutoBuyPicks();
  }

  async function saveAutoBuyAllow() {
    let payload;
    if (autoBuyAllow === null) payload = { mode: 'all' };
    else if (!autoBuyAllow.size) payload = { mode: 'none' };
    else payload = { mode: 'some', ids: [...autoBuyAllow] };
    await storageSet('local', { [AUTO_BUY_ALLOW_KEY]: payload });
    renderAutoBuyPicks();
  }

  async function readAutoBuyAllow() {
    const stored = await storageGet('local', { [AUTO_BUY_ALLOW_KEY]: null });
    const value = stored[AUTO_BUY_ALLOW_KEY];
    // First install / unset → none (safer). Explicit mode:all still watches every deal.
    if (!value) return new Set();
    if (value.mode === 'all') return null;
    if (value.mode === 'none') return new Set();
    if (value.mode === 'some' && Array.isArray(value.ids)) {
      return new Set(value.ids.map(id => String(id || '').trim().toUpperCase()).filter(Boolean));
    }
    return new Set();
  }

  function bindAutoBuyPicks() {
    const panel = document.getElementById('tsc-auto-buy-picks-panel');
    const search = document.getElementById('tsc-auto-buy-search');
    const all = document.getElementById('tsc-auto-buy-all');
    const none = document.getElementById('tsc-auto-buy-none');
    const list = document.getElementById('tsc-auto-buy-items');
    if (!panel) return;
    panel.hidden = false;
    loadAutoBuyCatalogue().catch(() => {
      const box = document.getElementById('tsc-auto-buy-items');
      if (box) box.innerHTML = '<div class="tsc-pick-empty">Could not load deals.</div>';
    });
    if (search) search.addEventListener('input', () => filterPickRows());
    if (all) all.addEventListener('click', () => {
      autoBuyAllow = null; // all deals
      saveAutoBuyAllow().catch(() => undefined);
    });
    if (none) none.addEventListener('click', () => {
      autoBuyAllow = new Set(); // none
      saveAutoBuyAllow().catch(() => undefined);
    });
    if (list) list.addEventListener('change', (event) => {
      const input = event.target;
      if (!input || !input.dataset || !input.dataset.pid) return;
      const id = String(input.dataset.pid || '').toUpperCase();
      if (autoBuyAllow === null) {
        // Was "all" — materialize every id, then apply this toggle.
        autoBuyAllow = new Set(
          autoBuyCatalogue.map(item => String(item.productId || '').toUpperCase()).filter(Boolean),
        );
      }
      if (input.checked) autoBuyAllow.add(id);
      else autoBuyAllow.delete(id);
      if (autoBuyCatalogue.length && autoBuyAllow.size >= autoBuyCatalogue.length) {
        autoBuyAllow = null;
      }
      saveAutoBuyAllow().catch(() => undefined);
    });
    renderAutoBuyPicks();
  }

  async function onAutoBuyToggle() {
    if (dead || !extensionAlive()) {
      markDead();
      return;
    }
    const next = !autoBuy;
    if (!next) {
      const saved = await writeAutoBuyPreference(false);
      if (!saved || dead) {
        renderAutoBuy();
        if (!dead) setStatus('Could not save that. Try again.', 'bad');
        return;
      }
      autoBuy = false;
      stopAutoBuyLoop();
      activeAutoBuy = null;
      rememberActiveAutoBuy();
      renderAutoBuy();
      renderSwitch();
      await rememberStatus(
        powerOn
          ? `${BUY_ON_ALERT_LABEL} off.\nPick a mode, or leave extension on idle.`
          : `${BUY_ON_ALERT_LABEL} off.`,
        '',
        { force: true },
      );
      return;
    }
    await exclusiveMode('autoBuy');
    if (dead) return;
    const saved = await writeAutoBuyPreference(true);
    if (!saved || dead) {
      renderAutoBuy();
      if (!dead) setStatus('Could not save that. Try again.', 'bad');
      return;
    }
    autoBuy = true;
    renderAutoBuy();
    renderSwitch();
    if (powerOn) {
      startAutoBuyLoop();
      await rememberStatus(
        `${BUY_ON_ALERT_LABEL} on (only this mode).\nListening for channel alerts. OTP stays yours.`,
        'ok',
        { force: true },
      );
    } else {
      await rememberStatus(modeNeedsPowerStatus(BUY_ON_ALERT_LABEL), '', { force: true });
    }
  }

  async function onPowerToggle() {
    if (dead || !extensionAlive()) {
      markDead();
      return;
    }
    if (powerOn) {
      const saved = await writePowerPreference(false);
      if (!saved || dead) {
        renderSwitch();
        if (!dead) setStatus('Could not save that. Try the switch again.', 'bad');
        return;
      }
      powerOn = false;
      pauseWorkers();
      clearPendingCheckout();
      if (onCheckoutPage()) renderCheckoutAssist();
      else {
        renderSwitch();
        renderScan();
        renderListenChrome();
      }
      setCheckoutStage('idle', watchingSummary());
      await rememberStatus(
        'Listening off.\nModes stay as selected — turn this on to run again.',
        '',
        { force: true },
      );
      publishUiSnapshot();
      return;
    }
    const saved = await writePowerPreference(true);
    if (!saved || dead) {
      renderSwitch();
      if (!dead) setStatus('Could not save that. Try the switch again.', 'bad');
      return;
    }
    powerOn = true;
    abortWork = false;
    if (onCheckoutPage()) {
      renderCheckoutAssist();
      return;
    }
    renderSwitch();
    renderScan();
    renderListenChrome();
    await resumeActiveMode();
    publishUiSnapshot();
  }

  async function onScanNow() {
    if (dead || !extensionAlive()) {
      markDead();
      return;
    }
    if (!powerOn) {
      setStatus('Turn the extension on first (top-right).', '');
      return;
    }
    if (!autoCheckout) {
      setStatus('Turn on Auto-checkout first.', '');
      return;
    }
    if (pollInFlight) return;
    stopProbeScanLoop();
    forceProbeClaim = true;
    await rememberWatchStatus('Checking your wishlist…', 'busy');
    startProbeScanLoop(true);
  }

  function clampPanelTop(top) {
    const height = rootEl ? rootEl.offsetHeight : 72;
    const max = Math.max(8, window.innerHeight - height - 8);
    const value = Number.isFinite(top) ? top : max;
    return Math.min(max, Math.max(8, value));
  }

  function clampPanelLeft(left) {
    const width = rootEl ? rootEl.offsetWidth : 320;
    const max = Math.max(8, window.innerWidth - width - 8);
    const value = Number.isFinite(left) ? left : max;
    return Math.min(max, Math.max(8, value));
  }

  function defaultPanelLeft() {
    const width = rootEl ? rootEl.offsetWidth : 320;
    return clampPanelLeft(window.innerWidth - width - 12);
  }

  function applyLayout() {
    if (!rootEl) return;
    panelTop = clampPanelTop(panelTop == null ? window.innerHeight - 20 : panelTop);
    if (panelLeft == null) panelLeft = defaultPanelLeft();
    else panelLeft = clampPanelLeft(panelLeft);
    rootEl.style.top = `${panelTop}px`;
    rootEl.style.bottom = 'auto';
    rootEl.style.left = `${panelLeft}px`;
    rootEl.style.right = 'auto';
    rootEl.classList.toggle('tsc-collapsed', panelCollapsed);
    if (collapseEl) {
      collapseEl.setAttribute('aria-expanded', panelCollapsed ? 'false' : 'true');
      collapseEl.title = panelCollapsed ? 'Expand Tapworthy' : 'Collapse to the side';
    }
  }

  function saveLayout() {
    storageSet('local', {
      [LAYOUT_KEY]: { top: panelTop, left: panelLeft, collapsed: panelCollapsed },
    }).catch(() => {});
  }

  function bindPanelChrome(root) {
    collapseEl = root.querySelector('.tsc-edge');
    const dragEl = root.querySelector('.tsc-drag');
    let dragging = false;
    let moved = false;
    let dragFromEdge = false;
    let ignoreClick = false;
    let startX = 0;
    let startY = 0;
    let startLeft = 0;
    let startTop = 0;

    const onMove = (event) => {
      if (!dragging) return;
      const dx = event.clientX - startX;
      const dy = event.clientY - startY;
      if (Math.abs(dx) > 3 || Math.abs(dy) > 3) moved = true;
      panelLeft = clampPanelLeft(startLeft + dx);
      panelTop = clampPanelTop(startTop + dy);
      applyLayout();
    };
    const onUp = () => {
      if (!dragging) return;
      dragging = false;
      root.classList.remove('tsc-dragging');
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      if (moved) {
        if (dragFromEdge) ignoreClick = true;
        saveLayout();
      }
    };
    const startDrag = (event) => {
      if (event.button != null && event.button !== 0) return;
      dragging = true;
      moved = false;
      dragFromEdge = event.currentTarget === collapseEl;
      const rect = root.getBoundingClientRect();
      startX = event.clientX;
      startY = event.clientY;
      startLeft = panelLeft == null ? rect.left : panelLeft;
      startTop = panelTop == null ? rect.top : panelTop;
      root.classList.add('tsc-dragging');
      window.addEventListener('pointermove', onMove);
      window.addEventListener('pointerup', onUp);
    };

    dragEl.addEventListener('pointerdown', startDrag);
    collapseEl.addEventListener('pointerdown', startDrag);
    const brandEl = root.querySelector('.tsc-brand');
    if (brandEl) brandEl.addEventListener('pointerdown', startDrag);
    collapseEl.addEventListener('click', () => {
      if (ignoreClick) {
        ignoreClick = false;
        return;
      }
      panelCollapsed = !panelCollapsed;
      applyLayout();
      saveLayout();
    });
    if (onResize) window.removeEventListener('resize', onResize);
    onResize = () => applyLayout();
    window.addEventListener('resize', onResize);
  }

  function mount() {
    const existing = document.getElementById('tapworthy-supercoin-root');
    if (existing) existing.remove();

    let markUrl = '';
    try {
      markUrl = chrome.runtime.getURL('icons/tapworthy-mark.svg');
    } catch (error) {
      if (isContextError(error)) markDead();
      return;
    }

    const root = document.createElement('div');
    root.id = 'tapworthy-supercoin-root';
    root.dataset.version = VERSION;
    root.innerHTML = `
      <button type="button" class="tsc-edge" aria-expanded="true" aria-label="Collapse Tapworthy SuperCoin Deals">
        <img src="${markUrl}" alt="" width="22" height="22" />
      </button>
      <div class="tsc-panel">
        <button type="button" class="tsc-drag" aria-label="Drag panel anywhere" title="Drag anywhere">
          <i></i><i></i><i></i>
        </button>
        <div class="tsc-row">
          <div class="tsc-brand">
            <img class="tsc-mark" src="${markUrl}" alt="" width="34" height="34" />
            <div class="tsc-copy">
              <b>Tapworthy</b>
              <small>SuperCoin · ${VERSION}</small>
            </div>
          </div>
          <button type="button" class="tsc-switch" id="tsc-power" role="switch" aria-checked="false" aria-label="Toggle listening on or off">
            <i></i>
          </button>
        </div>
        <div class="tsc-meta">
          <span id="tsc-state-pill" class="tsc-pill">Off</span>
          <span id="tsc-state-hint" class="tsc-hint">Ready when you are</span>
        </div>
        <div class="tsc-stage" id="tsc-stage" hidden></div>
        <div class="tsc-last-event" id="tsc-last-event" hidden></div>
        <div class="tsc-tabs" role="tablist">
          <button type="button" class="tsc-tab on" data-tsc-tab="listen" role="tab">Listen</button>
          <button type="button" class="tsc-tab" data-tsc-tab="checkout" role="tab">Checkout</button>
          <button type="button" class="tsc-tab" data-tsc-tab="help" role="tab">Help</button>
        </div>
        <div class="tsc-body">
          <div data-tsc-panel="listen">
            <div class="tsc-auto-row tsc-primary-mode">
              <div class="tsc-auto-copy">
                <b>Auto-buy my watches</b>
                <small>Channel alert for deals you tick → opens payment. OTP stays yours.</small>
              </div>
              <button type="button" class="tsc-switch tsc-switch-mini" id="tsc-auto-buy" role="switch" aria-checked="false" aria-label="Toggle Auto-buy my watches">
                <i></i>
              </button>
            </div>
            <details class="tsc-advanced">
              <summary>Also watch Flipkart wishlist</summary>
              <div class="tsc-auto-row">
                <div class="tsc-auto-copy">
                  <b>Wishlist Auto-checkout</b>
                  <small>When a wishlist SuperCoin deal is ready → opens payment.</small>
                </div>
                <button type="button" class="tsc-switch tsc-switch-mini" id="tsc-auto-checkout" role="switch" aria-checked="false" aria-label="Toggle wishlist auto-checkout">
                  <i></i>
                </button>
              </div>
            </details>
            <div class="tsc-col-alerts" id="tsc-auto-buy-picks">
              <div class="tsc-alerts-head" id="tsc-auto-buy-picks-toggle">
                <b>${MY_WATCHES_LABEL}</b>
                <small>Most people watch 3–5. Nothing buys until you tick deals.</small>
              </div>
              <div class="tsc-auto-picks-panel" id="tsc-auto-buy-picks-panel">
                <input id="tsc-auto-buy-search" type="search" placeholder="Search catalogue" autocomplete="off" />
                <div class="tsc-pick-actions">
                  <button type="button" id="tsc-auto-buy-all">Watch all</button>
                  <button type="button" id="tsc-auto-buy-none">Clear</button>
                  <button type="button" id="tsc-import-wishlist">Import wishlist</button>
                  <span id="tsc-auto-buy-count"></span>
                </div>
                <div class="tsc-pick-list" id="tsc-auto-buy-items"></div>
              </div>
            </div>
            <div class="tsc-listen-tools">
              <button type="button" class="tsc-tool-btn" id="tsc-pause-btn">Pause 1 hour</button>
              <button type="button" class="tsc-tool-btn" id="tsc-test-alert">Test stages</button>
              <label class="tsc-check"><input type="checkbox" id="tsc-notify-toggle" /> Notify me</label>
              <label class="tsc-check"><input type="checkbox" id="tsc-sound-toggle" /> Sound</label>
            </div>
            <details class="tsc-why-wrap">
              <summary>Why didn’t it buy?</summary>
              <div class="tsc-why-list" id="tsc-why-not"></div>
            </details>
          </div>
          <div data-tsc-panel="checkout" hidden>
            <div class="tsc-card-form" id="tsc-card-form">
              <div class="tsc-card-title">Card for checkout</div>
              <p class="tsc-card-note" id="tsc-card-meta">Stays on this device only. We never upload it. OTP is always yours.</p>
              <div class="tsc-card-saved" id="tsc-card-saved" hidden></div>
              <div id="tsc-card-fields">
                <label class="tsc-card-field">Card number
                  <input id="tsc-card-number" type="text" inputmode="numeric" autocomplete="cc-number" placeholder="1234 5678 9012 3456" maxlength="23" />
                </label>
                <div class="tsc-card-row">
                  <label class="tsc-card-field">Expiry
                    <input id="tsc-card-expiry" type="text" inputmode="numeric" autocomplete="cc-exp" placeholder="MM/YY" maxlength="7" />
                  </label>
                  <label class="tsc-card-field">CVV
                    <input id="tsc-card-cvv" type="password" inputmode="numeric" autocomplete="cc-csc" placeholder="CVV" maxlength="4" />
                  </label>
                </div>
              </div>
              <div class="tsc-card-actions">
                <button type="button" class="tsc-card-save" id="tsc-card-save">Save card</button>
                <button type="button" class="tsc-card-change" id="tsc-card-change" hidden>Change</button>
                <button type="button" class="tsc-card-clear" id="tsc-card-clear">Clear</button>
              </div>
            </div>
            <p class="tsc-help-line">Delivery address is chosen from your saved Flipkart addresses during checkout.</p>
            <button type="button" class="tsc-clear tsc-scan-secondary" id="tsc-scan-btn">Check wishlist now</button>
          </div>
          <div data-tsc-panel="help" hidden>
            <ol class="tsc-help-steps">
              <li>Turn the top-right switch on (Listening).</li>
              <li>Enable <b>Auto-buy my watches</b>.</li>
              <li>Tick 3–5 deals under <b>${MY_WATCHES_LABEL}</b>.</li>
              <li>Optional: save a card on Checkout tab.</li>
              <li>When an alert hits, we open payment — <b>you enter OTP</b>.</li>
            </ol>
            <p class="tsc-help-line">Privacy: <a href="https://api.tapworthy.in/privacy" target="_blank" rel="noreferrer">api.tapworthy.in/privacy</a></p>
          </div>
        </div>
        <div class="tsc-status">Pick a few deals in My watches, turn Listening on — we’ll open payment when they alert. You always enter OTP.</div>
        <div class="tsc-ready" id="tsc-ready" hidden></div>
      </div>
      <div class="tsc-onboard" id="tsc-onboard" hidden></div>
    `;
    document.documentElement.appendChild(root);
    rootEl = root;

    powerEl = root.querySelector('#tsc-power');
    switchEl = null;
    autoCheckoutEl = root.querySelector('#tsc-auto-checkout');
    autoBuyEl = root.querySelector('#tsc-auto-buy');
    cardFormEl = root.querySelector('#tsc-card-form');
    statusEl = root.querySelector('.tsc-status');
    stageEl = root.querySelector('#tsc-stage');
    lastEventEl = root.querySelector('#tsc-last-event');
    whyNotEl = root.querySelector('#tsc-why-not');
    readyEl = root.querySelector('#tsc-ready');
    scanEl = root.querySelector('#tsc-scan-btn');
    powerEl.addEventListener('click', () => {
      unlockAudio();
      onPowerToggle().catch(error => {
        if (isContextError(error)) markDead();
        else setStatus(error instanceof Error ? error.message : String(error), 'bad');
      });
    });
    autoCheckoutEl.addEventListener('click', () => {
      unlockAudio();
      onAutoCheckoutToggle().catch(error => {
        if (isContextError(error)) markDead();
        else setStatus(error instanceof Error ? error.message : String(error), 'bad');
      });
    });
    autoBuyEl.addEventListener('click', () => {
      unlockAudio();
      onAutoBuyToggle().catch(error => {
        if (isContextError(error)) markDead();
        else setStatus(error instanceof Error ? error.message : String(error), 'bad');
      });
    });
    root.querySelectorAll('[data-tsc-tab]').forEach((btn) => {
      btn.addEventListener('click', () => switchUiTab(btn.getAttribute('data-tsc-tab')));
    });
    const pauseBtn = root.querySelector('#tsc-pause-btn');
    if (pauseBtn) {
      pauseBtn.addEventListener('click', () => {
        unlockAudio();
        if (isPaused()) setPauseForMs(0);
        else setPauseForMs(60 * 60 * 1000);
      });
    }
    const testBtn = root.querySelector('#tsc-test-alert');
    if (testBtn) {
      testBtn.addEventListener('click', () => {
        unlockAudio();
        runStageDemo();
      });
    }
    const notifyToggle = root.querySelector('#tsc-notify-toggle');
    if (notifyToggle) {
      notifyToggle.addEventListener('change', async () => {
        if (notifyToggle.checked) {
          const ok = await requestNotifyPermission();
          notifyToggle.checked = ok;
          notifyEnabled = ok;
        } else {
          notifyEnabled = false;
          await storageSet('local', { [NOTIFY_KEY]: false });
        }
      });
    }
    const soundToggle = root.querySelector('#tsc-sound-toggle');
    if (soundToggle) {
      soundToggle.addEventListener('change', async () => {
        alertSoundOn = Boolean(soundToggle.checked);
        await storageSet('local', { [SOUND_KEY]: alertSoundOn });
        if (alertSoundOn) playBuyReadySound();
      });
    }
    const importBtn = root.querySelector('#tsc-import-wishlist');
    if (importBtn) {
      importBtn.addEventListener('click', () => {
        unlockAudio();
        importWishlistIntoWatches().catch((error) => {
          setStatus(error instanceof Error ? error.message : String(error), 'bad');
        });
      });
    }
    bindAutoBuyPicks();
    if (scanEl) {
      scanEl.addEventListener('click', () => {
        unlockAudio();
        onScanNow().catch(error => {
          if (isContextError(error)) markDead();
          else setStatus(error instanceof Error ? error.message : String(error), 'bad');
        });
      });
    }
    bindCardForm();
    bindPanelChrome(root);
    applyLayout();
    renderSwitch();
    renderAutoCheckout();
    renderAutoBuy();
    renderCardForm();
    renderScan();
    renderStageStrip();
    renderLastEvent();
    renderWhyNot();
    renderListenChrome();
    armAudioUnlock();
  }

  function runStageDemo() {
    const sample = 'Demo deal';
    const steps = [
      ['alert', sample],
      ['offer', sample],
      ['checkout', sample],
      ['payment', sample],
      ['otp', 'Enter OTP on this page — we never type it'],
    ];
    let i = 0;
    const tick = () => {
      if (dead || i >= steps.length) {
        setTimeout(() => setCheckoutStage('idle', watchingSummary()), 1600);
        return;
      }
      setCheckoutStage(steps[i][0], steps[i][1]);
      setStatus(`${stageLabel(steps[i][0])}\n${steps[i][1]}`, i === steps.length - 1 ? 'ok' : 'busy');
      i += 1;
      setTimeout(tick, 700);
    };
    expandPanelForAlert();
    tick();
  }

  async function importWishlistIntoWatches() {
    setStatus('Reading Flipkart wishlist…', 'busy');
    const wishlist = await fetchWishlistProductIds();
    const ids = wishlist && wishlist.ok && Array.isArray(wishlist.productIds)
      ? wishlist.productIds
      : [];
    if (!ids.length) {
      setStatus(
        (wishlist && wishlist.error) || 'No wishlist items found on this Flipkart login.',
        'bad',
      );
      return;
    }
    if (autoBuyAllow === null) autoBuyAllow = new Set();
    ids.forEach((id) => autoBuyAllow.add(String(id).toUpperCase()));
    if (autoBuyCatalogue.length && autoBuyAllow.size >= autoBuyCatalogue.length) {
      autoBuyAllow = null;
    }
    await saveAutoBuyAllow();
    setStatus(
      `Imported ${ids.length} wishlist id${ids.length === 1 ? '' : 's'} into ${MY_WATCHES_LABEL}.`,
      'ok',
    );
    renderListenChrome();
  }

  function showOnboarding() {
    const el = document.getElementById('tsc-onboard');
    if (!el || onboarded) return;
    let step = 0;
    const paint = () => {
      const screens = [
        {
          title: 'Welcome to Tapworthy',
          body: 'We open Flipkart payment when your SuperCoin deal is live. <b>You always enter the bank OTP</b> — we never type it.',
          primary: 'Continue',
          secondary: 'Skip',
        },
        {
          title: 'How will you catch deals?',
          body: `
            <button type="button" class="tsc-onboard-choice" data-choice="alerts"><b>Channel alerts</b><span>Recommended — tick My watches</span></button>
            <button type="button" class="tsc-onboard-choice" data-choice="wishlist"><b>Flipkart wishlist</b><span>When a wishlist deal is ready</span></button>
          `,
          primary: null,
          secondary: 'Skip',
        },
        {
          title: 'Pick what to buy',
          body: 'Use <b>My watches</b> and tick 3–5 deals. Nothing buys until you select them. You can import from wishlist anytime.',
          primary: 'Got it',
          secondary: 'Skip',
        },
        {
          title: 'Optional card',
          body: 'Save a card on the Checkout tab to fill Flipkart payment faster. Details stay on this device only.',
          primary: 'Continue',
          secondary: 'Skip',
        },
        {
          title: 'You’re set',
          body: 'Turn the top-right switch on, enable Auto-buy my watches, keep this Flipkart tab open. We’ll notify you when an alert starts checkout.',
          primary: 'Start listening',
          secondary: null,
        },
      ];
      const screen = screens[step];
      el.hidden = false;
      el.innerHTML = `
        <div class="tsc-onboard-card">
          <div class="tsc-onboard-step">${step + 1} / ${screens.length}</div>
          <h2>${screen.title}</h2>
          <div class="tsc-onboard-body">${screen.body}</div>
          <div class="tsc-onboard-actions">
            ${screen.secondary ? `<button type="button" class="tsc-onboard-skip" data-act="skip">${screen.secondary}</button>` : ''}
            ${screen.primary ? `<button type="button" class="tsc-onboard-next" data-act="next">${screen.primary}</button>` : ''}
          </div>
        </div>
      `;
      el.querySelectorAll('[data-choice]').forEach((btn) => {
        btn.addEventListener('click', async () => {
          const choice = btn.getAttribute('data-choice');
          powerOn = true;
          await writePowerPreference(true);
          abortWork = false;
          if (choice === 'wishlist') {
            await exclusiveMode('autoCheckout');
            autoCheckout = true;
            enabled = true;
            autoBuy = false;
            await writeAutoCheckoutPreference(true);
            await writeEnabledPreference(true);
            await writeAutoBuyPreference(false);
          } else {
            await exclusiveMode('autoBuy');
            autoBuy = true;
            autoCheckout = false;
            enabled = false;
            await writeAutoBuyPreference(true);
            await writeAutoCheckoutPreference(false);
            await writeEnabledPreference(false);
          }
          renderSwitch();
          renderAutoCheckout();
          renderAutoBuy();
          renderListenChrome();
          step = 2;
          paint();
        });
      });
      el.querySelectorAll('[data-act]').forEach((btn) => {
        btn.addEventListener('click', async () => {
          const act = btn.getAttribute('data-act');
          if (act === 'skip' || (act === 'next' && step >= screens.length - 1)) {
            await finishOnboarding(act === 'next' && step >= screens.length - 1);
            return;
          }
          if (act === 'next') {
            step += 1;
            paint();
          }
        });
      });
    };
    paint();
  }

  async function finishOnboarding(startListening) {
    onboarded = true;
    await storageSet('local', { [ONBOARD_KEY]: true });
    const el = document.getElementById('tsc-onboard');
    if (el) {
      el.hidden = true;
      el.innerHTML = '';
    }
    if (startListening) {
      powerOn = true;
      await writePowerPreference(true);
      abortWork = false;
      if (!autoBuy && !autoCheckout) {
        autoBuy = true;
        await writeAutoBuyPreference(true);
      }
      renderSwitch();
      renderAutoBuy();
      renderAutoCheckout();
      await resumeActiveMode();
    }
    requestNotifyPermission().catch(() => undefined);
    setCheckoutStage('idle', watchingSummary());
    await rememberStatus(
      listeningActive()
        ? `${watchingSummary()}.\nKeep this Flipkart tab open. OTP stays yours.`
        : 'Setup done.\nTurn Listening on and pick My watches.',
      'ok',
      { force: true },
    );
    renderListenChrome();
    publishUiSnapshot();
  }

  function teardown() {
    dead = true;
    abortWork = true;
    busy = false;
    stopBuyAlertLoop();
    stopDeliverHereLoop();
    stopContinueLoop();
    stopPaymentCardLoop();
    stopStatusBusyAnim();
    stopProbeScanLoop();
    stopAutoBuyLoop();
    releaseProbeLeadership().catch(() => undefined);
    if (heartbeatTimer) {
      clearInterval(heartbeatTimer);
      heartbeatTimer = 0;
    }
    if (onResize) {
      window.removeEventListener('resize', onResize);
      onResize = null;
    }
    if (rootEl) {
      rootEl.remove();
      rootEl = null;
    } else {
      const existing = document.getElementById('tapworthy-supercoin-root');
      if (existing) existing.remove();
    }
    powerEl = null;
    switchEl = null;
    autoCheckoutEl = null;
    autoBuyEl = null;
    cardFormEl = null;
    statusEl = null;
    scanEl = null;
    readyEl = null;
    lastReadyItems = [];
    lastReadyIds = [];
    autoCheckoutStartedFor.clear();
    autoCheckoutAvailableAt.clear();
  }

  window.__tapworthySupercoinTeardown = teardown;

  function syncPageMode() {
    if (dead || !extensionAlive()) return;
    const path = location.pathname + location.search;
    if (path === lastSeenPath) return;
    paymentHoldChecks = 0;
    continueClicked = false;
    addressSwitchTried = false;
    addressSwitchGen += 1;
    addressSwitchPromise = null;
    if (!onPaymentsPage()) {
      stopPaymentCardLoop();
      paymentCardFillDone = false;
      paymentCardFillBusy = false;
      paymentCardOptionClickedAt = 0;
    }
    const wasLogin = /\/login(?:\?|$)/i.test(lastSeenPath);
    const wasCheckout = /\/(?:viewcheckout|payments|checkout)(?:\/|\?|$)/i.test(lastSeenPath);
    const previousPid = currentPageProductId(`https://www.flipkart.com${lastSeenPath}`);
    lastSeenPath = path;
    if (onCheckoutPage()) {
      if (/\/checkout\/init/i.test(location.pathname) && resumePendingCheckout()) return;
      renderCheckoutAssist();
      return;
    }
    const pagePid = currentPageProductId();
    if (pagePid && pagePid !== previousPid) {
      if (landingWatch && landingWatch.productId !== pagePid) {
        landingWatch = null;
        landingOfferedPid = '';
      }
      if (lastReadyItems.length) {
        renderReady(lastReadyItems);
        const ready = lastReadyItems.filter(item => item.inStock === true);
        const pageDeal = ready.find(item => item.productId === pagePid);
        if (pageDeal) {
          setStatus(
            ready.length > 1
              ? `${ready.length} deals ready — pick one to buy.`
              : `Ready to buy\n${friendlyDealName(pageDeal)}`,
            'ok',
          );
        } else {
          setStatus('Checking this page…', 'busy');
        }
      } else {
        setStatus('Checking this page…', 'busy');
      }
    }
    if ((wasLogin || readPendingCheckout()) && resumePendingCheckout()) return;
    offerAffiliateLanding().catch(error => {
      if (isContextError(error)) markDead();
    });
    if (wasCheckout) {
      stopDeliverHereLoop();
      stopContinueLoop();
      clearPaymentOpened();
      renderWatchModeChrome();
      renderSwitch();
      renderScan();
      if (powerOn && enabled) startProbeScanLoop(true);
    }
  }

  function isAffiliateReferrer(host) {
    const value = String(host || '').toLowerCase().replace(/^www\./, '');
    return value === 'fkrt.co'
      || value === 'fkrtt.in'
      || value.endsWith('.fkrt.co')
      || value.endsWith('.fkrtt.in')
      || value === 'earnly.in'
      || value.endsWith('.earnly.in')
      || value === 'extrape.com'
      || value.endsWith('.extrape.com');
  }

  function currentPageProductId(href) {
    let url;
    try {
      url = new URL(href || location.href, location.origin);
    } catch (_error) {
      return '';
    }
    const productId = String(url.searchParams.get('pid') || '').trim().toUpperCase();
    if (!/^[A-Z0-9]{16}$/.test(productId)) return '';
    if (!/\/p\//i.test(url.pathname)) return '';
    return productId;
  }

  function captureAffiliateReferrerOnce() {
    if (affiliateReferrerPid) return;
    let host = '';
    try {
      host = new URL(document.referrer).hostname;
    } catch (_error) {
      return;
    }
    if (!isAffiliateReferrer(host)) return;
    affiliateReferrerPid = currentPageProductId() || '*';
  }

  function urlAffiliateProductId() {
    let params;
    try {
      params = new URLSearchParams(location.search);
    } catch (_error) {
      return '';
    }
    const productId = String(params.get('pid') || '').trim().toUpperCase();
    if (!/^[A-Z0-9]{16}$/.test(productId)) return '';
    const hasAffiliateParam = ['affid', 'affExtParam1', 'affExtParam2'].some((key) => {
      return Boolean(String(params.get(key) || '').trim());
    });
    if (!hasAffiliateParam && !/\/extrape\//i.test(location.pathname)) return '';
    return productId;
  }

  function affiliateLandingProductId() {
    const fromUrl = urlAffiliateProductId();
    if (fromUrl) return fromUrl;
    captureAffiliateReferrerOnce();
    const pagePid = currentPageProductId();
    if (!pagePid || !affiliateReferrerPid || affiliateReferrerPid === '*') return '';
    return pagePid === affiliateReferrerPid ? pagePid : '';
  }

  function pageSkipsAffiliateHop(productId) {
    const id = String(productId || '').trim().toUpperCase();
    return Boolean(id) && affiliateLandingProductId() === id;
  }

  function withLandingWatch(items) {
    const list = Array.isArray(items) ? items.filter(item => item && item.productId) : [];
    if (!landingWatch || !landingWatch.productId) return list;
    return [
      landingWatch,
      ...list.filter(item => item.productId !== landingWatch.productId),
    ];
  }

  async function offerAffiliateLanding() {
    if (!enabled || dead || onCheckoutPage() || onLoginPage()) return;
    const productId = affiliateLandingProductId();
    if (!productId || productId === landingOfferedPid) return;
    const scan = await askBackground('tapworthy.probeScan', { productIds: [productId] });
    if (dead || onCheckoutPage() || !scan || !scan.ok) return;
    landingOfferedPid = productId;
    const match = (Array.isArray(scan.matches) ? scan.matches : [])
      .find(item => item && item.productId === productId && item.inStock === true);
    if (!match) return;
    match.skipAffiliate = true;
    try {
      const lid = new URLSearchParams(location.search).get('lid');
      if (lid && !match.listingId) match.listingId = lid;
    } catch (_error) {
      /* keep the catalogue listing */
    }
    landingWatch = match;
    const others = lastReadyItems.filter(item => item.productId !== productId);
    renderReady(withLandingWatch(others));
    playBuyReadySound();
    setStatus(`100% SuperCoin deal found\n${friendlyDealName(match)}`, 'ok');
    syncBuyAlertLoop();
  }

  function startHeartbeat() {
    if (heartbeatTimer) clearInterval(heartbeatTimer);
    lastSeenPath = location.pathname + location.search;
    heartbeatTimer = setInterval(() => {
      if (!extensionAlive()) {
        markDead();
        return;
      }
      syncPageMode();
    }, HEARTBEAT_MS);
  }

  async function boot() {
    if (!extensionAlive()) {
      markDead();
      return;
    }

    installPayProbeListener();
    mount();
    startHeartbeat();
    try {
      const storedPower = await readPowerPreference();
      const storedEnabled = await readEnabledPreference();
      const storedAutoCheckout = await readAutoCheckoutPreference();
      const storedAutoBuy = await readAutoBuyPreference();
      const last = await storageGet('local', {
        [LAST_STATUS_KEY]: null,
        [LEGACY_STATUS_KEY]: null,
        [LAYOUT_KEY]: null,
        [ONBOARD_KEY]: false,
        [NOTIFY_KEY]: false,
        [SOUND_KEY]: false,
        [PAUSE_UNTIL_KEY]: 0,
        [LAST_EVENT_KEY]: null,
        [WHY_NOT_KEY]: [],
        [UI_TAB_KEY]: 'listen',
      });
      // Drop leftover clear/add messages from the old wishlist-sync UI.
      if (last[LEGACY_STATUS_KEY] != null) {
        await storageSet('local', { [LEGACY_STATUS_KEY]: null });
      }
      const layout = last[LAYOUT_KEY];
      if (layout && Number.isFinite(layout.top)) panelTop = layout.top;
      if (layout && Number.isFinite(layout.left)) panelLeft = layout.left;
      panelCollapsed = Boolean(layout && layout.collapsed);
      applyLayout();

      onboarded = Boolean(last[ONBOARD_KEY]);
      notifyEnabled = Boolean(last[NOTIFY_KEY]);
      alertSoundOn = Boolean(last[SOUND_KEY]);
      pauseUntil = Number(last[PAUSE_UNTIL_KEY]) || 0;
      lastEventCard = last[LAST_EVENT_KEY] || null;
      whyNotLog = Array.isArray(last[WHY_NOT_KEY]) ? last[WHY_NOT_KEY] : [];
      uiTab = last[UI_TAB_KEY] === 'checkout' || last[UI_TAB_KEY] === 'help'
        ? last[UI_TAB_KEY]
        : 'listen';
      switchUiTab(uiTab);
      const notifyToggle = document.getElementById('tsc-notify-toggle');
      if (notifyToggle) notifyToggle.checked = notifyEnabled;
      const soundToggle = document.getElementById('tsc-sound-toggle');
      if (soundToggle) soundToggle.checked = alertSoundOn;
      renderLastEvent();
      renderWhyNot();

      // Only one mode — prefer Buy on Alert, then Auto-checkout.
      // Legacy "Wishlist watch" (enabled-only) migrates to Auto-checkout.
      let mode = 'none';
      if (storedAutoBuy === true) mode = 'autoBuy';
      else if (storedAutoCheckout === true || storedEnabled) mode = 'autoCheckout';

      enabled = false;
      autoCheckout = false;
      autoBuy = false;
      if (mode === 'autoBuy') {
        autoBuy = true;
        await writeEnabledPreference(false);
        await writeAutoCheckoutPreference(false);
        await writeAutoBuyPreference(true);
      } else if (mode === 'autoCheckout') {
        autoCheckout = true;
        enabled = true;
        await writeEnabledPreference(true);
        await writeAutoCheckoutPreference(true);
        await writeAutoBuyPreference(false);
      } else {
        await writeEnabledPreference(false);
        await writeAutoCheckoutPreference(false);
        await writeAutoBuyPreference(false);
      }

      // Master power is separate from modes. Migrate: if unset, arm when a mode was on.
      if (typeof storedPower === 'boolean') powerOn = storedPower;
      else {
        powerOn = mode !== 'none';
        await writePowerPreference(powerOn);
      }
      if (!powerOn || isPaused()) pauseWorkers();
      else abortWork = false;

      autoBuyAllow = await readAutoBuyAllow();
      renderAutoBuyPicks();
      restoreActiveAutoBuy();
      captureAffiliateReferrerOnce();
      if (!onCheckoutPage()) clearPaymentOpened();
      renderAutoCheckout();
      renderAutoBuy();
      renderListenChrome();

      // On Flipkart checkout, show assist only — no ready list / Buy.
      if (onCheckoutPage()) {
        if (powerOn && enabled && /\/checkout\/init/i.test(location.pathname) && resumePendingCheckout()) return;
        renderCheckoutAssist();
        return;
      }

      renderWatchModeChrome();
      renderSwitch();
      renderScan();

      if (!onboarded) {
        showOnboarding();
      }

      const saved = last[LAST_STATUS_KEY];
      const savedText = saved && typeof saved.text === 'string' ? saved.text : '';
      const staleSaved = /could not be cleared|Saving to your wishlist|Added .+ to your Flipkart wishlist|Clearing Tapworthy|catalogue|probe scan|poll live stock|Extension probe/i.test(savedText);
      const staleWatchOff = /wishlist again|Wishlist watch off|All modes off|Extension off/i.test(savedText);
      const staleAutoBuy = powerOn && autoBuy && (/^(Buy on Alert|Auto Buy|Watching|Listening)\b/i.test(savedText) || staleWatchOff || !enabled);

      if (!powerOn) {
        await rememberStatus(
          'Listening off.\nModes stay as selected — turn the top-right switch on to run.',
          '',
          { force: true },
        );
      } else if (isPaused()) {
        await rememberStatus(watchingSummary(), '', { force: true });
      } else if (staleAutoBuy) {
        await rememberStatus(
          `${watchingSummary()}.\nListening for Tapworthy alerts. OTP stays yours.`,
          'ok',
          { force: true },
        );
      } else if (currentPageProductId()) {
        setStatus('Checking this page…', 'busy');
      } else if (savedText && !staleSaved && !(staleWatchOff && !enabled && !autoBuy && !autoCheckout)) {
        setStatus(savedText, saved.tone || '');
      } else if (autoCheckout) {
        setStatus(autoCheckoutWatchStatus(), 'ok');
      } else {
        setStatus(
          `Extension on.\nTurn on Auto-buy my watches and pick ${MY_WATCHES_LABEL}.`,
          '',
        );
      }
      setCheckoutStage(checkoutStage === 'idle' ? 'idle' : checkoutStage, checkoutStageDetail || watchingSummary());
      publishUiSnapshot();

      // Buy on Alert keeps enabled=false — must NOT clear pending or resume dies on PDP.
      if (!powerOn) clearPendingCheckout();
      else if (resumePendingCheckout()) return;

      if (powerOn) await resumeActiveMode();
      offerAffiliateLanding().catch(error => {
        if (isContextError(error)) markDead();
      });
    } catch (error) {
      if (isContextError(error)) {
        markDead();
        return;
      }
      setStatus(error instanceof Error ? error.message : String(error), 'bad');
    }
  }

  function onUnhandledRejection(event) {
    if (!isContextError(event.reason)) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    markDead();
  }

  function onWindowError(event) {
    if (!isContextError(event.error || event.message)) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    markDead();
  }

  window.addEventListener('unhandledrejection', onUnhandledRejection, true);
  window.addEventListener('error', onWindowError, true);
  window.addEventListener('pagehide', () => {
    dead = true;
    abortWork = true;
    stopProbeScanLoop();
    stopProbeLeaderHeartbeat();
    releaseProbeLeadership().catch(() => undefined);
  }, true);

  const start = () => {
    boot().catch(error => {
      if (isContextError(error)) markDead();
      else setStatus(error instanceof Error ? error.message : String(error), 'bad');
    });
  };

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', start, { once: true });
  } else {
    start();
  }
})();
