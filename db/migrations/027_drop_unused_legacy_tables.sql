-- Keep live Neon surface: flipkart_manual_supercoin_watches + app_settings only.
-- Drops catalog, legacy MSC scan queue/outbox/runs, Blinkdeal DB worker tables,
-- X-monitor feed tables, and WealthyDimes supercoin_deals.

DROP TABLE IF EXISTS flipkart_catalog_observations CASCADE;
DROP TABLE IF EXISTS flipkart_catalog_products CASCADE;
DROP TABLE IF EXISTS flipkart_catalog_scan_runs CASCADE;

DROP TABLE IF EXISTS manual_supercoin_notification_outbox CASCADE;
DROP TABLE IF EXISTS manual_supercoin_scan_jobs CASCADE;
DROP TABLE IF EXISTS flipkart_manual_supercoin_scan_runs CASCADE;

DROP TABLE IF EXISTS blinkdeal_products CASCADE;
DROP TABLE IF EXISTS blinkdeal_events CASCADE;
DROP TABLE IF EXISTS blinkdeal_checks CASCADE;
DROP TABLE IF EXISTS blinkdeal_monitor_state CASCADE;

DROP TABLE IF EXISTS post_drafts CASCADE;
DROP TABLE IF EXISTS post_reviews CASCADE;
DROP TABLE IF EXISTS post_links CASCADE;
DROP TABLE IF EXISTS poll_runs CASCADE;
DROP TABLE IF EXISTS monitored_posts CASCADE;
DROP TABLE IF EXISTS monitored_sources CASCADE;

DROP TABLE IF EXISTS supercoin_deals CASCADE;
DROP TABLE IF EXISTS supercoin_sync_runs CASCADE;
