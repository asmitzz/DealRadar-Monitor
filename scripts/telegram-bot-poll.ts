/**
 * Local Telegram callback listener for Manual SuperCoins "View locations".
 * Keeps getUpdates polling so channel button clicks work without a public webhook.
 */
import { getEnv } from '../src/lib/env';
import {
  handleManualSupercoinPinsCallback,
  type TelegramUpdate,
} from '../src/lib/manual-supercoin-telegram-pins';
import { TELEGRAM_POLL_PID_FILE } from '../src/lib/telegram-poll-process';
import { db } from '../src/lib/db';
import { mkdirSync, unlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';

function writePollPid() {
  mkdirSync(path.dirname(TELEGRAM_POLL_PID_FILE), { recursive: true });
  writeFileSync(TELEGRAM_POLL_PID_FILE, String(process.pid));
}

function clearPollPid() {
  try { unlinkSync(TELEGRAM_POLL_PID_FILE); } catch { /* already gone */ }
}

async function telegramCall(method: string, payload: Record<string, unknown> = {}) {
  const token = getEnv().TELEGRAM_BOT_TOKEN;
  if (!token) throw new Error('TELEGRAM_BOT_TOKEN is not configured');
  const response = await fetch(`https://api.telegram.org/bot${token}/${method}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  const body = await response.json() as { ok?: boolean; description?: string; result?: unknown };
  if (!response.ok || !body.ok) {
    throw new Error(body.description ?? `Telegram ${method} failed`);
  }
  return body.result;
}

async function main() {
  writePollPid();
  process.on('SIGTERM', () => { clearPollPid(); process.exit(0); });
  process.on('SIGINT', () => { clearPollPid(); process.exit(0); });

  // Ensure polling mode: clear any previous webhook.
  await telegramCall('deleteWebhook', { drop_pending_updates: false });
  console.log(JSON.stringify({ event: 'telegram_poll_started', pid: process.pid }));

  let offset = 0;
  for (;;) {
    const updates = await telegramCall('getUpdates', {
      offset,
      timeout: 25,
      allowed_updates: ['callback_query'],
    }) as TelegramUpdate[];
    for (const update of updates ?? []) {
      if (typeof update.update_id === 'number') offset = update.update_id + 1;
      try {
        const result = await handleManualSupercoinPinsCallback(update);
        if (result.handled) {
          console.log(JSON.stringify({ event: 'telegram_callback_handled', ...result }));
        }
      } catch (error) {
        console.error(JSON.stringify({
          event: 'telegram_callback_failed',
          error: error instanceof Error ? error.message : String(error),
        }));
      }
    }
  }
}

main().catch(async error => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
  clearPollPid();
  await db.end().catch(() => undefined);
});
