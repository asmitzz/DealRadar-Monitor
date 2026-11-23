-- Auto Buy queue: probe writes after Telegram; the extension polls /auto-buy.
CREATE TABLE IF NOT EXISTS extension_auto_buy_events (
  id bigserial PRIMARY KEY,
  action text NOT NULL CHECK (action IN ('buy', 'cancel')),
  product_id text NOT NULL,
  message_id bigint,
  buy_url text,
  label text,
  created_at timestamptz NOT NULL DEFAULT now()
);
