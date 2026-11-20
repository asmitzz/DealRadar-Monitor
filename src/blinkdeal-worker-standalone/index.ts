import { getEnv } from '@/lib/env';
import {
  detectBlinkDealTransition,
  mergeBlinkDealSnapshots,
  parseBlinkDealCartResponse,
  parseBlinkDealHtml,
  type BlinkDealSnapshot,
} from '@/lib/blinkdeal';
import {
  buildBlinkDealEndedTelegramMessage,
  prepareBlinkDealNotification,
  prepareBlinkDealTelegramLiveMessage,
} from '@/lib/blinkdeal-notification';
import { getTelegramConfig, sendTelegramMessage } from '@/lib/telegram';

type PendingTelegramAlert = { message: string };

const BLINKDEAL_CODES = ['BLINKDEAL6', 'BLINKDEAL8', 'BLINKDEAL60'] as const;

const log = (event: string, fields: Record<string, unknown> = {}) =>
  console.log(JSON.stringify({ level: 'info', event, at: new Date().toISOString(), ...fields }));
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

function summarizeJsonShape(value: unknown): Record<string, unknown> {
  if (Array.isArray(value)) return { type: 'array', length: value.length, firstItem: value.length ? summarizeJsonShape(value[0]) : null };
  if (value !== null && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    return {
      type: 'object', keys: Object.keys(record).slice(0, 30),
      fields: Object.fromEntries(Object.entries(record).slice(0, 15).map(([key, child]) => [key, Array.isArray(child) ? `array(${child.length})` : child === null ? 'null' : typeof child])),
    };
  }
  return { type: value === null ? 'null' : typeof value };
}

async function fetchPublicPage(url: string, timeoutMs: number) {
  const controller = new AbortController(); const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(url, { cache: 'no-store', signal: controller.signal, headers: { accept: 'text/html', 'user-agent': 'DealRadar/0.1 (+local monitoring; public page)' } });
    const html = await response.text();
    if (!response.ok) {
      const retryHeader = response.headers.get('retry-after');
      throw Object.assign(new Error(`Myntra public page returned HTTP ${response.status}: ${html.slice(0, 500)}`), { status: response.status, retryAfterSeconds: retryHeader ? Number(retryHeader) || undefined : undefined });
    }
    if (!html.trim()) throw new Error('Myntra public page returned empty HTML.');
    return html;
  } finally { clearTimeout(timer); }
}

async function fetchCartCoupons(url: string, timeoutMs: number, cookie?: string) {
  const controller = new AbortController(); const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(url, {
      method: 'PUT', cache: 'no-store', signal: controller.signal,
      headers: { accept: 'application/json', 'content-type': 'application/json', 'x-myntra-public-endpoint': 'true', 'user-agent': 'DealRadar/0.1 (+local coupon monitoring)', ...(cookie ? { cookie } : {}) },
      body: JSON.stringify(BLINKDEAL_CODES.map(code => ({ code, type: 'coupon' }))),
    });
    const raw = await response.text();
    if (!response.ok) {
      const retryHeader = response.headers.get('retry-after');
      throw Object.assign(new Error(`Myntra coupon endpoint returned HTTP ${response.status}: ${raw.slice(0, 500)}`), { status: response.status, retryAfterSeconds: retryHeader ? Number(retryHeader) || undefined : undefined });
    }
    let payload: unknown;
    try { payload = JSON.parse(raw); } catch { throw new Error(`Myntra coupon endpoint returned invalid JSON: ${raw.slice(0, 500)}`); }
    return { snapshot: parseBlinkDealCartResponse(payload), responseStatus: response.status, responseShape: summarizeJsonShape(payload) };
  } finally { clearTimeout(timer); }
}

