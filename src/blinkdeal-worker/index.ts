
import { db } from '@/lib/db';
import { getEnv } from '@/lib/env';

import {
  mergeBlinkDealSnapshots,
  parseBlinkDealCartResponse,
  parseBlinkDealHtml,
} from '@/lib/blinkdeal';

import {
  heartbeat,
  recordBlinkDealFailure,
  recordBlinkDealSuccess,
  tryBlinkDealLock,
} from '@/lib/blinkdeal-repository';
import { prepareBlinkDealNotification } from '@/lib/blinkdeal-notification';

const BLINKDEAL_CODES = ['BLINKDEAL6', 'BLINKDEAL8'] as const;


const NTFY_TOPIC =
  process.env.NTFY_TOPIC?.trim() || 'blinkdeal_alerts_7678';

const NTFY_URL = `https://ntfy.sh/${encodeURIComponent(NTFY_TOPIC)}`;

const NTFY_TIMEOUT_MS = 5000;
const MAX_CONSECUTIVE_FAILURES = 5;

const log = (
  event: string,
  fields: Record<string, unknown> = {},
) => {
  console.log(
    JSON.stringify({
      level: 'info',
      event,
      at: new Date().toISOString(),
      ...fields,
    }),
  );
};

let stopRequested = false;
process.on('SIGTERM', () => { stopRequested = true; });
process.on('SIGINT', () => { stopRequested = true; });

const sleep = (ms: number) => {
  const step = 500;
  let remaining = ms;
  return new Promise<void>((resolve) => {
    const tick = () => {
      if (stopRequested || remaining <= 0) {
        resolve();
        return;
      }
      const wait = Math.min(step, remaining);
      remaining -= wait;
      setTimeout(tick, wait);
    };
    tick();
  });
};

function summarizeJsonShape(value: unknown): Record<string, unknown> {
  if (Array.isArray(value)) {
    return {
      type: 'array',
      length: value.length,
      firstItem:
        value.length > 0
          ? summarizeJsonShape(value[0])
          : null,
    };
  }

  if (value !== null && typeof value === 'object') {
    const record = value as Record<string, unknown>;

    return {
      type: 'object',
      keys: Object.keys(record).slice(0, 30),
      fields: Object.fromEntries(
        Object.entries(record)
          .slice(0, 15)
          .map(([key, child]) => [
            key,
            Array.isArray(child)
              ? `array(${child.length})`
              : child === null
                ? 'null'
                : typeof child,
          ]),
      ),
    };
  }

  return {
    type: value === null ? 'null' : typeof value,
  };
}

// Send a push notification to ntfy.
async function sendNtfyNotification(
  message: string,
  options: { title?: string; tags?: string } = {},
): Promise<void> {
  const controller = new AbortController();

  const timer = setTimeout(
    () => controller.abort(),
    NTFY_TIMEOUT_MS,
  );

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
      throw new Error(
        `ntfy returned HTTP ${response.status}: ${responseBody.slice(0, 300)}`,
      );
    }
  } finally {
    clearTimeout(timer);
  }
}

function buildFailureMessage(
  stage: string,
  error: string,
  failureNumber: number,
): string {
  const stopped = failureNumber >= MAX_CONSECUTIVE_FAILURES;
  return [
    '⚠️ MYNTRA BLINKDEAL MONITOR FAILED',
    '',
    `Failure: ${failureNumber}/${MAX_CONSECUTIVE_FAILURES}`,
    `Stage: ${stage}`,
    `Error: ${error.slice(0, 300)}`,
    stage === 'cart_coupon_fetch'
      ? 'Action: Check and refresh BLINKDEAL_CART_COOKIE.'
      : 'Action: Check the worker logs and Myntra availability.',
    stopped
      ? 'Worker stopped after 5 consecutive failures. Restart it after fixing the issue.'
      : 'The worker will retry automatically.',
  ].join('\n');
}

async function fetchPublicPage(
  url: string,
  timeoutMs: number,
) {
  const controller = new AbortController();

  const timer = setTimeout(
    () => controller.abort(),
    timeoutMs,
  );

  try {
    const response = await fetch(url, {
      cache: 'no-store',
      signal: controller.signal,
      headers: {
        accept: 'text/html',
        'user-agent':
          'DealRadar/0.1 (+local monitoring; public page)',
      },
    });

    const html = await response.text();

    if (!response.ok) {
      const retryHeader = response.headers.get('retry-after');

      const error = Object.assign(
        new Error(
          `Myntra public page returned HTTP ${response.status}: ${html.slice(0, 500)}`,
        ),
        {
          status: response.status,
          retryAfterSeconds: retryHeader
            ? Number(retryHeader) || undefined
            : undefined,
        },
      );

      throw error;
    }

    if (!html.trim()) {
      throw new Error('Myntra public page returned empty HTML.');
    }

    return html;
  } finally {
    clearTimeout(timer);
  }
}

