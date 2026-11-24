(() => {
  if (window.__tscPayProbeInstalled) return;
  window.__tscPayProbeInstalled = true;

  const INTERESTING = /payment|pay|checkout|instrument|card|otp|3ds|juspay|razor|place.?order|confirm|tokenize|pg\//i;
  const BAD = /out of stock or not deliverable|unable to place your order|RETRY_PAYMENT|retry payment|undeliverable|PAYMENT_FAILED|INSUFFICIENT|INVALID_CVV|INVALID_CARD|AUTHENTICATION|FRAUD|RISK|debugger|BOT|ABUSE/i;

  function report(url, status, body, method) {
    const snippet = String(body || '').slice(0, 4000);
    const href = String(url || '').slice(0, 600);
    const looksBad = BAD.test(snippet) || BAD.test(href);
    const looksPay = INTERESTING.test(href);
    if (!looksBad && !(looksPay && (Number(status) >= 400 || /"error"|\"ERROR\"|\"fail\"/i.test(snippet)))) {
      return;
    }
    try {
      window.postMessage({
        source: 'tsc-pay-probe',
        url: href,
        status: Number(status) || 0,
        method: String(method || ''),
        body: snippet,
        at: Date.now(),
      }, '*');
    } catch (_error) {
      /* ignore */
    }
  }

  const origFetch = window.fetch;
  if (typeof origFetch === 'function') {
    window.fetch = async function tappedFetch(...args) {
      const res = await origFetch.apply(this, args);
      try {
        const input = args[0];
        const url = typeof input === 'string'
          ? input
          : (input && typeof input.url === 'string' ? input.url : '');
        const method = (args[1] && args[1].method)
          || (input && input.method)
          || 'GET';
        if (INTERESTING.test(url) || res.status >= 400) {
          const text = await res.clone().text();
          report(url, res.status, text, method);
        }
      } catch (_error) {
        /* ignore */
      }
      return res;
    };
  }

  const xhrOpen = XMLHttpRequest.prototype.open;
  const xhrSend = XMLHttpRequest.prototype.send;
  XMLHttpRequest.prototype.open = function tappedOpen(method, url, ...rest) {
    this.__tscMethod = method;
    this.__tscUrl = url;
    return xhrOpen.call(this, method, url, ...rest);
  };
  XMLHttpRequest.prototype.send = function tappedSend(...args) {
    this.addEventListener('load', () => {
      try {
        report(this.__tscUrl, this.status, this.responseText, this.__tscMethod);
      } catch (_error) {
        /* ignore */
      }
    });
    return xhrSend.apply(this, args);
  };
})();
