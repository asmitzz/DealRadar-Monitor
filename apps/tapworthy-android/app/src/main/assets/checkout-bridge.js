/**
 * Hop ack (native LoadUrl) + page/fetch → Rome NEP_OFFER Apply.
 */
(function () {
  if (window.__tapworthyBridgeInstalled) return;
  window.__tapworthyBridgeInstalled = true;

  var busy = false;
  var dc = '2';

  function post(type, payload) {
    try {
      if (!window.TapworthyNative || !window.TapworthyNative.postMessage) return false;
      window.TapworthyNative.postMessage(
        JSON.stringify(Object.assign({ type: type }, payload || {})),
      );
      return true;
    } catch (_e) {
      return false;
    }
  }

  function ua() {
    var u = String(navigator.userAgent || '');
    return /FKUA\//i.test(u) ? u : u + ' FKUA/msite/0.0.3/msite/Mobile';
  }

  function headers() {
    return {
      Accept: '*/*',
      'Content-Type': 'application/json',
      'X-User-Agent': ua(),
      Origin: 'https://www.flipkart.com',
      Referer: location.href,
    };
  }

  function romeDcFrom(text) {
    try {
      var j = JSON.parse(text);
      return (
        (j.RESPONSE && j.RESPONSE.id) ||
        (j.META_INFO && j.META_INFO.dcInfo && j.META_INFO.dcInfo.id) ||
        ''
      );
    } catch (_e) {
      return '';
    }
  }

  async function rome(path, body) {
    for (var i = 0; i < 3; i += 1) {
      var res = await fetch('https://' + dc + '.rome.api.flipkart.com' + path, {
        method: 'POST',
        credentials: 'include',
        headers: headers(),
        body: JSON.stringify(body),
        cache: 'no-store',
      });
      var text = await res.text();
      if (res.ok) return { ok: true, text: text };
      var next = romeDcFrom(text);
      if (res.status === 406 && next && String(next) !== dc) {
        dc = String(next);
        continue;
      }
      return { ok: false, text: text };
    }
    return { ok: false, text: '' };
  }

  async function romeGet(path) {
    for (var i = 0; i < 3; i += 1) {
      var res = await fetch('https://' + dc + '.rome.api.flipkart.com' + path, {
        method: 'GET',
        credentials: 'include',
        headers: {
          Accept: '*/*',
          // Extension includes Content-Type on GET — Flipkart 500s without it sometimes.
          'Content-Type': 'application/json',
          'X-User-Agent': ua(),
          Origin: 'https://www.flipkart.com',
          Referer: location.href,
        },
        cache: 'no-store',
      });
      var text = await res.text();
      if (res.ok) return { ok: true, text: text };
      var next = romeDcFrom(text);
      if (res.status === 406 && next && String(next) !== dc) {
        dc = String(next);
        continue;
      }
      return { ok: false, text: text, status: res.status };
    }
    return { ok: false, text: '', status: 0 };
  }

  function paymentUrlFromToken(token) {
    return (
      'https://pay.flipkart.com/payments?token=' + encodeURIComponent(String(token || ''))
    );
  }

  /** Absolute payments URL — handles https, //host, /payments, /viewcheckout paths. */
  function normalizePaymentsUrl(nav) {
    var s = String(nav || '').trim();
    if (!s) return '';
    if (/^https?:\/\//i.test(s)) return s.replace(/^http:\/\//i, 'https://');
    if (s.indexOf('//') === 0) return 'https:' + s;
    if (s.charAt(0) === '/') {
      if (/^\/payments(?:\?|$)/i.test(s)) return 'https://pay.flipkart.com' + s;
      return 'https://www.flipkart.com' + s;
    }
    return 'https://www.flipkart.com/' + s;
  }

  function isPaymentsUrl(url) {
    var u = String(url || '').toLowerCase();
    return u.indexOf('/payments') !== -1 && (u.indexOf('token=') !== -1 || u.indexOf('pay.flipkart.com') !== -1);
  }

  function isPayPath(s) {
    return /\/payments(?:\?|$)/i.test(String(s || '')) && /token=/i.test(String(s || ''));
  }

  /**
   * GENERATE returns landingPageAction.originalUrl="/payments?token=PN…"
   * (not always type:NAVIGATION). Also accept NAVIGATION.url.
   */
  function paymentNavigationUrl(payload) {
    var next = '';
    (function walk(n, d) {
      if (!n || typeof n !== 'object' || d > 12 || next) return;
      if (Array.isArray(n)) return n.forEach(function (x) { walk(x, d + 1); });
      if (n.type === 'NAVIGATION' && typeof n.url === 'string' && isPayPath(n.url)) {
        next = n.url;
        return;
      }
      if (typeof n.originalUrl === 'string' && isPayPath(n.originalUrl)) {
        next = n.originalUrl;
        return;
      }
      if (typeof n.url === 'string' && isPayPath(n.url)) {
        next = n.url;
        return;
      }
      Object.keys(n).forEach(function (k) {
        if (n[k] && typeof n[k] === 'object') walk(n[k], d + 1);
      });
    })(payload, 0);
    return next;
  }

  /** Pull PN… token or pay URL buried in generate / checkout JSON. */
  function tokenOrPayUrlFromPayload(payload) {
    var found = '';
    (function walk(n, d) {
      if (found || n == null || d > 14) return;
      if (typeof n === 'string') {
        if (/pay\.flipkart\.com\/payments\?[^"'\s]*token=/i.test(n)) found = n;
        else if (/^\/payments\?[^"'\s]*token=/i.test(n)) found = n;
        else if (/^PN[a-z0-9_]{40,}$/i.test(n)) found = n;
        return;
      }
      if (Array.isArray(n)) return n.forEach(function (x) { walk(x, d + 1); });
      if (typeof n === 'object') {
        if (typeof n.token === 'string' && /^PN/i.test(n.token)) {
          found = n.token;
          return;
        }
        if (typeof n.originalUrl === 'string' && isPayPath(n.originalUrl)) {
          found = n.originalUrl;
          return;
        }
        if (typeof n.url === 'string' && isPayPath(n.url)) {
          found = n.url;
          return;
        }
        Object.keys(n).forEach(function (k) {
          walk(n[k], d + 1);
        });
      }
    })(payload, 0);
    return found;
  }

  function actionOk(text) {
    return (
      /"actionSuccess"\s*:\s*true/.test(text || '') &&
      !/"ERROR_CODE"\s*:\s*(?!null)/.test(text || '')
    );
  }

  async function fetchPaymentToken() {
    var last = { ok: false, error: 'paymentToken failed' };
    // Checkout session sometimes needs a beat; 500 is often transient.
    for (var attempt = 0; attempt < 4; attempt += 1) {
      if (attempt > 0) await sleep(280 * attempt);
      var r = await romeGet('/api/3/checkout/paymentToken');
      if (!r.ok) {
        last = {
          ok: false,
          error: 'paymentToken HTTP ' + (r.status || '?'),
          status: r.status,
          text: (r.text || '').slice(0, 160),
        };
        console.log('[tapworthy] paymentToken try', attempt, last.error, last.text);
        if (r.status && r.status !== 500 && r.status !== 502 && r.status !== 503) break;
        continue;
      }
      try {
        var data = JSON.parse(r.text || '');
        var gpt =
          data && data.RESPONSE && data.RESPONSE.getPaymentToken
            ? data.RESPONSE.getPaymentToken
            : null;
        var token = gpt && gpt.token;
        if (token) return { ok: true, token: String(token) };
        if (gpt && gpt.url && isPayPath(gpt.url)) {
          return { ok: true, payUrl: String(gpt.url) };
        }
        var dug = tokenOrPayUrlFromPayload(data);
        if (dug && /^PN/i.test(dug)) return { ok: true, token: dug };
        if (dug && /token=/i.test(dug)) return { ok: true, payUrl: dug };
        var alert =
          data &&
          data.RESPONSE &&
          data.RESPONSE.getPaymentToken &&
          data.RESPONSE.getPaymentToken.alertMessage;
        var msg = alert && alert.message ? String(alert.message) : 'paymentToken missing';
        last = { ok: false, error: msg };
        break;
      } catch (_e) {
        last = { ok: false, error: 'paymentToken bad JSON' };
        break;
      }
    }
    return last;
  }

  async function generatePaymentsUrl(payMethod) {
    var prefer =
      String(payMethod || '').toLowerCase() === 'cod' ? ['COD'] : [];
    var gen = await rome('/api/1/action/view', {
      actionRequestContext: {
        actionContext: {},
        isPartialPageLoadEnabled: false,
        pageNumber: 1,
        pageUri: '/viewcheckout?loginFlow=false&checkoutInitiated=true',
        preferredPayOptions: prefer,
        type: 'CHECKOUT_PAYMENT_TOKEN_GENERATE',
      },
    });
    if (!gen.ok) {
      console.log('[tapworthy] generate HTTP fail', (gen.text || '').slice(0, 120));
      return { ok: false, error: 'generate HTTP fail' };
    }
    var data = null;
    try {
      data = JSON.parse(gen.text || '');
    } catch (_e) {
      return { ok: false, error: 'generate bad JSON' };
    }
    var nav = paymentNavigationUrl(data);
    var url = normalizePaymentsUrl(nav);
    if (url && isPaymentsUrl(url)) return { ok: true, url: url };
    var dug = tokenOrPayUrlFromPayload(data);
    if (dug && /token=/i.test(dug)) {
      url = normalizePaymentsUrl(dug);
      if (url && isPaymentsUrl(url)) return { ok: true, url: url };
    }
    if (dug && /^PN/i.test(dug)) {
      return { ok: true, url: paymentUrlFromToken(dug) };
    }
    console.log(
      '[tapworthy] generate no pay url',
      actionOk(gen.text || ''),
      (gen.text || '').slice(0, 160),
    );
    return {
      ok: false,
      error: actionOk(gen.text || '') || /originalUrl|\/payments\?token=/i.test(gen.text || '')
        ? 'no payments URL'
        : 'generate failed',
    };
  }

  /** Step 6–7: paymentToken → native LoadUrl(pay.flipkart.com). */
  async function openPayments(payMethod) {
    // Session needs a short beat after /api/5/checkout or GET paymentToken 500s.
    await sleep(450);
    post('status', { message: 'Almost there!' });
    var url = '';
    var lastErr = 'paymentToken failed';
    var fetched = await fetchPaymentToken();
    if (fetched.ok && fetched.token) {
      url = paymentUrlFromToken(fetched.token);
    } else if (fetched.ok && fetched.payUrl) {
      url = normalizePaymentsUrl(fetched.payUrl);
    } else {
      lastErr = fetched.error || lastErr;
      console.log('[tapworthy] paymentToken GET fail', lastErr);
      post('status', { message: 'Almost there…' });
      var gen = await generatePaymentsUrl(payMethod);
      if (gen.ok && gen.url) url = gen.url;
      else lastErr = lastErr + ' · ' + (gen.error || 'generate failed');
    }
    if (!url || !isPaymentsUrl(url)) {
      return { ok: false, error: lastErr };
    }
    var method = String(payMethod || 'card').toLowerCase();
    if (method === 'cod' || method === 'card') {
      url = url.split('#')[0] + '#tw_pay=' + encodeURIComponent(method);
    }
    console.log('[tapworthy] payments', url.slice(0, 96));
    post('status', { message: 'Almost there!' });
    if (!post('navigate', { url: url })) {
      return { ok: false, error: 'navigate to payments failed' };
    }
    return { ok: true, paymentsUrl: url };
  }

  /** Saved card from Home prefs via native bridge. */
  function readNativeCard() {
    try {
      if (!window.TapworthyNative || !window.TapworthyNative.getSavedCardJson) return null;
      var raw = String(window.TapworthyNative.getSavedCardJson() || '').trim();
      if (!raw) return null;
      var j = JSON.parse(raw);
      var number = String(j.number || '').replace(/\D/g, '');
      var expiry = String(j.expiry || '').trim();
      var cvv = String(j.cvv || '').replace(/\D/g, '');
      if (!number || !expiry || !cvv) return null;
      return { number: number, expiry: expiry, cvv: cvv };
    } catch (_e) {
      return null;
    }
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

  function dcFromPaymentToken(token) {
    var m = /_v3_(\d+)\s*$/i.exec(String(token || ''));
    return m ? String(m[1]) : '';
  }

  function tokenFromPayUrl(url) {
    try {
      var u = String(url || '');
      var m = /[?&]token=([^&]+)/i.exec(u);
      return m ? decodeURIComponent(m[1]) : '';
    } catch (_e) {
      return '';
    }
  }

  /**
   * FlashCart-style: POST card to fkpay paywithdetails → primary_action → bank OTP.
   * Does not open pay.flipkart.com payments UI.
   */
  async function fkpayCreditCardPayout(paymentToken, card) {
    var parts = cardExpiryParts(card && card.expiry);
    if (!parts) return { ok: false, error: 'Bad card expiry (use MM/YY)' };
    var hostDc = dcFromPaymentToken(paymentToken) || dc || '2';
    var url =
      'https://' +
      hostDc +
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
      data && Array.isArray(data.messages) && data.messages[0]
        ? data.messages[0].message || data.messages[0].status_code || data.messages[0].code
        : '';
    var errText =
      msg ||
      (data && (data.errorMessage || data.message)) ||
      text.slice(0, 180) ||
      'HTTP ' + response.status;
    console.log('[tapworthy] fkpay CREDIT fail', response.status, String(errText).slice(0, 120));
    return { ok: false, error: String(errText).slice(0, 240), status: response.status };
  }

  function submitFkPayPrimaryAction(action) {
    if (!action || typeof action !== 'object') return false;
    var target = String(action.target || '').trim();
    if (!target) return false;
    var method = String(action.http_method || action.httpMethod || 'POST').toUpperCase();
    var params =
      action.parameters && typeof action.parameters === 'object' ? action.parameters : {};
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

  /**
   * Card path: paymentToken → fkpay CREDIT → return primary_action for OTP form.
   * Never LoadUrl(pay.flipkart.com). Caller posts results then submits form.
   */
  async function payCardToOtp() {
    var card = readNativeCard();
    if (!card) return { ok: false, error: 'Save a card on Home' };
    await sleep(450);
    post('status', { message: 'Almost there!' });
    var token = '';
    var fetched = await fetchPaymentToken();
    if (fetched.ok && fetched.token) token = String(fetched.token);
    else if (fetched.ok && fetched.payUrl) token = tokenFromPayUrl(fetched.payUrl);
    if (!token) {
      post('status', { message: 'Almost there…' });
      var gen = await generatePaymentsUrl('card');
      if (gen.ok && gen.url) token = tokenFromPayUrl(gen.url);
    }
    if (!token) {
      return { ok: false, error: (fetched && fetched.error) || 'paymentToken failed' };
    }
    post('status', { message: 'Almost there!' });
    var last = null;
    for (var attempt = 0; attempt < 3; attempt += 1) {
      if (attempt > 0) await sleep(220 * (attempt + 1));
      last = await fkpayCreditCardPayout(token, card);
      if (last.ok && last.action && last.action.target) {
        console.log('[tapworthy] fkpay CREDIT ok attempt', attempt);
        return { ok: true, action: last.action, token: token };
      }
    }
    return { ok: false, error: (last && last.error) || 'fkpay failed' };
  }

  function pageUri(pid, lid) {
    lid = lid || new URL(location.href).searchParams.get('lid') || '';
    return (
      '/product/p/itm' +
      String(pid).toLowerCase() +
      '?pid=' +
      encodeURIComponent(pid) +
      (lid ? '&lid=' + encodeURIComponent(lid) : '')
    );
  }

  async function pageFetch(uri) {
    var res = await fetch('https://www.flipkart.com/api/4/page/fetch', {
      method: 'POST',
      credentials: 'include',
      headers: headers(),
      body: JSON.stringify({
        pageUri: uri,
        pageContext: { trackingContext: { context: {} }, networkSpeed: 10000 },
      }),
      cache: 'no-store',
    });
    return res.ok ? res.json() : null;
  }

  /** SuperCoin NEP = offerContext.type CNC (bank/EMI etc = PBO). */
  function isSuperCoinContext(sel) {
    try {
      var ctx = JSON.parse(sel);
      var t = ctx && ctx.offerContext && ctx.offerContext.type;
      if (t) return String(t).toUpperCase() === 'CNC';
      var arr = ctx && ctx.offerContexts;
      if (Array.isArray(arr)) {
        return arr.some(function (o) {
          return o && String(o.type || '').toUpperCase() === 'CNC';
        });
      }
    } catch (_e) {}
    return false;
  }

  /**
   * Probe/extension parity: live PDP HTML must show high SuperCoin banner (>50%)
   * for THIS Flipkart login. Used when skipBannerCheck is off.
   */
  var LIVE_BANNER_MIN_PERCENT = 50;
  var LIVE_LOOT_BANNER_RE = /(\d[\d,]*)\s*SuperCoins?\s+cashback\s+on\s+this\s+product/i;
  var LIVE_PLUS_CASHBACK_RE = /(\d[\d,]*)\s*SuperCoins?\s+cashback\s+with(?:\s+Plus)?/i;
  var LIVE_BUYBOX_ACTION_RE =
    /"productActionButtonData_\d+"\s*:\s*\{[\s\S]{0,500}?"productActionButtonType"\s*:\s*"([^"]+)"/g;
  var LIVE_ACTION_TYPE_RE = /"productActionButtonType"\s*:\s*"([^"]+)"/g;
  var LIVE_PRODUCT_PRICE_RE =
    /"@type"\s*:\s*"Product"[\s\S]{0,8000}?"price"\s*:\s*"?(\d+(?:\.\d+)?)"?/i;
  var LIVE_SELLING_PRICE_RE = /"ppd"\s*:\s*\{[^}]{0,240}?"finalPrice"\s*:\s*(\d+)/;

  function matchLiveSuperCoinBanner(html) {
    var text = String(html || '');
    return text.match(LIVE_LOOT_BANNER_RE) || text.match(LIVE_PLUS_CASHBACK_RE);
  }

  function deriveLiveScPercent(coinAmount, price) {
    if (!coinAmount || !price || price <= 0) return null;
    return Math.round((coinAmount / price) * 10000) / 100;
  }

  function htmlHasLiveHighScBanner(html) {
    var banner = matchLiveSuperCoinBanner(html);
    if (!banner) return false;
    var coinAmount = Number(String(banner[1] || '').replace(/,/g, ''));
    var priceMatch =
      String(html || '').match(LIVE_PRODUCT_PRICE_RE) ||
      String(html || '').match(LIVE_SELLING_PRICE_RE);
    var price = priceMatch ? Number(priceMatch[1]) : null;
    var percent = deriveLiveScPercent(
      Number.isFinite(coinAmount) ? coinAmount : null,
      Number.isFinite(price) ? price : null,
    );
    return percent != null && percent > LIVE_BANNER_MIN_PERCENT;
  }

  function htmlHasLiveNotifyMe(html) {
    var text = String(html || '');
    var types = [];
    var re = new RegExp(LIVE_BUYBOX_ACTION_RE.source, 'g');
    var m;
    while ((m = re.exec(text))) {
      if (m[1]) types.push(m[1]);
    }
    if (!types.length) {
      re = new RegExp(LIVE_ACTION_TYPE_RE.source, 'g');
      while ((m = re.exec(text))) {
        if (m[1]) types.push(m[1]);
      }
    }
    return types.some(function (a) {
      return String(a).indexOf('NOTIFY_ME') === 0;
    });
  }

  async function confirmLiveHighScBanner(pid, lid) {
    var uri = pageUri(pid, lid);
    var url = 'https://www.flipkart.com' + uri;
    try {
      var res = await fetch(url, {
        method: 'GET',
        credentials: 'include',
        headers: {
          Accept: 'text/html',
          'X-User-Agent': ua(),
        },
        cache: 'no-store',
      });
      if (!res.ok) {
        console.log('[tapworthy] banner fetch HTTP', res.status);
        return { ok: false, error: 'no_banner', reason: 'fetch_failed' };
      }
      var html = await res.text();
      if (!htmlHasLiveHighScBanner(html)) {
        console.log('[tapworthy] banner missing / low SC');
        return { ok: false, error: 'no_banner', reason: 'no_banner' };
      }
      if (htmlHasLiveNotifyMe(html)) {
        console.log('[tapworthy] banner notify-me');
        return { ok: false, error: 'notify_me', reason: 'notify_me' };
      }
      return { ok: true, reason: 'banner' };
    } catch (e) {
      console.log('[tapworthy] banner fetch error', e && e.message);
      return { ok: false, error: 'no_banner', reason: 'fetch_error' };
    }
  }

  function collectApplies(payload) {
    var nep = '';
    var offers = [];
    var seen = {};
    var ctaSeen = {};
    var ctaDump = [];
    (function walk(n, d) {
      if (!n || d > 18) return;
      if (Array.isArray(n)) return n.forEach(function (x) { walk(x, d + 1); });
      if (typeof n !== 'object') return;
      if (!nep && typeof n.nepContext === 'string' && n.nepContext.indexOf('"l":') !== -1) {
        nep = n.nepContext;
      }
      var cta = n.actionCta;
      var act = cta && cta.action;
      var txt = String((cta && cta.value && cta.value.ctaText) || '');
      if (act && act.type === 'NEP_OFFER') {
        var dumpKey = txt + '|' + (n.applied === true ? '1' : '0');
        if (!ctaSeen[dumpKey]) {
          ctaSeen[dumpKey] = true;
          ctaDump.push(dumpKey);
        }
      }
      if (
        offers.length === 0 &&
        act &&
        act.type === 'NEP_OFFER' &&
        /^apply$/i.test(txt) &&
        n.applied !== true &&
        act.params &&
        typeof act.params.userSelectionContext === 'string' &&
        isSuperCoinContext(act.params.userSelectionContext) &&
        !seen[act.params.userSelectionContext]
      ) {
        seen[act.params.userSelectionContext] = true;
        offers.push(act.params);
      }
      Object.keys(n).forEach(function (k) {
        if (n[k] && typeof n[k] === 'object') walk(n[k], d + 1);
      });
    })(payload, 0);
    return { nep: nep, offers: offers, ctaDump: ctaDump };
  }

  function sleep(ms) {
    return new Promise(function (r) {
      setTimeout(r, ms);
    });
  }

  async function applyAll(pid, lid) {
    var uri = pageUri(pid, lid);
    var seen = {};
    var applied = 0;
    var applyPasses = 0;
    // Widget often empty on first fetch after hop — poll briefly (no banner logic).
    for (var pass = 0; pass < 8 && applied < 12; pass += 1) {
      var payload = await pageFetch(uri);
      if (!payload) {
        console.log('[tapworthy] page/fetch fail', uri);
        if (applied > 0) break;
        await sleep(200);
        continue;
      }
      var found = collectApplies(payload);
      console.log(
        '[tapworthy] pass',
        pass,
        'apply',
        found.offers.length,
        'nep',
        !!found.nep,
        'ctas',
        (found.ctaDump || []).join(','),
        uri,
      );
      if (!found.offers.length || !found.nep) {
        // Already applied → empty means done. Else keep polling (widget lag after hop).
        if (applied > 0) break;
        await sleep(200);
        continue;
      }

      var jobs = [];
      for (var i = 0; i < found.offers.length && applied + jobs.length < 12; i += 1) {
        var p = found.offers[i];
        var key = p.userSelectionContext;
        if (seen[key]) continue;
        seen[key] = true;
        var ctx;
        try {
          ctx = JSON.parse(key);
        } catch (_e) {
          continue;
        }
        if (ctx.offerContext) ctx.offerContext.operation = 'ADD';
        else if (Array.isArray(ctx.offerContexts)) {
          ctx.offerContexts = ctx.offerContexts.map(function (o) {
            return o && typeof o === 'object' ? Object.assign({}, o, { operation: 'ADD' }) : o;
          });
        } else continue;
        jobs.push(
          (function (params, selKey, userCtx, nep) {
            return rome('/api/1/action/view', {
              actionRequestContext: Object.assign({}, params, {
                type: 'NEP_OFFER',
                userSelectionContext: JSON.stringify(userCtx),
                slotId: 13,
                nepContext: nep,
              }),
            }).then(function (r) {
              var ok = r.ok && /"actionSuccess"\s*:\s*true/.test(r.text || '');
              console.log('[tapworthy] rome', ok, r.ok, (r.text || '').slice(0, 80));
              if (!ok) delete seen[selKey];
              return ok;
            });
          })(p, key, ctx, found.nep),
        );
      }
      if (!jobs.length) break;
      post('status', {
        message: 'Applying discounts…',
      });
      var results = await Promise.all(jobs);
      var added = 0;
      for (var j = 0; j < results.length; j += 1) {
        if (results[j]) {
          applied += 1;
          added += 1;
        }
      }
      applyPasses += 1;
      // Extension: stop when a pass adds nothing; also cap apply rounds (empty poll is separate).
      if (!added || applyPasses >= 3) break;
    }
    return applied;
  }

  /** After offers: cart → checkout (then caller opens payments). */
  async function cartThenCheckout(pid, lid) {
    lid = lid || new URL(location.href).searchParams.get('lid') || '';
    if (!pid || !lid) return { ok: false, error: 'Missing pid/lid for cart' };
    var cartContext = {};
    cartContext[lid] = {
      productId: pid,
      quantity: 1,
      cashifyDiscountApplied: false,
      vulcanDiscountApplied: false,
      payWithEMISelected: false,
    };
    post('status', { message: 'Getting your deal ready…' });
    var cart = await rome('/api/5/cart', { cartContext: cartContext, pageType: 'ProductPage' });
    if (!cart.ok) {
      console.log('[tapworthy] cart fail', (cart.text || '').slice(0, 120));
      return { ok: false, error: 'cart failed' };
    }
    post('status', { message: 'Getting your deal ready…' });
    var slim = {};
    slim[lid] = { quantity: 1, payWithEMISelected: false };
    var checkout = await rome('/api/5/checkout?loginFlow=false&view=FLIPKART', {
      checkoutType: 'PHYSICAL',
      cartRequest: { cartContext: slim },
    });
    if (!checkout.ok || /"ERROR_CODE"\s*:\s*(?!null)/.test(checkout.text || '')) {
      console.log('[tapworthy] checkout fail', (checkout.text || '').slice(0, 160));
      return { ok: false, error: 'checkout failed' };
    }
    try {
      var data = JSON.parse(checkout.text || '');
      var item =
        data &&
        data.RESPONSE &&
        data.RESPONSE.orderSummary &&
        data.RESPONSE.orderSummary.requestedStores &&
        data.RESPONSE.orderSummary.requestedStores[0] &&
        data.RESPONSE.orderSummary.requestedStores[0].buyableStateItems &&
        data.RESPONSE.orderSummary.requestedStores[0].buyableStateItems[0];
      var promise = item && item.itemPromiseInfo;
      console.log(
        '[tapworthy] serviceable',
        promise && promise.serviceable,
        promise && promise.serviceabilityText,
      );
      if (promise && promise.serviceable === false) {
        return {
          ok: false,
          error: String(promise.serviceabilityText || 'Not deliverable to default address'),
        };
      }
    } catch (_e) {}
    console.log('[tapworthy] cart+checkout ok');
    // Small settle so paymentToken/GENERATE see the new checkout session.
    await sleep(200);
    return { ok: true };
  }

  window.TapworthyCheckout = {
    ping: function () {
      post('ready', { href: location.href });
    },
    startBuy: function (watch) {
      // WebView drops @JavascriptInterface calls made synchronously inside
      // evaluateJavascript — defer so start_buy_ack / status actually reach native.
      if (busy) {
        setTimeout(function () {
          post('checkout_result', { ok: false, retryable: true, error: 'busy' });
        }, 0);
        return;
      }
      busy = true;
      setTimeout(function () {
        startBuyRun(watch);
      }, 0);
    },
  };

  async function startBuyRun(watch) {
    var pid = watch && watch.productId;
    var lid =
      (watch && watch.listingId) ||
      new URL(location.href).searchParams.get('lid') ||
      '';
    var skipBanner = !!(watch && watch.skipBannerCheck);
    // Banner-skip (COD test) never waits on SuperCoin page/fetch / Apply.
    var wantOffers = !(watch && watch.applyOffers === false) && !skipBanner;
    var payMethod = (watch && watch.paymentMethod) || 'card';
    post('start_buy_ack', { productId: pid, href: location.href });
    var n = 0;

    // Normal mode: require live high SuperCoin banner on THIS account before cart.
    if (!skipBanner) {
      post('status', { message: 'Checking offers…' });
      var banner = await confirmLiveHighScBanner(pid, lid);
      if (!banner.ok) {
        var bannerErr =
          banner.reason === 'notify_me'
            ? 'Not available right now'
            : 'No SuperCoin offer on this account';
        console.log('[tapworthy] banner gate fail', banner.reason);
        busy = false;
        post('status', { message: bannerErr });
        post('checkout_result', {
          ok: false,
          hopped: true,
          offersApplied: 0,
          error: banner.reason || 'no_banner',
        });
        return;
      }
    }

    if (wantOffers) {
      post('status', { message: 'Applying discounts…' });
      try {
        n = await applyAll(pid, lid);
      } catch (e) {
        console.log('[tapworthy] apply error', e && e.message);
      }
    } else {
      console.log(
        '[tapworthy] apply skipped',
        skipBanner ? '(skipBannerCheck)' : '(user pref)',
      );
      post('status', { message: 'Getting your deal ready…' });
    }

    var checkout = { ok: false };
    try {
      checkout = await cartThenCheckout(pid, lid);
    } catch (e2) {
      console.log('[tapworthy] cart/checkout error', e2 && e2.message);
      checkout = { ok: false, error: (e2 && e2.message) || 'cart/checkout error' };
    }

    var cardAction = null;
    if (checkout.ok) {
      var method = String(payMethod || 'card').toLowerCase();
      try {
        if (method === 'card') {
          // Direct OTP — never open pay.flipkart.com payments UI.
          var cardPay = await payCardToOtp();
          if (!cardPay.ok) {
            checkout = { ok: false, error: cardPay.error || 'card pay failed' };
            post('card_result', { ok: false, error: checkout.error });
          } else {
            checkout = { ok: true, otp: true };
            cardAction = cardPay.action;
            post('card_result', { ok: true, via: 'fkpay' });
          }
        } else {
          var pay = await openPayments(payMethod);
          if (!pay.ok) checkout = { ok: false, error: pay.error || 'payments open failed' };
          else checkout = { ok: true, paymentsUrl: pay.paymentsUrl };
        }
      } catch (e3) {
        console.log('[tapworthy] pay error', e3 && e3.message);
        checkout = { ok: false, error: (e3 && e3.message) || 'pay error' };
      }
    }

    busy = false;
    var okMsg = checkout.otp
      ? 'Almost there!'
      : checkout.paymentsUrl
        ? 'Almost there!'
        : 'Getting your deal ready…';
    var failMsg = 'Couldn’t prepare your deal';
    post('status', {
      message: checkout.ok ? okMsg : failMsg,
    });
    post('checkout_result', {
      ok: !!checkout.ok,
      hopped: true,
      offersApplied: n,
      paymentsUrl: checkout.paymentsUrl || null,
      otp: !!checkout.otp,
      error: checkout.ok ? null : checkout.error || 'cart/checkout failed',
    });
    // Form submit last so native gets results before WebView navigates to bank.
    if (cardAction) {
      post('status', { message: 'Almost there!' });
      submitFkPayPrimaryAction(cardAction);
    }
  }

  function paymentTokenFromUrl() {
    try {
      return String(new URLSearchParams(location.search).get('token') || '').trim();
    } catch (_e) {
      return '';
    }
  }

  function preferredPayFromPage() {
    try {
      var m = /(?:^|[&#])tw_pay=([^&]*)/i.exec(String(location.hash || ''));
      if (m && m[1]) return decodeURIComponent(m[1]).toLowerCase();
    } catch (_e) {}
    try {
      if (window.TapworthyNative && window.TapworthyNative.getPaymentMethod) {
        return String(window.TapworthyNative.getPaymentMethod() || '')
          .trim()
          .toLowerCase();
      }
    } catch (_e2) {}
    return '';
  }

  function paymentsPageBroken() {
    try {
      var t = String((document.body && document.body.innerText) || '');
      return /issue at our end|unable to process the transaction|please try again later/i.test(
        t,
      );
    } catch (_e) {
      return false;
    }
  }

  function accordionItems() {
    try {
      return Array.prototype.slice.call(
        document.querySelectorAll('[class*="AccordionItem-module_container"]'),
      );
    } catch (_e) {
      return [];
    }
  }

  function accordionTitle(node) {
    try {
      var lines = String(node.innerText || '')
        .split('\n')
        .map(function (s) {
          return s.trim();
        })
        .filter(Boolean);
      return lines[0] || '';
    } catch (_e2) {
      return '';
    }
  }

  function findCodAccordion() {
    var items = accordionItems();
    for (var i = 0; i < items.length; i += 1) {
      if (/cash on delivery|pay on delivery|^COD$/i.test(accordionTitle(items[i]))) {
        return items[i];
      }
    }
    return null;
  }

  function isAccordionOpen(node) {
    try {
      return Math.round(node.getBoundingClientRect().height) > 110;
    } catch (_e) {
      return false;
    }
  }

  /** Wait until payment rails render (or Flipkart error page). */
  async function waitForPaymentRails(maxMs) {
    var deadline = Date.now() + (maxMs || 12000);
    while (Date.now() < deadline) {
      if (paymentsPageBroken()) return { ok: false, error: 'payments error page' };
      if (findCodAccordion() || accordionItems().length >= 2) return { ok: true };
      await sleep(350);
    }
    return { ok: false, error: 'payment rails timeout' };
  }

  /**
   * Step 8: open COD like a manual tap.
   * Do NOT call fkpay instrument/select — early/wrong POSTs return HTML 500 and
   * Flipkart replaces the page with "issue at our end" (Retry → rails → our
   * select again → same error loop). Live probe: DOM + handleAccordionClick works.
   */
  async function selectCodViaUi() {
    var node = findCodAccordion();
    if (!node) return { ok: false, error: 'COD rail missing' };
    if (isAccordionOpen(node)) return { ok: true, via: 'already-open' };

    var clickable =
      node.querySelector(
        'button, [role="button"], [class*="AccordionItem-module_header"], [class*="header"]',
      ) || node;
    try {
      clickable.dispatchEvent(
        new MouseEvent('click', { bubbles: true, cancelable: true, view: window }),
      );
    } catch (_eClick) {
      try {
        clickable.click();
      } catch (_e2) {}
    }
    await sleep(700);
    if (paymentsPageBroken()) return { ok: false, error: 'payments error after click' };
    node = findCodAccordion() || node;
    if (isAccordionOpen(node)) return { ok: true, via: 'dom' };

    // Same path Flipkart UI uses internally.
    var fiberKey = null;
    try {
      fiberKey = Object.keys(node).find(function (k) {
        return (
          k.indexOf('__reactFiber') === 0 || k.indexOf('__reactInternalInstance') === 0
        );
      });
    } catch (_eKey) {}
    if (fiberKey) {
      var fiber = node[fiberKey];
      var depth = 0;
      while (fiber && depth < 40) {
        var props = fiber.memoizedProps;
        if (props && typeof props.handleAccordionClick === 'function') {
          try {
            var p = props.handleAccordionClick(true);
            if (p && typeof p.then === 'function') await p;
          } catch (_eHandle) {}
          break;
        }
        fiber = fiber.return;
        depth += 1;
      }
    }
    await sleep(900);
    if (paymentsPageBroken()) return { ok: false, error: 'payments error after react' };
    node = findCodAccordion();
    if (node && isAccordionOpen(node)) return { ok: true, via: 'handleAccordionClick' };
    return { ok: false, error: 'COD did not open' };
  }

  /** Find a visible button by exact label (Cancel / Place Order / Confirm order). */
  function findVisibleButton(labelRe) {
    var nodes = [];
    try {
      nodes = Array.prototype.slice.call(document.querySelectorAll('button'));
    } catch (_e) {}
    for (var i = 0; i < nodes.length; i += 1) {
      var b = nodes[i];
      var t = String(b.innerText || b.getAttribute('aria-label') || '').trim();
      if (!labelRe.test(t)) continue;
      try {
        var r = b.getBoundingClientRect();
        if (r.width > 0 && r.height > 0 && !b.disabled) return b;
      } catch (_e2) {}
    }
    return null;
  }

  function clickEl(el) {
    if (!el) return false;
    try {
      el.dispatchEvent(
        new MouseEvent('click', { bubbles: true, cancelable: true, view: window }),
      );
      return true;
    } catch (_e) {
      try {
        el.click();
        return true;
      } catch (_e2) {
        return false;
      }
    }
  }

  /**
   * After COD open: Place Order opens bottom sheet → Cancel | Confirm order.
   * 'confirm' = place COD order. Switch back to 'cancel' for dry runs.
   */
  var COD_SHEET_ACTION = 'confirm';

  async function openCodConfirmSheet(maxMs) {
    if (findVisibleButton(/^Cancel$/i) && findVisibleButton(/^Confirm order$/i)) {
      return { ok: true, via: 'already-open' };
    }
    var place =
      findVisibleButton(/^Place Order$/i) || findVisibleButton(/^Confirm Order$/i);
    if (!place) {
      // Place Order lives inside open COD accordion
      var cod = findCodAccordion();
      if (cod) {
        try {
          place =
            Array.prototype.slice.call(cod.querySelectorAll('button')).find(function (b) {
              return /^Place Order$/i.test(String(b.innerText || '').trim());
            }) || null;
        } catch (_e) {}
      }
    }
    if (!place) return { ok: false, error: 'Place Order missing' };
    clickEl(place);
    var deadline = Date.now() + (maxMs || 8000);
    while (Date.now() < deadline) {
      if (paymentsPageBroken()) return { ok: false, error: 'payments error after Place Order' };
      if (findVisibleButton(/^Cancel$/i) || findVisibleButton(/^Confirm order$/i)) {
        return { ok: true, via: 'place-order' };
      }
      await sleep(300);
    }
    return { ok: false, error: 'confirm sheet timeout' };
  }

  async function clickCodSheetAction(action) {
    var want = String(action || 'cancel').toLowerCase();
    if (want === 'cancel') {
      var cancelBtn = findVisibleButton(/^Cancel$/i);
      if (!cancelBtn) return { ok: false, error: 'Cancel missing' };
      clickEl(cancelBtn);
      await sleep(600);
      if (findVisibleButton(/^Confirm order$/i)) {
        return { ok: false, error: 'Cancel did not dismiss sheet' };
      }
      return { ok: true, via: 'cancel' };
    }
    if (want === 'confirm') {
      var confirmBtn = findVisibleButton(/^Confirm order$/i);
      if (!confirmBtn) return { ok: false, error: 'Confirm order missing' };
      clickEl(confirmBtn);
      await sleep(800);
      return { ok: true, via: 'confirm' };
    }
    return { ok: false, error: 'unknown sheet action' };
  }

  /** Payments-page boot: COD select → test Cancel (no place-order). */
  async function maybeSelectCodOnPayments() {
    if (!/pay\.flipkart\.com/i.test(location.hostname || '')) return;
    if (!/\/payments/i.test(location.pathname || '')) return;
    if (window.__tapworthyCodSelectDone) return;
    var want = preferredPayFromPage();
    if (want !== 'cod') {
      console.log('[tapworthy] payments boot skip (want=' + want + ')');
      return;
    }
    // If Flipkart already showing error (from a prior bad select), don't hammer again.
    if (paymentsPageBroken()) {
      console.log('[tapworthy] payments already broken — skip COD auto');
      post('status', { message: 'Something went wrong — tap Retry' });
      post('cod_result', { ok: false, error: 'payments error page' });
      window.__tapworthyCodSelectDone = true;
      return;
    }
    window.__tapworthyCodSelectDone = true;
    post('status', { message: 'Almost there!' });
    var ready = await waitForPaymentRails(14000);
    if (!ready.ok) {
      console.log('[tapworthy] COD wait fail', ready.error);
      // Allow Retry reload to try once more on a fresh document.
      window.__tapworthyCodSelectDone = false;
      post('status', { message: 'Almost there…' });
      post('cod_result', { ok: false, error: ready.error || 'rails timeout' });
      return;
    }
    var r = await selectCodViaUi();
    console.log('[tapworthy] COD UI', r.ok, r.via || r.error);
    if (!r.ok) {
      post('status', { message: 'Almost there — pick Cash on Delivery' });
      post('cod_result', { ok: false, error: r.error || 'COD select failed' });
      return;
    }
    post('cod_result', { ok: true, via: r.via || 'ui' });
    post('status', { message: 'Almost there!' });
    var sheet = await openCodConfirmSheet(8000);
    console.log('[tapworthy] COD sheet', sheet.ok, sheet.via || sheet.error);
    if (!sheet.ok) {
      post('status', { message: 'Something went wrong — try again' });
      post('cod_place_result', { ok: false, error: sheet.error || 'sheet failed' });
      return;
    }
    var placing = COD_SHEET_ACTION === 'confirm';
    post('status', {
      message: placing ? 'Confirming your order…' : 'Almost there…',
    });
    var act = await clickCodSheetAction(COD_SHEET_ACTION);
    console.log('[tapworthy] COD sheet action', act.ok, act.via || act.error);
    if (!act.ok) {
      post('status', {
        message: placing
          ? 'Couldn’t confirm — tap Confirm order'
          : 'Something went wrong — tap Cancel',
      });
      post('cod_place_result', { ok: false, action: COD_SHEET_ACTION, error: act.error });
      return;
    }
    if (placing) {
      post('status', { message: 'Order confirmed!' });
      post('cod_place_result', { ok: true, via: 'confirm' });
    } else {
      post('status', { message: 'Cancelled — order not placed' });
      post('cod_place_result', { ok: true, via: 'cancel' });
    }
  }

  post('bridge_ready', { href: location.href });
  // pay.flipkart.com is a new document — auto COD select when #tw_pay=cod.
  setTimeout(function () {
    maybeSelectCodOnPayments().catch(function (e) {
      console.log('[tapworthy] COD boot error', e && e.message);
    });
  }, 0);
})();
