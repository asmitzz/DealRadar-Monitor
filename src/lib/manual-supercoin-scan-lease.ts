import { AsyncLocalStorage } from 'node:async_hooks';

/** Per-product lease held by the queue worker. Classic scans leave this empty. */
export type ManualSupercoinScanLeaseContext = {
  claimToken: string;
  workerId: string;
};

export const manualSupercoinScanLeaseStore = new AsyncLocalStorage<ManualSupercoinScanLeaseContext>();

export function currentManualSupercoinScanLease() {
  return manualSupercoinScanLeaseStore.getStore() ?? null;
}

export class ManualSupercoinScanLeaseLostError extends Error {
  readonly productId: string;

  constructor(productId: string) {
    super(`scan_lease_lost:${productId}`);
    this.name = 'ManualSupercoinScanLeaseLostError';
    this.productId = productId;
  }
}

export function isManualSupercoinScanLeaseLost(error: unknown): error is ManualSupercoinScanLeaseLostError {
  return error instanceof ManualSupercoinScanLeaseLostError;
}

/**
 * Appended to watch UPDATEs. Scan-queue lease table is dropped (migration 027);
 * live probe / classic paths bind a null token and always pass.
 * Params are still referenced so callers can keep binding token + workerId.
 */
export function manualSupercoinScanLeaseGuardSql(tokenParam: string, workerParam: string) {
  return `(${tokenParam}::uuid IS NULL AND (${workerParam}::text IS NULL OR true))`;
}