async function fetchCartCoupons(
  url: string,
  timeoutMs: number,
  cookie?: string,
) {
  const controller = new AbortController();

  const timer = setTimeout(
    () => controller.abort(),
    timeoutMs,
  );

  try {
    const response = await fetch(url, {
      method: 'PUT',
      cache: 'no-store',
      signal: controller.signal,

      headers: {
        accept: 'application/json',
        'content-type': 'application/json',
        'x-myntra-public-endpoint': 'true',
        'user-agent':
          'DealRadar/0.1 (+local coupon monitoring)',
        ...(cookie ? { cookie } : {}),
      },

      body: JSON.stringify(
        BLINKDEAL_CODES.map((code) => ({
          code,
          type: 'coupon',
        })),
      ),
    });

    const raw = await response.text();

    if (!response.ok) {
      const retryHeader = response.headers.get('retry-after');

      throw Object.assign(
        new Error(
          `Myntra coupon endpoint returned HTTP ${response.status}: ${raw.slice(0, 500)}`,
        ),
        {
          status: response.status,
          retryAfterSeconds: retryHeader
            ? Number(retryHeader) || undefined
            : undefined,
        },
      );
    }

    let payload: unknown;

    try {
      payload = JSON.parse(raw);
    } catch {
      throw new Error(
        `Myntra coupon endpoint returned invalid JSON: ${raw.slice(0, 500)}`,
      );
    }

    const snapshot = parseBlinkDealCartResponse(payload);

    return {
      snapshot,
      responseStatus: response.status,
      responseShape: summarizeJsonShape(payload),
    };
  } finally {
    clearTimeout(timer);
  }
}

