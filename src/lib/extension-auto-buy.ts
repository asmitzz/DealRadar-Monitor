import {
  AUTO_BUY_NOTIFY_CHANNEL,
  buildAutoBuyInsertValues,
  type ExtensionAutoBuyAction,
} from './extension-auto-buy-format';

export type { ExtensionAutoBuyAction } from './extension-auto-buy-format';
export { AUTO_BUY_NOTIFY_CHANNEL } from './extension-auto-buy-format';

type QueryFn = <T extends { id?: string } = { id: string }>(
  text: string,
  values?: unknown[],
) => Promise<{ rows: T[] }>;

let ensured: Promise<void> | null = null;
let queryImpl: QueryFn | null = null;

async function defaultQuery<T extends { id?: string } = { id: string }>(
  text: string,
  values: unknown[] = [],
) {
  const { query } = await import('./db');
  return query<T>(text, values);
}

function activeQuery(): QueryFn {
  return queryImpl || (defaultQuery as QueryFn);
}

/** Test-only: inject a fake `query`. Pass null to restore. */
export function setExtensionAutoBuyQueryForTests(fn: QueryFn | null) {
  queryImpl = fn;
  ensured = null;
}

function ensureExtensionAutoBuyTable() {
  const q = activeQuery();
  ensured ??= q(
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
  const values = buildAutoBuyInsertValues(input);
  if (!values) return;
  await ensureExtensionAutoBuyTable();
  const q = activeQuery();
  const inserted = await q<{ id: string }>(
    `INSERT INTO extension_auto_buy_events (action, product_id, message_id, buy_url, label)
     VALUES ($1, $2, $3, $4, $5)
     RETURNING id::text AS id`,
    values,
  );
  const id = inserted.rows[0]?.id;
  if (id) {
    // Wake catalogue SSE listeners (probe + catalogue are separate processes).
    await q(`SELECT pg_notify($1, $2)`, [AUTO_BUY_NOTIFY_CHANNEL, id]).catch(() => undefined);
  }
}
