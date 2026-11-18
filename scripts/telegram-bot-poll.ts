/**
 * Local Telegram callback listener for Manual SuperCoins "View locations".
 * Keeps getUpdates polling so channel button clicks work without a public webhook.
 */
import { getEnv } from '../src/lib/env';
import {
  handleManualSupercoinPinsCallback,
  type TelegramUpdate,
} from '../src/lib/manual-supercoin-telegram-pins';
import { answerTelegramCallbackQuery } from '../src/lib/telegram';
import { TELEGRAM_POLL_PID_FILE } from '../src/lib/telegram-poll-process';
import { db } from '../src/lib/db';
import { execFileSync } from 'node:child_process';
import { mkdirSync, unlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';

function writePollPid() {
  mkdirSync(path.dirname(TELEGRAM_POLL_PID_FILE), { recursive: true });
  writeFileSync(TELEGRAM_POLL_PID_FILE, String(process.pid));
}

function clearPollPid() {
  try { unlinkSync(TELEGRAM_POLL_PID_FILE); } catch { /* already gone */ }
}

/** Other real poll loops (tsx loader workers), excluding this process. */
function otherLoaderPollPids() {
  try {
    const out = execFileSync('ps', ['-ax', '-o', 'pid=,command='], { encoding: 'utf8' });
    const pids: number[] = [];
    for (const line of out.split('\n')) {
      if (!line.includes('loader.mjs') || !line.includes('telegram-bot-poll.ts')) continue;
      const pid = Number(line.trim().split(/\s+/)[0]);
      if (pid > 0 && pid !== process.pid) pids.push(pid);
    }
    return pids;
  } catch {
    return [];
  }
}

function assertSinglePoller() {
  const others = otherLoaderPollPids();
  if (others.length === 0) return;
  throw new Error(`Another telegram-bot-poll is already running (pids: ${others.join(', ')}). Stop it first.`);
}

function sleep(ms: number) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

async function telegramCall(method: string, payload: Record<string, unknown> = {}) {
  const token = getEnv().TELEGRAM_BOT_TOKEN;
  if (!token) throw new Error('TELEGRAM_BOT_TOKEN is not configured');
  const response = await fetch(`https://api.telegram.org/bot${token}/${method}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(60_000),
  });
  const body = await response.json() as { ok?: boolean; description?: string; result?: unknown };
  if (!response.ok || !body.ok) {
    throw new Error(body.description ?? `Telegram ${method} failed`);
  }
  return body.result;
}

async function main() {
  assertSinglePoller();
  writePollPid();
  process.on('SIGTERM', () => { clearPollPid(); process.exit(0); });
  process.on('SIGINT', () => { clearPollPid(); process.exit(0); });

  // Ensure polling mode: clear any previous webhook.
  for (let attempt = 1; attempt <= 5; attempt += 1) {
    try {
      await telegramCall('deleteWebhook', { drop_pending_updates: false });
      break;
    } catch (error) {
      console.error(JSON.stringify({
        event: 'telegram_delete_webhook_failed',
        attempt,
        error: error instanceof Error ? error.message : String(error),
      }));
      if (attempt === 5) throw error;
      await sleep(2000 * attempt);
    }
  }

  console.log(JSON.stringify({ event: 'telegram_poll_started', pid: process.pid }));

  let offset = 0;
  for (;;) {
    try {
      const updates = await telegramCall('getUpdates', {
        offset,
        timeout: 25,
        allowed_updates: ['callback_query'],
      }) as TelegramUpdate[];
      // Do not await View locations handlers here — a full 144-pin pass can take
      // ~60s and would leave every other user stuck on "Fetching…" in the queue.
      for (const update of updates ?? []) {
        if (typeof update.update_id === 'number') offset = update.update_id + 1;
        const callbackQueryId = update.callback_query?.id;
        void handleManualSupercoinPinsCallback(update)
          .then(async result => {
            if (result.handled) {
              console.log(JSON.stringify({ event: 'telegram_callback_handled', ...result }));
              return;
            }
            // Unparsed / foreign buttons used to leave the client spinning with no toast.
            if (callbackQueryId) {
              console.log(JSON.stringify({
                event: 'telegram_callback_unhandled',
                data: update.callback_query?.data ?? null,
                sourceMessageId: update.callback_query?.message?.message_id ?? null,
              }));
              await answerTelegramCallbackQuery({
                callbackQueryId,
                text: 'Could not open locations. Try the latest post for this watch.',
                showAlert: true,
              }).catch(() => undefined);
            }
          })
          .catch(async error => {
            console.error(JSON.stringify({
              event: 'telegram_callback_failed',
              error: error instanceof Error ? error.message : String(error),
              sourceMessageId: update.callback_query?.message?.message_id ?? null,
            }));
            if (callbackQueryId) {
              await answerTelegramCallbackQuery({
                callbackQueryId,
                text: 'Could not open locations. Try again.',
                showAlert: true,
              }).catch(() => undefined);
            }
          });
      }
    } catch (error) {
      // Network blips used to kill the whole poller; keep retrying instead.
      console.error(JSON.stringify({
        event: 'telegram_poll_error',
        error: error instanceof Error ? error.message : String(error),
      }));
      await sleep(3000);
    }
  }
}

main().catch(async error => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
  clearPollPid();
  await db.end().catch(() => undefined);
});
