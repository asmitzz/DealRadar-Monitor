/**
 * VM-only Telegram sender for the Manual SuperCoins notify outbox.
 * Also flushes the Brillare digest. Mac workers must not call this.
 * No-op unless MANUAL_SUPERCOIN_QUEUE_MODE=on and this host is the VM sender.
 */
import { db } from '../src/lib/db';
import { maybeFlushBrillareDigest } from '../src/lib/manual-supercoin-brillare-digest';
import {
  claimManualSupercoinNotifyOutbox,
  failManualSupercoinNotifyOutbox,
  markManualSupercoinNotifyOutboxSent,
  type ManualSupercoinNotifyOutboxPayload,
} from '../src/lib/manual-supercoin-notify-outbox';
import { notifyManualSupercoinStockIfConfigured } from '../src/lib/manual-supercoin-notify';
import {
  manualSupercoinQueueDuties,
  refreshManualSupercoinQueueModeFromEnvFile,
} from '../src/lib/manual-supercoin-scan-queue';
import {
  markManualSupercoinStockNotified,
  setManualSupercoinTelegramMessageId,
} from '../src/lib/manual-supercoin-watches';

function asPayload(raw: unknown): ManualSupercoinNotifyOutboxPayload | null {
  if (!raw || typeof raw !== 'object') return null;
  const row = raw as Record<string, unknown>;
  if (typeof row.text !== 'string' || typeof row.buyUrl !== 'string' || typeof row.productId !== 'string') {
    return null;
  }
  return {
    text: row.text,
    buyUrl: row.buyUrl,
    productId: row.productId,
    imageUrl: typeof row.imageUrl === 'string' ? row.imageUrl : null,
    previousMessageId: typeof row.previousMessageId === 'number' ? row.previousMessageId : null,
    kind: (typeof row.kind === 'string' ? row.kind : 'first_stock') as ManualSupercoinNotifyOutboxPayload['kind'],
    seller: typeof row.seller === 'string' ? row.seller : null,
    price: typeof row.price === 'number' ? row.price : null,
    previousPrice: typeof row.previousPrice === 'number' ? row.previousPrice : null,
  };
}

export async function runManualSupercoinOutboxSender() {
  if (!refreshManualSupercoinQueueModeFromEnvFile()) {
    console.log(JSON.stringify({
      event: 'outbox_sender_skipped',
      reason: 'MANUAL_SUPERCOIN_QUEUE_MODE_off',
    }));
    return { skipped: true as const };
  }

  const duties = manualSupercoinQueueDuties();
  if (!duties.send) {
    console.log(JSON.stringify({
      event: 'outbox_sender_skipped',
      reason: 'sender_not_vm',
      workerId: duties.workerId,
      role: duties.role,
    }));
    return { skipped: true as const };
  }

  const rows = await claimManualSupercoinNotifyOutbox({ workerId: duties.workerId });
  console.log(JSON.stringify({
    event: 'outbox_sender_claimed',
    workerId: duties.workerId,
    count: rows.length,
  }));

  for (const row of rows) {
    if (!row.claimToken) continue;
    const payload = asPayload(row.payload);
    if (!payload) {
      await failManualSupercoinNotifyOutbox({
        id: row.id,
        claimToken: row.claimToken,
        error: 'invalid_payload',
      });
      console.log(JSON.stringify({
        event: 'outbox_send_failed',
        id: row.id,
        productId: row.productId,
        error: 'invalid_payload',
      }));
      continue;
    }
    try {
      const result = await notifyManualSupercoinStockIfConfigured({
        text: payload.text,
        buyUrl: payload.buyUrl,
        productId: payload.productId,
        imageUrl: payload.imageUrl,
        previousMessageId: payload.previousMessageId,
      });
      if (!result.sent) {
        await failManualSupercoinNotifyOutbox({
          id: row.id,
          claimToken: row.claimToken,
          error: result.reason || 'not_sent',
        });
        console.log(JSON.stringify({
          event: 'outbox_send_skipped',
          id: row.id,
          productId: row.productId,
          reason: result.reason,
        }));
        continue;
      }
      const marked = await markManualSupercoinNotifyOutboxSent({
        id: row.id,
        claimToken: row.claimToken,
        telegramMessageId: result.messageId,
      });
      // Cadence advances only after the row is marked sent.
      // A crash between Telegram accept and this update can resend once (at-least-once).
      if (marked) {
        await markManualSupercoinStockNotified(payload.productId).catch(() => undefined);
        if (result.messageId != null) {
          await setManualSupercoinTelegramMessageId(payload.productId, result.messageId).catch(() => undefined);
        }
      }
      console.log(JSON.stringify({
        event: 'outbox_sent',
        id: row.id,
        productId: row.productId,
        kind: row.kind,
        messageId: result.messageId,
        marked,
      }));
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      await failManualSupercoinNotifyOutbox({
        id: row.id,
        claimToken: row.claimToken,
        error: message,
      });
      console.log(JSON.stringify({
        event: 'outbox_send_failed',
        id: row.id,
        productId: row.productId,
        error: message,
      }));
    }
  }

  try {
    const digest = await maybeFlushBrillareDigest();
    console.log(JSON.stringify({ event: 'brillare_digest', ...digest }));
  } catch (error) {
    console.log(JSON.stringify({
      event: 'brillare_digest_failed',
      error: error instanceof Error ? error.message : String(error),
    }));
  }

  return { skipped: false as const, claimed: rows.length };
}

const invokedDirectly = (process.argv[1] || '').includes('manual-supercoin-outbox-sender');
if (invokedDirectly) {
  runManualSupercoinOutboxSender()
    .then(() => db.end())
    .catch(async error => {
      console.error(JSON.stringify({
        event: 'outbox_sender_failed',
        error: error instanceof Error ? error.message : String(error),
      }));
      process.exitCode = 1;
      await db.end().catch(() => undefined);
    });
}
