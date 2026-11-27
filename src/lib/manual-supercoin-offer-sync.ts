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
 * Only promotes has_banner / eligible / banner_text when the probe saw a
 * high-SC banner (`liveHighScBanner`); thin page/fetch → null sentinels so
 * existing DB columns are preserved.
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

  // Default: preserve catalogue columns (null sentinels).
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
