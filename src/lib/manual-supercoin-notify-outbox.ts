import { randomUUID } from 'node:crypto';
import { db } from './db';

export type ManualSupercoinNotifyOutboxStatus =
  | 'pending'
  | 'sending'
  | 'sent'
  | 'failed'
  | 'dead';

export type ManualSupercoinNotifyKind =
  | 'first_stock'
  | 'restock'
  | 'price_change'
  | 'reminder';

export type ManualSupercoinNotifyOutboxPayload = {
  text: string;
  buyUrl: string;
  productId: string;
  imageUrl?: string | null;
  previousMessageId?: number | null;
  kind: ManualSupercoinNotifyKind;
  seller?: string | null;
  price?: number | null;
  previousPrice?: number | null;
};

export type ManualSupercoinNotifyOutboxRow = {
  id: number;
  eventKey: string;
  productId: string;
  kind: string;
  payload: ManualSupercoinNotifyOutboxPayload;
  status: ManualSupercoinNotifyOutboxStatus;
  attempts: number;
  maxAttempts: number;
  availableAt: string;
  leaseExpiresAt: string | null;
  claimToken: string | null;
  lastError: string | null;
  telegramMessageId: number | null;
};

const OUTBOX_COLUMNS = `id,
  event_key AS "eventKey",
  product_id AS "productId",
  kind,
  payload,
  status,
  attempts,
  max_attempts AS "maxAttempts",
  available_at AS "availableAt",
  lease_expires_at AS "leaseExpiresAt",
  claim_token::text AS "claimToken",
  last_error AS "lastError",
  telegram_message_id AS "telegramMessageId"`;

export function manualSupercoinOutboxLeaseSeconds(env: NodeJS.ProcessEnv = process.env) {
  const raw = Number(env.MANUAL_SUPERCOIN_OUTBOX_LEASE_SECONDS || '90');
  return Number.isFinite(raw) && raw >= 15 ? raw : 90;
}

export function manualSupercoinOutboxClaimBatchSize(env: NodeJS.ProcessEnv = process.env) {
  const raw = Number(env.MANUAL_SUPERCOIN_OUTBOX_CLAIM_BATCH || '10');
  return Math.max(1, Math.min(50, Number.isFinite(raw) ? raw : 10));
}

/**
 * Stable dedupe key for at-least-once Telegram.
 * Reminders bucket by reminder interval; restocks key off prior notify time.
 */
/** pg may return timestamptz as a Date; never call .trim on that. */
export function manualSupercoinNotifyAnchor(value: string | Date | null | undefined) {
  if (value == null) return 'none';
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? 'none' : value.toISOString();
  }
  const text = String(value).trim();
  return text || 'none';
}

export function buildManualSupercoinNotifyEventKey(input: {
  productId: string;
  kind: ManualSupercoinNotifyKind;
  lastStockNotifiedAt?: string | Date | null;
  previousPrice?: number | null;
  price?: number | null;
  nowMs?: number;
  reminderIntervalMs?: number;
}) {
  const pid = input.productId.trim().toUpperCase();
  if (input.kind === 'first_stock') return `msc:${pid}:first_stock`;
  if (input.kind === 'restock') {
    return `msc:${pid}:restock:${manualSupercoinNotifyAnchor(input.lastStockNotifiedAt)}`;
  }
  if (input.kind === 'price_change') {
    return `msc:${pid}:price:${input.previousPrice ?? 'x'}->${input.price ?? 'x'}:${manualSupercoinNotifyAnchor(input.lastStockNotifiedAt)}`;
  }
  const interval = input.reminderIntervalMs && input.reminderIntervalMs > 0
    ? input.reminderIntervalMs
    : 4 * 60 * 60 * 1000;
  const bucket = Math.floor((input.nowMs ?? Date.now()) / interval);
  return `msc:${pid}:reminder:${bucket}`;
}

export type ManualSupercoinOutboxEnqueueAction = 'inserted' | 'reopened' | 'deduped';

/**
 * Fresh inserts and reopened dead rows do not advance last_stock_notified_at.
 * A deduped row that is still pending, sending, or sent does — that generation
 * is already covered. Dead rows are reopened instead of ignored.
 */
export function manualSupercoinOutboxAdvancesNotifyCadence(
  action: ManualSupercoinOutboxEnqueueAction,
  status: string,
) {
  if (action !== 'deduped') return false;
  return status === 'pending' || status === 'sending' || status === 'sent';
}

/**
 * Persist a notify intent after scan rules fire. Unique event_key prevents
 * Mac/VM double-send of the same alert generation. A dead row is reopened.
 */
