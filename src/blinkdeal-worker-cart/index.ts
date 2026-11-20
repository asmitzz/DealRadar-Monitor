import { getEnv } from '@/lib/env';
import {
  detectBlinkDealTransition,
  isBlinkDealCode,
  parseBlinkDealCartResponse,
  type BlinkDealSnapshot,
} from '@/lib/blinkdeal';
import {
  BLINKDEAL_STATUS_SETTING_KEY,
  getBlinkDealAppStatus,
  nextBlinkDealAppStatus,
  setBlinkDealAppStatus,
  type BlinkDealAppStatus,
} from '@/lib/blinkdeal-status';
import { dispatchBlinkDealStatusTelegram } from '@/lib/blinkdeal-telegram';

const BLINKDEAL_CODES = ['BLINKDEAL6', 'BLINKDEAL8', 'BLINKDEAL60'] as const;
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
    ];
    const blinkRows = rows
      .filter((row): row is Record<string, unknown> => Boolean(row) && typeof row === 'object')
      .filter((row) => isBlinkDealCode(String((row as { code?: string }).code || '')))
      .map((row) => ({
        code: String((row as { code?: string }).code || '').toUpperCase(),
        status: (row as { status?: string }).status || null,
        description: (row as { description?: string }).description || null,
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
    notificationProvider: 'telegram',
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
        log('blinkdeal_expired', {
          codes: previous.couponCodes,
          liveDurationMs: previous.activatedAt != null
            ? Math.max(0, checkedAt.getTime() - previous.activatedAt)
            : null,
        });
      } else if ((transition === 'activated' || transition === 'changed') && detectedCodes.length) {
        log('blinkdeal_activation_detected', {
          codes: detectedCodes,
          transition,
          cartCount: cartResult.cartCount,
        });
      }

      const priorStatus = storedStatus;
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

      // Event: app_settings.blinkdeal_status transition → Telegram
      let notificationStatus = 'not_triggered';
      const telegram = await dispatchBlinkDealStatusTelegram({
        previous: priorStatus,
        next: nextStatus,
      });
      if (telegram.events.length) {
        if (telegram.sent > 0) notificationStatus = 'sent';
        else if (telegram.skipped.length) notificationStatus = 'skipped';
        else if (telegram.errors.length) notificationStatus = 'failed';
        log('blinkdeal_status_telegram', {
          events: telegram.events.map((event) => event.type),
          sent: telegram.sent,
          skipped: telegram.skipped,
          errors: telegram.errors,
        });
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
