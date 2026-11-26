import type { BlinkDealProduct } from './blinkdeal';
import type { BlinkDealAppStatus } from './blinkdeal-status';
import {
  BLINKDEAL_ENDED_TITLE,
  BLINKDEAL_LIVE_TITLE,
  buildBlinkDealEndedNtfyBody,
  buildBlinkDealLivePlainMessage,
  prepareBlinkDealNotification,
  type BlinkDealNotificationDeal,
} from './blinkdeal-notification';
import { sendNtfy } from './ntfy';

/** Prefer higher % BlinkDeal codes in alert copy. */
const CODE_RANK: Record<string, number> = {
  BLINKDEAL60: 60,
  BLINKDEAL8: 8,
  BLINKDEAL6: 6,
};

export const BLINKDEAL_ENDING_SOON_LEAD_MS = 2 * 60_000;

export function blinkDealPrimaryCode(codes: readonly string[]): string {
  const normalized = codes
    .map((code) => code.trim().toUpperCase())
    .filter(Boolean);
  if (!normalized.length) return 'BLINKDEAL';
  return [...normalized].sort((a, b) => {
    const rankDiff = (CODE_RANK[b] ?? 0) - (CODE_RANK[a] ?? 0);
    if (rankDiff !== 0) return rankDiff;
    return a.localeCompare(b);
  })[0];
}

export function blinkDealLiveNtfyTitle(): string {
  return BLINKDEAL_LIVE_TITLE;
}

export function blinkDealLiveNtfyMessage(codes: readonly string[]): string {
  const code = blinkDealPrimaryCode(codes);
  return `${BLINKDEAL_LIVE_TITLE}\n${code} is live — open the app for top gold picks.`;
}

export function blinkDealEndingSoonNtfyMessage(codes: readonly string[]): string {
  return `${blinkDealPrimaryCode(codes)} ends in 2 mins!`;
}

export function blinkDealEndedNtfyTitle(): string {
  return BLINKDEAL_ENDED_TITLE;
}

export function blinkDealEndedNtfyMessage(_codes: readonly string[] = []): string {
  return `${BLINKDEAL_ENDED_TITLE}\n${buildBlinkDealEndedNtfyBody()}`;
}

/** Expected live window; ending-soon fires when remaining ≤ 2 minutes. */
export function blinkDealExpectedLiveMs(): number {
  const raw = Number.parseInt(String(process.env.BLINKDEAL_EXPECTED_LIVE_MS || ''), 10);
  // Default 10 minutes — warn once at ~8 minutes live ("ends in 2 mins").
  if (Number.isFinite(raw) && raw >= BLINKDEAL_ENDING_SOON_LEAD_MS + 60_000) return raw;
  return 10 * 60_000;
}

export function shouldNotifyBlinkDealEndingSoon(input: {
  status: BlinkDealAppStatus;
  nowMs?: number;
  expectedLiveMs?: number;
  alreadyNotifiedSignature?: string | null;
}): boolean {
  if (input.status.status !== 'active') return false;
  if (!input.status.coupon_codes.length) return false;
  const signature = input.status.signature;
  if (!signature) return false;
  if (input.alreadyNotifiedSignature && input.alreadyNotifiedSignature === signature) {
    return false;
  }
  const startedAt = input.status.last_active ? Date.parse(input.status.last_active) : NaN;
  if (!Number.isFinite(startedAt)) return false;
  const now = input.nowMs ?? Date.now();
  const expected = input.expectedLiveMs ?? blinkDealExpectedLiveMs();
  const elapsed = Math.max(0, now - startedAt);
  const remaining = expected - elapsed;
  return remaining <= BLINKDEAL_ENDING_SOON_LEAD_MS && remaining > 0;
}

export async function sendBlinkDealLiveNtfy(input: {
  codes: readonly string[];
  products?: BlinkDealProduct[];
  deals?: BlinkDealNotificationDeal[];
  convertAffiliate?: (productUrl: string) => Promise<string>;
}) {
  let deals = input.deals;
  if (!deals && input.products?.length) {
    const prepared = await prepareBlinkDealNotification(
      [...input.codes],
      input.products,
      {
        spotRatePerGram: null,
        convertAffiliate: input.convertAffiliate,
      },
    );
    deals = prepared.deals;
  }

  const message = deals?.length
    ? buildBlinkDealLivePlainMessage(deals, { includeTitle: false })
    : blinkDealLiveNtfyMessage(input.codes);

  return sendNtfy({
    title: blinkDealLiveNtfyTitle(),
    message,
    priority: 5,
    tags: ['blinkdeal', 'rotating_light'],
  });
}

export async function sendBlinkDealEndingSoonNtfy(codes: readonly string[]) {
  const message = blinkDealEndingSoonNtfyMessage(codes);
  return sendNtfy({
    title: message,
    message,
    priority: 4,
    tags: ['blinkdeal', 'hourglass'],
  });
}

export async function sendBlinkDealEndedNtfy(_codes: readonly string[] = []) {
  return sendNtfy({
    title: blinkDealEndedNtfyTitle(),
    message: buildBlinkDealEndedNtfyBody(),
    priority: 4,
    tags: ['blinkdeal', 'checkered_flag'],
  });
}
