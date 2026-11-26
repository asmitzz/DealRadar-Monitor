/**
 * Polls app_settings.blinkdeal_status every second.
 * Status changes only → Telegram Live + End on BLINKDEAL_TELEGRAM_CHAT_ID.
 * ntfy is not used for BlinkDeal events (replaced by this channel).
 * Does not write status — cart worker / Android reporter write.
 */
import {
  BLINKDEAL_STATUS_SETTING_KEY,
  getBlinkDealAppStatus,
} from '@/lib/blinkdeal-status';
import { blinkDealStatusEqual } from '@/lib/blinkdeal-status-events';
import { deriveBlinkDealStatusEvents } from '@/lib/blinkdeal-status-events';
import {
  blinkdealTelegramAlertsEnabled,
  dispatchBlinkDealStatusTelegram,
  getBlinkDealTelegramChatId,
  sendBlinkDealTelegramRaw,
} from '@/lib/blinkdeal-telegram';
import { getTelegramConfig } from '@/lib/telegram';

const POLL_MS = Math.max(
  1000,
  Number.parseInt(String(process.env.BLINKDEAL_STATUS_NOTIFY_POLL_MS || '1000'), 10) || 1000,
);
const ERROR_POLL_MS = Math.max(
  POLL_MS,
  Number.parseInt(String(process.env.BLINKDEAL_STATUS_NOTIFY_ERROR_POLL_MS || '5000'), 10) || 5000,
);
const TG_EVERY_N_FAILURES = Math.max(
  1,
  Number.parseInt(String(process.env.BLINKDEAL_STATUS_NOTIFY_TG_EVERY_N || '5'), 10) || 5,
);

const log = (event: string, fields: Record<string, unknown> = {}) =>
  console.log(JSON.stringify({ level: 'info', event, at: new Date().toISOString(), ...fields }));
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function alertTelegram(title: string, failures: number, detail: string) {
  if (failures > 1 && failures % TG_EVERY_N_FAILURES !== 0) return;
  try {
    await sendBlinkDealTelegramRaw(
      `<b>${escapeHtml(title)}</b>\nfailures=${failures}\n${escapeHtml(detail.slice(0, 400))}`,
    );
  } catch {
    // swallow — avoid recursive notify loops
  }
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

async function main() {
  let previous = await getBlinkDealAppStatus();
  /** Dedupe Live Telegram per signature. */
  let liveTgSignature: string | null = previous.status === 'active' ? previous.signature : null;
  /** Dedupe End Telegram per ended window. */
  let endedTgKey: string | null =
    previous.status === 'inactive' && previous.last_ended_at
      ? `${previous.signature || 'none'}|${previous.last_ended_at}`
      : null;

  log('blinkdeal_status_notify_started', {
    settingsKey: BLINKDEAL_STATUS_SETTING_KEY,
    pollIntervalMs: POLL_MS,
    telegramAlertsEnabled: blinkdealTelegramAlertsEnabled(),
    telegramConfigured: Boolean(getTelegramConfig()?.botToken),
    blinkdealChatId: getBlinkDealTelegramChatId(),
    ntfyReplacedByTelegram: true,
    hydratedStatus: previous.status,
    hydratedCodes: previous.coupon_codes,
    hydratedSignature: previous.signature,
    hydratedProductCount: previous.products.length,
    note: 'BlinkDeal Live/End → Telegram channel only (ntfy removed from this path)',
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
        const events = deriveBlinkDealStatusEvents(previous, next);
        const becameLive = events.some((event) => event.type === 'activated' || event.type === 'changed');
        const ended = events.some((event) => event.type === 'ended');

        if (!blinkdealTelegramAlertsEnabled()) {
          log('blinkdeal_status_notify_telegram_skipped', {
            previousStatus: previous.status,
            nextStatus: next.status,
            events: events.map((event) => event.type),
            note: 'FF off or BlinkDeal chat/bot missing',
          });
          previous = next;
          if (becameLive) liveTgSignature = next.signature;
          if (ended) {
            liveTgSignature = null;
            endedTgKey = `${previous.signature || next.signature || 'none'}|${next.last_ended_at || ''}`;
          }
        } else {
          // Always dispatch on status change; helper derives Live/End messages.
          const shouldLive = becameLive && next.signature && next.signature !== liveTgSignature;
          const endKey = `${previous.signature || next.signature || 'none'}|${next.last_ended_at || ''}`;
          const shouldEnd = ended && endKey !== endedTgKey;

          if (shouldLive || shouldEnd) {
            const telegram = await dispatchBlinkDealStatusTelegram({ previous, next });
            const dispatchOk = telegram.errors.length === 0;
            log('blinkdeal_status_notify_telegram_dispatched', {
              notifyEvent: shouldLive ? 'Blinkdeal Live' : 'Blinkdeal End',
              chatId: telegram.chatId,
              previousStatus: previous.status,
              nextStatus: next.status,
              events: telegram.events.map((event) => event.type),
              sent: telegram.sent,
              skipped: telegram.skipped,
              errors: telegram.errors,
              codes: next.coupon_codes,
              productCount: next.products.length,
              advancedCursor: dispatchOk,
            });
            if (dispatchOk) {
              previous = next;
              telegramFailStreak = 0;
              if (shouldLive) {
                liveTgSignature = next.signature;
                endedTgKey = null;
              }
              if (shouldEnd) {
                liveTgSignature = null;
                endedTgKey = endKey;
              }
            } else {
              telegramFailStreak += 1;
              await alertTelegram(
                'Blinkdeal Telegram notify failed',
                telegramFailStreak,
                telegram.errors.join('; '),
              );
            }
          } else {
            previous = next;
          }
        }

        log('blinkdeal_status_notify_tick', {
          status: next.status,
          changed: true,
          telegramAlertsEnabled: blinkdealTelegramAlertsEnabled(),
          productCount: next.products.length,
          events: events.map((event) => event.type),
          durationMs: Date.now() - started,
        });
        lastHeartbeatAt = started;
      }

      failures = 0;
      if (!changed && started - lastHeartbeatAt >= 60_000) {
        lastHeartbeatAt = started;
        log('blinkdeal_status_notify_tick', {
          status: next.status,
          changed: false,
          telegramAlertsEnabled: blinkdealTelegramAlertsEnabled(),
          productCount: next.products.length,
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
      await alertTelegram('Blinkdeal status-notify error', failures, error);
    }
    const elapsed = Date.now() - started;
    await sleep(Math.max(0, interval - elapsed));
  }
}

void main().catch(async (error) => {
  const message = error instanceof Error ? error.message : String(error);
  log('blinkdeal_status_notify_fatal', { error: message });
  try {
    await sendBlinkDealTelegramRaw(
      `<b>Blinkdeal status-notify fatal</b>\n${escapeHtml(message.slice(0, 400))}`,
    );
  } catch {
    // ignore
  }
  process.exitCode = 1;
});
