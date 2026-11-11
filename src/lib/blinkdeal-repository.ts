import type { PoolClient } from 'pg';
import { db, transaction } from './db';
import { detectBlinkDealTransition, type BlinkDealProduct, type BlinkDealSnapshot } from './blinkdeal';

export const BLINKDEAL_ADVISORY_LOCK = 84629173;
export type BlinkDealStateRow = { status: 'inactive'|'active'|'error'; couponCodes: string[]; stateSignature: string|null; lastCheckedAt: string|null; lastSuccessfulCheckAt: string|null; lastActivationAt: string|null; lastChangeAt: string|null; workerHeartbeatAt: string|null; consecutiveFailures: number; lastError: string|null };
const stateColumns = `status,coupon_codes AS "couponCodes",state_signature AS "stateSignature",last_checked_at AS "lastCheckedAt",last_successful_check_at AS "lastSuccessfulCheckAt",last_activation_at AS "lastActivationAt",last_change_at AS "lastChangeAt",worker_heartbeat_at AS "workerHeartbeatAt",consecutive_failures AS "consecutiveFailures",last_error AS "lastError"`;

export async function tryBlinkDealLock(client: PoolClient) { return (await client.query<{ locked: boolean }>('SELECT pg_try_advisory_lock($1) AS locked', [BLINKDEAL_ADVISORY_LOCK])).rows[0].locked; }
export async function heartbeat(client: PoolClient) { await client.query('UPDATE blinkdeal_monitor_state SET worker_heartbeat_at=now(),updated_at=now() WHERE singleton=true'); }

export async function recordBlinkDealSuccess(snapshot: BlinkDealSnapshot, durationMs: number) {
  return transaction(async client => {
    const previous = (await client.query<BlinkDealStateRow>(`SELECT ${stateColumns} FROM blinkdeal_monitor_state WHERE singleton=true FOR UPDATE`)).rows[0];
    const transition = detectBlinkDealTransition({ status: previous.status, signature: previous.stateSignature }, snapshot);
    const now = new Date(); const latency = transition === 'activated' && previous.lastSuccessfulCheckAt ? Math.max(0, now.getTime() - new Date(previous.lastSuccessfulCheckAt).getTime()) : null;
    await client.query(`INSERT INTO blinkdeal_checks(status,http_status,duration_ms,coupon_codes,eligible_product_count) VALUES($1,200,$2,$3,$4)`, [snapshot.active ? 'active' : 'inactive', durationMs, snapshot.couponCodes, snapshot.products.length]);
    await client.query(`UPDATE blinkdeal_monitor_state SET status=$1,coupon_codes=$2,state_signature=$3,last_checked_at=now(),last_successful_check_at=now(),last_activation_at=CASE WHEN $4='activated' THEN now() ELSE last_activation_at END,last_change_at=CASE WHEN $4::text IS NOT NULL THEN now() ELSE last_change_at END,consecutive_failures=0,last_error=NULL,worker_heartbeat_at=now(),updated_at=now() WHERE singleton=true`, [snapshot.active ? 'active' : 'inactive', snapshot.couponCodes, snapshot.signature, transition]);
    await client.query('DELETE FROM blinkdeal_products');
    for (const product of snapshot.products) await saveProduct(client, product);
    if (transition) {
      const label = transition === 'activated' ? `Gold coupon activated: ${snapshot.couponCodes.join(', ')}` : transition === 'changed' ? `Gold coupon changed: ${snapshot.couponCodes.join(', ')}` : `Gold coupon expired or disappeared from public listings`;
      await client.query(`INSERT INTO blinkdeal_events(event_type,coupon_codes,previous_coupon_codes,state_signature,detection_latency_ms,message) VALUES($1,$2,$3,$4,$5,$6)`, [transition, snapshot.couponCodes, previous.couponCodes, snapshot.signature, latency, label]);
    }
    return { transition, previous };
  });
}
async function saveProduct(client: PoolClient, product: BlinkDealProduct) {
  await client.query(`INSERT INTO blinkdeal_products(product_id,product_name,brand,product_url,image_url,weight_grams,purity_fineness,purity_label,selling_price,coupon_price,coupon_code,coupon_discount,coupon_percent,available,inventory_count,effective_price_per_fine_gram) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16)`, [product.productId, product.productName, product.brand, product.productUrl, product.imageUrl, product.weightGrams, product.purityFineness, product.purityLabel, product.sellingPrice, product.couponPrice, product.couponCode, product.couponDiscount, product.couponPercent, product.available, product.inventoryCount, product.effectivePricePerFineGram]);
}
export async function recordBlinkDealFailure(error: string, durationMs: number, httpStatus?: number) {
  await transaction(async client => {
    await client.query(`INSERT INTO blinkdeal_checks(status,http_status,duration_ms,error_message) VALUES('error',$1,$2,$3)`, [httpStatus ?? null, durationMs, error.slice(0, 2000)]);
    await client.query(`UPDATE blinkdeal_monitor_state SET last_checked_at=now(),consecutive_failures=consecutive_failures+1,last_error=$1,worker_heartbeat_at=now(),updated_at=now() WHERE singleton=true`, [error.slice(0, 2000)]);
  });
}

export async function getBlinkDealDashboard() {
  const [state, products, events, checks] = await Promise.all([
    db.query<BlinkDealStateRow>(`SELECT ${stateColumns} FROM blinkdeal_monitor_state WHERE singleton=true`),
    db.query(`SELECT product_id AS "productId",product_name AS "productName",brand,product_url AS "productUrl",image_url AS "imageUrl",weight_grams::float AS "weightGrams",purity_label AS "purityLabel",selling_price::float AS "sellingPrice",coupon_price::float AS "couponPrice",coupon_code AS "couponCode",coupon_percent::float AS "couponPercent",available,inventory_count AS "inventoryCount",effective_price_per_fine_gram::float AS "effectivePricePerFineGram",observed_at AS "observedAt" FROM blinkdeal_products ORDER BY effective_price_per_fine_gram NULLS LAST LIMIT 30`),
    db.query(`SELECT id,event_type AS "eventType",detected_at AS "detectedAt",coupon_codes AS "couponCodes",previous_coupon_codes AS "previousCouponCodes",detection_latency_ms AS "detectionLatencyMs",message,acknowledged_at AS "acknowledgedAt" FROM blinkdeal_events ORDER BY detected_at DESC LIMIT 30`),
    db.query(`SELECT checked_at AS "checkedAt",status,http_status AS "httpStatus",duration_ms AS "durationMs",eligible_product_count AS "eligibleProductCount",error_message AS "errorMessage" FROM blinkdeal_checks ORDER BY checked_at DESC LIMIT 30`),
  ]);
  return { generatedAt: new Date().toISOString(), state: state.rows[0], products: products.rows, events: events.rows, checks: checks.rows };
}
