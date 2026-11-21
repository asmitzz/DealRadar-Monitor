import { getEnv } from '@/lib/env';
import {
  blinkDealCodesOnlySnapshot,
  detectBlinkDealTransition,
  isBlinkDealCode,
  parseBlinkDealCartResponse,
} from '@/lib/blinkdeal';
import {
  BLINKDEAL_STATUS_SETTING_KEY,
  getBlinkDealAppStatus,
  nextBlinkDealAppStatus,
  setBlinkDealAppStatus,
  type BlinkDealAppStatus,
} from '@/lib/blinkdeal-status';
import { sendNtfy } from '@/lib/ntfy';

const BLINKDEAL_CODES = ['BLINKDEAL6', 'BLINKDEAL8', 'BLINKDEAL60'] as const;
const POLL_MS = Math.max(1000, Number(process.env.BLINKDEAL_CART_POLL_INTERVAL_MS) || 10_000);
const ERROR_POLL_MS = Math.max(POLL_MS, Number(process.env.BLINKDEAL_CART_ERROR_POLL_INTERVAL_MS) || 5000);
const MAX_BACKOFF_MS = Math.max(ERROR_POLL_MS, Number(process.env.BLINKDEAL_CART_MAX_BACKOFF_MS) || 60_000);
/** After this many consecutive poll failures, force blinkdeal_status → inactive (avoid stale LIVE). */
const STALE_AFTER_FAILURES = Math.max(
  1,
  Number.parseInt(String(process.env.BLINKDEAL_CART_STALE_AFTER_FAILURES || '3'), 10) || 3,
);
/** ntfy on 1st failure, then every Nth in the streak (avoid spam while still paging). */
const NTFY_EVERY_N_FAILURES = Math.max(
  1,
  Number.parseInt(String(process.env.BLINKDEAL_CART_NTFY_EVERY_N_FAILURES || '5'), 10) || 5,
);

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
    // Sole writer of app_settings.blinkdeal_status (remote desktop). BLINKDEAL* only.
    const snapshot = blinkDealCodesOnlySnapshot(parseBlinkDealCartResponse(payload));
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

function shouldNtfyFailure(failures: number): boolean {
  if (failures <= 1) return true;
  return failures % NTFY_EVERY_N_FAILURES === 0;
}

async function alertCartError(input: {
  title: string;
  error: string;
  failures: number;
  status?: number;
  nextCheckMs?: number;
}) {
  if (!shouldNtfyFailure(input.failures)) return;
  const ntfy = await sendNtfy({
    title: input.title,
    message: [
      input.error.slice(0, 400),
      input.status != null ? `HTTP ${input.status}` : null,
      `failures=${input.failures}`,
      input.nextCheckMs != null ? `nextCheckMs=${input.nextCheckMs}` : null,
    ].filter(Boolean).join('\n'),
    priority: 4,
    tags: ['warning', 'blinkdeal'],
  });
  log('blinkdeal_cart_ntfy', {
    ok: ntfy.ok,
    error: ntfy.error ?? null,
    failures: input.failures,
  });
}

async function forceInactiveOnStalePoll(input: {
  storedStatus: BlinkDealAppStatus;
  failures: number;
  error: string;
}): Promise<BlinkDealAppStatus> {
  if (input.failures < STALE_AFTER_FAILURES) return input.storedStatus;
  if (input.storedStatus.status !== 'active') return input.storedStatus;

  const nextStatus = nextBlinkDealAppStatus(input.storedStatus, {
    active: false,
    couponCodes: [],
    signature: input.storedStatus.signature,
    at: new Date(),
  });
  try {
    await setBlinkDealAppStatus(nextStatus);
  } catch (dbError) {
    log('blinkdeal_cart_stale_inactive_failed', {
      failures: input.failures,
      error: input.error.slice(0, 200),
      dbError: dbError instanceof Error ? dbError.message : String(dbError),
    });
    await sendNtfy({
      title: 'Blinkdeal cart stale-inactive DB failed',
      message: [
        `Could not force inactive after ${input.failures} poll failures.`,
        `poll: ${input.error.slice(0, 200)}`,
        `db: ${dbError instanceof Error ? dbError.message : String(dbError)}`.slice(0, 200),
      ].join('\n'),
      priority: 5,
      tags: ['warning', 'blinkdeal'],
    });
    // Keep looping — do not throw out of the poll catch (would exit the worker).
    return input.storedStatus;
  }
  log('blinkdeal_cart_stale_inactive', {
    failures: input.failures,
    staleAfterFailures: STALE_AFTER_FAILURES,
    previousStatus: input.storedStatus.status,
    error: input.error.slice(0, 200),
  });
  await sendNtfy({
    title: 'Blinkdeal cart → inactive (stale)',
    message: [
      `Forced inactive after ${input.failures} consecutive poll failures.`,
      input.error.slice(0, 300),
    ].join('\n'),
    priority: 4,
    tags: ['warning', 'blinkdeal'],
  });
  return nextStatus;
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
    notificationProvider: 'ntfy_errors_only',
    stateStore: 'app_settings',
    settingsKey: BLINKDEAL_STATUS_SETTING_KEY,
    database: true,
    publicPage: false,
    telegram: false,
    soleStatusWriter: true,
    cookieConfigured: true,
    pollIntervalMs: POLL_MS,
    staleAfterFailures: STALE_AFTER_FAILURES,
    ntfyEveryNFailures: NTFY_EVERY_N_FAILURES,
    ntfyTopicConfigured: Boolean(String(process.env.NTFY_TOPIC || '').trim()),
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

      const nextStatus = nextBlinkDealAppStatus(storedStatus, {
        active: snapshot.active,
        couponCodes: detectedCodes,
        signature: snapshot.signature,
        at: checkedAt,
      });
      try {
        await setBlinkDealAppStatus(nextStatus);
      } catch (dbError) {
        throw Object.assign(
          new Error(
            `app_settings write failed: ${dbError instanceof Error ? dbError.message : String(dbError)}`,
          ),
          { cause: dbError },
        );
      }
      storedStatus = nextStatus;
      previous = memoryFromAppStatus(storedStatus);
      failures = 0;
      interval = POLL_MS;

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
      await alertCartError({
        title: 'Blinkdeal cart worker error',
        error: error.message,
        failures,
        status: error.status,
        nextCheckMs: interval,
      });
      storedStatus = await forceInactiveOnStalePoll({
        storedStatus,
        failures,
        error: error.message,
      });
      previous = memoryFromAppStatus(storedStatus);
    }
    const elapsed = Date.now() - started;
    await sleep(Math.max(0, interval - elapsed));
  }
}

void main().catch(async (error) => {
  const message = error instanceof Error ? error.message : String(error);
  log('blinkdeal_cart_worker_fatal', { error: message });
  await alertCartError({
    title: 'Blinkdeal cart worker fatal',
    error: message,
    failures: 1,
  });
  process.exitCode = 1;
});
