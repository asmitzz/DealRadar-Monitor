'use client';

import { useEffect, useState } from 'react';
import type { HotCartReport, HotCartSkuReport } from '@/lib/hot-cart-stock';

type HotCartPanelProps = {
  host: 'VM' | 'Mac';
  endpoint: string;
  pollMs?: number;
};

function outcomeClass(outcome: HotCartSkuReport['lastOutcome']) {
  if (outcome === 'in') return 'hot-cart-pill in';
  if (outcome === 'oos') return 'hot-cart-pill oos';
  if (outcome === '429') return 'hot-cart-pill rate';
  if (outcome === 'err') return 'hot-cart-pill err';
  return 'hot-cart-pill';
}

function statusLabel(status: HotCartReport['status']) {
  if (status === 'running') return 'Running';
  if (status === 'stopped') return 'Stopped';
  return 'Idle';
}

export function HotCartStockPanel({ host, endpoint, pollMs = 3000 }: HotCartPanelProps) {
  const [report, setReport] = useState<HotCartReport | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let alive = true;
    const load = async () => {
      try {
        const res = await fetch(endpoint, { cache: 'no-store' });
        const body = await res.json() as HotCartReport & { error?: string };
        if (!alive) return;
        if (!res.ok) {
          setError(body.error || `HTTP ${res.status}`);
          return;
        }
        setError(null);
        setReport(body);
      } catch (e) {
        if (!alive) return;
        setError(e instanceof Error ? e.message : String(e));
      }
    };
    void load();
    const t = setInterval(() => void load(), pollMs);
    return () => {
      alive = false;
      clearInterval(t);
    };
  }, [endpoint, pollMs]);

  const stats = report?.stats;
  const shards = report?.shards ?? [];
  const inSkus = shards.flatMap(s => s.skus.filter(sku => sku.lastOutcome === 'in'));

  return (
    <section className={`avail-probe avail-probe-${host.toLowerCase()} hot-cart-panel`}>
      <header>
        <div className="avail-probe-heading">
          <b>Hot cart · {host}</b>
          <p>
            Guest <code>/api/5/cart</code> on worker-1..N (pm2 dealradar-hot-cart).
            IN + DB banner/eligible → Telegram (same template as buy-box probe).
          </p>
        </div>
        <div className="hot-cart-meta">
          <span className={`hot-cart-status ${report?.status || 'idle'}`}>
            {statusLabel(report?.status || 'idle')}
          </span>
          <small>
            {report?.intervalMs ? `${report.intervalMs}ms pace` : '—'}
            {report?.workers ? ` · ${report.workers} workers` : ''}
            {report?.updatedAt ? ` · updated ${new Date(report.updatedAt).toLocaleTimeString()}` : ''}
          </small>
        </div>
      </header>

      {error && <div className="gold-alert"><span>{error}</span></div>}

      <div className="fk-watch-summary">
        <div><small>Cart IN</small><strong>{stats?.ok ?? 0}</strong></div>
        <div><small>OOS</small><strong>{stats?.oos ?? 0}</strong></div>
        <div><small>429</small><strong>{stats?.r429 ?? 0}</strong></div>
        <div><small>TG sent</small><strong>{stats?.tg ?? 0}</strong></div>
        <div><small>Errors</small><strong>{stats?.err ?? 0}</strong></div>
      </div>

      {inSkus.length > 0 && (
        <div className="hot-cart-in-banner">
          <b>Present in cart now</b>
          <div className="hot-cart-in-list">
            {inSkus.map(sku => (
              <span key={sku.productId} title={sku.lastSkipReason || undefined}>
                {sku.title || sku.productId}
                {sku.lastSkipReason ? ` · ${sku.lastSkipReason}` : ''}
              </span>
            ))}
          </div>
        </div>
      )}

      {!shards.length ? (
        <div className="fk-watch-empty">
          <b>{host === 'VM' ? 'Waiting for VM hot-cart report' : 'Mac hot-cart idle'}</b>
          <p>
            {host === 'VM'
              ? 'SSH reads .dealradar/hot-cart-stock-workers.json from dealradar-hot-cart.'
              : 'Start scripts/hot-cart-stock-workers.ts locally to populate the report.'}
          </p>
        </div>
      ) : (
        <div className="hot-cart-shards">
          {shards.map(shard => (
            <div key={shard.worker} className="hot-cart-shard">
              <div className="hot-cart-shard-head">
                <b>{/^worker-(\d+)$/i.exec(shard.worker)?.[1]
                  ? `Hot ${/^worker-(\d+)$/i.exec(shard.worker)![1]}`
                  : shard.worker}</b>
                <small>{shard.products} SKU · conc {shard.concurrency}</small>
              </div>
              <ul>
                {shard.skus.map(sku => (
                  <li key={sku.productId}>
                    <div>
                      <b>{sku.title || sku.productId}</b>
                      <small>{sku.productId}</small>
                    </div>
                    <span className={outcomeClass(sku.lastOutcome)}>
                      {sku.lastOutcome.toUpperCase()}
                      {sku.lastMs != null ? ` · ${sku.lastMs}ms` : ''}
                    </span>
                  </li>
                ))}
              </ul>
            </div>
          ))}
        </div>
      )}
    </section>
  );
}
