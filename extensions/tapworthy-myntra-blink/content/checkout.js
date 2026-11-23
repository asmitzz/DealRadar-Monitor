const POLL_MS = 3000;
let watchTimer = null;
let myTabId = null;

function stopWatch() {
  if (!watchTimer) return;
  clearInterval(watchTimer);
  watchTimer = null;
}

function readPincodeFromPage() {
  const text = document.body?.innerText || '';
  const match = text.match(/Deliver to:[\s\S]{0,180}?(\d{6})/i);
  return match ? match[1] : '';
}

function pageSession() {
  const nodes = document.querySelectorAll('a, span, div, p, button');
  let loginPrompt = false;
  for (const node of nodes) {
    if (node.childElementCount > 2) continue;
    const text = (node.innerText || '').trim();
    if (text.length > 24) continue;
    if (/^profile$/i.test(text)) return { loggedIn: true, loginPrompt: false };
    if (/login\s*\/\s*signup/i.test(text)) loginPrompt = true;
  }
  const cookieLoggedIn = document.cookie.split(';').some((part) => /^(uidx|at|rt)=/i.test(part.trim()));
  return { loggedIn: cookieLoggedIn, loginPrompt };
}

function tick() {
  if (!chrome.runtime?.id) {
    stopWatch();
    return;
  }
  try {
    chrome.runtime.sendMessage({
      type: 'TICK',
      ...pageSession(),
      deliveryPincode: readPincodeFromPage(),
    }, (reply) => {
      if (chrome.runtime.lastError) {
        stopWatch();
        return;
      }
      // Another tab is the elected watcher — stop our timer.
      if (reply?.skipped && reply?.watchTabId && myTabId && reply.watchTabId !== myTabId) {
        stopWatch();
      }
    });
  } catch {
    stopWatch();
  }
}

async function ensureTabId() {
  if (myTabId != null) return myTabId;
  try {
    const reply = await chrome.runtime.sendMessage({ type: 'WHO_AM_I' });
    myTabId = reply?.tabId ?? null;
  } catch {
    myTabId = null;
  }
  return myTabId;
}

async function syncWatch() {
  if (!chrome.runtime?.id) {
    stopWatch();
    return;
  }
  let stored = { armed: false, watchTabId: null };
  try {
    stored = await chrome.storage.local.get({ armed: false, watchTabId: null });
  } catch {
    stopWatch();
    return;
  }
  if (!stored.armed) {
    stopWatch();
    return;
  }
  const tabId = await ensureTabId();
  // Only one Myntra tab may poll — others stay quiet.
  if (stored.watchTabId && tabId && stored.watchTabId !== tabId) {
    stopWatch();
    return;
  }
  if (!watchTimer) {
    watchTimer = setInterval(tick, POLL_MS);
    tick();
  }
}

async function isCheckoutLeader() {
  try {
    const reply = await chrome.runtime.sendMessage({ type: 'IS_CHECKOUT_LEADER' });
    return Boolean(reply?.ok);
  } catch {
    return false;
  }
}

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (message?.type === 'LOGIN_CHECK') {
    sendResponse(pageSession());
    return;
  }
  if (message?.type === 'READ_PINCODE') {
    sendResponse({ pincode: readPincodeFromPage() });
    return;
  }
  if (message?.type === 'RUN_CHECKOUT') {
    void guardedRun();
    sendResponse({ ok: true });
    return true;
  }
  return undefined;
});

chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'local' && (changes.armed || changes.watchTabId)) void syncWatch();
  if (area === 'local' && changes.pendingCheckout) void guardedRun();
});
void ensureTabId().then(() => syncWatch());

const BLINK_CODES = ['BLINKDEAL60', 'BLINKDEAL6', 'BLINKDEAL8'];
const COUPON_URL = 'https://www.myntra.com/gateway/v1/cart/default/coupon/edit?sendApplicableCoupons=true&unselected=true';
const PHASE_RANK = { affiliate: -1, clear: 0, add: 1, bag: 2, address: 3, payment: 4 };

function banner(text, stop = false) {
  let bar = document.getElementById('tapworthy-blink-bar');
  if (!bar) {
    bar = document.createElement('div');
    bar.id = 'tapworthy-blink-bar';
    document.documentElement.append(bar);
  }
  bar.className = stop ? 'stop' : '';
  bar.replaceChildren();
  const title = document.createElement('strong');
  title.textContent = 'Tapworthy Blinkdeal';
  const copy = document.createElement('span');
  copy.textContent = text;
  bar.append(title, copy);
}

function clearBanner() {
  document.getElementById('tapworthy-blink-bar')?.remove();
}

function applied(payload, code) {
  const rows = [...(payload?.applicableCoupons || []), ...(payload?.coupons || [])];
  return rows.some((row) => {
    if (String(row?.code || '').toUpperCase() !== code) return false;
    return !row.status || !/ERROR|DISABLED|EXPIRED|INVALID/i.test(String(row.status));
  });
}

async function applyCoupon(preferred) {
  const order = [preferred, ...BLINK_CODES.filter((code) => code !== preferred)];
  for (const code of order) {
    const response = await fetch(COUPON_URL, {
      method: 'PUT',
      credentials: 'include',
      headers: {
        accept: 'application/json',
        'content-type': 'application/json',
      },
      body: JSON.stringify([{ code, type: 'coupon' }]),
    });
    const payload = await response.json().catch(() => ({}));
    if (response.ok && applied(payload, code)) return code;
  }
  return null;
}