async function main() {
  const env = getEnv();
  log('blinkdeal_standalone_worker_started', {
    source: env.BLINKDEAL_SOURCE_URL, cartApiEnabled: env.BLINKDEAL_CART_API_ENABLED,
    requestedCodes: BLINKDEAL_CODES, notificationProvider: 'telegram',
    telegramConfigured: Boolean(getTelegramConfig()),
    stateStore: 'memory', database: false,
  });

  let failures = 0;
  let pendingTelegramAlerts: PendingTelegramAlert[] = [];
  let previous: {
    status: 'inactive' | 'active';
    signature: string | null;
    couponCodes: string[];
    activatedAt: number | null;
  } = { status: 'inactive', signature: null, couponCodes: [], activatedAt: null };

  while (true) {
    const started = Date.now(); let interval = env.BLINKDEAL_POLL_INTERVAL_MS; let stage = 'public_page_fetch';
    try {
      let catalogue: BlinkDealSnapshot | null = null;
      let catalogueError: string | null = null;
      try {
        const html = await fetchPublicPage(env.BLINKDEAL_SOURCE_URL, env.BLINKDEAL_TIMEOUT_MS);
        stage = 'catalogue_parse';
        catalogue = parseBlinkDealHtml(html);
      } catch (caught) {
        catalogueError = caught instanceof Error ? caught.message : String(caught);
        if (!env.BLINKDEAL_CART_API_ENABLED) throw caught;
        log('blinkdeal_catalogue_unavailable', { error: catalogueError, fallback: 'cart_coupon_api' });
      }
      let cartResult: Awaited<ReturnType<typeof fetchCartCoupons>> | null = null;
      if (env.BLINKDEAL_CART_API_ENABLED) {
        stage = 'cart_coupon_fetch';
        cartResult = await fetchCartCoupons(env.BLINKDEAL_CART_API_URL, env.BLINKDEAL_TIMEOUT_MS, env.BLINKDEAL_CART_COOKIE);
      }
      stage = 'snapshot_merge';
      const snapshot: BlinkDealSnapshot = catalogue && cartResult
        ? mergeBlinkDealSnapshots(catalogue, cartResult.snapshot)
        : cartResult?.snapshot ?? catalogue!;
      const transition = detectBlinkDealTransition(previous, snapshot);
      const detectedCodes = snapshot.couponCodes.map(code => code.toUpperCase());
      if (transition === 'expired') {
        const liveMs = previous.activatedAt != null ? Math.max(0, Date.now() - previous.activatedAt) : null;
        pendingTelegramAlerts.push({ message: buildBlinkDealEndedTelegramMessage(liveMs) });
        log('blinkdeal_expired', { codes: previous.couponCodes, liveDurationMs: liveMs });
      } else if ((transition === 'activated' || transition === 'changed') && detectedCodes.length) {
        const notification = await prepareBlinkDealNotification(detectedCodes, snapshot.products);
        const message = await prepareBlinkDealTelegramLiveMessage(
          detectedCodes,
          snapshot.products,
          { spotRatePerGram: notification.spotRatePerGram },
        );
        pendingTelegramAlerts.push({ message });
        log('blinkdeal_activation_detected', {
          codes: detectedCodes,
          transition,
          eligibleProducts: snapshot.products.length,
          rankedDeals: notification.deals.length,
          skuCount: notification.skuCount,
          spotRatePerGram: notification.spotRatePerGram,
        });
      }
      previous = {
        status: snapshot.active ? 'active' : 'inactive',
        signature: snapshot.signature,
        couponCodes: detectedCodes,
        activatedAt: transition === 'activated'
          ? Date.now()
          : snapshot.active
            ? previous.activatedAt
            : null,
      };
      failures = 0;
      interval = snapshot.active ? env.BLINKDEAL_ACTIVE_POLL_INTERVAL_MS : env.BLINKDEAL_POLL_INTERVAL_MS;
      let notificationStatus = 'not_triggered';
      if (pendingTelegramAlerts.length) {
        notificationStatus = 'pending';
        if (!getTelegramConfig()) {
          notificationStatus = 'skipped';
          log('blinkdeal_telegram_skipped', { reason: 'telegram_not_configured' });
        } else {
          try {
            while (pendingTelegramAlerts.length) {
              const alert = pendingTelegramAlerts[0];
              await sendTelegramMessage({
                text: alert.message,
                parseMode: 'HTML',
                disableWebPagePreview: false,
              });
              pendingTelegramAlerts.shift();
            }
            notificationStatus = 'sent';
            log('blinkdeal_telegram_sent', {});
          } catch (notificationError) {
            notificationStatus = 'retry_pending';
            log('blinkdeal_telegram_failed', {
              error: notificationError instanceof Error ? notificationError.message : String(notificationError),
            });
          }
        }
      }
      log('blinkdeal_check_succeeded', {
        requestedCodes: BLINKDEAL_CODES,
        catalogue: catalogue
          ? { available: true, active: catalogue.active, codes: catalogue.couponCodes, products: catalogue.products.length }
          : { available: false, error: catalogueError },
        cart: cartResult ? { httpStatus: cartResult.responseStatus, active: cartResult.snapshot.active, codes: cartResult.snapshot.couponCodes, products: cartResult.snapshot.products.length, responseShape: cartResult.responseShape } : { enabled: false },
        active: snapshot.active, detectedCodes, eligibleProducts: snapshot.products.length, transition, notificationStatus,
        durationMs: Date.now() - started, nextCheckMs: interval,
      });
    } catch (caught) {
      failures++;
      const error = caught as Error & { status?: number; retryAfterSeconds?: number };
      interval = error.retryAfterSeconds ? error.retryAfterSeconds * 1000 : Math.min(env.BLINKDEAL_MAX_BACKOFF_MS, env.BLINKDEAL_ERROR_POLL_INTERVAL_MS * 2 ** Math.min(failures - 1, 5));
      log('blinkdeal_check_failed', { stage, requestedCodes: BLINKDEAL_CODES, error: error.message, status: error.status, failures, durationMs: Date.now() - started, nextCheckMs: interval });
    }
    await sleep(interval);
  }
}

void main().catch(error => {
  log('blinkdeal_standalone_worker_fatal', { error: error instanceof Error ? error.message : String(error) });
  process.exitCode = 1;
});
