-- When true, availability-probe Telegram notify / Notify-Me cadence clear
-- require 2 consecutive matching passes (stops flicker spam). Scan speed unchanged.
ALTER TABLE flipkart_manual_supercoin_watches
  ADD COLUMN notify_debounce boolean NOT NULL DEFAULT false;