function overlayRoots() {
  return [
    document.getElementById('tapworthy-blinkdeal'),
    document.getElementById('tapworthy-blink-bar'),
  ].filter(Boolean);
}

function withOverlaysOff(run) {
  const previous = overlayRoots().map((node) => {
    const value = node.style.pointerEvents;
    node.style.pointerEvents = 'none';
    return { node, value };
  });
  try {
    return run();
  } finally {
    for (const item of previous) item.node.style.pointerEvents = item.value;
  }
}

function visibleNodes(pattern) {
  return [...document.querySelectorAll('button, a, div[role="button"], div, span')].filter((node) => {
    if (node.closest('#tapworthy-blinkdeal, #tapworthy-blink-bar')) return false;
    const text = (node.innerText || '').replace(/\s+/g, ' ').trim();
    if (!text || text.length > 48 || !pattern.test(text)) return false;
    const rect = node.getBoundingClientRect();
    const style = getComputedStyle(node);
    return rect.width > 40
      && rect.height > 24
      && style.visibility !== 'hidden'
      && style.display !== 'none'
      && style.pointerEvents !== 'none'
      && rect.bottom > 0
      && rect.top < window.innerHeight;
  }).sort((left, right) => left.getBoundingClientRect().top - right.getBoundingClientRect().top);
}

function findByText(pattern) {
  const nodes = visibleNodes(pattern);
  return nodes[nodes.length - 1] || null;
}

function press(node) {
  if (!node) return false;
  return withOverlaysOff(() => {
    const target = node.closest('button, a, [role="button"]') || node;
    const rect = target.getBoundingClientRect();
    const x = rect.left + Math.max(2, rect.width / 2);
    const y = rect.top + Math.max(2, rect.height / 2);
    const opts = {
      bubbles: true,
      cancelable: true,
      view: window,
      clientX: x,
      clientY: y,
      button: 0,
      buttons: 1,
      pointerId: 1,
      pointerType: 'mouse',
      isPrimary: true,
    };
    const chain = [target];
    const hit = document.elementFromPoint(x, y);
    if (hit && hit !== target) chain.unshift(hit);
    for (const el of chain) {
      el.dispatchEvent(new PointerEvent('pointerdown', opts));
      el.dispatchEvent(new MouseEvent('mousedown', opts));
      el.dispatchEvent(new PointerEvent('pointerup', { ...opts, buttons: 0 }));
      el.dispatchEvent(new MouseEvent('mouseup', { ...opts, buttons: 0 }));
      el.dispatchEvent(new MouseEvent('click', { ...opts, buttons: 0 }));
      if (typeof el.click === 'function') el.click();
    }
    return true;
  });
}

function clickByText(pattern) {
  return press(findByText(pattern));
}

function pageText() {
  return document.body?.innerText || '';
}

function phonePeQrVisible() {
  const text = pageText();
  return /powered by\s*phonepe/i.test(text)
    || /scan via any upi app/i.test(text)
    || /this qr will expire/i.test(text);
}

function coinPresent(line) {
  const id = String(line.productId || '');
  if (/^\d{5,}$/.test(id) && [...document.querySelectorAll('a, img')].some((node) => {
    const hint = `${node.getAttribute('href') || ''} ${node.getAttribute('src') || ''}`;
    return hint.includes(`/${id}`);
  })) return true;
  const text = pageText();
  const weight = String(line.weightGrams).replace(/\.0$/, '');
  const brand = String(line.brand || '').trim();
  if (brand && new RegExp(`${brand}[\\s\\S]{0,160}${weight}\\s*gram`, 'i').test(text)) return true;
  const name = String(line.name || '').trim();
  return Boolean(name) && text.toLowerCase().includes(name.toLowerCase().slice(0, 28));
}

function onProductPage(productId) {
  const id = String(productId || '');
  if (!/^\d{5,}$/.test(id)) return false;
  return new RegExp(`/(?:${id})(?:/|$|\\?)`).test(`${location.pathname}${location.search}`);
}

function checkoutStep() {
  if (phonePeQrVisible()) return 'phonepe';
  const path = location.pathname;
  const text = pageText();
  if (/\/checkout\/cart/i.test(path) || (/place order/i.test(text) && /deliver to/i.test(text))) return 'bag';
  if (/\/checkout\/address/i.test(path) || /select delivery address/i.test(text)) return 'address';
  if (/\/checkout\/payment/i.test(path) || /choose payment mode/i.test(text)) return 'payment';
  return 'other';
}

function clickUpiPayNow() {
  const scan = findByText(/^scan\s*&\s*pay$/i);
  let node = scan;
  for (let depth = 0; node && depth < 8; depth += 1) {
    const pay = [...node.querySelectorAll('button, a, div, span')].find((candidate) => {
      const text = (candidate.innerText || '').trim();
      return /^pay now$/i.test(text) && text.length < 20;
    });
    if (pay) return press(pay);
    node = node.parentElement;
  }
  return clickByText(/^pay now$/i);
}

function lineCard(productId) {
  const wanted = String(productId);
  const link = [...document.querySelectorAll('a')].find((node) => (node.getAttribute('href') || '').includes(`/${wanted}`));
  let node = link;
  for (let depth = 0; node && depth < 10; depth += 1) {
    const ids = new Set([...node.querySelectorAll('a')].map((anchor) => {
      const match = (anchor.getAttribute('href') || '').match(/\/(\d{5,})/);
      return match ? match[1] : '';
    }).filter(Boolean));
    if (ids.size === 1 && ids.has(wanted)) return node;
    node = node.parentElement;
  }
  return null;
}

