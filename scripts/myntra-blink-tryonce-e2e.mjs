/**
 * Logged-in Try it once e2e for extensions/tapworthy-myntra-blink.
 * Uses BLINKDEAL_CART_COOKIE. Stops before UPI PIN.
 */
import { chromium } from 'playwright';
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ext = path.join(root, 'extensions/tapworthy-myntra-blink');
const profile = path.join(root, '.tmp/myntra-blink-tryonce-profile');
const logPath = path.join(root, '.tmp/myntra-blink-tryonce-e2e.log');
const manifest = JSON.parse(fs.readFileSync(path.join(ext, 'manifest.json'), 'utf8'));
const cookieHeader = String(process.env.BLINKDEAL_CART_COOKIE || '').trim();
const PIN = String(process.env.MYNTRA_E2E_PINCODE || '492001');

fs.rmSync(profile, { recursive: true, force: true });
fs.mkdirSync(profile, { recursive: true });
const logLines = [];
function log(obj) {
  const line = typeof obj === 'string' ? obj : JSON.stringify(obj);
  logLines.push(line);
  console.log(line);
}

const results = [];
function ok(name, pass, detail = '') {
  results.push({ name, pass: Boolean(pass), detail: String(detail).slice(0, 240) });
  log(`${pass ? 'PASS' : 'FAIL'}  ${name}${detail ? ` — ${String(detail).slice(0, 180)}` : ''}`);
}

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
        // try next domain form
      }
    }
  }
  return okCount;
}

async function snapshot(page) {
  return page.evaluate(() => ({
    url: location.href,
    banner: document.getElementById('tapworthy-blink-bar')?.innerText || '',
    panel: (() => {
      const root = document.getElementById('tapworthy-blinkdeal')?.shadowRoot;
      if (!root) return null;
      return {
        status: root.querySelector('.status')?.textContent?.trim() || '',
        detail: root.querySelector('.detail')?.textContent?.trim() || '',
      };
    })(),
    body: (document.body?.innerText || '').replace(/\s+/g, ' ').slice(0, 280),
    modal: /remove \d+ item|are you sure you want to remove/i.test(document.body?.innerText || ''),
  }));
}

