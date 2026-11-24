# Tapworthy Blinkdeal test checklist

Use this file on every test of `extensions/tapworthy-myntra-blink`. Do not mark a change tested until the boxes for the behavior you touched are checked, plus the safety boxes at the bottom.

Extension version in `manifest.json` must match the reloaded extension. Current feature version: **0.1.36**.

## Buy now (canonical)

```
Live → active Blinkdeal coupon → ExtraPe → PhonePe
Off  → listing pe jo coupon hai woh → ExtraPe → PhonePe
Koi coupon nahi → skip → ExtraPe → PhonePe
```

Buy now always works. No Telegram. ExtraPe only (no Earnly). Pack = top-5 + combo for gram cap + pincode → hop → clear bag → add → coupon rule above → PhonePe QR. No PIN.

## Target flow

1. Simple UI: grams + keep checking + **Buy now**.
2. Listen `blinkdeal_status` for the LIVE/off signal only.
3. On Buy now, follow the canonical lines above.
4. Affiliate convert: `POST /api/extension/myntra-blink` (ExtraPe only).

## Before the run

- [ ] Reload the unpacked extension on `chrome://extensions`, then refresh the open Myntra tab.
- [ ] Confirm the extension name is Tapworthy Blinkdeal and the version matches `manifest.json`.
- [ ] You are logged in. The page header says Profile. The panel must not say Logged out.
- [ ] Read the bag pincode from "Deliver to". Write it here: ________
- [ ] Write down what is already in the bag (coin, grams, quantity): ________
- [ ] Gram cap in the panel is the value you intend to test. Write it here: ________ g
- [ ] Do not enter a UPI PIN. Do not complete payment.

## 1. Panel

- [ ] Opening any `myntra.com` page shows the lime-on-dark panel without clicking the extension icon.
- [ ] The panel says Blinkdeal, grams are labeled `g`, and the control is an on/off switch.
- [ ] The panel can be dragged, and the position is still there after a refresh.
- [ ] Page copy changes on the gold listing, a coin page, the bag, and checkout.
- [ ] Sounds play for open, switch, and the gram stepper. ♪ mutes them.

## 2. Rank, then combine

The picker ranks five coins that fit inside the gram cap: the cheapest coin of each weight, then cheaper backups. It combines only those coins. The bill must equal the cap, or the closest total under the cap. A heavier coin is never used.

For a 5 g cap, check the case you are running:

- [ ] A 5 g coin whose bill is cheaper than 1 g × 5 is the one added, quantity 1.
- [ ] If that 5 g coin does not deliver and the next 5 g coin is still cheaper than 1 g × 5, the next 5 g coin is added.
- [ ] If 1 g × 5 is the cheaper bill after the first 5 g coin is skipped, the bag gets 1 g × 5, not another 5 g coin.
- [ ] 0.5 g × 10 is used only when that bill is the cheapest way to make 5 g from the ranked coins.
- [ ] 2 g + 1 g is used only when no single weight fills 5 g and the ₹/g gap is under ₹200.
- [ ] When that gap is ₹200 or more, the bag stays on the shorter pure pack (4 g), not a mix.
- [ ] A 20 g coin is not added for a 5 g cap.
- [ ] Coins without `BLINKDEAL60`, `BLINKDEAL6`, or `BLINKDEAL8` are not in the live ranking. HELLOAGAIN and MYNTRA300 do not count.

Unit check, from the repo root:

```bash
node --test tests/myntra-blink-pack.test.ts
```

- [ ] That command passes.

## 3. Clear bag, then add

- [ ] Try it once starts by clearing the bag. A 5 g line at qty 7 is removed, not left at 7.
- [ ] After clear, only the chosen pack is added.
- [ ] Quantity matches the pack (5 g × 1 stays 1; it does not keep adding more of the same coin).
- [ ] Opening Myntra or the bag alone does not start this flow.

## 4. Delivery

- [ ] With no "Deliver to" pincode saved, nothing is added. The panel asks for a delivery address.
- [ ] The delivery check uses the bag pincode and the quantity of each coin in the combination.
- [ ] A cheaper coin that Myntra marks not deliverable is skipped. The next ranked combination is used.
- [ ] If the check returns no delivery promise, the bag text decides. "Not deliverable" on that coin removes it and tries the next combination.
- [ ] If every combination fails delivery, nothing new is added. The panel names the pincode.
- [ ] If the delivery check itself errors, nothing is added.

## 5. Blinkdeal coupon

Live watch alert path only. Practice skips the coupon.

- [ ] After the chosen coins are in the bag, one of `BLINKDEAL60`, `BLINKDEAL6`, or `BLINKDEAL8` is applied.
- [ ] The coin stays in the bag only after that code applies.
- [ ] If none of those codes apply, the coins added by this run are removed.
- [ ] Place order → selected address → Continue → UPI → Scan & Pay → Pay Now.
- [ ] The run stops on the PhonePe QR. No PIN is entered.

## 6. Practice ("Try it once")

- [ ] Practice runs without a live Blinkdeal code.
- [ ] It uses the same clear → rank → combine → delivery rules as a live run.
- [ ] It does not apply a coupon and does not send a Telegram alert.
- [ ] It still drives to the PhonePe QR and stops there. No PIN is entered.

## 7. Bag safety

- [ ] Opening the bag, or any page that is not the current Try it once step, does not start checkout and clears the old banner.
- [ ] Checkout runs only after Try it once. Watch does not open PhonePe by itself.
- [ ] Browser Back stops the run. The extension does not push you forward again.
- [ ] Continue and Place order still work when the panel sits over the right sidebar.
- [ ] Watching off does not add coins. "Check once" does not add coins.
- [ ] Watching on polls about every 3 seconds only while a Myntra tab is open.

## 8. Result

- [ ] Bag contents after the run match the combination. Write them here: ________
- [ ] The PhonePe QR opened. No PIN was entered and nothing was paid.
- [ ] Flipkart extension `extensions/tapworthy-supercoin-deals` was not changed.

Fail any box that the change could affect. Do not call the test done with a failed safety box.
