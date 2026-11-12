-- When false, the Manual SuperCoins scanner skips Telegram channel alerts for this row.
-- Manual Post to Telegram (UI / pincode stock) ignores this flag.
ALTER TABLE flipkart_manual_supercoin_watches
  ADD COLUMN scan_notify boolean NOT NULL DEFAULT true;
