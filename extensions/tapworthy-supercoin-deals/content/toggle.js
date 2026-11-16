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

  const VERSION = '0.4.26';
  const ENABLED_KEY = 'tapworthySupercoinEnabled';
  const LAST_STATUS_KEY = 'tapworthyProbeScanLastStatus';
  const LEGACY_STATUS_KEY = 'tapworthyWishlistLastStatus';
  const LAYOUT_KEY = 'tapworthyPanelLayout';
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
  const POLL_MS = 4000;
  const HEARTBEAT_MS = 1500;
  const ADDRESS_CACHE_MS = 5 * 60 * 1000;
  const SERVICEABILITY_CONCURRENCY = 3;
  const PENDING_CHECKOUT_MS = 90 * 1000;
  const CHECKOUT_ASSIST_MS = 30 * 60 * 1000;
  const BUY_ALERT_MS = 5000;
  // After ExtraPe/Earnly hop lands on Flipkart, open that deal's checkout.
  const AUTO_CHECKOUT_AFTER_AFFILIATE = true;

  let enabled = false;
  let busy = false;
  let abortWork = false;
  let dead = false;
  let pollTimer = 0;
  let pollInFlight = false;
  let checkoutBusy = false;
  let statusEl = null;
  let switchEl = null;
  let scanEl = null;
  let readyEl = null;
  let rootEl = null;
  let collapseEl = null;
  let panelTop = null;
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

  function setStatus(text, tone) {
    if (!statusEl) return;
    statusEl.textContent = text;
    statusEl.className = tone ? `tsc-status ${tone}` : 'tsc-status';
  }

  function markDead(reason) {
    if (dead) return;
    dead = true;
    abortWork = true;
    busy = false;
    stopBuyAlertLoop();
    stopDeliverHereLoop();
    stopContinueLoop();
    stopProbeScanLoop();
    if (heartbeatTimer) {
      clearInterval(heartbeatTimer);
      heartbeatTimer = 0;
    }
    setStatus(
      reason || 'Extension was reloaded. Refresh this Flipkart tab to continue.',
      'bad',
    );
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

  async function rememberStatus(text, tone) {
    setStatus(text, tone || '');
    if (!extensionAlive()) return;
    await storageSet('local', {
      [LAST_STATUS_KEY]: { text, tone: tone || '', at: Date.now() },
    });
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
    location.assign(next.replace(/^http:\/\//i, 'https://'));
    return true;
  }

  function startContinueLoop() {
    if (dead || !onViewCheckoutPage() || paymentAlreadyOpened()) return;
    if (continueTimer) return;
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

  function renderCheckoutAssist() {
    if (!rootEl || dead) return;
    stopBuyAlertLoop();
    stopProbeScanLoop();
    clearReady();
    rootEl.classList.add('tsc-checkout-mode');
    const brandSmall = rootEl.querySelector('.tsc-copy small');
    if (brandSmall) brandSmall.textContent = `Almost done · ${VERSION}`;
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
      pill.textContent = 'Checkout';
      pill.classList.add('on');
    }
    if (hint) hint.textContent = 'Complete on Flipkart';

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
      setStatus(named ? checkoutStatusText(paymentLine) : paymentLine, 'ok');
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
    if (brandSmall) brandSmall.textContent = `Wishlist watch · ${VERSION}`;
    if (scanEl) {
      scanEl.hidden = false;
    }
    if (switchEl) {
      switchEl.disabled = dead;
      switchEl.title = enabled
        ? 'Turn off wishlist watch'
        : 'Turn on wishlist watch';
    }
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

  function listingIdFromWatch(watch) {
    const direct = String(watch && watch.listingId || '').trim();
    if (direct) return direct;
    const url = String(watch && watch.productUrl || '');
    const match = url.match(/[?&]lid=([^&#]+)/i);
    if (!match) return '';
    try {
      return decodeURIComponent(match[1]);
    } catch (_error) {
      return match[1];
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
      return `<div class="tsc-addr-msg busy">Checking your addresses…</div>`;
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
      button.disabled = !enable;
      if (button.classList.contains('solo')) {
        button.textContent = outOfStock ? 'Out of stock' : 'Buy now';
      } else {
        button.textContent = outOfStock ? 'Out of stock' : 'Buy';
      }
      button.title = enable
        ? 'Open Flipkart checkout'
        : (outOfStock
          ? 'Out of stock'
          : (!watch || !watch.addressResolved
            ? 'Checking your addresses…'
            : 'Not deliverable to any of your saved addresses'));
    });
    syncBuyAlertLoop();
  }

  async function enrichReadyAddresses(readyItems, token) {
    const items = Array.isArray(readyItems) ? readyItems.filter(item => item && item.productId) : [];
    if (!items.length || dead) return;

    for (const watch of items) {
      paintAddressSlot(watch);
    }
    updateBuyButtons();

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

  async function openBuyNowCheckout(productId, listingId) {
    const pid = String(productId || '').trim();
    const lid = String(listingId || '').trim();
    if (!pid || !lid) throw new Error('Missing product for checkout');
    setStatus('Applying every offer on this account…', 'busy');
    try {
      const applied = await applyVisibleOffers(pid, lid);
      if (applied > 0) {
        setStatus(
          applied === 1
            ? 'Applied 1 offer.\nOpening checkout…'
            : `Applied ${applied} offers.\nOpening checkout…`,
          'busy',
        );
      } else {
        setStatus('Opening checkout…', 'busy');
      }
    } catch (_error) {
      setStatus('Opening checkout…', 'busy');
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
    if (dead || onLoginPage() || resumeInFlight) return false;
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
    openBuyNowCheckout(pending.productId, pending.listingId)
      .then(() => {
        clearPendingCheckout();
      })
      .catch((error) => {
        if (isContextError(error)) {
          markDead();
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

  async function startCheckout(watch) {
    if (dead || checkoutBusy || navigatingToBuy || !watch || !watch.productId) return;
    if (!enabled) {
      await rememberStatus('Turn this on first.', '');
      return;
    }
    if (watch.inStock !== true) {
      await rememberStatus('Out of stock now.\nBuy stays off until it’s back.', 'bad');
      updateBuyButtons();
      return;
    }
    if (!watchCanBuy(watch)) {
      await rememberStatus(
        watch && watch.addressResolved
          ? 'None of your saved addresses can take this deal.'
          : 'Still checking your addresses…',
        'bad',
      );
      updateBuyButtons();
      return;
    }
    checkoutBusy = true;
    navigatingToBuy = false;
    stopBuyAlertLoop();
    updateBuyButtons();
    renderScan();
    const name = friendlyDealName(watch, 48);
    const selected = ensureSelectedAddress(watch);
    const selectedLabel = selected ? addressOptionLabel(selected) : '';

    try {
      if (onLoginPage()) {
        await rememberStatus('Please log into Flipkart first, then try again.', 'bad');
        return;
      }
      const listingId = await resolveListingId(watch);
      if (!extensionAlive()) return;
      if (!listingId) {
        await rememberStatus(
          `Could not open checkout for this deal yet.\n${name}`,
          'bad',
        );
        return;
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
        await rememberStatus(`Opening checkout…\n${name}`, 'busy');
        await openBuyNowCheckout(watch.productId, listingId);
        navigatingToBuy = true;
        stopBuyAlertLoop();
        return;
      }
      await rememberStatus(`Redirecting to the payment page…\n${name}`, 'busy');
      const affiliate = await resolveAffiliateBuyUrl(watch);
      if (!extensionAlive()) return;
      const buyUrl = affiliate.buyUrl;
      if (!isAffiliateBuyUrl(buyUrl)) {
        clearPendingCheckout();
        await rememberStatus(`Opening checkout…\n${name}`, 'busy');
        await openBuyNowCheckout(watch.productId, listingId);
        navigatingToBuy = true;
        stopBuyAlertLoop();
        return;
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
      await rememberStatus(`Redirecting to the payment page…\n${name}`, 'busy');
      navigatingToBuy = true;
      stopBuyAlertLoop();
      location.assign(buyUrl);
    } catch (error) {
      if (isContextError(error)) {
        markDead();
        return;
      }
      await rememberStatus(error instanceof Error ? error.message : String(error), 'bad');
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

  function escapeHtml(value) {
    return String(value || '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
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
    if (!enabled || dead || abortWork) return;
    pollTimer = setTimeout(() => {
      runProbeScanTick().catch(error => {
        if (isContextError(error)) markDead();
        else setStatus(error instanceof Error ? error.message : String(error), 'bad');
      });
    }, Math.max(0, delayMs == null ? POLL_MS : delayMs));
  }

  async function runProbeScanTick() {
    if (dead || !enabled || abortWork) return;
    if (onCheckoutPage()) {
      renderCheckoutAssist();
      return;
    }
    if (pollInFlight) {
      scheduleProbeScan(POLL_MS);
      return;
    }

    pollInFlight = true;
    busy = true;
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

      const scan = await askBackground('tapworthy.probeScan', { productIds });
      if (!extensionAlive() || !enabled || abortWork) return;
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
        await rememberStatus(
          pageFresh
            ? `${friendlyDealName(pageFresh, 64)} isn’t available to buy right now.`
            : 'Nothing to buy on this page.',
          '',
        );
        return;
      }
      if (shown.length && !buyable.length) {
        renderReady(shown);
        await rememberStatus('Out of stock now.\nBuy stays off until it’s back.', 'bad');
        return;
      }

      if (shown.length) {
        renderReady(shown);
        if (pagePid && !pageReady) {
          const note = pageFresh
            ? `${friendlyDealName(pageFresh, 64)} isn’t available to buy right now.`
            : 'Nothing to buy on this page.';
          await rememberStatus(
            buyable.length ? `${note}\nWishlist deals are below.` : note,
            '',
          );
          return;
        }
        if (landingWatch && landingWatch.inStock === true && (!pagePid || landingWatch.productId === pagePid)) {
          await rememberStatus(
            `100% SuperCoin deal found\n${friendlyDealName(landingWatch)}`,
            'ok',
          );
        } else if (buyable.length === 1) {
          await rememberStatus(
            `Ready to buy\n${friendlyDealName(buyable[0])}`,
            'ok',
          );
        } else {
          await rememberStatus(
            `${buyable.length} deals ready — pick one to buy.`,
            'ok',
          );
        }
        return;
      }

      if (!shown.length && pagePid && !pageReady) {
        clearReady();
        await rememberStatus(
          pageFresh
            ? `${friendlyDealName(pageFresh, 64)} isn’t available to buy right now.`
            : 'Nothing to buy on this page.',
          '',
        );
        return;
      }

      clearReady();
      await rememberStatus(formatWatchingStatus(matches), 'busy');
    } catch (error) {
      if (isContextError(error)) {
        markDead();
        return;
      }
      await rememberStatus(error instanceof Error ? error.message : String(error), 'bad');
    } finally {
      pollInFlight = false;
      busy = false;
      renderSwitch();
      renderScan();
      if (enabled && !dead && !abortWork) scheduleProbeScan(POLL_MS);
    }
  }

  function startProbeScanLoop(immediate) {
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
    scanEl.disabled = !enabled || pollInFlight || checkoutBusy;
    scanEl.textContent = pollInFlight ? 'Checking…' : 'Check now';
    scanEl.title = enabled
      ? 'Check your wishlist again now'
      : 'Turn this on first';
  }

  function renderSwitch() {
    if (!switchEl) return;
    if (onCheckoutPage()) {
      renderCheckoutAssist();
      return;
    }
    switchEl.classList.toggle('on', enabled);
    switchEl.setAttribute('aria-checked', enabled ? 'true' : 'false');
    switchEl.disabled = dead;
    switchEl.title = enabled
      ? 'Turn off wishlist watch'
      : 'Turn on wishlist watch';
    const pill = document.getElementById('tsc-state-pill');
    const hint = document.getElementById('tsc-state-hint');
    if (pill) {
      pill.textContent = enabled ? 'On' : 'Off';
      pill.classList.toggle('on', enabled);
    }
    if (hint) {
      if (dead) {
        hint.textContent = 'Refresh this tab';
      } else if (pollInFlight) {
        hint.textContent = 'Checking…';
      } else if (enabled && lastReadyIds.length) {
        hint.textContent = `${lastReadyIds.length} ready`;
      } else if (enabled) {
        hint.textContent = 'Watching wishlist';
      } else {
        hint.textContent = 'Ready when you are';
      }
    }
  }

  async function onToggle() {
    if (dead || !extensionAlive()) {
      markDead();
      return;
    }

    if (enabled) {
      const saved = await writeEnabledPreference(false);
      if (!saved || dead) {
        renderSwitch();
        if (!dead) setStatus('Could not save that. Try the switch again.', 'bad');
        return;
      }
      enabled = false;
      abortWork = true;
      stopProbeScanLoop();
      busy = false;
      pollInFlight = false;
      landingOfferedPid = '';
      landingWatch = null;
      clearReady();
      renderSwitch();
      renderScan();
      await rememberStatus('Off. Turn this on when you want us to watch your wishlist again.', '');
      return;
    }

    const saved = await writeEnabledPreference(true);
    if (!saved || dead) {
      enabled = false;
      renderSwitch();
      if (!dead) setStatus('Could not save that. Try the switch again.', 'bad');
      return;
    }
    enabled = true;
    abortWork = false;
    renderSwitch();
    renderScan();
    await rememberStatus('Watching your wishlist…', 'busy');
    startProbeScanLoop(true);
    offerAffiliateLanding().catch(error => {
      if (isContextError(error)) markDead();
    });
  }

  async function onScanNow() {
    if (dead || !extensionAlive()) {
      markDead();
      return;
    }
    if (!enabled) {
      setStatus('Turn this on first.', '');
      return;
    }
    if (pollInFlight) return;
    stopProbeScanLoop();
    await rememberStatus('Checking your wishlist…', 'busy');
    startProbeScanLoop(true);
  }

  function clampPanelTop(top) {
    const height = rootEl ? rootEl.offsetHeight : 72;
    const max = Math.max(8, window.innerHeight - height - 8);
    const value = Number.isFinite(top) ? top : max;
    return Math.min(max, Math.max(8, value));
  }

  function applyLayout() {
    if (!rootEl) return;
    panelTop = clampPanelTop(panelTop == null ? window.innerHeight - 20 : panelTop);
    rootEl.style.top = `${panelTop}px`;
    rootEl.style.bottom = 'auto';
    rootEl.classList.toggle('tsc-collapsed', panelCollapsed);
    if (collapseEl) {
      collapseEl.setAttribute('aria-expanded', panelCollapsed ? 'false' : 'true');
      collapseEl.title = panelCollapsed ? 'Expand Tapworthy' : 'Collapse to the side';
    }
  }

  function saveLayout() {
    storageSet('local', {
      [LAYOUT_KEY]: { top: panelTop, collapsed: panelCollapsed },
    }).catch(() => {});
  }

  function bindPanelChrome(root) {
    collapseEl = root.querySelector('.tsc-edge');
    const dragEl = root.querySelector('.tsc-drag');
    let dragging = false;
    let moved = false;
    let dragFromEdge = false;
    let ignoreClick = false;
    let startY = 0;
    let startTop = 0;

    const onMove = (event) => {
      if (!dragging) return;
      const next = startTop + (event.clientY - startY);
      if (Math.abs(event.clientY - startY) > 3) moved = true;
      panelTop = clampPanelTop(next);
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
      startY = event.clientY;
      startTop = panelTop == null ? root.getBoundingClientRect().top : panelTop;
      root.classList.add('tsc-dragging');
      window.addEventListener('pointermove', onMove);
      window.addEventListener('pointerup', onUp);
    };

    dragEl.addEventListener('pointerdown', startDrag);
    collapseEl.addEventListener('pointerdown', startDrag);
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
        <button type="button" class="tsc-drag" aria-label="Drag panel up or down" title="Drag up or down">
          <i></i><i></i><i></i>
        </button>
        <div class="tsc-row">
          <div class="tsc-brand">
            <img class="tsc-mark" src="${markUrl}" alt="" width="34" height="34" />
            <div class="tsc-copy">
              <b>Tapworthy SuperCoin Deals</b>
              <small>Wishlist watch · ${VERSION}</small>
            </div>
          </div>
          <button type="button" class="tsc-switch" role="switch" aria-checked="false" aria-label="Toggle wishlist watch">
            <i></i>
          </button>
        </div>
        <div class="tsc-meta">
          <span id="tsc-state-pill" class="tsc-pill">Off</span>
          <span id="tsc-state-hint" class="tsc-hint">Ready when you are</span>
        </div>
        <div class="tsc-status">Add SuperCoin deals to your Flipkart wishlist, then turn this on. We’ll tell you when they’re ready to buy.</div>
        <div class="tsc-ready" id="tsc-ready" hidden></div>
        <button type="button" class="tsc-clear" id="tsc-scan-btn">Check now</button>
      </div>
    `;
    document.documentElement.appendChild(root);
    rootEl = root;

    switchEl = root.querySelector('.tsc-switch');
    statusEl = root.querySelector('.tsc-status');
    readyEl = root.querySelector('#tsc-ready');
    scanEl = root.querySelector('#tsc-scan-btn');
    switchEl.addEventListener('click', () => {
      unlockAudio();
      onToggle().catch(error => {
        if (isContextError(error)) markDead();
        else setStatus(error instanceof Error ? error.message : String(error), 'bad');
      });
    });
    scanEl.addEventListener('click', () => {
      unlockAudio();
      onScanNow().catch(error => {
        if (isContextError(error)) markDead();
        else setStatus(error instanceof Error ? error.message : String(error), 'bad');
      });
    });
    bindPanelChrome(root);
    applyLayout();
    renderSwitch();
    renderScan();
    armAudioUnlock();
  }

  function teardown() {
    dead = true;
    abortWork = true;
    busy = false;
    stopBuyAlertLoop();
    stopDeliverHereLoop();
    stopContinueLoop();
    stopProbeScanLoop();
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
    switchEl = null;
    statusEl = null;
    scanEl = null;
    readyEl = null;
    lastReadyItems = [];
    lastReadyIds = [];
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
      if (enabled) startProbeScanLoop(true);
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

    mount();
    startHeartbeat();
    try {
      const storedEnabled = await readEnabledPreference();
      const last = await storageGet('local', {
        [LAST_STATUS_KEY]: null,
        [LEGACY_STATUS_KEY]: null,
        [LAYOUT_KEY]: null,
      });
      // Drop leftover clear/add messages from the old wishlist-sync UI.
      if (last[LEGACY_STATUS_KEY] != null) {
        await storageSet('local', { [LEGACY_STATUS_KEY]: null });
      }
      const layout = last[LAYOUT_KEY];
      if (layout && Number.isFinite(layout.top)) panelTop = layout.top;
      panelCollapsed = Boolean(layout && layout.collapsed);
      applyLayout();

      enabled = storedEnabled;
      captureAffiliateReferrerOnce();
      if (!onCheckoutPage()) clearPaymentOpened();

      // On Flipkart checkout, show assist only — no ready list / Buy.
      if (onCheckoutPage()) {
        if (enabled && /\/checkout\/init/i.test(location.pathname) && resumePendingCheckout()) return;
        renderCheckoutAssist();
        return;
      }

      renderWatchModeChrome();
      renderSwitch();
      renderScan();

      const saved = last[LAST_STATUS_KEY];
      const savedText = saved && typeof saved.text === 'string' ? saved.text : '';
      const staleSaved = /could not be cleared|Saving to your wishlist|Added .+ to your Flipkart wishlist|Clearing Tapworthy|catalogue|probe scan|poll live stock|Extension probe/i.test(savedText);
      if (currentPageProductId()) {
        setStatus('Checking this page…', 'busy');
      } else if (savedText && !staleSaved) {
        setStatus(savedText, saved.tone || '');
      } else if (enabled) {
        setStatus('Watching your wishlist…', 'busy');
      } else {
        setStatus(
          'Add SuperCoin deals to your Flipkart wishlist, then turn this on. We’ll tell you when they’re ready to buy.',
          '',
        );
      }

      if (!enabled) clearPendingCheckout();
      else if (resumePendingCheckout()) return;

      // Resume polling when the switch was left on (unlike the old wishlist-add flow).
      if (enabled) startProbeScanLoop(true);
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
