import assert from 'node:assert/strict';
import test from 'node:test';
import {
  createNotifyCadenceStore,
  type NotifyCadenceFields,
} from '../src/lib/manual-supercoin-notify-cadence';

function watch(overrides: Partial<NotifyCadenceFields> = {}): NotifyCadenceFields {
  return {
    productId: 'WATGXUQGY6XJEMCT',
    previouslyInStock: false,
    lastStockNotifiedAt: null,
    lastTelegramMessageId: null,
    ...overrides,
  };
}

test('hydrate is a no-op when the store has never seen the PID', () => {
  const store = createNotifyCadenceStore();
  const w = watch({ lastTelegramMessageId: 99 });
  assert.equal(store.hydrate(w), false);
  assert.equal(w.lastTelegramMessageId, 99);
});

test('remember then hydrate overwrites a stale pass snapshot', () => {
  const store = createNotifyCadenceStore();
  store.remember(watch({
    previouslyInStock: true,
    lastStockNotifiedAt: '2026-11-28T00:00:00.000Z',
    lastTelegramMessageId: 2049,
  }));

  const stalePassSnapshot = watch({
    previouslyInStock: false,
    lastStockNotifiedAt: null,
    lastTelegramMessageId: null,
  });
  assert.equal(store.hydrate(stalePassSnapshot), true);
  assert.equal(stalePassSnapshot.previouslyInStock, true);
  assert.equal(stalePassSnapshot.lastStockNotifiedAt, '2026-11-28T00:00:00.000Z');
  assert.equal(stalePassSnapshot.lastTelegramMessageId, 2049);
});

test('mergeFromLoad seeds once from DB then prefers in-process cadence', () => {
  const store = createNotifyCadenceStore();
  const fromDb = watch({
    previouslyInStock: false,
    lastStockNotifiedAt: null,
    lastTelegramMessageId: null,
  });
  store.mergeFromLoad(fromDb);
  assert.equal(store.size, 1);
  assert.equal(store.get(fromDb.productId)?.lastTelegramMessageId, null);

  // Trailing post stamped alert cadence.
  store.remember(watch({
    previouslyInStock: true,
    lastStockNotifiedAt: '2026-11-28T00:01:00.000Z',
    lastTelegramMessageId: 3001,
  }));

  // Next pass reload still sees nulls from DB timing, but merge overlays live map.
  const nextPassLoad = watch({
    previouslyInStock: false,
    lastStockNotifiedAt: null,
    lastTelegramMessageId: null,
  });
  store.mergeFromLoad(nextPassLoad);
  assert.equal(nextPassLoad.lastTelegramMessageId, 3001);
  assert.equal(nextPassLoad.lastStockNotifiedAt, '2026-11-28T00:01:00.000Z');
  assert.equal(nextPassLoad.previouslyInStock, true);
});

test('per-PID post chain: later post hydrates messageId stamped by earlier post', async () => {
  const store = createNotifyCadenceStore();
  const postByProduct = new Map<string, Promise<void>>();
  const pid = 'WATGXUQGY6XJEMCT';
  const seen: Array<number | null> = [];

  function enqueue(run: () => Promise<void>) {
    const prev = postByProduct.get(pid) ?? Promise.resolve();
    const next = prev.then(run, run).finally(() => {
      if (postByProduct.get(pid) === next) postByProduct.delete(pid);
    });
    postByProduct.set(pid, next);
    return next;
  }

  // Pass 1 post: alert stamps message id (DB not visible to pass-2 snapshot).
  const post1 = enqueue(async () => {
    const w = watch(); // stale nulls
    store.hydrate(w);
    seen.push(w.lastTelegramMessageId);
    w.previouslyInStock = true;
    w.lastStockNotifiedAt = '2026-11-28T00:02:00.000Z';
    w.lastTelegramMessageId = 4002;
    store.remember(w);
  });

  // Pass 2 post queued while post1 still "in flight" (same closed-over nulls).
  const post2Watch = watch(); // loaded before post1 stamped
  const post2 = enqueue(async () => {
    store.hydrate(post2Watch);
    seen.push(post2Watch.lastTelegramMessageId);
  });

  await Promise.all([post1, post2]);
  assert.deepEqual(seen, [null, 4002]);
  // Without hydrate, OOS flicker would get fallbackMessageId=null → action none.
  assert.equal(post2Watch.lastTelegramMessageId, 4002);
  assert.equal(post2Watch.lastStockNotifiedAt, '2026-11-28T00:02:00.000Z');
});

test('remember after OOS clear keeps messageId but nulls liveAt for next hydrate', () => {
  const store = createNotifyCadenceStore();
  store.remember(watch({
    previouslyInStock: true,
    lastStockNotifiedAt: '2026-11-28T00:03:00.000Z',
    lastTelegramMessageId: 5005,
  }));

  // Flicker retract path: clear notified-at, keep message id on watch.
  const afterOos = watch({
    previouslyInStock: false,
    lastStockNotifiedAt: null,
    lastTelegramMessageId: 5005,
  });
  store.remember(afterOos);

  const next = watch();
  store.hydrate(next);
  assert.equal(next.lastTelegramMessageId, 5005);
  assert.equal(next.lastStockNotifiedAt, null);
  assert.equal(next.previouslyInStock, false);
});