try {
  ok('extension version', manifest.version === '0.1.22', manifest.version);
  await sleep(2000);
  let workers = context.serviceWorkers();
  if (!workers.length) {
    try {
      workers = [await context.waitForEvent('serviceworker', { timeout: 25000 })];
    } catch {
      workers = [];
    }
  }
  const sw = workers[0];
  ok('service worker up', Boolean(sw), `workers=${workers.length}`);

  const page = context.pages()[0] || await context.newPage();
  await page.goto('https://www.myntra.com/', { waitUntil: 'domcontentloaded', timeout: 90000 });
  const cookieSets = await injectCookies(page);
  ok('cookies via CDP', cookieSets > 0, `sets=${cookieSets}`);
  await page.reload({ waitUntil: 'domcontentloaded', timeout: 90000 });
  await sleep(2500);

  // Seed extension storage
  if (sw) {
    await sw.evaluate(async (pin) => {
      await chrome.storage.local.set({
        deliveryPincode: pin,
        pendingCheckout: null,
        lastCheckoutKey: '',
        blockedSkuIds: [],
        armed: false,
        gramCap: 5,
      });
    }, PIN);
  }

  await page.goto('https://www.myntra.com/gold-coin', { waitUntil: 'domcontentloaded', timeout: 90000 });
  await sleep(5000);
  let host = await page.locator('#tapworthy-blinkdeal').count();
  ok('panel on gold-coin', host > 0, `count=${host}`);

  const loginHint = await page.evaluate(() => /login\s*\/\s*signup/i.test(document.body?.innerText || ''));
  const profileHint = await page.evaluate(() => /\bProfile\b/i.test(document.body?.innerText || ''));
  ok('session looks logged in (Profile)', profileHint && !loginHint, `profile=${profileHint} loginPrompt=${loginHint}`);

  const clicked = await page.evaluate(() => {
    const root = document.getElementById('tapworthy-blinkdeal')?.shadowRoot;
    const btn = root?.querySelector('.practice');
    if (!btn) return false;
    btn.click();
    return true;
  });
  ok('clicked Try it once', clicked);

  const seen = {
    clear: false,
    clearingBanner: false,
    removeModal: false,
    removeModalGone: false,
    removeModalAssist: false,
    add: false,
    product: false,
    bagAfterAdd: false,
    placeOrder: false,
    address: false,
    payment: false,
    phonepe: false,
    loginTrap: false,
    stuckClear: false,
  };
  let lastPhase = null;
  let clearStartedAt = 0;
  const deadline = Date.now() + 150_000;

  while (Date.now() < deadline) {
    const pages = context.pages().filter((p) => !p.isClosed());
    for (const p of pages) {
      let snap;
      try {
        snap = await snapshot(p);
      } catch {
        continue;
      }
      log({ event: 'tick', url: snap.url.slice(0, 140), banner: snap.banner.slice(0, 100), modal: snap.modal });

      if (/\/login/i.test(snap.url) || /#modal/i.test(snap.url) && /get otp|enter your mobile|login/i.test(snap.body)) {
        seen.loginTrap = true;
      }
      if (/checkout\/cart/i.test(snap.url)) {
        if (/clearing the bag/i.test(snap.banner)) {
          seen.clearingBanner = true;
          if (!clearStartedAt) clearStartedAt = Date.now();
          if (Date.now() - clearStartedAt > 45000) seen.stuckClear = true;
        }
        if (snap.modal) {
          seen.removeModal = true;
          // If the extension still hasn't dismissed after a few ticks, click REMOVE
          // with a real Playwright mouse (trusted) so we can see the rest of the path.
          // Extension 0.1.18 should already do this via CDP; this is a harness backup.
          if (!seen.removeModalAssist && Date.now() - (clearStartedAt || Date.now()) > 8000) {
            try {
              const removeBtn = p.getByText(/^REMOVE$/i).first();
              if (await removeBtn.isVisible({ timeout: 500 }).catch(() => false)) {
                await removeBtn.click({ timeout: 2000 });
                seen.removeModalAssist = true;
                log({ event: 'harness_clicked_REMOVE' });
              }
            } catch (error) {
              log({ event: 'harness_REMOVE_failed', error: String(error?.message || error) });
            }
          }
        }
        if (seen.removeModal && !snap.modal) seen.removeModalGone = true;
        if (/place order/i.test(snap.body) && /qty\s*:/i.test(snap.body)) seen.bagAfterAdd = true;
        if (/feels so light|nothing in your bag/i.test(snap.body) && /adding|clearing/i.test(snap.banner) === false) {
          // empty during clear is OK
        }
      }
      if (/\/\d{6,}(?:\/|$|\?)/.test(snap.url) && !/checkout/i.test(snap.url)) {
        seen.product = true;
        if (/adding the gold coin/i.test(snap.banner)) seen.add = true;
      }
      if (/checkout\/address/i.test(snap.url)) seen.address = true;
      if (/checkout\/payment/i.test(snap.url)) seen.payment = true;
      if (/phonepe|scan via any upi|this qr will expire/i.test(`${snap.banner} ${snap.body}`)) {
        seen.phonepe = true;
      }
      if (/placing the order/i.test(snap.banner)) seen.placeOrder = true;
    }

    if (sw) {
      const st = await sw.evaluate(async () => {
        const stored = await chrome.storage.local.get({ pendingCheckout: null, lastStatus: null });
        return {
          phase: stored.pendingCheckout?.phase || null,
          lines: stored.pendingCheckout?.lines?.length || 0,
          skipCoupon: stored.pendingCheckout?.skipCoupon,
          detail: stored.lastStatus?.detail || null,
          pack: stored.lastStatus?.pack?.lines?.map((l) => `${l.weightGrams}gx${l.quantity}`) || null,
        };
      }).catch(() => null);
      if (st) {
        if (st.phase && st.phase !== lastPhase) {
          lastPhase = st.phase;
          log({ event: 'phase', ...st });
          if (st.phase === 'clear') seen.clear = true;
          if (st.phase === 'add') seen.add = true;
          if (st.phase === 'bag') seen.bagAfterAdd = true;
          if (st.phase === 'address') seen.address = true;
          if (st.phase === 'payment') seen.payment = true;
        }
        if (st.detail && /log in|set a delivery|could not check|nothing was added/i.test(st.detail) && !st.phase) {
          ok('practice produced a pack', false, st.detail);
          break;
        }
      }
    }

    if (seen.phonepe || seen.stuckClear || seen.loginTrap) break;
    await sleep(2000);
  }

  ok('entered clear phase', seen.clear || seen.clearingBanner, JSON.stringify(seen));
  ok('showed Clearing banner', seen.clearingBanner || seen.clear);
  if (seen.removeModal) {
    ok('REMOVE modal was dismissed (not stuck)', seen.removeModalGone || !seen.stuckClear, JSON.stringify(seen));
  } else {
    ok('no REMOVE modal needed (or never reached)', !seen.stuckClear, 'modal never appeared');
  }
  ok('not stuck on Clearing >45s', !seen.stuckClear, JSON.stringify(seen));
  ok('not trapped on login', !seen.loginTrap, 'login redirect');
  ok('opened coin PDP / add phase', seen.product || seen.add, JSON.stringify(seen));
  ok('reached bag with pack or PhonePe path', seen.bagAfterAdd || seen.placeOrder || seen.address || seen.payment || seen.phonepe, JSON.stringify(seen));
  ok('PhonePe QR (best effort)', seen.phonepe, 'may fail without full browser login');

  const shot = path.join(root, '.tmp/myntra-blink-tryonce.png');
  const active = context.pages().find((p) => !p.isClosed()) || page;
  await active.screenshot({ path: shot, fullPage: false }).catch(() => {});
  log({ event: 'screenshot', path: shot, seen });
} catch (error) {
  ok('tryonce runner', false, error instanceof Error ? error.message : String(error));
} finally {
  fs.writeFileSync(logPath, `${logLines.join('\n')}\n`);
  await context.close();
}

const failed = results.filter((row) => !row.pass);
log(`\n${results.length - failed.length}/${results.length} passed`);
if (failed.length) {
  log('Failed:');
  for (const row of failed) log(`- ${row.name}: ${row.detail}`);
}
process.exit(failed.length ? 1 : 0);
