import type { AvailabilityProbeRow } from './manual-supercoin-availability-probe';
import { listAvailabilityProbeCatalog } from './manual-supercoin-watches';

/** Attach catalogue photo + scan-alert flag. Keep muted products visible so alerts can be turned back on. */
export async function decorateAvailabilityProbeRows(rows: AvailabilityProbeRow[]) {
  const catalog = await listAvailabilityProbeCatalog();
  const byId = new Map(catalog.map(item => [item.productId, item]));
  const decorated = rows.map(row => {
    const meta = byId.get(row.productId);
    return {
      ...row,
      imageUrl: meta?.imageUrl ?? row.imageUrl ?? null,
      scanNotify: meta ? meta.scanNotify !== false : row.scanNotify !== false,
      notifyDebounce: meta ? meta.notifyDebounce === true : row.notifyDebounce === true,
      alertsPaused: false,
    };
  });
  const seen = new Set(decorated.map(row => row.productId));
  for (const item of catalog) {
    if (item.scanNotify !== false || seen.has(item.productId)) continue;
    decorated.push({
      productId: item.productId,
      label: item.title || item.productId,
      title: item.title,
      productUrl: '',
      extrapeUrl: null,
      earnlyUrl: null,
      seller: item.seller,
      banner: false,
      bannerText: null,
      notify: false,
      changeAddress: false,
      addressControl: null,
      availableSomewhere: false,
      ms: null,
      error: null,
      imageUrl: item.imageUrl,
      scanNotify: false,
      notifyDebounce: item.notifyDebounce === true,
      alertsPaused: true,
    });
  }
  return decorated;
}
