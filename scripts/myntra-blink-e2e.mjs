import { chromium } from 'playwright';
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ext = path.join(root, 'extensions/tapworthy-myntra-blink');
const profile = path.join(root, '.tmp/myntra-blink-e2e-profile');
const manifest = JSON.parse(fs.readFileSync(path.join(ext, 'manifest.json'), 'utf8'));

fs.rmSync(profile, { recursive: true, force: true });
fs.mkdirSync(profile, { recursive: true });

const results = [];
function ok(name, pass, detail = '') {
  results.push({ name, pass: Boolean(pass), detail });
  console.log(`${pass ? 'PASS' : 'FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`);
}

const context = await chromium.launchPersistentContext(profile, {
  headless: false,
  viewport: { width: 1280, height: 900 },
  ignoreDefaultArgs: ['--disable-extensions'],
  args: [
    `--disable-extensions-except=${ext}`,
    `--load-extension=${ext}`,
    '--disable-features=DisableLoadExtensionCommandLineSwitch',
  ],
});

try {
  ok('extension version', manifest.version === '0.1.22', manifest.version);

  await new Promise((resolve) => setTimeout(resolve, 2000));
  let workers = context.serviceWorkers();
  if (!workers.length) {
    try {
      workers = [await context.waitForEvent('serviceworker', { timeout: 20000 })];
    } catch {
      workers = [];
    }
  }
  ok('extension service worker running', workers.length > 0, `workers=${workers.length}`);

  const page = context.pages()[0] || await context.newPage();
  await page.goto('https://www.myntra.com/gold-coin', { waitUntil: 'domcontentloaded', timeout: 60000 });
  await page.waitForTimeout(4000);

  const host = await page.locator('#tapworthy-blinkdeal').count();
  ok('panel host mounts on gold-coin', host > 0, `count=${host}`);

  let copy = null;
  if (host > 0) {
    copy = await page.evaluate(() => {
      const root = document.getElementById('tapworthy-blinkdeal')?.shadowRoot;
      if (!root) return null;
      return {
        title: root.querySelector('h1')?.textContent?.trim() || '',
        practice: root.querySelector('.practice')?.textContent?.trim() || '',
        unit: root.querySelector('.unit')?.textContent?.trim() || '',
        switchRole: root.querySelector('.switch')?.getAttribute('role') || '',
        grams: root.querySelector('#grams')?.value || '',
      };
    });
    ok('panel says Blinkdeal', /blinkdeal/i.test(copy?.title || ''), JSON.stringify(copy));
    ok('grams labeled g', copy?.unit === 'g', copy?.unit);
    ok('test my setup button present', /test my setup/i.test(copy?.practice || ''), copy?.practice);
    ok('watch switch present', copy?.switchRole === 'switch', copy?.switchRole);
    ok('default grams is 5', Number(copy?.grams) === 5, copy?.grams);
  }

  // Homepage must not show a stale checkout banner by itself.
  await page.goto('https://www.myntra.com/', { waitUntil: 'domcontentloaded', timeout: 60000 });
  await page.waitForTimeout(2500);
  const homeBanner = await page.locator('#tapworthy-blink-bar').count();
  const homeHost = await page.locator('#tapworthy-blinkdeal').count();
  ok('panel mounts on homepage', homeHost > 0, `count=${homeHost}`);
  ok('homepage has no checkout banner', homeBanner === 0, `banner=${homeBanner}`);

  // Bag fixture: Qty + X, no Remove text — the stuck clearing case.
  const bag = await context.newPage();
  await bag.setContent(`<!doctype html><html><body>
    <div id="bag">
      <div class="item">
        <div>BHIMA Floral 24K 999 Purity Gold Bar 5 gram</div>
        <div class="row">
          <span>Qty: 7</span>
          <button aria-label="Remove" class="close" type="button">X</button>
        </div>
        <div>Not deliverable at selected pincode</div>
      </div>
      <div class="item">
        <div>Kalyan Jewellers 24K 5 Gms</div>
        <div class="row">
          <span>Qty: 1</span>
          <button aria-label="Remove" class="close" type="button">X</button>
        </div>
      </div>
      <div>8/8 ITEMS SELECTED</div>
      <div>PRICE DETAILS</div>
      <button type="button">PLACE ORDER</button>
    </div>
    <script>
      document.querySelectorAll('.close').forEach((btn) => {
        btn.addEventListener('click', () => btn.closest('.item')?.remove());
      });
    </script>
  </body></html>`);

  const cleared = await bag.evaluate(async () => {
    function pageText() { return document.body?.innerText || ''; }
    function bagIsEmpty() {
      const text = pageText();
      if (/bag is empty|there are no items/i.test(text)) return true;
      const selected = text.match(/(\d+)\s*\/\s*(\d+)\s*ITEMS?\s*SELECTED/i);
      if (selected && Number(selected[2]) === 0) return true;
      if (!/Qty\s*:/i.test(text) && !/PLACE ORDER/i.test(text)) return true;
      return !document.querySelector('.item');
    }
    function qtyLabels() {
      return [...document.querySelectorAll('div, span, button, p')].filter((node) => {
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
        row = row.parentElement;
      }
      return null;
    }
    for (let i = 0; i < 10; i += 1) {
      if (bagIsEmpty()) return true;
      const qty = qtyLabels()[0];
      if (!qty) return false;
      const closer = closeControlNear(qty);
      if (!closer) return false;
      closer.click();
      await new Promise((r) => setTimeout(r, 50));
    }
    return bagIsEmpty();
  });
  ok('bag clear removes Qty:7 via X/aria-label', cleared, `items left=${await bag.locator('.item').count()}`);
  await bag.close();

  // Remove-confirm modal: must click REMOVE, not leave the dialog open.
  const modalPage = await context.newPage();
  await modalPage.setContent(`<!doctype html><html><body>
    <div id="bag">
      <div class="item"><span>Qty: 1</span><button type="button" id="x" aria-label="Remove">X</button></div>
      <div>1/1 ITEMS SELECTED</div>
      <div>PRICE DETAILS (1 Item)</div>
      <button type="button">PLACE ORDER</button>
    </div>
    <div id="dialog" hidden style="position:fixed;inset:20% 30%;background:#fff;padding:24px;z-index:9">
      <h2>Remove 1 item</h2>
      <p>Are you sure you want to remove 1 item from bag?</p>
      <button type="button" id="confirm">REMOVE</button>
      <button type="button" id="wish">MOVE TO WISHLIST</button>
    </div>
    <script>
      document.getElementById('x').onclick = () => { document.getElementById('dialog').hidden = false; };
      document.getElementById('confirm').onclick = () => {
        document.querySelector('.item')?.remove();
        document.getElementById('dialog').hidden = true;
        document.body.insertAdjacentHTML('beforeend', '<div>Hey, it feels so light! There is nothing in your bag.</div>');
      };
    </script>
  </body></html>`);
  const modalCleared = await modalPage.evaluate(async () => {
    function pageText() { return document.body?.innerText || ''; }
    function removeModalOpen() {
      return /remove \d+ item|are you sure you want to remove|move to wishlist/i.test(pageText());
    }
    function ownText(node) {
      return [...node.childNodes]
        .filter((child) => child.nodeType === Node.TEXT_NODE)
        .map((child) => String(child.textContent || '').trim())
        .filter(Boolean)
        .join(' ')
        .replace(/\s+/g, ' ')
        .trim();
    }
    function findRemoveConfirmButton() {
      const midY = window.innerHeight / 2;
      const scored = [];
      for (const node of document.querySelectorAll('button, a, [role="button"], div, span')) {
        const label = ownText(node) || (node.childElementCount === 0 ? (node.innerText || '').replace(/\s+/g, ' ').trim() : '');
        if (!/^(remove|yes|confirm)$/i.test(label)) continue;
        if (/move to wishlist/i.test(node.innerText || '') && (node.innerText || '').trim().length > 12) continue;
        const rect = node.getBoundingClientRect();
        if (rect.width < 28 || rect.height < 14) continue;
        scored.push({ node, score: Math.abs((rect.top + rect.height / 2) - midY) });
      }
      scored.sort((a, b) => a.score - b.score);
      return scored[0]?.node || null;
    }
    document.getElementById('x').click();
    await new Promise((r) => setTimeout(r, 50));
    if (!removeModalOpen()) return false;
    const confirm = findRemoveConfirmButton();
    if (!confirm) return false;
    confirm.click();
    await new Promise((r) => setTimeout(r, 50));
    return /feels so light|nothing in your bag/i.test(pageText()) && !removeModalOpen();
  });
  ok('remove modal confirm clicks REMOVE', modalCleared, `dialog=${await modalPage.locator('#dialog').getAttribute('hidden')}`);
  await modalPage.close();

  // Logged-out practice must not invent a PhonePe drive.
  await page.goto('https://www.myntra.com/gold-coin', { waitUntil: 'domcontentloaded', timeout: 60000 });
  await page.waitForTimeout(3000);
  await page.evaluate(() => {
    const root = document.getElementById('tapworthy-blinkdeal')?.shadowRoot;
    root?.querySelector('.practice')?.click();
  });
  await page.waitForTimeout(5000);
  const afterPractice = await page.evaluate(() => ({
    banner: document.getElementById('tapworthy-blink-bar')?.innerText || '',
    url: location.href,
  }));
  ok(
    'logged-out test my setup does not open PhonePe',
    !/phonepe|upi/i.test(afterPractice.url + afterPractice.banner),
    JSON.stringify(afterPractice).slice(0, 180),
  );
} catch (error) {
  ok('e2e runner', false, error instanceof Error ? error.message : String(error));
} finally {
  await context.close();
}

const failed = results.filter((row) => !row.pass);
console.log(`\n${results.length - failed.length}/${results.length} passed`);
if (failed.length) {
  console.log('Failed:');
  for (const row of failed) console.log(`- ${row.name}: ${row.detail}`);
}
process.exit(failed.length ? 1 : 0);
