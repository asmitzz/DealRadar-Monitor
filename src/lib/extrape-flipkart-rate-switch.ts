import type { ManualSupercoinAffiliateProvider } from './manual-supercoin-watches';

export const EXTRAPE_FLIPKART_RATE_THRESHOLD_DEFAULT = 5;

/** ExtraPe Flipkart offer.value greater than threshold → extrape; else earnly. */
export function chooseAffiliateProviderFromExtrapeRate(input: {
  offerValue: number | null;
  threshold?: number;
}): ManualSupercoinAffiliateProvider {
  const threshold = input.threshold ?? EXTRAPE_FLIPKART_RATE_THRESHOLD_DEFAULT;
  if (input.offerValue == null || !Number.isFinite(input.offerValue)) {
    return 'earnly';
  }
  return input.offerValue > threshold ? 'extrape' : 'earnly';
}
