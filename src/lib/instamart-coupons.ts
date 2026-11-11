/** Coupon shapes captured from Instamart’s own PDP / cart coupon APIs. */

export type ScrapedInstamartOffer = {
  type?: string | null;
  text?: string | null;
  code?: string | null;
  amount?: number | null;
  percentage?: number | null;
  maximumDiscount?: number | null;
  minimumOrder?: number | null;
  fee?: number | null;
  note?: string | null;
  endsAt?: number | null;
  source?: string | null;
};

export type GoldCatalogueCoupon = {
  code: string;
  label: string | null;
  saving: number;
  fee: number;
  price: number;
  note: string | null;
  endsAt: number | null;
  kind: 'pct' | 'flat' | string | null;
  value: number | null;
  maxOff: number | null;
  minPrice: number | null;
};

export function estimateOfferSaving(listPrice: number, offer: ScrapedInstamartOffer) {
  if (!(listPrice > 0)) return 0;
  if (typeof offer.minimumOrder === 'number' && listPrice < offer.minimumOrder) return 0;
  if (typeof offer.percentage === 'number' && offer.percentage > 0) {
    const raw = (listPrice * offer.percentage) / 100;
    const capped = offer.maximumDiscount != null ? Math.min(raw, offer.maximumDiscount) : raw;
    return Math.round(capped * 100) / 100;
  }
  if (typeof offer.amount === 'number' && offer.amount > 0) {
    const capped = offer.maximumDiscount != null ? Math.min(offer.amount, offer.maximumDiscount) : offer.amount;
    return Math.round(Math.min(capped, listPrice) * 100) / 100;
  }
  return 0;
}

/** Prefer Instamart cart-validated coupons; pick the highest net saving. */
export function pickBestInstamartCoupon(listPrice: number, offers: ScrapedInstamartOffer[]): GoldCatalogueCoupon | null {
  const candidates = offers.filter(offer => {
    const code = offer.code?.trim();
    if (!code) return false;
    if (offer.type && offer.type !== 'cart_coupon' && offer.type !== 'coupon') return false;
    return true;
  });
  let best: (GoldCatalogueCoupon & { netSaving: number }) | null = null;
  for (const offer of candidates) {
    const code = offer.code!.trim();
    const saving = estimateOfferSaving(listPrice, offer);
    if (!(saving > 0)) continue;
    const fee = typeof offer.fee === 'number' && offer.fee > 0 ? offer.fee : 0;
    const netSaving = saving - fee;
    const price = Math.round((listPrice - saving + fee) * 100) / 100;
    const kind = typeof offer.percentage === 'number' && offer.percentage > 0
      ? 'pct'
      : typeof offer.amount === 'number' && offer.amount > 0
        ? 'flat'
        : null;
    const value = kind === 'pct' ? offer.percentage! : kind === 'flat' ? offer.amount! : null;
    if (!best || netSaving > best.netSaving || (netSaving === best.netSaving && saving > best.saving)) {
      best = {
        code,
        label: offer.text ?? null,
        saving,
        fee,
        price,
        note: offer.note ?? null,
        endsAt: typeof offer.endsAt === 'number' ? offer.endsAt : null,
        kind,
        value,
        maxOff: typeof offer.maximumDiscount === 'number' ? offer.maximumDiscount : null,
        minPrice: typeof offer.minimumOrder === 'number' ? offer.minimumOrder : null,
        netSaving,
      };
    }
  }
  if (!best) return null;
  const { netSaving: _ignored, ...coupon } = best;
  return coupon;
}
