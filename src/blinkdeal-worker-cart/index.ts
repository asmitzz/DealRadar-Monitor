import { getEnv } from '@/lib/env';
import {
  detectBlinkDealTransition,
  isBlinkDealCode,
  parseBlinkDealCartResponse,
  type BlinkDealSnapshot,
} from '@/lib/blinkdeal';
import { buildBlinkDealExpiredMessage } from '@/lib/blinkdeal-notification';
import {
  BLINKDEAL_STATUS_SETTING_KEY,
  getBlinkDealAppStatus,
  nextBlinkDealAppStatus,
  setBlinkDealAppStatus,
  type BlinkDealAppStatus,
} from '@/lib/blinkdeal-status';

type PendingNtfyAlert = { message: string; title: string; tags: string };

const BLINKDEAL_CODES = ['BLINKDEAL6', 'BLINKDEAL8', 'BLINKDEAL60'] as const;
const NTFY_TOPIC = process.env.NTFY_TOPIC?.trim() || 'blinkdeal_alerts_7678';
const NTFY_URL = `https://ntfy.sh/${encodeURIComponent(NTFY_TOPIC)}`;
const NTFY_TIMEOUT_MS = 5000;
const POLL_MS = Math.max(1000, Number(process.env.BLINKDEAL_CART_POLL_INTERVAL_MS) || 10_000);
const ERROR_POLL_MS = Math.max(POLL_MS, Number(process.env.BLINKDEAL_CART_ERROR_POLL_INTERVAL_MS) || 5000);
const MAX_BACKOFF_MS = Math.max(ERROR_POLL_MS, Number(process.env.BLINKDEAL_CART_MAX_BACKOFF_MS) || 60_000);

const log = (event: string, fields: Record<string, unknown> = {}) =>
  console.log(JSON.stringify({ level: 'info', event, at: new Date().toISOString(), ...fields }));
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function summarizeJsonShape(value: unknown): Record<string, unknown> {
  if (Array.isArray(value)) {
    return { type: 'array', length: value.length, firstItem: value.length ? summarizeJsonShape(value[0]) : null };
  }
  if (value !== null && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    return {
      type: 'object',
      keys: Object.keys(record).slice(0, 30),
      fields: Object.fromEntries(
        Object.entries(record).slice(0, 15).map(([key, child]) => [
          key,
          Array.isArray(child) ? `array(${child.length})` : child === null ? 'null' : typeof child,
        ]),
      ),
    };
  }
  return { type: value === null ? 'null' : typeof value };
}

function blinkOnlySnapshot(snapshot: BlinkDealSnapshot): BlinkDealSnapshot {
  const couponCodes = snapshot.couponCodes.filter((code) => isBlinkDealCode(code));
  return {
    ...snapshot,
    active: couponCodes.length > 0,
    couponCodes,
  };
}

async function sendNtfyNotification(message: string, options: { title?: string; tags?: string } = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), NTFY_TIMEOUT_MS);
  try {
    const response = await fetch(NTFY_URL, {
      method: 'POST',
      signal: controller.signal,
      headers: {
        'Content-Type': 'text/plain; charset=utf-8',
        Title: options.title ?? 'Myntra BlinkDeal is LIVE!',
        Priority: 'urgent',
        Tags: options.tags ?? 'rotating_light,moneybag',
      },
      body: message,
    });
    const responseBody = await response.text();
    if (!response.ok) {
      throw new Error(`ntfy returned HTTP ${response.status}: ${responseBody.slice(0, 300)}`);
    }
  } finally {
    clearTimeout(timer);
  }
}

async function fetchCartCoupons(url: string, timeoutMs: number, cookie: string) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(url, {
      method: 'PUT',
      cache: 'no-store',
      signal: controller.signal,
      headers: {
        accept: 'application/json',
        'content-type': 'application/json',
        'x-myntra-public-endpoint': 'true',
        'user-agent': 'DealRadar/0.1 (+cart-only blinkdeal monitor)',
        cookie,
      },
      body: JSON.stringify(BLINKDEAL_CODES.map((code) => ({ code, type: 'coupon' }))),
    });
    const raw = await response.text();
    if (!response.ok) {
      const retryHeader = response.headers.get('retry-after');
      throw Object.assign(
        new Error(`Myntra coupon endpoint returned HTTP ${response.status}: ${raw.slice(0, 500)}`),
        {
          status: response.status,
          retryAfterSeconds: retryHeader ? Number(retryHeader) || undefined : undefined,
        },
      );
    }
    let payload: unknown;
    try {
      payload = JSON.parse(raw);
    } catch {
      throw new Error(`Myntra coupon endpoint returned invalid JSON: ${raw.slice(0, 500)}`);
    }
    const snapshot = blinkOnlySnapshot(parseBlinkDealCartResponse(payload));
    const rows = [
      ...(((payload as { applicableCoupons?: unknown[] }).applicableCoupons) || []),
      ...(((payload as { coupons?: unknown[] }).coupons) || []),
      ...(((payload as { potentialCoupons?: unknown[] }).potentialCoupons) || []),
    ] as Array<{ code?: string; status?: string; message?: string; description?: string }>;
    const blinkRows = rows
      .filter((row) => isBlinkDealCode(row.code))
      .map((row) => ({
        code: String(row.code || '').toUpperCase(),
        status: row.status || null,
        message: row.message || null,
        description: row.description || null,
      }));
    return {
      snapshot,
      responseStatus: response.status,
      responseShape: summarizeJsonShape(payload),
      blinkRows,
      cartCount: Number((payload as { count?: number }).count ?? 0),
    };
  } finally {
    clearTimeout(timer);
  }
}

