/**
 * Polls Neon app_settings.blinkdeal_status every second.
 * When previous ≠ next → Telegram (LIVE Top 5 ExtraPe / ended).
 * Does not write status — remote cart worker is the sole writer.
 */
import {
  BLINKDEAL_STATUS_SETTING_KEY,
  getBlinkDealAppStatus,
} from '@/lib/blinkdeal-status';
import { blinkDealStatusEqual } from '@/lib/blinkdeal-status-events';
import {
  blinkdealTelegramAlertsEnabled,
  dispatchBlinkDealStatusTelegram,
} from '@/lib/blinkdeal-telegram';
import { deriveBlinkDealStatusEvents } from '@/lib/blinkdeal-status-events';
import { getTelegramConfig } from '@/lib/telegram';
import { sendNtfy } from '@/lib/ntfy';

const POLL_MS = Math.max(
  1000,
  Number.parseInt(String(process.env.BLINKDEAL_STATUS_NOTIFY_POLL_MS || '1000'), 10) || 1000,
);
const ERROR_POLL_MS = Math.max(
  POLL_MS,
  Number.parseInt(String(process.env.BLINKDEAL_STATUS_NOTIFY_ERROR_POLL_MS || '5000'), 10) || 5000,
);
const NTFY_EVERY_N_FAILURES = Math.max(
  1,
  Number.parseInt(String(process.env.BLINKDEAL_STATUS_NOTIFY_NTFY_EVERY_N || '5'), 10) || 5,
);

const log = (event: string, fields: Record<string, unknown> = {}) =>
  console.log(JSON.stringify({ level: 'info', event, at: new Date().toISOString(), ...fields }));
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function alertNtfy(title: string, failures: number, detail: string) {
  if (failures > 1 && failures % NTFY_EVERY_N_FAILURES !== 0) return;
  await sendNtfy({
    title,
    message: `failures=${failures}\n${detail.slice(0, 400)}`,
    priority: 4,
    tags: ['warning', 'blinkdeal'],
  });
}

async function main() {
  let previous = await getBlinkDealAppStatus();
  const telegramFfOn = blinkdealTelegramAlertsEnabled();
  log('blinkdeal_status_notify_started', {
    settingsKey: BLINKDEAL_STATUS_SETTING_KEY,
    pollIntervalMs: POLL_MS,
    telegramAlertsEnabled: telegramFfOn,
    telegramConfigured: Boolean(getTelegramConfig()),
    ntfyTopicConfigured: Boolean(String(process.env.NTFY_TOPIC || '').trim()),
    hydratedStatus: previous.status,
    hydratedCodes: previous.coupon_codes,
    hydratedSignature: previous.signature,
    note: telegramFfOn
      ? 'hydrated from DB — no notify on startup; previous advances only after successful Telegram (or intentional skip)'
      : 'FF_BLINKDEAL_TELEGRAM=off — status changes are logged only; no Telegram',
  });

  let failures = 0;
  let telegramFailStreak = 0;
  let lastHeartbeatAt = 0;

  while (true) {
    const started = Date.now();
    let interval = POLL_MS;
    try {
      const next = await getBlinkDealAppStatus();
      const changed = !blinkDealStatusEqual(previous, next);
      if (changed) {
        if (!blinkdealTelegramAlertsEnabled()) {
          const events = deriveBlinkDealStatusEvents(previous, next);
          log('blinkdeal_status_notify_telegram_ff_off', {
            previousStatus: previous.status,
            nextStatus: next.status,
            events: events.map((event) => event.type),
            codes: next.coupon_codes,
            lastActive: next.last_active,
            lastEndedAt: next.last_ended_at,
            note: 'Would have sent Telegram — FF_BLINKDEAL_TELEGRAM is off',
          });
          previous = next;
          telegramFailStreak = 0;
        } else {
          const telegram = await dispatchBlinkDealStatusTelegram({
            previous,
            next,
          });
          const dispatchOk = telegram.errors.length === 0;
          log('blinkdeal_status_notify_dispatched', {
            previousStatus: previous.status,
            nextStatus: next.status,
            events: telegram.events.map((event) => event.type),
            sent: telegram.sent,
            skipped: telegram.skipped,
            errors: telegram.errors,
            codes: next.coupon_codes,
            advancedCursor: dispatchOk,
          });
          if (dispatchOk) {
            // Intentional skips (e.g. telegram_not_configured) also advance — no retry loop.
            previous = next;
            telegramFailStreak = 0;
          } else {
            // Keep previous so the same transition retries next poll.
            telegramFailStreak += 1;
            log('blinkdeal_status_notify_telegram_retry', {
              telegramFailStreak,
              errors: telegram.errors,
            });
            await alertNtfy(
              'Blinkdeal Telegram notify failed',
              telegramFailStreak,
              telegram.errors.join('; '),
            );
          }
        }
      }
      failures = 0;
      // Quiet steady-state — log on change or ~60s heartbeat.
      if (changed || started - lastHeartbeatAt >= 60_000) {
        lastHeartbeatAt = started;
        log('blinkdeal_status_notify_tick', {
          status: next.status,
          changed,
          durationMs: Date.now() - started,
        });
      }
    } catch (caught) {
      failures += 1;
      interval = ERROR_POLL_MS;
      const error = caught instanceof Error ? caught.message : String(caught);
      log('blinkdeal_status_notify_failed', {
        error,
        failures,
        nextCheckMs: interval,
      });
      await alertNtfy('Blinkdeal status-notify error', failures, error);
    }
    const elapsed = Date.now() - started;
    await sleep(Math.max(0, interval - elapsed));
  }
}

void main().catch(async (error) => {
  const message = error instanceof Error ? error.message : String(error);
  log('blinkdeal_status_notify_fatal', { error: message });
  await sendNtfy({
    title: 'Blinkdeal status-notify fatal',
    message: message.slice(0, 400),
    priority: 5,
    tags: ['warning', 'blinkdeal'],
  });
  process.exitCode = 1;
});
