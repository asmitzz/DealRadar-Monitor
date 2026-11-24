# Buy on Alert + probe — feature checklist

Verify each bullet against live behaviour.

## Modes (extension)

- Power (top-right) master on/off — workers only run when power is on.
- Modes exclusive: **Auto-checkout** XOR **Buy on Alert** (one at a time).
- Wishlist-watch-only mode is removed.
- **Auto-checkout** = wishlist poll → stock match → same `startCheckout` path.
- **Buy on Alert** = channel alert event → same `startCheckout` path (not a different checkout).
- Buy on Alert picks: default = all deals; Clear = none (must not checkout); partial = only ticked PIDs.

## Buy on Alert — trigger (server → extension)

- Probe sees buyable high-SC deal → claims notify cadence.
- Extension **buy** event is published **before** Telegram (DB row + `pg_notify`).
- Buy on Alert and Telegram are **independent**:
  - Telegram skip/fail must **not** cancel or retract the extension buy.
  - Extension still gets buy even if the channel message never posts.
- Catalogue pushes live events on `GET /auto-buy/stream` (SSE).
- Legacy clients keep `GET /auto-buy?after=` poll (same JSON `{ events: [...] }`).
- Extension **0.4.84+**: prefer SSE; on SSE fail → 1s poll fallback; backup poll while SSE up (catch-up).
- Event payload fields: `id`, `action` (`buy`|`cancel`), `productId`, `messageId`, `buyUrl`, `label`, `createdAt`.
- Buy row may have `messageId: null` (Telegram id not required for checkout).

## Buy on Alert — extension behaviour

- On `buy`: if PID is in picks (or all) → open checkout (affiliate → addresses → Buy Now / payment).
- OTP stays manual (user).
- On `cancel` (see flicker below): stop / clear pending; if already left for checkout → send tab to Flipkart home.
- Cancel match: if `messageId` missing on either side → match by `productId`.
- Cursor `after` advances **after** each event is handled (not when the poll/stream first receives it), so a reload mid-batch can still see unhandled ids. Once checkout is accepted, cursor commits before navigation.

## Telegram stock alert (channel)

- After extension buy publish, probe tries Telegram stock alert (photo/text + buy link).
- Telegram success → arm **flicker confirm** for that `messageId`.
- Telegram skip/fail → rollback notify claim only (for re-alert later); **no** extension cancel.

## Flicker / false alert (Telegram)

- After a successful post, next passes confirm the deal is still buyable (defaults: delete **8s**, confirm **12s**).
- Age **&lt; 8s** + OOS → **delete** the Telegram message (blink — as if never posted).
- Age **8s–12s** + OOS → **edit** to False-alert copy (keep link where applicable).
- Age **≥ 12s** + still buyable → **confirm** — leave the original alert; flicker ends (later OOS does not auto-edit/delete that post).
- If still pending past 12s without a confirm (e.g. never stayed buyable, or delete/edit Telegram fail) → OOS retract retries as **edit** (not delete), pending kept until Telegram succeeds.
- On successful retract → also publish extension **`cancel`** (deal over — not “Telegram failed”).
- While flicker pending: no second stock alert for that PID (`flicker_pending`).

## Probe scan flow

### Workers / loop

- Live: **dealradar-probe-1** + **dealradar-probe-2** (sharded MSC catalogue). Not `dealradar-scan`.
- Each worker: endless passes over its active watches (`scan_notify !== false`).
- Per pass: concurrent PDP fetches (default shard concurrency ~16) + bounded parallel post (DB / notify).
- Typical wall: ~2.5–3s / pass for ~55 SKUs (sku fetch ~0.5–0.6s p50).

### Per SKU fetch

- Primary URL = `flipkartCanonicalProductUrl(pid, listing_id)` when DB `listing_id` is valid (`LST{pid}…`); else **pid-only**.
- Prefer `page_fetch` only (no full-PDP HTML fallback).
- Read signals: SuperCoins **banner** (>50% / cashback-with rules), **Notify Me**, Change address, seller, price.
- **Buyable for alert** (`availableSomewhere` / `inStock`): `banner && !notify` (Change address does **not** block).

### Alternate lids (this pass only)

- If seed buy-box has buy CTA (`BUY_NOW` / `ADD_TO_CART` / `CART_ADD` / …) + **no** high-SC banner + **no** Notify Me → probe other lids (max `AVAILABILITY_PROBE_ALT_LIDS`, default **4**).
- Lid sources: DB `listing_id` (if not already seed) + lids embedded in seed page/fetch. **No** `/sellers?pid=` (Flipkart returns generic shell / cart noise).
- Skip seed buy-box lid (already covered by primary fetch).
- Alt hit → use that HTML/signals for this pass; pin **buyUrl** lid for Telegram + extension **this pass only**.

### Per SKU post (after fetch)

1. Flicker confirm/retract for any pending fast post (see Flicker section).
2. Notify debounce (optional per watch): need streak before notify / before Notify-Me cadence clear.
3. Cadence clear only on confident **Notify Me** (not thin/no-banner OOS); blocked while `flicker_pending`.
4. Notify gate: Telegram on + `scan_notify` + not Brillare digest group + **eligible (banner)** + buyable + has seller + not `flicker_pending`.
5. Decide kind: first stock / restock / price change / reminder (existing decision helper).
6. Atomic **claim** notify cadence (cross-process / restock dedupe).
7. Resolve buyUrl (alt-lid Flipkart URL **or** affiliate / pid-only).
8. Publish extension **buy** (independent of Telegram).
9. Send Telegram stock alert.
10. On TG success → re-stamp cadence + **arm flicker**; on skip/fail → rollback claim only (no extension cancel).
11. **Stock fields DB write last** (never before Telegram attempt): price, previously_in_stock, seller only if banner on, etc. On alert/claim with buyable high-SC: also persist `listing_id` from alt-lid or page buy-box lid.

### Catalogue / ops around probe

- Catalogue serves Auto-checkout matches + Buy on Alert SSE/poll (`api.tapworthy.in`).
- Live stack also: telegram-poll + affiliate-switch.
- MSC stored `product_url` is pid-only; `listing_id` null on check/upsert.

## Explicit non-goals / out of scope

- Extension does **not** depend on Telegram success to start checkout.
- SSE is push-only (not full duplex WebSocket); client→server stays HTTP/poll.
- Multi-tab: each Flipkart tab may listen (no Buy-on-Alert leader yet).
- Alt-lid wins are this-pass only (not written back as sticky `listing_id`).
