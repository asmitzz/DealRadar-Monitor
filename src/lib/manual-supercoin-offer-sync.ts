import { deriveSuperCoinPercentage } from './flipkart-supercoins';

/** Keep in sync with `MANUAL_SUPERCOIN_DEAL_PERCENT` / `isManualSupercoinEligible`. */
const DEAL_PERCENT = 50;

function catalogueEligible(input: {
  session: string | null;
  hasBanner: boolean;
  price: number | null;
  percentage: number | null;
}) {
  return Boolean(
    input.session === 'in'
    && input.hasBanner
    && input.price != null
    && input.percentage != null
    && input.percentage > DEAL_PERCENT,
  );
}

export type ProbeOfferParse = {
  session: 'in' | 'out' | 'unknown';
  price: number | null;
  coinAmount: number | null;
  bannerText: string | null;
};

export type ProbeOfferSyncWatch = {
  session?: string | null;
  price?: number | null;
  coinAmount?: number | null;
};

/**
 * Build catalogue offerSync from a live probe parse.
 * High-SC banner → promote has_banner/eligible.
 * Confident no high-SC banner → clear has_banner/eligible to false (stops sticky
 * Diesel-class cart TG). Call only after a real page/fetch parse — skip the
 * stock path when the probe errored / has no HTML.
 */
export function buildAvailabilityProbeOfferSync(input: {
  /** Probe buy-box signal: banner match + SuperCoins cashback > 50%. */
  liveHighScBanner: boolean;
  offer: ProbeOfferParse;
  watch: ProbeOfferSyncWatch;
}) {
  const resolvedSession =
    input.offer.session === 'in' || input.offer.session === 'out'
      ? input.offer.session
      : (input.watch.session === 'in' || input.watch.session === 'out'
        ? input.watch.session
        : null);

  const offerPrice = input.offer.price != null && Number.isFinite(input.offer.price) && input.offer.price > 0
    ? Number(input.offer.price)
    : null;
  const watchPrice = input.watch.price != null && Number.isFinite(Number(input.watch.price)) && Number(input.watch.price) > 0
    ? Number(input.watch.price)
    : null;
  const syncPrice = offerPrice ?? watchPrice;

  const syncCoins = input.offer.coinAmount != null && Number.isFinite(Number(input.offer.coinAmount))
    ? Number(input.offer.coinAmount)
    : (input.watch.coinAmount != null && Number.isFinite(Number(input.watch.coinAmount))
      ? Number(input.watch.coinAmount)
      : null);
  const syncPct = deriveSuperCoinPercentage(syncCoins, syncPrice);

  let hasBanner: boolean | null = null;
  let eligible: boolean | null = null;
  let writeBannerText = false;
  let bannerText: string | null = null;

  if (input.liveHighScBanner) {
    hasBanner = true;
    if (input.offer.bannerText) {
      writeBannerText = true;
      bannerText = input.offer.bannerText;
    }
    if (resolvedSession && syncPrice != null && syncPct != null) {
      eligible = catalogueEligible({
        session: resolvedSession,
        hasBanner: true,
        price: syncPrice,
        percentage: syncPct,
      });
    }
  } else {
    // Confident miss: clear sticky catalogue banner so cart DB gate fails.
    hasBanner = false;
    eligible = false;
    writeBannerText = true;
    bannerText = null;
  }

  return {
    hasBanner,
    eligible,
    price: offerPrice, // only refresh price from live parse; don't rewrite from stale watch alone
    coinAmount: input.offer.coinAmount != null && Number.isFinite(Number(input.offer.coinAmount))
      ? Number(input.offer.coinAmount)
      : null,
    supercoinPercentage: input.offer.coinAmount != null ? syncPct : null,
    writeBannerText,
    bannerText,
    session: input.offer.session === 'in' || input.offer.session === 'out'
      ? input.offer.session
      : null,
  };
}

/** Consecutive Hot Rest passes with no high-SC banner before clearing catalogue flags. */
export const HOT_BANNER_CLEAR_PASSES = 2;

/**
 * Rest may promote a Hot banner immediately. A single miss must not clear
 * has_banner / eligible while cart still treats the SKU as in stock.
 */
export function nextHotBannerClear(input: {
  sawBanner: boolean;
  streak: number;
  requiredPasses?: number;
}): { streak: number; clearBanner: boolean } {
  if (input.sawBanner) return { streak: 0, clearBanner: false };
  const required = Math.max(1, input.requiredPasses ?? HOT_BANNER_CLEAR_PASSES);
  const streak = Math.max(0, input.streak) + 1;
  return { streak, clearBanner: streak >= required };
}
