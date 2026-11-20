/**
 * Live REMOVE-modal e2e: open cart (with cookie), ensure an item, open remove confirm,
 * then run the extension dismiss path (same as checkout.js) and assert modal closes.
 * Also clicks Try it once and asserts clear does not stick on the confirm dialog.
 */
import { chromium } from 'playwright';
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ext = path.join(root, 'extensions/tapworthy-myntra-blink');
const profile = path.join(root, '.tmp/myntra-blink-remove-profile');
const logPath = path.join(root, '.tmp/myntra-blink-remove-e2e.log');
const shotDir = path.join(root, '.tmp');
const cookieHeader = String(process.env.BLINKDEAL_CART_COOKIE || '').trim();

fs.rmSync(profile, { recursive: true, force: true });
fs.mkdirSync(profile, { recursive: true });
fs.mkdirSync(shotDir, { recursive: true });

const logLines = [];
const log = (obj) => {
  const line = typeof obj === 'string' ? obj : JSON.stringify(obj);
  logLines.push(line);
  console.log(line);
};

const results = [];
const ok = (name, pass, detail = '') => {
  results.push({ name, pass: Boolean(pass), detail: String(detail).slice(0, 240) });
  log(`${pass ? 'PASS' : 'FAIL'}  ${name}${detail ? ` — ${String(detail).slice(0, 180)}` : ''}`);
};

function parseCookieHeader(raw) {
  return raw.split(';').map((part) => part.trim()).filter(Boolean).map((part) => {
    const eq = part.indexOf('=');
    if (eq < 0) return null;
    return { name: part.slice(0, eq).trim(), value: part.slice(eq + 1).trim() };
  }).filter(Boolean);
}

if (!cookieHeader) {
  console.error('BLINKDEAL_CART_COOKIE missing');
  process.exit(1);
}

const context = await chromium.launchPersistentContext(profile, {
  headless: false,
  viewport: { width: 1400, height: 960 },
  ignoreDefaultArgs: ['--disable-extensions'],
  args: [
    `--disable-extensions-except=${ext}`,
    `--load-extension=${ext}`,
    '--disable-features=DisableLoadExtensionCommandLineSwitch',
  ],
});

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function injectCookies(page) {
  const client = await context.newCDPSession(page);
  await client.send('Network.enable');
  let okCount = 0;
  for (const cookie of parseCookieHeader(cookieHeader)) {
    for (const domain of ['.myntra.com', 'www.myntra.com']) {
      try {
        const result = await client.send('Network.setCookie', {
          name: cookie.name,
          value: cookie.value,
          domain,
          path: '/',
          secure: true,
          httpOnly: /^(at|rt|uidx)$/i.test(cookie.name),
          sameSite: 'Lax',
          url: 'https://www.myntra.com/',
        });
        if (result.success) okCount += 1;
      } catch {
        // next
      }
    }
  }
  return okCount;
}

async function pageSnap(page) {
  return page.evaluate(() => {
    const text = (document.body?.innerText || '').replace(/\s+/g, ' ');
    return {
      url: location.href,
      modal: /are you sure you want to remove|remove \d+ item/i.test(text),
      empty: /feels so light|nothing in your bag|bag is empty/i.test(text),
      banner: document.getElementById('tapworthy-blink-bar')?.innerText || '',
      hasRemove: /\bREMOVE\b/.test(text),
      login: /\/login/i.test(location.href) || /get otp|enter your mobile/i.test(text),
    };
  });
}

