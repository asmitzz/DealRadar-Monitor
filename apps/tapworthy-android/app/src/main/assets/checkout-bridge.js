/**
 * Tapworthy checkout bridge — injected into Flipkart WebView.
 * Slim port of extension: cart → checkout → fkpay → bank OTP.
 */
(function () {
  if (window.__tapworthyBridgeInstalled) return;
  window.__tapworthyBridgeInstalled = true;

  var BUY_CART_PATH = '/api/5/cart';
  var BUY_CHECKOUT_PATH = '/api/5/checkout?infoLevel=order_summary';
  var romeDc = '1';
  var busy = false;

  function post(type, payload) {
    try {
      if (window.TapworthyNative && window.TapworthyNative.postMessage) {
        window.TapworthyNative.postMessage(
          JSON.stringify(Object.assign({ type: type }, payload || {})),
        );
      }
    } catch (_e) {}
  }

  function validDc(value) {
    var id = String(value || '').trim();
    return /^[A-Za-z0-9-]{1,16}$/.test(id) ? id : '';
  }

  function flipkartUa() {
    try {
      var ua = String(navigator.userAgent || '');
      if (ua && /FKUA\//i.test(ua)) return ua;
      if (ua) return ua + ' FKUA/msite/0.0.3/msite/Mobile';
    } catch (_e) {}
    return (
      'Mozilla/5.0 (Linux; Android 13) AppleWebKit/537.36 (KHTML, like Gecko) ' +
      'Chrome/120.0.0.0 Mobile Safari/537.36 FKUA/msite/0.0.3/msite/Mobile'
    );
  }

  function dcFromPage() {
    try {
      var env = window.appEnvironment || {};
      var fromEnv = validDc(env.dcId || env.dc || env.dataCenterId);
      if (fromEnv) return fromEnv;
      var html = document.documentElement && document.documentElement.innerHTML;
      var dm = html && html.match(/"dc(?:Id)?"\s*:\s*"(\d+)"/);
      if (dm) return validDc(dm[1]);
    } catch (_e) {}
    return '';
  }

  /** Flipkart cart/checkout 406 = DC Change — hop to RESPONSE.id (same as extension). */
  function parseDcChange(status, text) {
    if (status !== 406 || !text) return '';
    var payload = null;
    try {
      payload = JSON.parse(text);
    } catch (_e) {
      return '';
    }
    if (!payload || typeof payload !== 'object') return '';
    var code = payload.ERROR_CODE;
    var message = String(payload.ERROR_MESSAGE || '');
    if (code !== 2000 && String(code) !== '2000' && !/DC Change/i.test(message)) return '';
    var response = payload.RESPONSE;
    var id = response && typeof response === 'object' ? response.id : '';
    if (id == null || id === '') {
      var meta = payload.META_INFO;
      var info = meta && typeof meta === 'object' ? meta.dcInfo : null;
      id = info && typeof info === 'object' ? info.id : '';
    }
    return validDc(id);
  }

  async function romeFetch(method, path, body) {
    var fromPage = dcFromPage();
    if (fromPage) romeDc = fromPage;
    var lastStatus = 0;
    var lastText = '';
    for (var hop = 0; hop < 3; hop += 1) {
      var opts = {
        method: method,
        credentials: 'include',
        headers: {
          Accept: '*/*',
          'Content-Type': 'application/json',
          'X-User-Agent': flipkartUa(),
          Origin: 'https://www.flipkart.com',
          Referer: location.href,
        },
        cache: 'no-store',
      };
      if (body != null) opts.body = JSON.stringify(body);
      var response = await fetch('https://' + romeDc + '.rome.api.flipkart.com' + path, opts);
      var text = await response.text();
      lastStatus = response.status;
      lastText = text;
      if (response.ok) return { ok: true, status: response.status, text: text };
      var next = parseDcChange(response.status, text);
      if (!next || next === romeDc) {
        return { ok: false, status: response.status, text: text };
      }
      romeDc = next;
      post('status', { message: 'Flipkart DC → ' + romeDc + ' (retry)…' });
    }
    return { ok: false, status: lastStatus, text: lastText };
  }

  function romeGet(path) {
    return romeFetch('GET', path, null);
  }

  function romePost(path, body) {
    return romeFetch('POST', path, body);
  }

  function cardExpiryParts(expiry) {
    var raw = String(expiry || '').trim();
    var digits = raw.replace(/\D/g, '');
    if (digits.length >= 4) {
      return { month: digits.slice(0, 2), year: digits.slice(2, 4) };
    }
    var parts = raw.split(/[/\-\s]+/).filter(Boolean);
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
      screenHeight: Number(window.screen && window.screen.height) || 800,
      screenWidth: Number(window.screen && window.screen.width) || 360,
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
    var target = String(action.target || '').trim();
    if (!target) return false;
    var method = String(action.http_method || action.httpMethod || 'POST').toUpperCase();
    var params = action.parameters && typeof action.parameters === 'object' ? action.parameters : {};
    var form = document.createElement('form');
    form.method = method === 'GET' ? 'GET' : 'POST';
    form.action = target;
    form.style.display = 'none';
    Object.keys(params).forEach(function (key) {
      var input = document.createElement('input');
      input.type = 'hidden';
      input.name = String(key);
      input.value = String(params[key] == null ? '' : params[key]);
      form.appendChild(input);
    });
    document.body.appendChild(form);
    form.submit();
    return true;
  }

  function readNativeCard() {
    try {
      if (!window.TapworthyNative || !window.TapworthyNative.getSavedCardJson) return null;
      var raw = window.TapworthyNative.getSavedCardJson();
      if (!raw) return null;
      var card = JSON.parse(raw);
      if (!card || !card.number || !card.expiry || !card.cvv) return null;
      return card;
    } catch (_e) {
      return null;
    }
  }

  async function fetchFlipkartPaymentToken() {
    var result = await romeGet('/api/3/checkout/paymentToken');
    if (!result.ok) return { ok: false, error: 'paymentToken HTTP ' + (result.status || '?') };
    var data = null;
    try {
      data = JSON.parse(result.text || '');
    } catch (_e) {
      return { ok: false, error: 'paymentToken bad JSON' };
    }
    var token =
      data &&
      data.RESPONSE &&
      data.RESPONSE.getPaymentToken &&
      data.RESPONSE.getPaymentToken.token;
    if (token) return { ok: true, token: String(token) };
    return { ok: false, error: 'paymentToken missing' };
  }

  async function fkpayCreditCardPayout(paymentToken, card) {
    var parts = cardExpiryParts(card && card.expiry);
    if (!parts) return { ok: false, error: 'Bad card expiry (use MM/YY)' };
    var fromPage = dcFromPage();
    if (fromPage) romeDc = fromPage;
    var url =
      'https://' +
      romeDc +
      '.payments.flipkart.com/fkpay/api/v3/payments/paywithdetails?instrument=CREDIT';
    var body = {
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
    var response;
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
      return { ok: false, error: (error && error.message) || 'fkpay network error' };
    }
    var text = await response.text();
    var data = null;
    try {
      data = JSON.parse(text || '');
    } catch (_e) {}
    var action = data && data.primary_action;
    if (
      data &&
      (data.response_status === 'SUCCESS' || data.response_type === 'PAYMENT_SUCCESS') &&
      action &&
      action.target
    ) {
      return { ok: true, action: action, data: data };
    }
    if (action && action.target && Array.isArray(data.messages) && data.messages.length) {
      return { ok: true, action: action, data: data, soft: true };
    }
    var msg =
      (data &&
        Array.isArray(data.messages) &&
        data.messages[0] &&
        (data.messages[0].message || data.messages[0].status_code)) ||
      (data && (data.errorMessage || data.message)) ||
      text.slice(0, 180) ||
      'HTTP ' + response.status;
    return { ok: false, error: String(msg).slice(0, 240) };
  }

  async function tryFkPay() {
    var card = readNativeCard();
    if (!card) return { ok: false, noCard: true };
    var fetched = await fetchFlipkartPaymentToken();
    if (!fetched.ok) return { ok: false, error: fetched.error || 'no token' };
    var last = null;
    for (var attempt = 0; attempt < 3; attempt += 1) {
      last = await fkpayCreditCardPayout(fetched.token, card);
      if (last.ok && last.action) {
        post('status', { message: 'Card Pay OK — opening bank OTP…' });
        submitFkPayPrimaryAction(last.action);
        return { ok: true };
      }
      await new Promise(function (r) {
        setTimeout(r, 220 * (attempt + 1));
      });
    }
    return { ok: false, error: (last && last.error) || 'fkpay failed' };
  }

  function paymentNavigationUrl(payload) {
    var next = '';
    function walk(node, depth) {
      if (!node || typeof node !== 'object' || depth > 10 || next) return;
      if (Array.isArray(node)) {
        for (var i = 0; i < node.length; i += 1) walk(node[i], depth + 1);
        return;
      }
      if (
        node.type === 'NAVIGATION' &&
        typeof node.url === 'string' &&
        /\/payments(?:\?|$)/i.test(node.url)
      ) {
        next = node.url;
        return;
      }
      var keys = Object.keys(node);
      for (var k = 0; k < keys.length; k += 1) walk(node[keys[k]], depth + 1);
    }
    walk(payload, 0);
    return next;
  }

  function absFlipkartUrl(url) {
    var abs = String(url || '').replace(/^http:\/\//i, 'https://');
    if (/^https?:\/\//i.test(abs)) return abs;
    return 'https://www.flipkart.com' + (abs.charAt(0) === '/' ? '' : '/') + abs;
  }

  /** Order-summary → Flipkart /payments (no saved card required). */
  async function openFlipkartPaymentsUrl() {
    var pageUri = (location.pathname || '') + (location.search || '');
    if (!/viewcheckout/i.test(pageUri)) {
      pageUri = '/viewcheckout?loginFlow=false&checkoutInitiated=true';
    }
    var result = await romePost('/api/1/action/view', {
      actionRequestContext: {
        actionContext: {},
        isPartialPageLoadEnabled: false,
        pageNumber: 1,
        pageUri: pageUri,
        preferredPayOptions: [],
        type: 'CHECKOUT_PAYMENT_TOKEN_GENERATE',
      },
    });
    if (!result.ok) return { ok: false, error: 'Could not open payment page' };
    var payload = null;
    try {
      payload = JSON.parse(result.text || '');
    } catch (_e) {}
    var next = paymentNavigationUrl(payload);
    if (!next) return { ok: false, error: 'Payment link missing' };
    location.href = absFlipkartUrl(next);
    return { ok: true, paymentPage: true };
  }

  function clickContinueToPayment() {
    try {
      var nodes = document.querySelectorAll('button, a, div[role="button"], span');
      for (var i = 0; i < nodes.length; i += 1) {
        var el = nodes[i];
        var text = String((el.innerText || el.textContent || '')).trim();
        if (!/^continue$/i.test(text)) continue;
        el.click();
        return true;
      }
    } catch (_e) {}
    return false;
  }

  /**
   * No-card (or fkpay miss): land on Flipkart payment page and stop for the user.
   * Uses sessionStorage so we can continue after the viewcheckout navigation.
   */
  async function advanceToPaymentPage() {
    post('status', { message: 'Opening Flipkart payment…' });
    if (/\/payments(?:\/|\?|$)/i.test(location.pathname + location.search)) {
      return { ok: true, paymentPage: true };
    }
    if (/\/viewcheckout/i.test(location.pathname + location.search)) {
      var opened = await openFlipkartPaymentsUrl();
      if (opened.ok) return opened;
      clickContinueToPayment();
      return { ok: true, paymentPage: true };
    }
    try {
      sessionStorage.setItem(
        'tapworthyAdvanceToPayment',
        JSON.stringify({ t: Date.now() }),
      );
    } catch (_e) {}
    location.href =
      'https://www.flipkart.com/viewcheckout?loginFlow=false&checkoutInitiated=true';
    return { ok: true, paymentPage: true, pendingAdvance: true };
  }

  function lidFromUrl(url) {
    try {
      var u = new URL(String(url || ''), location.href);
      var lid = u.searchParams.get('lid');
      if (lid) return String(lid).toUpperCase();
      var m = String(url || '').match(/LST[A-Z0-9]{10,}/i);
      if (m) return m[0].toUpperCase();
    } catch (_e) {}
    return '';
  }

  function lidFromPage(productId) {
    try {
      var fromLoc = lidFromUrl(location.href);
      if (fromLoc) return fromLoc;
      var pid = String(productId || '').toUpperCase();
      var html = document.documentElement.innerHTML;
      var re = new RegExp('LST' + pid + '[A-Z0-9]+', 'i');
      var m = html.match(re);
      if (m) return m[0].toUpperCase();
    } catch (_e) {}
    return '';
  }

  /**
   * FlashCart-style path (same idea as extension / flashkart.in Pay arch):
   * affiliate already landed → live >50% SC banner on THIS login → saved address
   * → cart → checkout → paymentToken → fkpay CREDIT → bank OTP form.
   * Skips Flipkart Continue / yellow Pay UI. Affiliate stays ours (never FlashCart affid).
   */
  var LIVE_BANNER_MIN_PERCENT = 50;
  var LIVE_LOOT_BANNER_RE = /(\d[\d,]*)\s*SuperCoins?\s+cashback\s+on\s+this\s+product/i;
  var LIVE_PLUS_CASHBACK_RE = /(\d[\d,]*)\s*SuperCoins?\s+cashback\s+with(?:\s+Plus)?/i;
  var LIVE_PRODUCT_PRICE_RE =
    /"@type"\s*:\s*"Product"[\s\S]{0,8000}?"price"\s*:\s*"?(\d+(?:\.\d+)?)"?/i;
  var LIVE_SELLING_PRICE_RE = /"ppd"\s*:\s*\{[^}]{0,240}?"finalPrice"\s*:\s*(\d+)/;
  var LIVE_ACTION_TYPE_RE = /"productActionButtonType"\s*:\s*"([^"]+)"/g;
  var CONTACTS_URL = 'https://www.flipkart.com/api/1/contacts';

  function matchLiveSuperCoinBanner(html) {
    var text = String(html || '');
    return text.match(LIVE_LOOT_BANNER_RE) || text.match(LIVE_PLUS_CASHBACK_RE);
  }

  function htmlHasLiveHighScBanner(html) {
    var banner = matchLiveSuperCoinBanner(html);
    if (!banner) return false;
    var coinAmount = Number(String(banner[1] || '').replace(/,/g, ''));
    var priceMatch =
      String(html || '').match(LIVE_PRODUCT_PRICE_RE) ||
      String(html || '').match(LIVE_SELLING_PRICE_RE);
    var price = priceMatch ? Number(priceMatch[1]) : null;
    if (!coinAmount || !price || price <= 0) return false;
    var percent = Math.round((coinAmount / price) * 10000) / 100;
    return percent > LIVE_BANNER_MIN_PERCENT;
  }

  function htmlHasLiveNotifyMe(html) {
    var text = String(html || '');
    var re = new RegExp(LIVE_ACTION_TYPE_RE.source, 'g');
    var m;
    while ((m = re.exec(text))) {
      if (String(m[1] || '').indexOf('NOTIFY_ME') === 0) return true;
    }
    return /Notify\s*Me/i.test(text) && !/Buy\s*Now/i.test(text);
  }

  async function confirmLiveHighScBanner(productId, listingId) {
    post('status', { message: 'Checking SuperCoin deal on this account…' });
    var html = '';
    try {
      html = (document.documentElement && document.documentElement.innerHTML) || '';
    } catch (_e) {}
    if (htmlHasLiveHighScBanner(html) && !htmlHasLiveNotifyMe(html)) {
      return { ok: true, reason: 'page' };
    }
    var pid = String(productId || '').trim().toUpperCase();
    var lid = String(listingId || '').trim();
    var url = lid
      ? 'https://www.flipkart.com/product/p/itm' +
        pid.toLowerCase() +
        '?pid=' +
        encodeURIComponent(pid) +
        '&lid=' +
        encodeURIComponent(lid)
      : location.href;
    try {
      var response = await fetch(url, {
        method: 'GET',
        credentials: 'include',
        headers: { Accept: 'text/html', 'X-User-Agent': flipkartUa() },
        cache: 'no-store',
      });
      if (!response.ok) return { ok: false, reason: 'fetch_failed' };
      html = await response.text();
      if (htmlHasLiveNotifyMe(html)) return { ok: false, reason: 'notify_me' };
      if (!htmlHasLiveHighScBanner(html)) return { ok: false, reason: 'no_banner' };
      return { ok: true, reason: 'fetch' };
    } catch (_e) {
      return { ok: false, reason: 'fetch_error' };
    }
  }

  function normalizeAddress(raw) {
    if (!raw || typeof raw !== 'object') return null;
    var pincode = String(raw.pincode || raw.pinCode || '').trim();
    if (!/^\d{6}$/.test(pincode)) return null;
    var id = String(raw.id || raw.addressId || pincode + ':' + (raw.name || '')).trim();
    var name = String(raw.name || '').trim();
    var tag = String(
      raw.displayLabel || raw.locationTypeTag || raw.tag || raw.label || '',
    ).trim();
    var city = String(raw.city || '').trim();
    return {
      id: id,
      name: name,
      pincode: pincode,
      label: tag || name || city || 'PIN ' + pincode,
      city: city,
      isDefault: !!raw.isDefault,
    };
  }

  function parseAddressesFromPayload(payload) {
    var list = [];
    var seen = {};
    function push(raw) {
      var addr = normalizeAddress(raw);
      if (!addr || seen[addr.id]) return;
      seen[addr.id] = true;
      list.push(addr);
    }
    function walk(node, depth) {
      if (!node || depth > 6 || list.length > 40) return;
      if (Array.isArray(node)) {
        for (var i = 0; i < node.length; i += 1) {
          var item = node[i];
          if (item && typeof item === 'object' && (item.pincode || item.pinCode)) push(item);
          else walk(item, depth + 1);
        }
        return;
      }
      if (typeof node !== 'object') return;
      if (node.pincode || node.pinCode) push(node);
      var keys = Object.keys(node);
      for (var k = 0; k < keys.length; k += 1) {
        var value = node[keys[k]];
        if (value && typeof value === 'object') walk(value, depth + 1);
      }
    }
    if (payload && Array.isArray(payload.RESPONSE)) {
      for (var r = 0; r < payload.RESPONSE.length; r += 1) push(payload.RESPONSE[r]);
    } else {
      walk(payload, 0);
    }
    list.sort(function (a, b) {
      return Number(b.isDefault) - Number(a.isDefault);
    });
    return list;
  }

  async function resolveDeliveryAddress() {
    post('status', { message: 'Checking delivery address…' });
    try {
      var response = await fetch(CONTACTS_URL, {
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
      if (response.status === 401 || response.status === 403) {
        return { ok: false, error: 'Sign in to Flipkart to use a saved address' };
      }
      var text = await response.text();
      var payload = null;
      try {
        payload = JSON.parse(text || '');
      } catch (_e) {}
      var addresses = parseAddressesFromPayload(payload);
      if (!addresses.length) {
        return { ok: false, error: 'Add a delivery address in Flipkart first' };
      }
      var preferred = addresses.find(function (a) {
        return a.isDefault;
      }) || addresses[0];
      return { ok: true, address: preferred, count: addresses.length };
    } catch (_e) {
      return { ok: false, error: 'Could not load Flipkart addresses' };
    }
  }

  async function runDirectApiCheckoutToOtp(productId, listingId, buyUrl) {
    var pid = String(productId || '').trim();
    var lid =
      String(listingId || '').trim() ||
      lidFromUrl(buyUrl) ||
      lidFromPage(pid);
    if (!pid || !lid) return { ok: false, error: 'Missing pid/lid for checkout' };

    // 1) Live offer on THIS Flipkart login (probe parity).
    var banner = await confirmLiveHighScBanner(pid, lid);
    if (!banner.ok) {
      var bannerMsg =
        banner.reason === 'notify_me'
          ? 'Not buyable on this Flipkart account yet — only Notify Me is showing'
          : banner.reason === 'no_banner'
            ? 'High SuperCoin cashback isn’t on this Flipkart account right now. Switch account or wait for the next alert.'
            : 'Couldn’t confirm the SuperCoin deal on this account. Try again on the next alert.';
      return { ok: false, error: bannerMsg };
    }

    // 2) Need at least one saved address (Flipkart picks default in checkout).
    var addr = await resolveDeliveryAddress();
    if (!addr.ok) return { ok: false, error: addr.error || 'No delivery address' };
    post('status', {
      message: 'Address OK · ' + (addr.address && addr.address.label) + ' — opening payment…',
    });

    // 3) FlashCart Pay arch: cart → checkout API → paymentToken → fkpay → OTP.
    post('status', { message: 'Adding to cart…' });
    var cartContext = {};
    cartContext[lid] = {
      productId: pid,
      quantity: 1,
      cashifyDiscountApplied: false,
      vulcanDiscountApplied: false,
      payWithEMISelected: false,
    };
    var cart = await romePost(BUY_CART_PATH, { cartContext: cartContext, pageType: 'ProductPage' });
    if (!cart.ok) return { ok: false, error: 'Could not add to cart (HTTP ' + cart.status + ')' };

    post('status', { message: 'Opening Flipkart checkout…' });
    var checkoutLid = {};
    checkoutLid[lid] = { quantity: 1, payWithEMISelected: false };
    var checkout = await romePost('/api/5/checkout?loginFlow=false&view=FLIPKART', {
      checkoutType: 'PHYSICAL',
      cartRequest: { cartContext: checkoutLid },
    });
    if (!checkout.ok || /"ERROR_CODE"\s*:\s*(?!null)/.test(checkout.text || '')) {
      checkout = await romePost(BUY_CHECKOUT_PATH, {
        checkoutType: 'PHYSICAL',
        cartRequest: { pageType: 'ProductPage', cartContext: cartContext },
      });
    }
    if (!checkout.ok || /"ERROR_CODE"\s*:\s*(?!null)/.test(checkout.text || '')) {
      return { ok: false, error: 'Checkout failed (HTTP ' + checkout.status + ')' };
    }

    // With a saved card → API Pay → OTP. Without card → Flipkart payment page (user finishes).
    var card = readNativeCard();
    if (card) {
      post('status', { message: 'Opening payment…' });
      var paid = await tryFkPay();
      if (paid.ok) return paid;
      post('status', {
        message: 'Card pay didn’t go through — opening Flipkart payment…',
      });
    } else {
      post('status', { message: 'No saved card — opening Flipkart payment…' });
    }
    return await advanceToPaymentPage();
  }

  function pageHasProduct(pid) {
    var id = String(pid || '').toUpperCase();
    if (!id) return false;
    var href = String(location.href || '').toUpperCase();
    return href.indexOf(id) !== -1 || href.indexOf('PID=' + id) !== -1;
  }

  window.TapworthyCheckout = {
    ping: function () {
      post('ready', { href: location.href });
    },
    startBuy: async function (watch) {
      if (busy) {
        post('status', { message: 'Checkout already running…' });
        return;
      }
      busy = true;
      try {
        post('start_buy_ack', {
          productId: watch && watch.productId,
          href: location.href,
        });
        var buyUrl = watch && watch.buyUrl;
        var pid = watch && watch.productId;
        var lid = watch && watch.listingId;
        var alreadyOnPage = !!(watch && watch.alreadyOnPage) || pageHasProduct(pid);

        // Deal-link hop must complete first (attribution). Native layer usually does this;
        // if we're still not on Flipkart PDP, open the buy URL once.
        if (!alreadyOnPage && buyUrl) {
          post('status', { message: 'Opening deal…' });
          try {
            sessionStorage.setItem(
              'tapworthyPendingBuy',
              JSON.stringify({
                productId: pid,
                listingId: lid,
                buyUrl: buyUrl,
                t: Date.now(),
              }),
            );
          } catch (_e) {}
          location.href = buyUrl;
          return;
        }

        post('status', { message: 'Starting checkout…' });
        var result = await runDirectApiCheckoutToOtp(pid, lid, buyUrl);
        post('checkout_result', {
          ok: !!result.ok,
          error: result.error || null,
          fallback: !!result.fallback,
          paymentPage: !!result.paymentPage,
        });
      } catch (e) {
        post('checkout_result', { ok: false, error: (e && e.message) || 'checkout error' });
      } finally {
        busy = false;
      }
    },
  };

  try {
    var pending = sessionStorage.getItem('tapworthyPendingBuy');
    if (pending) {
      var w = JSON.parse(pending);
      if (w && w.t && Date.now() - w.t < 120000 && pageHasProduct(w.productId)) {
        sessionStorage.removeItem('tapworthyPendingBuy');
        w.alreadyOnPage = true;
        setTimeout(function () {
          window.TapworthyCheckout.startBuy(w);
        }, 250);
      } else if (w && w.t && Date.now() - w.t >= 120000) {
        sessionStorage.removeItem('tapworthyPendingBuy');
      }
    }
  } catch (_e) {}

  // No-card path: after viewcheckout loads, jump to /payments and stop for the user.
  try {
    var advRaw = sessionStorage.getItem('tapworthyAdvanceToPayment');
    if (advRaw) {
      var adv = JSON.parse(advRaw);
      if (adv && adv.t && Date.now() - adv.t < 120000) {
        var pathNow = location.pathname + location.search;
        if (/\/payments(?:\/|\?|$)/i.test(pathNow)) {
          sessionStorage.removeItem('tapworthyAdvanceToPayment');
          post('status', { message: 'On Flipkart payment — enter card / OTP' });
          post('checkout_result', { ok: true, paymentPage: true });
        } else if (/\/viewcheckout/i.test(pathNow)) {
          sessionStorage.removeItem('tapworthyAdvanceToPayment');
          setTimeout(function () {
            openFlipkartPaymentsUrl().then(function (opened) {
              if (opened && opened.ok) {
                post('checkout_result', { ok: true, paymentPage: true });
                return;
              }
              clickContinueToPayment();
              post('status', {
                message: 'On checkout — opening payment (tap Continue if needed)…',
              });
              post('checkout_result', { ok: true, paymentPage: true });
            });
          }, 450);
        }
      } else {
        sessionStorage.removeItem('tapworthyAdvanceToPayment');
      }
    }
  } catch (_e) {}

  post('bridge_ready', { href: location.href, path: location.pathname });
})();
