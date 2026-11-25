async function paint() {
  const pill = document.getElementById('pill');
  const watching = document.getElementById('watching');
  const detail = document.getElementById('detail');
  const hint = document.getElementById('hint');
  try {
    const stored = await chrome.storage.local.get({
      tapworthyUiSnapshot: null,
      tapworthyExtensionPower: false,
      tapworthyAutoBuy: false,
      tapworthyAutoCheckout: false,
      tapworthyPauseUntil: 0,
      tapworthyAutoBuyAllow: null,
    });
    const snap = stored.tapworthyUiSnapshot;
    const paused = Number(stored.tapworthyPauseUntil) > Date.now()
      || Boolean(snap && snap.paused);
    const powerOn = snap ? Boolean(snap.powerOn) : Boolean(stored.tapworthyExtensionPower);
    const autoBuy = snap ? Boolean(snap.autoBuy) : Boolean(stored.tapworthyAutoBuy);
    const autoCheckout = snap ? Boolean(snap.autoCheckout) : Boolean(stored.tapworthyAutoCheckout);

    let label = 'Off';
    let pillClass = 'pill';
    if (paused) {
      label = 'Paused';
      pillClass = 'pill warn';
    } else if (powerOn && (autoBuy || autoCheckout)) {
      label = 'Listening';
      pillClass = 'pill on';
    } else if (powerOn) {
      label = 'On';
    }

    pill.className = pillClass;
    pill.textContent = label;
    watching.textContent = (snap && snap.watching)
      || (powerOn
        ? (autoBuy ? 'Auto-buy my watches' : autoCheckout ? 'Wishlist Auto-checkout' : 'Pick a mode on Flipkart')
        : 'Listening is off');
    const stage = snap && snap.stage && snap.stage !== 'idle'
      ? `${snap.stage}${snap.stageDetail ? ` · ${snap.stageDetail}` : ''}`
      : '';
    const last = snap && snap.lastEvent
      ? `Last: ${snap.lastEvent.title || snap.lastEvent.productId || 'deal'} — ${snap.lastEvent.outcome || ''}`
      : '';
    detail.textContent = [stage, last].filter(Boolean).join('\n') || 'Open Flipkart to use the panel.';

    if (!powerOn) {
      hint.textContent = 'Open Flipkart → turn the top-right switch on → Auto-buy my watches → tick My watches.';
    } else if (paused) {
      hint.textContent = 'Paused for an hour. Resume from the Flipkart panel when you’re ready.';
    } else if (autoBuy && snap && snap.watchCount === 0) {
      hint.textContent = 'Listening is on, but My watches is empty — tick 3–5 deals on the Flipkart panel.';
    } else {
      hint.textContent = 'Keep a Flipkart tab open. Alerts open payment automatically — you enter OTP.';
    }
  } catch (_e) {
    pill.textContent = 'Unknown';
    watching.textContent = 'Could not read status';
    detail.textContent = 'Open Flipkart and check the floating panel.';
  }
}

document.getElementById('refresh').addEventListener('click', () => {
  paint();
});

paint();
chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'local') return;
  if (changes.tapworthyUiSnapshot || changes.tapworthyExtensionPower || changes.tapworthyPauseUntil) {
    paint();
  }
});