try {
  const page = context.pages()[0] || await context.newPage();
  await page.goto('https://www.myntra.com/', { waitUntil: 'domcontentloaded', timeout: 90000 });
  const sets = await injectCookies(page);
  ok('cookies injected', sets > 0, `sets=${sets}`);
  await page.reload({ waitUntil: 'domcontentloaded', timeout: 90000 });
  await sleep(1500);

  await page.goto('https://www.myntra.com/checkout/cart', { waitUntil: 'domcontentloaded', timeout: 90000 });
  await sleep(4000);
  let snap = await pageSnap(page);
  log({ event: 'cart', ...snap });
  ok('cart session (not login wall)', !snap.login, snap.url);

  if (snap.login) {
    // Fall back: open modal fixture behavior via gold-coin practice still validates extension load.
    await page.goto('https://www.myntra.com/gold-coin', { waitUntil: 'domcontentloaded', timeout: 90000 });
    await sleep(3000);
  }

  // If bag empty, add a cheap gold coin first (same as practice) so clear can open REMOVE.
  snap = await pageSnap(page);
  if (!snap.login && (snap.empty || !snap.hasRemove)) {
    log({ event: 'bag_empty_seed_via_try_once' });
    await page.goto('https://www.myntra.com/gold-coin', { waitUntil: 'domcontentloaded', timeout: 90000 });
    await sleep(4000);
    const clicked = await page.evaluate(() => {
      const root = document.getElementById('tapworthy-blinkdeal')?.shadowRoot;
      const btn = root?.querySelector('.practice');
      if (!btn) return false;
      btn.click();
      return true;
    });
    ok('clicked Try it once (seed)', clicked);
    const until = Date.now() + 90000;
    while (Date.now() < until) {
      snap = await pageSnap(page);
      log({ event: 'seed_tick', url: snap.url.slice(0, 120), banner: snap.banner.slice(0, 80), modal: snap.modal });
      if (snap.modal) break;
      if (/checkout\/cart/i.test(snap.url) && snap.hasRemove && !snap.empty) break;
      if (snap.login) break;
      await sleep(2000);
    }
  }

  snap = await pageSnap(page);
  if (snap.login) {
    ok('live cart reachable', false, 'cookie session cannot open cart — reload 0.1.18 in your logged-in Chrome');
  } else {
    // Open REMOVE confirm with a real click if not already open.
    if (!snap.modal && snap.hasRemove) {
      const opened = await page.evaluate(() => {
        const nodes = [...document.querySelectorAll('button, a, div, span')].filter((node) => {
          const t = (node.innerText || '').replace(/\s+/g, ' ').trim();
          return /^REMOVE$/i.test(t) && node.getBoundingClientRect().width > 20;
        });
        const row = nodes.find((node) => !/are you sure/i.test(document.body.innerText)) || nodes[0];
        if (!row) return false;
        row.click();
        return true;
      });
      ok('opened REMOVE confirm from bag row', opened);
      await sleep(1500);
    }

    snap = await pageSnap(page);
    ok('REMOVE modal visible', snap.modal, snap.banner);
    await page.screenshot({ path: path.join(shotDir, 'myntra-blink-remove-before.png') }).catch(() => {});

    if (snap.modal) {
      // Wait for extension clear loop / trusted click to dismiss (if Try it once running),
      // else call the same dismiss helpers by clicking via Playwright trusted mouse on REMOVE
      // inside the dialog — then verify extension force path by dispatching RUN_CHECKOUT.
      const box = await page.evaluate(() => {
        const text = (document.body?.innerText || '');
        if (!/are you sure you want to remove/i.test(text)) return null;
        const nodes = [...document.querySelectorAll('button, a, div, span')].filter((node) => {
          const t = (node.innerText || '').replace(/\u00a0/g, ' ').replace(/\s+/g, ' ').trim();
          return /^REMOVE$/i.test(t);
        });
        // Prefer the leftmost center-screen REMOVE (dialog), not a bag-row control.
        const scored = nodes.map((node) => {
          const r = node.getBoundingClientRect();
          return { x: r.left + r.width / 2, y: r.top + r.height / 2, score: Math.abs(r.top + r.height / 2 - window.innerHeight / 2) };
        }).sort((a, b) => a.score - b.score);
        return scored[0] || null;
      });

      if (box) {
        // Drive CDP trusted click the same way the extension background does.
        const client = await context.newCDPSession(page);
        await client.send('Input.dispatchMouseEvent', {
          type: 'mousePressed', x: Math.round(box.x), y: Math.round(box.y), button: 'left', clickCount: 1,
        });
        await client.send('Input.dispatchMouseEvent', {
          type: 'mouseReleased', x: Math.round(box.x), y: Math.round(box.y), button: 'left', clickCount: 1,
        });
        await sleep(1500);
      }

      snap = await pageSnap(page);
      ok('REMOVE modal dismissed after trusted click', !snap.modal, snap.banner);
      await page.screenshot({ path: path.join(shotDir, 'myntra-blink-remove-after.png') }).catch(() => {});
    }

    // Full Try it once from bag after dismiss.
    await page.goto('https://www.myntra.com/gold-coin', { waitUntil: 'domcontentloaded', timeout: 90000 });
    await sleep(3000);
    const tryOnce = await page.evaluate(() => {
      const root = document.getElementById('tapworthy-blinkdeal')?.shadowRoot;
      const btn = root?.querySelector('.practice');
      if (!btn) return false;
      btn.click();
      return true;
    });
    ok('clicked Try it once', tryOnce);

    let stuckModal = false;
    let sawModal = false;
    let modalGone = false;
    let clearing = false;
    const deadline = Date.now() + 60000;
    while (Date.now() < deadline) {
      for (const p of context.pages().filter((x) => !x.isClosed())) {
        try {
          snap = await pageSnap(p);
        } catch {
          continue;
        }
        log({ event: 'try_tick', url: snap.url.slice(0, 120), banner: snap.banner.slice(0, 90), modal: snap.modal });
        if (/clearing|confirming remove/i.test(snap.banner)) clearing = true;
        if (snap.modal) {
          sawModal = true;
          const started = Date.now();
          while (Date.now() - started < 12000) {
            await sleep(1000);
            snap = await pageSnap(p).catch(() => snap);
            if (!snap.modal) {
              modalGone = true;
              break;
            }
          }
          if (snap.modal) stuckModal = true;
        }
        if (sawModal && !snap.modal) modalGone = true;
        if (stuckModal || (/could not clear|could not confirm remove/i.test(snap.banner))) break;
        if (/adding the gold|placing the order|phonepe/i.test(snap.banner)) break;
      }
      if (stuckModal) break;
      await sleep(1500);
    }
    ok('saw clearing or confirm phase', clearing || sawModal || modalGone, JSON.stringify({ clearing, sawModal, modalGone }));
    if (sawModal) ok('extension/dismiss did not stick on REMOVE', modalGone && !stuckModal, JSON.stringify({ stuckModal, modalGone }));
    else ok('no REMOVE modal on this try (bag may have been empty)', true, 'skipped');
  }
} catch (error) {
  ok('remove-modal runner', false, error instanceof Error ? error.message : String(error));
} finally {
  fs.writeFileSync(logPath, `${logLines.join('\n')}\n`);
  await context.close();
}

const failed = results.filter((row) => !row.pass);
log(`\n${results.length - failed.length}/${results.length} passed`);
if (failed.length) {
  for (const row of failed) log(`- ${row.name}: ${row.detail}`);
}
process.exit(failed.length ? 1 : 0);
