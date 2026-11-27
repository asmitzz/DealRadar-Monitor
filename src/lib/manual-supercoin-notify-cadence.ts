/**
 * In-process notify cadence across overlapping probe fetch/post passes.
 * Pass N+1 may load watches from DB before pass N's trailing post stamps
 * last_stock_notified_at / last_telegram_message_id; hydrate before flicker
 * / notify so OOS edits still see the live message id.
 */

export type NotifyCadenceFields = {
  productId: string;
  previouslyInStock: boolean;
  lastStockNotifiedAt: string | null;
  lastTelegramMessageId: number | null;
};

export type NotifyCadence = {
  previouslyInStock: boolean;
  lastStockNotifiedAt: string | null;
  lastTelegramMessageId: number | null;
};

export function createNotifyCadenceStore() {
  const byProduct = new Map<string, NotifyCadence>();

  return {
    remember(watch: NotifyCadenceFields) {
      byProduct.set(watch.productId, {
        previouslyInStock: Boolean(watch.previouslyInStock),
        lastStockNotifiedAt: watch.lastStockNotifiedAt ?? null,
        lastTelegramMessageId: watch.lastTelegramMessageId ?? null,
      });
    },

    hydrate(watch: NotifyCadenceFields) {
      const live = byProduct.get(watch.productId);
      if (!live) return false;
      watch.previouslyInStock = live.previouslyInStock;
      watch.lastStockNotifiedAt = live.lastStockNotifiedAt;
      watch.lastTelegramMessageId = live.lastTelegramMessageId;
      return true;
    },

    /**
     * First sight of a PID: seed from DB snapshot.
     * Later loads: overlay in-process cadence (may be newer than DB).
     */
    mergeFromLoad(watch: NotifyCadenceFields) {
      if (!byProduct.has(watch.productId)) this.remember(watch);
      else this.hydrate(watch);
    },

    has(productId: string) {
      return byProduct.has(productId);
    },

    get(productId: string) {
      return byProduct.get(productId) ?? null;
    },

    clear() {
      byProduct.clear();
    },

    get size() {
      return byProduct.size;
    },
  };
}

export type NotifyCadenceStore = ReturnType<typeof createNotifyCadenceStore>;