function removeCard(card) {
  const button = [...card.querySelectorAll('button, a, div, span')].find((node) => {
    return node.childElementCount === 0 && /^remove$/i.test((node.innerText || '').trim());
  });
  if (!button) return false;
  return press(button);
}

async function addCurrentProduct() {
  const selectors = [
    '.pdp-add-to-bag',
    '.pdp-add-to-bag-btn',
    'button.pdp-add-to-bag',
    '[class*="pdp-add-to-bag"]',
    '[class*="add-to-bag"]',
  ];
  for (const selector of selectors) {
    const button = document.querySelector(selector);
    if (button) return press(button);
  }
  if (clickByText(/^add to bag$/i)) return true;
  // Only treat GO TO BAG as success on the PDP when Add is gone — never on cart/header.
  const hasAdd = selectors.some((selector) => document.querySelector(selector))
    || Boolean(findByText(/^add to bag$/i));
  if (!hasAdd && findByText(/^go to bag$/i)) return true;
  return false;
}

function jobCurrent(job) {
  return Boolean(job?.expectAt) && Date.now() - job.expectAt < 90000;
}

function onLoginPage() {
  if (/\/login(?:\/|$|\?)/i.test(location.pathname)) return true;
  const text = pageText();
  if (/login\s*\/\s*signup/i.test(text.slice(0, 500))) return true;
  // Cart often opens login as #modal without changing the path.
  if (/#modal/i.test(location.hash) && /(?:login|sign\s*up|enter\s*your\s*mobile|get\s*otp)/i.test(text)) {
    return true;
  }
  return false;
}

function emptyBagCopy(text) {
  return /feels so light|nothing in your bag|there is nothing in your bag|bag is empty|shopping bag is empty|there are no items/i.test(text);
}

function bagUiReady() {
  const text = pageText();
  if (emptyBagCopy(text)) return true;
  if (/(\d+)\s*\/\s*(\d+)\s*ITEMS?\s*SELECTED/i.test(text)) return true;
  if (/PRICE DETAILS/i.test(text)) return true;
  if (/PLACE ORDER/i.test(text) && /Qty\s*:/i.test(text)) return true;
  if (/remove \d+ item/i.test(text)) return true;
  return false;
}