export async function enqueueManualSupercoinNotifyOutbox(input: {
  eventKey: string;
  productId: string;
  kind: ManualSupercoinNotifyKind | string;
  payload: ManualSupercoinNotifyOutboxPayload;
}) {
  const payload = JSON.stringify(input.payload);
  const result = await db.query<{
    id: number;
    status: string;
    action: ManualSupercoinOutboxEnqueueAction;
  }>(
    `WITH existing AS (
       SELECT id, status
       FROM manual_supercoin_notification_outbox
       WHERE event_key = $1
       FOR UPDATE
     ),
     inserted AS (
       INSERT INTO manual_supercoin_notification_outbox
         (event_key, product_id, kind, payload, status, available_at)
       SELECT $1, $2, $3, $4::jsonb, 'pending', now()
       WHERE NOT EXISTS (SELECT 1 FROM existing)
       RETURNING id, status
     ),
     updated AS (
       UPDATE manual_supercoin_notification_outbox AS o
       SET status = CASE WHEN e.status = 'dead' THEN 'pending' ELSE o.status END,
           attempts = CASE WHEN e.status = 'dead' THEN 0 ELSE o.attempts END,
           available_at = CASE WHEN e.status = 'dead' THEN now() ELSE o.available_at END,
           last_error = CASE WHEN e.status = 'dead' THEN NULL ELSE o.last_error END,
           payload = CASE WHEN e.status = 'dead' THEN $4::jsonb ELSE o.payload END,
           claim_token = CASE WHEN e.status = 'dead' THEN NULL ELSE o.claim_token END,
           lease_expires_at = CASE WHEN e.status = 'dead' THEN NULL ELSE o.lease_expires_at END,
           updated_at = now()
       FROM existing e
       WHERE o.id = e.id
         AND NOT EXISTS (SELECT 1 FROM inserted)
       RETURNING o.id, o.status, e.status AS previous_status
     )
     SELECT id, status, 'inserted'::text AS action FROM inserted
     UNION ALL
     SELECT id, status,
       CASE WHEN previous_status = 'dead' THEN 'reopened' ELSE 'deduped' END AS action
     FROM updated`,
    [input.eventKey, input.productId, input.kind, payload],
  );
  const row = result.rows[0];
  const action = row?.action ?? 'deduped';
  const status = row?.status ?? 'pending';
  return {
    inserted: action === 'inserted',
    id: row?.id ?? null,
    eventKey: input.eventKey,
    action,
    status,
    advanceCadence: manualSupercoinOutboxAdvancesNotifyCadence(action, status),
  };
}

/** True when an alert for this event_key is already pending/sending/sent. */
export async function manualSupercoinNotifyOutboxEventExists(eventKey: string) {
  const result = await db.query<{ id: number }>(
    `SELECT id FROM manual_supercoin_notification_outbox
     WHERE event_key = $1
     LIMIT 1`,
    [eventKey],
  );
  return Boolean(result.rows[0]);
}

export async function claimManualSupercoinNotifyOutbox(input: {
  workerId: string;
  limit?: number;
  leaseSeconds?: number;
}) {
  const limit = input.limit ?? manualSupercoinOutboxClaimBatchSize();
  const leaseSeconds = input.leaseSeconds ?? manualSupercoinOutboxLeaseSeconds();
  const token = randomUUID();
  const result = await db.query<ManualSupercoinNotifyOutboxRow>(
    `WITH candidates AS (
       SELECT id
       FROM manual_supercoin_notification_outbox
       WHERE (
           (status = 'pending' AND available_at <= now())
           OR (status = 'sending' AND lease_expires_at IS NOT NULL AND lease_expires_at < now())
         )
       ORDER BY available_at ASC, id ASC
       LIMIT $1
       FOR UPDATE SKIP LOCKED
     )
     UPDATE manual_supercoin_notification_outbox AS o
     SET status = 'sending',
         lease_expires_at = now() + make_interval(secs => $2),
         claim_token = $3::uuid,
         attempts = o.attempts + 1,
         last_error = NULL,
         updated_at = now()
     FROM candidates AS c
     WHERE o.id = c.id
     RETURNING o.id,
       o.event_key AS "eventKey",
       o.product_id AS "productId",
       o.kind,
       o.payload,
       o.status,
       o.attempts,
       o.max_attempts AS "maxAttempts",
       o.available_at AS "availableAt",
       o.lease_expires_at AS "leaseExpiresAt",
       o.claim_token::text AS "claimToken",
       o.last_error AS "lastError",
       o.telegram_message_id AS "telegramMessageId"`,
    [limit, leaseSeconds, token],
  );
  return result.rows;
}

export async function markManualSupercoinNotifyOutboxSent(input: {
  id: number;
  claimToken: string;
  telegramMessageId?: number | null;
}) {
  const result = await db.query<{ id: number }>(
    `UPDATE manual_supercoin_notification_outbox
     SET status = 'sent',
         sent_at = now(),
         telegram_message_id = COALESCE($3, telegram_message_id),
         lease_expires_at = NULL,
         updated_at = now()
     WHERE id = $1
       AND status = 'sending'
       AND claim_token = $2::uuid
     RETURNING id`,
    [input.id, input.claimToken, input.telegramMessageId ?? null],
  );
  return Boolean(result.rows[0]);
}

export async function failManualSupercoinNotifyOutbox(input: {
  id: number;
  claimToken: string;
  error: string;
  retryDelaySeconds?: number;
}) {
  const retryDelaySeconds = input.retryDelaySeconds ?? 30;
  const result = await db.query<{ id: number; status: string }>(
    `UPDATE manual_supercoin_notification_outbox
     SET status = CASE
           WHEN attempts >= max_attempts THEN 'dead'
           ELSE 'pending'
         END,
         last_error = left($3, 1000),
         claim_token = NULL,
         lease_expires_at = NULL,
         available_at = CASE
           WHEN attempts >= max_attempts THEN available_at
           ELSE now() + make_interval(secs => $4)
         END,
         updated_at = now()
     WHERE id = $1
       AND status = 'sending'
       AND claim_token = $2::uuid
     RETURNING id, status`,
    [input.id, input.claimToken, input.error, retryDelaySeconds],
  );
  return result.rows[0] ?? null;
}
