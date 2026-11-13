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
 * Appended to watch UPDATEs. Null token (classic scan) matches every row.
 * A queue scan writes only while this claim still owns an unexpired lease.
 */
export function manualSupercoinScanLeaseGuardSql(tokenParam: string, workerParam: string) {
  return `(
    ${tokenParam}::uuid IS NULL
    OR EXISTS (
      SELECT 1 FROM manual_supercoin_scan_jobs j
      WHERE j.product_id = flipkart_manual_supercoin_watches.product_id
        AND j.status = 'leased'
        AND j.claim_token = ${tokenParam}::uuid
        AND j.lease_expires_at > now()
        AND (${workerParam}::text IS NULL OR j.leased_by = ${workerParam})
    )
  )`;
}