function bagIsEmpty() {
  const text = pageText();
  if (emptyBagCopy(text)) return true;
  const selected = text.match(/(\d+)\s*\/\s*(\d+)\s*ITEMS?\s*SELECTED/i);
  if (selected && Number(selected[2]) === 0) return true;
  const priced = text.match(/PRICE DETAILS\s*\((\d+)\s*Item/i);
  if (priced && Number(priced[1]) === 0) return true;
  // Do not treat a loading cart / login shell as empty — that skipped clear and broke Try it once.
  return false;
}

function bagUnitCount() {
  const text = pageText();
  const selected = text.match(/(\d+)\s*\/\s*(\d+)\s*ITEMS?\s*SELECTED/i);
  if (selected) return Number(selected[2]);
  const priced = text.match(/PRICE DETAILS\s*\((\d+)\s*Item/i);
  if (priced) return Number(priced[1]);
  const qtys = [...text.matchAll(/Qty\s*:\s*(\d+)/gi)];
  if (qtys.length) return qtys.reduce((sum, match) => sum + Number(match[1] || 0), 0);
  return bagIsEmpty() ? 0 : null;
}

function qtyLabels() {
  return [...document.querySelectorAll('div, span, button, p')].filter((node) => {
    if (node.closest('#tapworthy-blinkdeal, #tapworthy-blink-bar')) return false;
    if (node.childElementCount > 2) return false;
    return /^Qty\s*:\s*\d+$/i.test((node.innerText || '').replace(/\s+/g, ' ').trim());
  });
}

function closeControlNear(qtyNode) {
  let row = qtyNode.parentElement;
  for (let depth = 0; row && depth < 6; depth += 1) {
    const labeled = [...row.querySelectorAll('button, a, div, span, [role="button"]')].find((node) => {
      const label = `${node.getAttribute('aria-label') || ''} ${node.getAttribute('title') || ''}`;
      return /remove|delete|close/i.test(label);
    });
    if (labeled) return labeled;
    const icons = [...row.querySelectorAll('button, div, span, svg')].filter((node) => {
      if (node.closest('#tapworthy-blinkdeal, #tapworthy-blink-bar')) return false;
      const text = (node.innerText || '').trim();
      if (text && !/^[x×✕]$/i.test(text)) return false;
      const rect = node.getBoundingClientRect();
      return rect.width >= 12 && rect.width <= 48 && rect.height >= 12 && rect.height <= 48;
    });
    if (icons.length) return icons[icons.length - 1].closest('button, a, [role="button"], div, span') || icons[icons.length - 1];
    row = row.parentElement;
  }
  return null;
}

function normalizeLabel(value) {
  return String(value || '')
    .replace(/\u00a0/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function removeModalOpen() {
  // Do NOT key off "MOVE TO WISHLIST" — that label is always on the bag row.
  const text = pageText();
  return /are you sure you want to remove/i.test(text) || /remove \d+ item/i.test(text);
}

function removeModalRoot() {
  const nodes = [...document.querySelectorAll('div, section, aside, [role="dialog"]')];
  const matches = nodes.filter((node) => {
    if (node.closest('#tapworthy-blinkdeal, #tapworthy-blink-bar')) return false;
    const text = normalizeLabel(node.innerText);
    if (text.length > 600 || text.length < 20) return false;
    return /are you sure you want to remove/i.test(text)
      || (/remove \d+ item/i.test(text) && /move to wishlist/i.test(text));
  });
  matches.sort((left, right) => normalizeLabel(left.innerText).length - normalizeLabel(right.innerText).length);
  return matches[0] || null;
}

function findRemoveConfirmButtons() {
  const root = removeModalRoot() || document.body;
  const midX = window.innerWidth / 2;
  const midY = window.innerHeight / 2;
  const found = [];
  const seen = new Set();
  const consider = (node) => {
    if (!node || seen.has(node) || node.closest('#tapworthy-blinkdeal, #tapworthy-blink-bar')) return;
    const text = normalizeLabel(node.innerText);
    if (!/^remove$/i.test(text)) return;
    if (/wishlist/i.test(text)) return;
    const rect = node.getBoundingClientRect();
    if (rect.width < 20 || rect.height < 10 || rect.bottom < 0 || rect.top > window.innerHeight) return;
    let inSureDialog = Boolean(node.closest('[role="dialog"]'));
    if (!inSureDialog) {
      let cur = node.parentElement;
      for (let depth = 0; cur && depth < 8; depth += 1) {
        if (/are you sure you want to remove/i.test(normalizeLabel(cur.innerText || '').slice(0, 400))) {
          inSureDialog = true;
          break;
        }
        cur = cur.parentElement;
      }
    }
    seen.add(node);
    found.push({
      node,
      score: (inSureDialog ? 0 : 500)
        + Math.abs((rect.top + rect.height / 2) - midY)
        + Math.abs((rect.left + rect.width / 2) - midX) * 0.25
        + node.childElementCount * 8,
    });
  };

  for (const node of root.querySelectorAll('button, a, [role="button"], div, span, p')) consider(node);

  // XPath catches text-only nodes React sometimes hides from simple innerText walks.
  try {
    const xpath = document.evaluate(
      ".//*[normalize-space(translate(., '\u00a0', ' '))='REMOVE' or normalize-space(translate(., '\u00a0', ' '))='Remove']",
      root,
      null,
      XPathResult.ORDERED_NODE_SNAPSHOT_TYPE,
      null,
    );
    for (let index = 0; index < xpath.snapshotLength; index += 1) consider(xpath.snapshotItem(index));
  } catch {
    // XPath can fail on odd DOM hosts — CSS walk above still runs.
  }

  found.sort((left, right) => left.score - right.score);
  return found.map((row) => row.node);
}

function forceDomClick(node) {
  if (!node) return false;
  return withOverlaysOff(() => {
    const target = node.closest('button, a, [role="button"]') || node;
    target.scrollIntoView({ block: 'center', inline: 'center' });
    const rect = target.getBoundingClientRect();
    const x = rect.left + rect.width / 2;
    const y = rect.top + rect.height / 2;
    const opts = {
      bubbles: true,
      cancelable: true,
      view: window,
      clientX: x,
      clientY: y,
      button: 0,
      buttons: 1,
    };
    const chain = [target];
    let parent = target.parentElement;
    for (let depth = 0; parent && depth < 4; depth += 1) {
      chain.push(parent);
      parent = parent.parentElement;
    }
    for (const el of chain) {
      for (const key of Object.keys(el)) {
        if (!key.startsWith('__reactProps$') && !key.startsWith('__reactEventHandlers$') && !key.startsWith('__reactFiber$')) continue;
        const props = el[key];
        const handler = props?.onClick || props?.memoizedProps?.onClick;
        if (typeof handler === 'function') {
          try {
            handler({
              ...opts,
              target: el,
              currentTarget: el,
              preventDefault() {},
              stopPropagation() {},
              nativeEvent: opts,
            });
          } catch {
            // keep trying
          }
        }
      }
    }
    target.dispatchEvent(new PointerEvent('pointerdown', { ...opts, pointerId: 1, pointerType: 'mouse', isPrimary: true }));
    target.dispatchEvent(new MouseEvent('mousedown', opts));
    target.dispatchEvent(new PointerEvent('pointerup', { ...opts, buttons: 0, pointerId: 1, pointerType: 'mouse', isPrimary: true }));
    target.dispatchEvent(new MouseEvent('mouseup', { ...opts, buttons: 0 }));
    target.dispatchEvent(new MouseEvent('click', { ...opts, buttons: 0 }));
    if (typeof target.click === 'function') target.click();
    return true;
  });
}

async function trustedClickAt(x, y) {
  try {
    const result = await chrome.runtime.sendMessage({
      type: 'TRUSTED_CLICK',
      x,
      y,
    });
    return Boolean(result?.ok);
  } catch {
    return false;
  }
}

function modalRemoveActionNode() {
  // Myntra checkout classes from desktop bundle — REMOVE is the first action.
  const rows = [...document.querySelectorAll(
    '.itemComponents-base-removeDialogActionSC, .itemComponents-base-benefitsLostDialogActionSC',
  )];
  for (const row of rows) {
    if (row.closest('#tapworthy-blinkdeal, #tapworthy-blink-bar')) continue;
    const buttons = [...row.querySelectorAll('div, button, span, a')].filter((node) => {
      const text = normalizeLabel(node.innerText);
      return /^remove$/i.test(text);
    });
    if (buttons.length) return buttons[0];
  }
  return findRemoveConfirmButtons()[0] || null;
}

async function dismissRemoveModal() {
  if (!removeModalOpen()) return false;
  const unitsBefore = bagUnitCount();
  banner('Confirming remove…');

  // Prefer the cart API — Myntra ignores most extension synthetic clicks on this modal.
  if (await clearBagViaApi()) {
    if (removeModalOpen()) {
      location.assign(`https://www.myntra.com/checkout/cart?blinkclear=${Date.now()}`);
    }
    return true;
  }

  for (let attempt = 0; attempt < 8; attempt += 1) {
    const button = modalRemoveActionNode();
    if (!button) {
      await new Promise((resolve) => setTimeout(resolve, 250));
      continue;
    }
    const target = button.closest('button, a, [role="button"], div') || button;
    const rect = target.getBoundingClientRect();
    const x = rect.left + rect.width / 2;
    const y = rect.top + rect.height / 2;

    forceDomClick(target);
    await new Promise((resolve) => setTimeout(resolve, 400));
    if (removeModalOpen()) {
      await trustedClickAt(x, y);
      await new Promise((resolve) => setTimeout(resolve, 700));
    }

    if (!removeModalOpen()) {
      const unitsAfter = bagUnitCount();
      if (bagIsEmpty()) return true;
      if (unitsBefore != null && unitsAfter != null && unitsAfter < unitsBefore) return true;
    } else if (bagIsEmpty() || (unitsBefore != null && bagUnitCount() != null && bagUnitCount() < unitsBefore)) {
      return true;
    }
  }
  return bagIsEmpty() || (unitsBefore != null && bagUnitCount() != null && bagUnitCount() < unitsBefore);
}

async function fetchCartJson() {
  try {
    const response = await fetch('https://www.myntra.com/gateway/v1/cart/default', {
      credentials: 'include',
      cache: 'no-store',
      headers: { accept: 'application/json' },
    });
    if (!response.ok) return null;
    return response.json();
  } catch {
    return null;
  }
}

async function clearBagViaApi() {
  banner('Clearing the bag…');
  for (let round = 0; round < 8; round += 1) {
    const cart = await fetchCartJson();
    if (!cart) return false;
    const products = Array.isArray(cart.products) ? cart.products : [];
    if (!products.length || Number(cart.count) === 0) return true;

    const payload = products
      .map((row) => {
        const itemId = row?.itemId;
        return itemId == null || itemId === '' ? null : { itemId };
      })
      .filter(Boolean);
    if (!payload.length) return false;

    const removeOne = async (body) => {
      const response = await fetch(
        'https://www.myntra.com/gateway/v1/cart/default/remove?unselected=true',
        {
          method: 'PUT',
          credentials: 'include',
          cache: 'no-store',
          headers: {
            accept: 'application/json',
            'content-type': 'application/json',
          },
          body: JSON.stringify(body),
        },
      );
      return response.ok;
    };

    let ok = await removeOne(payload);
    if (!ok) {
      ok = true;
      for (const row of payload) {
        if (!(await removeOne([row]))) ok = false;
      }
    }
    if (!ok) return false;
    await new Promise((resolve) => setTimeout(resolve, 400));
  }
  const cart = await fetchCartJson();
  return Boolean(cart && (!cart.products?.length || Number(cart.count) === 0));
}

async function clearOneBagLine() {
  // Real confirm dialog only — not the bag-row "MOVE TO WISHLIST" label.
  if (removeModalOpen()) {
    return dismissRemoveModal();
  }

  const labeled = findByText(/^remove$/i);
  if (labeled) {
    press(labeled);
    await new Promise((resolve) => setTimeout(resolve, 800));
    if (removeModalOpen()) return dismissRemoveModal();
    return true;
  }

  const qty = qtyLabels()[0];
  if (!qty) return false;
  const closer = closeControlNear(qty);
  if (closer) {
    press(closer);
    await new Promise((resolve) => setTimeout(resolve, 800));
    if (removeModalOpen()) return dismissRemoveModal();
    return true;
  }

  press(qty);
  await new Promise((resolve) => setTimeout(resolve, 500));
  if (removeModalOpen()) return dismissRemoveModal();
  const removeOption = findByText(/^remove$/i);
  if (removeOption) {
    press(removeOption);
    await new Promise((resolve) => setTimeout(resolve, 800));
    if (removeModalOpen()) return dismissRemoveModal();
    return true;
  }
  return false;
}

async function clearBag() {
  // Primary path: Myntra's own cart remove API. DOM REMOVE clicks are often ignored
  // (untrusted events), which left Try it once stuck on "Confirming remove…".
  if (await clearBagViaApi()) {
    if (removeModalOpen() || !(bagIsEmpty() || bagUnitCount() === 0)) {
      location.assign(`https://www.myntra.com/checkout/cart?blinkclear=${Date.now()}`);
      return true;
    }
    return true;
  }

  let last = bagUnitCount();
  let stuckRounds = 0;
  for (let round = 0; round < 40; round += 1) {
    if (bagIsEmpty() || bagUnitCount() === 0) return true;

    if (removeModalOpen()) {
      banner('Confirming remove…');
      // API again while the confirm dialog is up — same stuck state users hit manually.
      if (await clearBagViaApi()) {
        location.assign(`https://www.myntra.com/checkout/cart?blinkclear=${Date.now()}`);
        return true;
      }
      await dismissRemoveModal();
      await new Promise((resolve) => setTimeout(resolve, 500));
      if (bagIsEmpty() || bagUnitCount() === 0) return true;
      if (removeModalOpen()) {
        stuckRounds += 1;
        await markPhaseRefresh();
        if (stuckRounds >= 12) {
          banner('Could not confirm REMOVE. Empty the bag, then tap Test my setup again.');
          return false;
        }
        continue;
      }
      stuckRounds = 0;
      await markPhaseRefresh();
      continue;
    }

    const before = bagUnitCount();
    const acted = await clearOneBagLine();
    await new Promise((resolve) => setTimeout(resolve, 800));
    if (removeModalOpen()) {
      stuckRounds = 0;
      await markPhaseRefresh();
      continue;
    }
    const after = bagUnitCount();
    if (!acted && (after == null || after === before)) {
      stuckRounds += 1;
      if (stuckRounds >= 6) {
        banner(`Could not remove a bag line (${before ?? '?'} left). Empty the bag, then tap Test my setup.`);
        return false;
      }
      await markPhaseRefresh();
      continue;
    }
    stuckRounds = 0;
    if (after != null && last != null && after < last) last = after;
    await markPhaseRefresh();
  }
  return bagIsEmpty() || bagUnitCount() === 0;
}

async function markPhaseRefresh() {
  const stored = await chrome.storage.local.get({ pendingCheckout: null });
  if (!stored.pendingCheckout) return;
  stored.pendingCheckout.expectAt = Date.now();
  await chrome.storage.local.set({ pendingCheckout: stored.pendingCheckout });
}

function readQtyFromCard(card) {
  if (!card) return null;
  const select = card.querySelector('select');
  if (select) {
    const fromSelect = Number(select.value);
    if (Number.isFinite(fromSelect) && fromSelect > 0) return fromSelect;
  }
  for (const node of card.querySelectorAll('div, span, button, p, label')) {
    if (node.closest('#tapworthy-blinkdeal, #tapworthy-blink-bar')) continue;
    if (node.childElementCount > 2) continue;
    const text = (node.innerText || '').replace(/\s+/g, ' ').trim();
    const exact = text.match(/^Qty\s*:\s*(\d+)$/i);
    if (exact) return Number(exact[1]);
  }
  const loose = (card.innerText || '').match(/\bQty\s*:\s*(\d+)/i);
  return loose ? Number(loose[1]) : null;
}

async function setBagQuantities(job) {
  for (const line of job.lines) {
    const wanted = Math.max(1, Math.floor(Number(line.quantity) || 1));
    const card = lineCard(line.productId);
    if (!card) continue;
    const select = card.querySelector('select');
    if (select) {
      select.value = String(wanted);
      select.dispatchEvent(new Event('input', { bubbles: true }));
      select.dispatchEvent(new Event('change', { bubbles: true }));
      await new Promise((resolve) => setTimeout(resolve, 500));
      continue;
    }
    for (let guard = 0; guard < 12; guard += 1) {
      const current = readQtyFromCard(card);
      if (current === wanted) break;
      // After "Add to bag", Myntra defaults to Qty 1. If we can't read qty, never mash +.
      // That was bumping 1 → 2 for a 5 g cap.
      if (current == null) {
        if (wanted === 1) break;
        break;
      }
      if (current > wanted) {
        const minus = [...card.querySelectorAll('button, div, span')].find((node) => {
          const text = (node.innerText || '').trim();
          return text === '−' || text === '-';
        });
        if (!minus) break;
        press(minus);
      } else if (current < wanted) {
        const plus = [...card.querySelectorAll('button, div, span')].find((node) => {
          const text = (node.innerText || '').trim();
          return text === '+' || text === '＋';
        });
        if (!plus) break;
        press(plus);
      }
      await new Promise((resolve) => setTimeout(resolve, 400));
    }
  }
}

/** If clear was incomplete or qty UI glitched, force bag units down to the pack size. */
async function ensurePackUnitCount(job) {
  const expected = job.lines.reduce((sum, line) => sum + Math.max(1, Math.floor(Number(line.quantity) || 1)), 0);
  for (let guard = 0; guard < 10; guard += 1) {
    const units = bagUnitCount();
    if (units == null || units <= expected) return units;
    const line = job.lines.find((item) => coinPresent(item)) || job.lines[0];
    const card = lineCard(line.productId);
    if (!card) return units;
    const current = readQtyFromCard(card);
    if (current != null && current > 1) {
      const minus = [...card.querySelectorAll('button, div, span')].find((node) => {
        const text = (node.innerText || '').trim();
        return text === '−' || text === '-';
      });
      if (!minus) return units;
      press(minus);
      await new Promise((resolve) => setTimeout(resolve, 400));
      continue;
    }
    return units;
  }
  return bagUnitCount();
}

async function cancelJob(message) {
  clearBanner();
  await chrome.storage.local.set({ pendingCheckout: null });
  if (message) banner(message, true);
}

async function markPhase(job, phase) {
  job.phase = phase;
  job.expectAt = Date.now();
  await chrome.storage.local.set({ pendingCheckout: job });
}

function userWentBack(job, step) {
  const phaseRank = PHASE_RANK[job.phase];
  const stepRank = PHASE_RANK[step];
  return phaseRank != null && stepRank != null && stepRank < phaseRank;
}

async function waitForBagUi(timeoutMs = 12000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (onLoginPage()) return false;
    if (bagUiReady()) return true;
    await new Promise((resolve) => setTimeout(resolve, 400));
  }
  return bagUiReady();
}

async function run() {
  const stored = await chrome.storage.local.get({ pendingCheckout: null });
  const job = stored.pendingCheckout;
  if (!job?.lines?.length) {
    clearBanner();
    return;
  }
  if (!jobCurrent(job)) {
    await cancelJob('Stopped. The practice run timed out — tap Test my setup again.');
    return;
  }

  if (onLoginPage()) {
    await cancelJob('Log in to Myntra in this browser, then tap Buy now again.');
    return;
  }

  // Affiliate hop lands here after redirect — then clear bag and drive to PhonePe.
  if (job.phase === 'affiliate') {
    const host = location.hostname.toLowerCase();
    const onMyntra = host === 'www.myntra.com' || host.endsWith('.myntra.com');
    if (!onMyntra) {
      banner('Opening your deal…');
      return;
    }
    banner('Deal opened. Clearing the bag…');
    await markPhase(job, 'clear');
    location.assign(`https://www.myntra.com/checkout/cart?blinkclear=${Date.now()}`);
    return;
  }

  const step = checkoutStep();
  const pendingLine = job.lines.find((line) => !line.added) || null;
  const onTarget = Boolean(pendingLine && onProductPage(pendingLine.productId));

  if (job.phase === 'clear') {
    // Stuck clear jobs were hijacking every new Myntra tab back to cart.
    const ageMs = Date.now() - Number(job.createdAt || job.expectAt || 0);
    const onHome = location.pathname === '/' || location.pathname === '';
    if (onHome && ageMs > 12_000) {
      await cancelJob('Stopped a stuck bag clear. Tap Test my setup when you want to run.');
      return;
    }
    if (step !== 'bag') {
      if (/\/checkout\/cart/i.test(location.href)) return;
      await markPhase(job, 'clear');
      location.assign('https://www.myntra.com/checkout/cart');
      return;
    }
    banner('Clearing the bag…');
    await markPhase(job, 'clear');
    const ready = await waitForBagUi();
    if (!ready) {
      if (ageMs > 45_000) {
        await cancelJob('Bag did not load. Tap Test my setup again.');
        return;
      }
      banner('Waiting for the bag to load…');
      return;
    }
    if (bagIsEmpty()) {
      await markPhase(job, 'add');
      location.assign(job.lines[0].url);
      return;
    }
    const empty = await clearBag();
    if (!empty) {
      if (bagIsEmpty()) {
        await markPhase(job, 'add');
        location.assign(job.lines[0].url);
        return;
      }
      await cancelJob('Could not clear the bag. Empty it, then tap Test my setup again.');
      return;
    }
    await markPhase(job, 'add');
    location.assign(job.lines[0].url);
    return;
  }

  if (step === 'other' && !onTarget) {
    await cancelJob('Stopped on an unexpected page. Tap Test my setup again from gold coin.');
    return;
  }
  if (userWentBack(job, step)) {
    await cancelJob('Stopped. You went back.');
    return;
  }

  if (job.phase === 'add') {
    if (!onTarget) {
      // Still on cart after clear, or navigation lost — do not driveToPhonePe (that cancelled the job).
      const target = pendingLine || job.lines[0];
      banner('Opening the coin page…');
      await markPhase(job, 'add');
      if (target?.url && !onProductPage(target.productId)) location.assign(target.url);
      return;
    }
    banner('Adding the gold coin…');
    const added = await addCurrentProduct();
    if (!added) {
      banner('Could not find Add to bag. Tap Test my setup again.', true);
      return;
    }
    pendingLine.added = true;
    const next = job.lines.find((line) => !line.added);
    if (next) {
      await markPhase(job, 'add');
      location.assign(next.url);
      return;
    }
    await markPhase(job, 'bag');
    location.assign('https://www.myntra.com/checkout/cart');
    return;
  }

  if (step === 'bag' && job.phase === 'bag' && !job.qtyFixed) {
    banner('Setting the gram quantity…');
    await setBagQuantities(job);
    await ensurePackUnitCount(job);
    job.qtyFixed = true;
    await markPhase(job, 'bag');
  }

  // Never run checkout driver during clear/add — it used to cancel the practice run on cart.
  if (
    (step === 'bag' || step === 'address' || step === 'payment')
    && (job.phase === 'bag' || job.phase === 'address' || job.phase === 'payment')
  ) {
    await driveToPhonePe(job);
  }
}

async function driveToPhonePe(job) {
  for (let attempt = 0; attempt < 18; attempt += 1) {
    const live = await chrome.storage.local.get({ pendingCheckout: null });
    if (!live.pendingCheckout?.lines?.length || !jobCurrent(live.pendingCheckout)) return;
    Object.assign(job, live.pendingCheckout);

    const where = checkoutStep();
    if (where === 'phonepe') {
      await chrome.storage.local.set({ pendingCheckout: null, blockedSkuIds: [] });
      banner('Stopped on the PhonePe QR. Scan it and pay yourself. Do not enter a PIN here.', true);
      return;
    }
    if (where === 'other') {
      await cancelJob();
      return;
    }
    if (userWentBack(job, where)) {
      await cancelJob('Stopped. You went back.');
      return;
    }

    if (where === 'bag') {
      if (job.phase !== 'bag') {
        await cancelJob();
        return;
      }
      const ready = await bagReady(job);
      if (!ready) return;
      banner('Placing the order…');
      clickByText(/^place order$/i);
      await new Promise((resolve) => setTimeout(resolve, 1600));
      if (checkoutStep() === 'address') {
        await markPhase(job, 'address');
        continue;
      }
      if (checkoutStep() === 'bag') {
        await markPhase(job, 'address');
        location.replace('https://www.myntra.com/checkout/address');
        return;
      }
    } else if (where === 'address') {
      if (job.phase === 'bag') await markPhase(job, 'address');
      if (job.phase !== 'address') {
        await cancelJob();
        return;
      }
      banner('Keeping the selected address…');
      clickByText(/^continue$/i);
      await new Promise((resolve) => setTimeout(resolve, 1600));
      if (checkoutStep() === 'payment') {
        await markPhase(job, 'payment');
        continue;
      }
      if (checkoutStep() === 'address') {
        await markPhase(job, 'payment');
        location.replace('https://www.myntra.com/checkout/payment');
        return;
      }
    } else if (where === 'payment') {
      if (job.phase === 'address') await markPhase(job, 'payment');
      if (job.phase !== 'payment') {
        await cancelJob();
        return;
      }
      banner('Opening UPI Scan & Pay…');
      if (!findByText(/^scan\s*&\s*pay$/i)) clickByText(/upi\s*\(pay via any app\)/i);
      else if (!job.payClicked && clickUpiPayNow()) {
        job.payClicked = true;
        job.expectAt = Date.now();
        await chrome.storage.local.set({ pendingCheckout: job });
      } else if (!job.payClicked) clickByText(/^scan\s*&\s*pay$/i);
    }

    await new Promise((resolve) => setTimeout(resolve, 900));
  }
  const where = checkoutStep();
  const stuck = where === 'bag'
    ? 'Place order did not open the address page.'
    : (where === 'address'
      ? 'Continue did not open payment.'
      : 'UPI Scan & Pay did not open the PhonePe QR. Press Pay Now yourself.');
  await cancelJob(stuck);
}

async function bagReady(job) {
  if (/not deliverable/i.test(pageText())) {
    const line = job.lines.find((item) => coinPresent(item)) || job.lines[0];
    const card = lineCard(line.productId);
    if (card) removeCard(card);
    banner(`The ${line.weightGrams} g coin does not deliver. Trying the next combination.`);
    chrome.runtime.sendMessage({
      type: 'DELIVERY_REJECTED',
      skuId: line.skuId,
      productId: line.productId,
      testRun: Boolean(job.skipCoupon),
      restartCheckout: true,
    });
    return false;
  }
  const missing = job.lines.find((line) => !coinPresent(line));
  if (missing) {
    banner('A chosen coin is not in the bag. Nothing else was added.', true);
    return false;
  }
  const expected = job.lines.reduce((sum, line) => sum + Math.max(1, Math.floor(Number(line.quantity) || 1)), 0);
  const units = bagUnitCount();
  if (units != null && units > expected) {
    banner('Too many coins in the bag — fixing quantity…');
    await ensurePackUnitCount(job);
    const fixed = bagUnitCount();
    if (fixed != null && fixed > expected) {
      banner('The bag still has extra quantity. Empty extras, then try again.', true);
      return false;
    }
  }
  const countMatch = pageText().match(/PRICE DETAILS\s*\((\d+)\s*Item/i);
  const count = countMatch ? Number(countMatch[1]) : null;
  if (count != null && count > job.lines.length) {
    banner('The bag has another item. Remove it before Place order.', true);
    return false;
  }
  if (!job.skipCoupon && !job.couponApplied) {
    const code = await applyCoupon(job.couponCode);
    if (!code) {
      banner('Blinkdeal did not apply — clearing the bag…');
      await clearBagViaApi();
      if (!(bagIsEmpty() || bagUnitCount() === 0)) {
        for (const line of job.lines) {
          const card = lineCard(line.productId);
          if (card) removeCard(card);
        }
      }
      await chrome.storage.local.set({ pendingCheckout: null });
      banner('Blinkdeal did not apply, so the coin was not kept in the bag.');
      return false;
    }
    job.couponApplied = true;
    job.couponCode = code;
    await chrome.storage.local.set({ pendingCheckout: job });
  }
  return true;
}

let checkoutRunning = false;
let seenUrl = location.href;

async function guardedRun() {
  if (checkoutRunning) return;
  const stored = await chrome.storage.local.get({ pendingCheckout: null });
  if (!stored.pendingCheckout?.lines?.length) {
    clearBanner();
    return;
  }
  if (!(await isCheckoutLeader())) return;
  checkoutRunning = true;
  try {
    await run();
  } finally {
    checkoutRunning = false;
  }
}

window.addEventListener('popstate', () => {
  void chrome.storage.local.get({ pendingCheckout: null }).then((stored) => {
    if (!stored.pendingCheckout?.lines?.length) return;
    void cancelJob('Stopped. You went back.');
  });
});

setInterval(() => {
  const changed = location.href !== seenUrl;
  if (changed) seenUrl = location.href;
  // Keep driving while a job is open even if the URL did not change (bag load / Place order waits).
  void chrome.storage.local.get({ pendingCheckout: null }).then((stored) => {
    if (changed || stored.pendingCheckout?.lines?.length) void guardedRun();
  });
}, 700);

void guardedRun();
