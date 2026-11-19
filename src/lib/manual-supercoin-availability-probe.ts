import {
  deriveSuperCoinPercentage,
  matchSuperCoinBanner,
  readProductHtmlOffer,
} from './flipkart-supercoins';

/** Same bar as Manual SuperCoins eligibility: cashback must be strictly more than half the price. */
export const AVAILABILITY_BANNER_MIN_PERCENT = 50;

export const AVAILABILITY_PROBE_FILE = '.dealradar/manual-supercoin-availability-probe.json';
export const AVAILABILITY_PROBE_PID = '.dealradar/manual-supercoin-availability-probe.pid';

/** When off (default), the loop probes only — no Telegram. */
export function availabilityProbeTelegramEnabled(env: NodeJS.ProcessEnv = process.env) {
  const raw = (env.AVAILABILITY_PROBE_TELEGRAM ?? 'off').trim().toLowerCase();
  return raw === '1' || raw === 'true' || raw === 'on' || raw === 'yes';
}

const ACTION_RE = /"productActionButtonType"\s*:\s*"([^"]+)"/g;
/** Prefer buy-box widgets — recommendation slots can embed stray BUY_NOW / NOTIFY_ME. */
const BUYBOX_ACTION_RE = /"productActionButtonData_\d+"\s*:\s*\{[\s\S]{0,500}?"productActionButtonType"\s*:\s*"([^"]+)"/g;

export type AddressControl = 'Change' | 'Select delivery location';

/** CTA types from productActionButtonData_* when present; else any productActionButtonType. */
export function buyboxActionTypes(raw: string): Set<string> {
  const scoped = new Set<string>();
  for (const match of (raw || '').matchAll(BUYBOX_ACTION_RE)) {
    if (match[1]) scoped.add(match[1]);
  }
  if (scoped.size > 0) return scoped;
  const fallback = new Set<string>();
  for (const match of (raw || '').matchAll(ACTION_RE)) {
    if (match[1]) fallback.add(match[1]);
  }
  return fallback;
}

export type AvailabilityProbeRow = {
  productId: string;
  label: string;
  title: string | null;
  productUrl: string;
  extrapeUrl: string | null;
  earnlyUrl: string | null;
  seller: string | null;
  banner: boolean;
  bannerText: string | null;
  notify: boolean;
  /** Saved-address Change control. "Select delivery location" is a different button. */
  changeAddress: boolean;
  addressControl: AddressControl | null;
  /** Banner is on and the buy box is not Notify me — listing is buyable somewhere. */
  availableSomewhere: boolean;
  ms: number | null;
  error: string | null;
  imageUrl?: string | null;
  /** False when catalogue scan alerts are muted for this product. */
  scanNotify?: boolean;
  /** True when Telegram needs 3 consecutive buyable passes. */
  notifyDebounce?: boolean;
  /** Shown when alerts are off, so the row stays even if the live probe skipped it. */
  alertsPaused?: boolean;
};

export type AvailabilityProbeReport = {
  status: 'idle' | 'running' | 'done' | 'error' | 'stopped';
  startedAt: string | null;
  finishedAt: string | null;
  pass: number;
  done: number;
  total: number;
  current: string | null;
  error: string | null;
  rows: AvailabilityProbeRow[];
};

export function emptyAvailabilityProbeReport(): AvailabilityProbeReport {
  return {
    status: 'idle',
    startedAt: null,
    finishedAt: null,
    pass: 0,
    done: 0,
    total: 0,
    current: null,
    error: null,
    rows: [],
  };
}

const ADDRESS_LABEL_RE = /"text"\s*:\s*"(Select delivery location|Change)"/g;

/** Delivery-strip label only. Exchange copy ("Change pincode…") is a different control. */
export function readAddressControl(html: string): AddressControl | null {
  for (const match of html.matchAll(ADDRESS_LABEL_RE)) {
    const after = html.slice(match.index ?? 0, (match.index ?? 0) + 800);
    const onDeliveryStrip = after.includes('default_fk_pp_delivery')
      || after.includes('user-address-v3')
      || after.includes('DELIVERY_ADDRESS_SELECTION');
    if (!onDeliveryStrip) continue;
    return match[1] === 'Change' ? 'Change' : 'Select delivery location';
  }
  return null;
}

export function readAvailabilitySignals(html: string): {
  banner: boolean;
  bannerText: string | null;
  notify: boolean;
  changeAddress: boolean;
  addressControl: AddressControl | null;
} {
  const bannerMatch = matchSuperCoinBanner(html);
  const offer = readProductHtmlOffer(html);
  const percentage = deriveSuperCoinPercentage(offer.coinAmount, offer.price);
  const banner = Boolean(
    bannerMatch
    && percentage != null
    && percentage > AVAILABILITY_BANNER_MIN_PERCENT,
  );
  const actions = buyboxActionTypes(html);
  const notify = [...actions].some(action => action.startsWith('NOTIFY_ME'));
  const addressControl = readAddressControl(html);
  // Strip "Change" OR buy-box CHANGE_ADDRESS (same as Python page/fetch stock).
  const changeAddress = addressControl === 'Change' || actions.has('CHANGE_ADDRESS');
  return {
    banner,
    bannerText: banner ? (bannerMatch?.[0] ?? null) : null,
    notify,
    changeAddress,
    addressControl: changeAddress && !addressControl ? 'Change' : addressControl,
  };
}

/** Available when SuperCoins cashback is over 50% and Notify Me is not showing. Change address does not block this. */
export function isAvailableSomewhere(signals: {
  banner: boolean;
  notify: boolean;
}) {
  return signals.banner && !signals.notify;
}