function liveMessage(codes: string[]) {
  const list = codes.join(', ');
  return [
    `🟢 ${list} is LIVE`,
    '',
    'Detected via Myntra cart coupon apply (cart-only worker).',
    'Open gold coin bag on Myntra and confirm the discount before paying.',
    'https://www.myntra.com/gold-coin',
  ].join('\n');
}

function memoryFromAppStatus(stored: BlinkDealAppStatus) {
  return {
    status: stored.status,
    signature: stored.signature,
    couponCodes: stored.coupon_codes,
    activatedAt: stored.last_active ? Date.parse(stored.last_active) || null : null,
  };
}

async function main() {
  const env = getEnv();
  const cookie = env.BLINKDEAL_CART_COOKIE?.trim() || '';
  if (!cookie) {
    throw new Error('BLINKDEAL_CART_COOKIE is required for the cart-only Blinkdeal worker.');
  }

  let storedStatus = await getBlinkDealAppStatus();
  let previous = memoryFromAppStatus(storedStatus);

  log('blinkdeal_cart_worker_started', {
    cartApiUrl: env.BLINKDEAL_CART_API_URL,
    requestedCodes: BLINKDEAL_CODES,
    notificationProvider: 'ntfy',
    notificationTopic: NTFY_TOPIC,
    stateStore: 'app_settings',
    settingsKey: BLINKDEAL_STATUS_SETTING_KEY,
    database: true,
    publicPage: false,
    cookieConfigured: true,
    pollIntervalMs: POLL_MS,
    hydratedStatus: previous.status,
    hydratedLastActive: storedStatus.last_active,
  });

  let failures = 0;
  let pendingNtfyAlerts: PendingNtfyAlert[] = [];

  while (true) {
    const started = Date.now();
    let interval = POLL_MS;
    try {
      const cartResult = await fetchCartCoupons(
        env.BLINKDEAL_CART_API_URL,
        env.BLINKDEAL_TIMEOUT_MS,
        cookie,
      );
      const snapshot = cartResult.snapshot;
      const transition = detectBlinkDealTransition(previous, snapshot);
      const detectedCodes = snapshot.couponCodes.map((code) => code.toUpperCase());
      const checkedAt = new Date();

      if (transition === 'expired') {
        const liveMs = previous.activatedAt != null ? Math.max(0, checkedAt.getTime() - previous.activatedAt) : null;
        pendingNtfyAlerts.push({
          message: buildBlinkDealExpiredMessage(previous.couponCodes, liveMs),
          title: 'Myntra gold coupon ended',
          tags: 'red_circle',
        });
        log('blinkdeal_expired', { codes: previous.couponCodes, liveDurationMs: liveMs });
      } else if ((transition === 'activated' || transition === 'changed') && detectedCodes.length) {
        pendingNtfyAlerts.push({
          message: liveMessage(detectedCodes),
          title: transition === 'activated'
            ? 'Myntra gold coupon is LIVE!'
            : 'Myntra gold coupon changed',
          tags: 'rotating_light,moneybag',
        });
        log('blinkdeal_activation_detected', {
          codes: detectedCodes,
          transition,
          cartCount: cartResult.cartCount,
        });
      }

      const nextStatus = nextBlinkDealAppStatus(storedStatus, {
        active: snapshot.active,
        couponCodes: detectedCodes,
        signature: snapshot.signature,
        at: checkedAt,
      });
      await setBlinkDealAppStatus(nextStatus);
      storedStatus = nextStatus;
      previous = memoryFromAppStatus(storedStatus);
      failures = 0;
      interval = POLL_MS;

      let notificationStatus = 'not_triggered';
      if (pendingNtfyAlerts.length) {
        notificationStatus = 'pending';
        try {
          while (pendingNtfyAlerts.length) {
            const alert = pendingNtfyAlerts[0];
            await sendNtfyNotification(alert.message, { title: alert.title, tags: alert.tags });
            pendingNtfyAlerts.shift();
          }
          notificationStatus = 'sent';
          log('ntfy_notification_sent', { topic: NTFY_TOPIC });
        } catch (notificationError) {
          notificationStatus = 'retry_pending';
          log('ntfy_notification_failed', {
            topic: NTFY_TOPIC,
            error: notificationError instanceof Error ? notificationError.message : String(notificationError),
          });
        }
      }

      log('blinkdeal_check_succeeded', {
        path: 'cart_only',
        requestedCodes: BLINKDEAL_CODES,
        cart: {
          httpStatus: cartResult.responseStatus,
          count: cartResult.cartCount,
          active: snapshot.active,
          codes: detectedCodes,
          blinkRows: cartResult.blinkRows,
          responseShape: cartResult.responseShape,
        },
        active: snapshot.active,
        detectedCodes,
        transition,
        appStatus: storedStatus.status,
        lastActive: storedStatus.last_active,
        lastEndedAt: storedStatus.last_ended_at,
        notificationStatus,
        durationMs: Date.now() - started,
        nextCheckMs: interval,
      });
    } catch (caught) {
      failures += 1;
      const error = caught as Error & { status?: number; retryAfterSeconds?: number };
      interval = error.retryAfterSeconds
        ? error.retryAfterSeconds * 1000
        : Math.min(MAX_BACKOFF_MS, ERROR_POLL_MS * 2 ** Math.min(failures - 1, 4));
      log('blinkdeal_check_failed', {
        path: 'cart_only',
        requestedCodes: BLINKDEAL_CODES,
        error: error.message,
        status: error.status,
        failures,
        durationMs: Date.now() - started,
        nextCheckMs: interval,
      });
    }
    const elapsed = Date.now() - started;
    await sleep(Math.max(0, interval - elapsed));
  }
}

void main().catch((error) => {
  log('blinkdeal_cart_worker_fatal', {
    error: error instanceof Error ? error.message : String(error),
  });
  process.exitCode = 1;
});
