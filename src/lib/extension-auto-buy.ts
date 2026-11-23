import { query } from './db';

export type ExtensionAutoBuyAction = 'buy' | 'cancel';

let ensured: Promise<void> | null = null;

function ensureExtensionAutoBuyTable() {
  ensured ??= query(
    `CREATE TABLE IF NOT EXISTS extension_auto_buy_events (
       id bigserial PRIMARY KEY,
       action text NOT NULL CHECK (action IN ('buy', 'cancel')),
       product_id text NOT NULL,
       message_id bigint,
       buy_url text,
       label text,
       created_at timestamptz NOT NULL DEFAULT now()
     )`,
  ).then(() => undefined);
  return ensured;
}

/** Independent of Telegram success. Failures throw so the caller can log and continue. */
export async function publishExtensionAutoBuyEvent(input: {
  action: ExtensionAutoBuyAction;
  productId: string;
  messageId?: number | null;
  buyUrl?: string | null;
  label?: string | null;
}) {
  const productId = String(input.productId || '').trim().toUpperCase();
  if (!productId) return;
  await ensureExtensionAutoBuyTable();
  const messageId = input.messageId != null && Number.isFinite(input.messageId)
    ? Math.trunc(input.messageId)
    : null;
  await query(
    `INSERT INTO extension_auto_buy_events (action, product_id, message_id, buy_url, label)
     VALUES ($1, $2, $3, $4, $5)`,
    [
      input.action,
      productId,
      messageId,
      input.buyUrl ? String(input.buyUrl).slice(0, 2000) : null,
      input.label ? String(input.label).slice(0, 300) : null,
    ],
  );
}