async function main() {
  const env = getEnv();

  const lockClient = await db.connect();

  if (!(await tryBlinkDealLock(lockClient))) {
    console.error(
      'Another BLINKDEAL worker owns the database lock.',
    );

    lockClient.release();
    await db.end();
    return;
  }

  log('blinkdeal_worker_started', {
    source: env.BLINKDEAL_SOURCE_URL,
    cartApiEnabled: env.BLINKDEAL_CART_API_ENABLED,
    requestedCodes: BLINKDEAL_CODES,
    notificationProvider: 'ntfy',
    notificationTopic: NTFY_TOPIC,
  });

  let failures = 0;

  // Keep a pending activation alert until ntfy successfully accepts it.
  let pendingNtfyAlert: string | null = null;

  while (!stopRequested) {
    const started = Date.now();

    let interval = env.BLINKDEAL_POLL_INTERVAL_MS;
    let stage = 'heartbeat';

    try {
      // 1. Maintain worker lock
      await heartbeat(lockClient);

      // 2. Fetch Myntra gold catalogue
      stage = 'public_page_fetch';

      const html = await fetchPublicPage(
        env.BLINKDEAL_SOURCE_URL,
        env.BLINKDEAL_TIMEOUT_MS,
      );

      // 3. Parse catalogue snapshot
      stage = 'catalogue_parse';

      const catalogue = parseBlinkDealHtml(html);

      // 4. Fetch coupon API response
      let cartResult: Awaited<
        ReturnType<typeof fetchCartCoupons>
      > | null = null;

      if (env.BLINKDEAL_CART_API_ENABLED) {
        stage = 'cart_coupon_fetch';

        cartResult = await fetchCartCoupons(
          env.BLINKDEAL_CART_API_URL,
          env.BLINKDEAL_TIMEOUT_MS,
          env.BLINKDEAL_CART_COOKIE,
        );
      }

      // 5. Merge catalogue and cart snapshots
      stage = 'snapshot_merge';

      const snapshot = cartResult
        ? mergeBlinkDealSnapshots(
            catalogue,
            cartResult.snapshot,
          )
        : catalogue;

      // 6. Persist successful snapshot
      stage = 'database_record';

      const durationMs = Date.now() - started;

      const transition = await recordBlinkDealSuccess(
        snapshot,
        durationMs,
      );

      failures = 0;

      interval = snapshot.active
        ? env.BLINKDEAL_ACTIVE_POLL_INTERVAL_MS
        : env.BLINKDEAL_POLL_INTERVAL_MS;

      // 7. Identify actual BlinkDeal coupon codes
      const detectedCodes = snapshot.couponCodes
        .map((code) => code.toUpperCase())
        .filter((code) =>
          (BLINKDEAL_CODES as readonly string[]).includes(code),
        );

      // 8. Queue notification only on a new active transition.
      // Assumes recordBlinkDealSuccess returns null when unchanged.
      const activationDetected =
        Boolean(transition) &&
        snapshot.active &&
        detectedCodes.length > 0;

      if (activationDetected) {
        const notification = await prepareBlinkDealNotification(
          detectedCodes,
          snapshot.products,
        );
        pendingNtfyAlert = notification.message;

        log('blinkdeal_activation_detected', {
          codes: detectedCodes,
          eligibleProducts: snapshot.products.length,
          rankedDeals: notification.deals.length,
          affiliateLinksGenerated: notification.deals.filter((deal) => deal.affiliateConverted).length,
          affiliateFailures: notification.deals
            .filter((deal) => !deal.affiliateConverted)
            .map((deal) => ({ productId: deal.product.productId, error: deal.affiliateError })),
        });
      }

      // 9. Deliver pending notification.
      // Notification errors must never stop the monitoring worker.
      let notificationStatus = 'not_triggered';

      if (pendingNtfyAlert) {
        notificationStatus = 'pending';

        try {
          await sendNtfyNotification(pendingNtfyAlert);

          pendingNtfyAlert = null;
          notificationStatus = 'sent';

          log('ntfy_notification_sent', {
            topic: NTFY_TOPIC,
          });
        } catch (notificationError) {
          notificationStatus = 'retry_pending';

          log('ntfy_notification_failed', {
            topic: NTFY_TOPIC,
            error:
              notificationError instanceof Error
                ? notificationError.message
                : String(notificationError),
          });
        }
      }

      // 10. Detailed structured logging
      log('blinkdeal_check_succeeded', {
        requestedCodes: BLINKDEAL_CODES,

        catalogue: {
          active: catalogue.active,
          codes: catalogue.couponCodes,
          products: catalogue.products.length,
        },

        cart: cartResult
          ? {
              httpStatus: cartResult.responseStatus,
              active: cartResult.snapshot.active,
              codes: cartResult.snapshot.couponCodes,
              products: cartResult.snapshot.products.length,
              responseShape: cartResult.responseShape,
            }
          : {
              enabled: false,
            },

        active: snapshot.active,
        detectedCodes,
        eligibleProducts: snapshot.products.length,

        transition,
        notificationStatus,

        durationMs: Date.now() - started,
        nextCheckMs: interval,
      });

    } catch (caught) {
      failures++;

      const error = caught as Error & {
        status?: number;
        retryAfterSeconds?: number;
      };

      const durationMs = Date.now() - started;

      try {
        await recordBlinkDealFailure(
          `${stage}: ${error.message}`,
          durationMs,
          error.status,
        );
      } catch (dbError) {
        log('blinkdeal_failure_record_failed', {
          error:
            dbError instanceof Error
              ? dbError.message
              : String(dbError),
        });
      }

      interval = error.retryAfterSeconds
        ? error.retryAfterSeconds * 1000
        : Math.min(
            env.BLINKDEAL_MAX_BACKOFF_MS,
            env.BLINKDEAL_ERROR_POLL_INTERVAL_MS *
              2 ** Math.min(failures - 1, 5),
          );

      log('blinkdeal_check_failed', {
        stage,
        requestedCodes: BLINKDEAL_CODES,
        error: error.message,
        status: error.status,
        failures,
        durationMs,
        nextCheckMs: interval,
      });

      try {
        await sendNtfyNotification(
          buildFailureMessage(stage, error.message, failures),
          {
            title: `BlinkDeal monitor failed (${failures}/${MAX_CONSECUTIVE_FAILURES})`,
            tags: 'warning,rotating_light',
          },
        );

        log('blinkdeal_failure_notification_sent', {
          topic: NTFY_TOPIC,
          failures,
        });
      } catch (notificationError) {
        log('blinkdeal_failure_notification_failed', {
          topic: NTFY_TOPIC,
          failures,
          error:
            notificationError instanceof Error
              ? notificationError.message
              : String(notificationError),
        });
      }

      if (failures >= MAX_CONSECUTIVE_FAILURES) {
        log('blinkdeal_worker_stopped_after_failures', {
          failures,
          lastStage: stage,
          lastError: error.message,
        });
        break;
      }
    }

    if (stopRequested) break;
    await sleep(interval);
  }

  log('blinkdeal_worker_stopped', { reason: stopRequested ? 'signal' : 'failures' });

  lockClient.release();
  await db.end();
}

void main().catch(async (error) => {
  log('blinkdeal_worker_fatal', {
    error:
      error instanceof Error
        ? error.message
        : String(error),
  });

  await db.end();
  process.exitCode = 1;
});
