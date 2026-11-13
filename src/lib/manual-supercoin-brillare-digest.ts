import {
  formatBrillareDigestTelegramMessage,
  isBrillareManualSupercoinWatch,
  manualSupercoinReminderIntervalMs,
  notifyBrillareDigestIfConfigured,
  shouldRemindManualSupercoinStock,
  type BrillareDigestItem,
} from './manual-supercoin-notify';
import {
  buyUrlForManualSupercoinWatch,
  getBrillareDigestState,
  getManualSupercoinAffiliateProvider,
  listBrillareDigestWatches,
  setBrillareDigestState,
  type ManualSupercoinWatch,
} from './manual-supercoin-watches';

export type BrillareDigestFlushResult =
  | { sent: false; reason: 'not_due' | 'empty' | 'telegram_not_configured' | 'send_failed'; error?: string; count?: number }
  | { sent: true; count: number; messageId: number | null; deletedPrevious: boolean };

function digestBuyUrl(watch: ManualSupercoinWatch, preferred: 'extrape' | 'earnly') {
  return buyUrlForManualSupercoinWatch(watch, preferred);
}

/**
 * End-of-scan Brillare digest. Fail-soft — callers should catch.
 * Cadence reuses MANUAL_SUPERCOIN_REMINDER_HOURS. Does not touch stock/scan state
 * beyond app_settings digest cursor + message id.
 */
export async function maybeFlushBrillareDigest(input?: {
  now?: number;
  intervalMs?: number;
}): Promise<BrillareDigestFlushResult> {
  const now = input?.now ?? Date.now();
  const intervalMs = input?.intervalMs ?? manualSupercoinReminderIntervalMs();
  const state = await getBrillareDigestState();

  const due = !state.lastAt || shouldRemindManualSupercoinStock({
    lastStockNotifiedAt: state.lastAt,
    now,
    intervalMs,
  });
  if (!due) {
    return { sent: false, reason: 'not_due' };
  }

  const watches = (await listBrillareDigestWatches()).filter(isBrillareManualSupercoinWatch);
  if (!watches.length) {
    return { sent: false, reason: 'empty', count: 0 };
  }

  const preferred = await getManualSupercoinAffiliateProvider();
  const items: BrillareDigestItem[] = watches.map(watch => ({
    title: watch.title,
    label: watch.label,
    buyUrl: digestBuyUrl(watch, preferred),
    price: watch.price,
    coinAmount: watch.coinAmount,
    supercoinPercentage: watch.supercoinPercentage,
  }));

  const text = formatBrillareDigestTelegramMessage(items);
  const previousMessageId = state.messageId;
  try {
    const result = await notifyBrillareDigestIfConfigured({
      text,
      previousMessageId,
    });
    if (!result.sent) {
      return {
        sent: false,
        reason: 'telegram_not_configured',
        error: 'reason' in result ? result.reason : undefined,
        count: items.length,
      };
    }
    await setBrillareDigestState({
      lastAt: new Date(now).toISOString(),
      messageId: result.messageId,
    });
    return {
      sent: true,
      count: items.length,
      messageId: result.messageId,
      deletedPrevious: previousMessageId != null,
    };
  } catch (error) {
    return {
      sent: false,
      reason: 'send_failed',
      error: error instanceof Error ? error.message : String(error),
      count: items.length,
    };
  }
}
