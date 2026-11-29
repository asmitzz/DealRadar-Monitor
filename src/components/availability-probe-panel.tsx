'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Bell, BellOff, CheckCircle2, Send, Timer, XCircle } from 'lucide-react';
import { HotCartStockPanel } from '@/components/hot-cart-stock-panel';
import type {
  AvailabilityProbeAssignedWatch,
  AvailabilityProbeReport,
  AvailabilityProbeRow,
  AvailabilityProbeWorkerProgress,
} from '@/lib/manual-supercoin-availability-probe';

function workerLabel(worker: AvailabilityProbeWorkerProgress['worker'] | string) {
  const match = /^worker-(\d+)$/i.exec(String(worker || ''));
  if (match) {
    const n = Number(match[1]);
    if (n >= 1 && n <= 5) return `Hot ${n}`;
    if (n >= 16 && n <= 19) return `Rest ${n - 15}`;
    return `Worker ${n}`;
  }
  return 'Probe';
}

function incompleteShardsCopy(warning: string) {
  const raw = warning.startsWith('incomplete_shards:')
    ? warning.slice('incomplete_shards:'.length)
    : warning;
  const labels = raw
    .split(',')
    .map(part => part.trim())
    .filter(Boolean)
    .map(id => workerLabel(id));
  if (!labels.length) return null;
  return `Down right now: ${labels.join(', ')}. Those shards look stopped/stale — SKUs on them may lag until the probe is back.`;
}

function progressStatusLabel(
  status: AvailabilityProbeWorkerProgress['status'] | AvailabilityProbeReport['status'] | undefined,
  pass: number,
) {
  if (status === 'running') return `Pass ${pass || 1}`;
  if (status === 'stopped') return 'Stopped';
  if (status === 'error') return 'Error';
  if (status === 'done') return 'Done';
  return 'Waiting';
}

function shortenAssigned(name: string, max = 28) {
  const trimmed = name.trim();
  if (trimmed.length <= max) return trimmed;
  return `${trimmed.slice(0, max - 1)}…`;
}

function productHref(item: AvailabilityProbeAssignedWatch) {
  const url = item.productUrl?.trim();
  if (url) return url;
  if (item.productId) return `https://www.flipkart.com/x/p/x?pid=${encodeURIComponent(item.productId)}`;
  return null;
}

function ProgressBlock({
  label,
  status,
  pass,
  done,
  total,
  current,
}: {
  label: string;
  status: AvailabilityProbeWorkerProgress['status'] | AvailabilityProbeReport['status'] | undefined;
  pass: number;
  done: number;
  total: number;
  current: string | null | undefined;
}) {
  const percent = total > 0 ? Math.min(100, Math.round((done / total) * 100)) : 0;
  return <div className="avail-progress">
    <div>
      <span>{label}</span>
      <b>{done}/{total}</b>
    </div>
    <div className="avail-bar"><i style={{ width: `${percent}%` }}/></div>
    <small>{progressStatusLabel(status, pass)}{current ? ` · ${current}` : ''}</small>
  </div>;
}

/** Hot tile: product photo/name first; Hot # + pass as quiet meta. */
function HotWorkerCard({
  worker,
}: {
  worker: AvailabilityProbeWorkerProgress;
}) {
  const label = workerLabel(worker.worker);
  const assigned = worker.assigned ?? [];
  const percent = worker.total > 0
    ? Math.min(100, Math.round((worker.done / worker.total) * 100))
    : 0;
  return <div className="avail-hot-card">
    <div className="avail-hot-card-top">
      <span>{label}</span>
      <b>{progressStatusLabel(worker.status, worker.pass)}</b>
    </div>
    {assigned.length > 0 ? (
      <div className="avail-hot-products">
        {assigned.map(item => {
          const href = productHref(item);
          const inner = <>
            {item.imageUrl
              ? <img src={item.imageUrl} alt="" />
              : <span className="avail-assigned-ph" aria-hidden />}
            <span className="avail-hot-name">{shortenAssigned(item.label, 36)}</span>
          </>;
          return href ? (
            <a
              key={item.productId}
              className="avail-hot-product"
              href={href}
              target="_blank"
              rel="noreferrer"
              title={item.label}
            >
              {inner}
            </a>
          ) : (
            <span key={item.productId} className="avail-hot-product" title={item.label}>
              {inner}
            </span>
          );
        })}
      </div>
    ) : (
      <p className="avail-hot-empty">No watch assigned</p>
    )}
    <div className="avail-bar"><i style={{ width: `${percent}%` }}/></div>
  </div>;
}

function flag(value: boolean) {
  return value
    ? <em className="avail-yes"><CheckCircle2 size={14}/>Yes</em>
    : <em className="avail-no"><XCircle size={14}/>No</em>;
}

type ProbeFilter = 'all' | 'in-stock' | 'out-of-stock' | 'scan-alerts-off' | 'debounce-on';

type AvailabilityProbePanelProps = {
  host: 'VM' | 'Mac';
  endpoint: string;
  /** Poll interval; VM SSH is heavier so default slower there. */
  pollMs?: number;
  blurb: string;
};

export default function AvailabilityProbePanel({
  host,
  endpoint,
  pollMs = 1500,
  blurb,
}: AvailabilityProbePanelProps) {
  const [report, setReport] = useState<AvailabilityProbeReport | null>(null);
  const [error, setError] = useState('');
  const [filter, setFilter] = useState<ProbeFilter>('all');
  const [alertOverride, setAlertOverride] = useState<Record<string, boolean>>({});
  const [debounceOverride, setDebounceOverride] = useState<Record<string, boolean>>({});
  const [savingId, setSavingId] = useState<string | null>(null);
  const [postingId, setPostingId] = useState<string | null>(null);
  const [postedId, setPostedId] = useState<string | null>(null);
  /** First-seen order — keeps rows from jumping when availableSomewhere flips. */
  const rowOrderRef = useRef<string[]>([]);

  const load = useCallback(async () => {
    const response = await fetch(endpoint, { cache: 'no-store' });
    if (!response.ok) {
      const body = await response.json().catch(() => ({})) as { error?: string };
      throw new Error(body.error ?? `Could not load ${host} probe`);
    }
    const next = await response.json() as AvailabilityProbeReport;
    const seen = new Set(rowOrderRef.current);
    for (const row of next.rows) {
      if (seen.has(row.productId)) continue;
      rowOrderRef.current.push(row.productId);
      seen.add(row.productId);
    }
    const present = new Set(next.rows.map(row => row.productId));
    rowOrderRef.current = rowOrderRef.current.filter(id => present.has(id));
    setReport(next);
    setAlertOverride(current => {
      const kept: Record<string, boolean> = {};
      for (const [productId, value] of Object.entries(current)) {
        const row = next.rows.find(item => item.productId === productId);
        if (row && (row.scanNotify !== false) !== value) kept[productId] = value;
      }
      return kept;
    });
    setDebounceOverride(current => {
      const kept: Record<string, boolean> = {};
      for (const [productId, value] of Object.entries(current)) {
        const row = next.rows.find(item => item.productId === productId);
        if (row && (row.notifyDebounce === true) !== value) kept[productId] = value;
      }
      return kept;
    });
    setError('');
  }, [endpoint, host]);

  const toggleScanAlerts = async (row: AvailabilityProbeRow) => {
    const current = alertOverride[row.productId] ?? row.scanNotify !== false;
    const next = !current;
    setSavingId(row.productId);
    setAlertOverride(prev => ({ ...prev, [row.productId]: next }));
    try {
      const response = await fetch('/api/flipkart-manual-supercoins', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'set-scan-notify', productId: row.productId, scanNotify: next }),
      });
      const body = await response.json() as { error?: string };
      if (!response.ok) throw new Error(body.error ?? 'Could not update scan alerts');
      setError('');
    } catch (caught) {
      setAlertOverride(prev => ({ ...prev, [row.productId]: current }));
      setError(caught instanceof Error ? caught.message : 'Could not update scan alerts');
    } finally {
      setSavingId(null);
    }
  };

  const toggleNotifyDebounce = async (row: AvailabilityProbeRow) => {
    const current = debounceOverride[row.productId] ?? row.notifyDebounce === true;
    const next = !current;
    setSavingId(`debounce:${row.productId}`);
    setDebounceOverride(prev => ({ ...prev, [row.productId]: next }));
    try {
      const response = await fetch('/api/flipkart-manual-supercoins', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'set-notify-debounce', productId: row.productId, notifyDebounce: next }),
      });
      const body = await response.json() as { error?: string };
      if (!response.ok) throw new Error(body.error ?? 'Could not update debounce');
      setError('');
    } catch (caught) {
      setDebounceOverride(prev => ({ ...prev, [row.productId]: current }));
      setError(caught instanceof Error ? caught.message : 'Could not update debounce');
    } finally {
      setSavingId(null);
    }
  };

  const postToTelegram = async (row: AvailabilityProbeRow) => {
    setPostingId(row.productId);
    setPostedId(null);
    try {
      const response = await fetch('/api/flipkart-manual-supercoins', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'post-probe-telegram', productId: row.productId }),
      });
      const body = await response.json() as { posted?: boolean; reason?: string; error?: string };
      if (!response.ok || !body.posted) {
        const reason = body.reason === 'no_seller'
          ? 'No seller on this product, so Telegram was not posted.'
          : body.reason === 'telegram_not_configured'
            ? 'Telegram is not configured on this machine.'
            : body.reason === 'missing_watch'
              ? 'This product is not in the catalogue.'
              : body.error ?? 'Could not post to Telegram';
        throw new Error(reason);
      }
      setPostedId(row.productId);
      setError('');
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : 'Could not post to Telegram');
    } finally {
      setPostingId(null);
    }
  };

  // Read-only — never POST/start a local probe from this panel.
  useEffect(() => {
    let cancelled = false;
    void load()
      .catch(caught => {
        if (!cancelled) setError(caught instanceof Error ? caught.message : `Could not load ${host} probe`);
      });
    return () => { cancelled = true; };
  }, [load, host]);

  useEffect(() => {
    const timer = window.setInterval(() => {
      void load().catch(() => undefined);
    }, pollMs);
    return () => window.clearInterval(timer);
  }, [load, pollMs]);

  const stableRows = useMemo(() => {
    const incoming = report?.rows ?? [];
    const byId = new Map(incoming.map(row => [row.productId, row]));
    return rowOrderRef.current
      .map(id => byId.get(id))
      .filter((row): row is AvailabilityProbeRow => Boolean(row));
  }, [report]);

  const alertsOnFor = useCallback((row: AvailabilityProbeRow) => (
    alertOverride[row.productId] ?? row.scanNotify !== false
  ), [alertOverride]);

  const debounceOnFor = useCallback((row: AvailabilityProbeRow) => (
    debounceOverride[row.productId] ?? row.notifyDebounce === true
  ), [debounceOverride]);

  const counts = useMemo(() => ({
    all: stableRows.length,
    inStock: stableRows.filter(row => row.availableSomewhere).length,
    outOfStock: stableRows.filter(row => !row.availableSomewhere).length,
    scanAlertsOff: stableRows.filter(row => !alertsOnFor(row)).length,
    debounceOn: stableRows.filter(row => debounceOnFor(row)).length,
  }), [stableRows, alertsOnFor, debounceOnFor]);

  const rows = useMemo(() => {
    switch (filter) {
      case 'in-stock':
        return stableRows.filter(row => row.availableSomewhere);
      case 'out-of-stock':
        return stableRows.filter(row => !row.availableSomewhere);
      case 'scan-alerts-off':
        return stableRows.filter(row => !alertsOnFor(row));
      case 'debounce-on':
        return stableRows.filter(row => debounceOnFor(row));
      default:
        return stableRows;
    }
  }, [filter, stableRows, alertsOnFor, debounceOnFor]);

  const somewhere = counts.inStock;
  const running = report?.status === 'running';
  // Hide padded empty slots; show hot 1-SKU shards + rest when they have work.
  const shardProgress = report?.workers && report.workers.length > 1
    ? report.workers.filter(worker => (worker.total || 0) > 0 || worker.status === 'running')
    : null;
  const hotWorkers = shardProgress?.filter(worker => (
    /^worker-[1-5]$/i.test(String(worker.worker || ''))
  )) ?? [];
  const restWorkers = shardProgress?.filter(worker => (
    !/^worker-[1-5]$/i.test(String(worker.worker || ''))
  )) ?? [];
  const shardWarning = report?.warning?.startsWith('incomplete_shards:')
    ? incompleteShardsCopy(report.warning)
    : report?.warning || null;

  return <section className={`avail-probe avail-probe-${host.toLowerCase()}`}>
    <header>
      <div className="avail-probe-heading">
        <b>Buy-box probe · {host}</b>
        <p>{blurb}</p>
      </div>
      {shardProgress ? (
        <div className="avail-shard-sections">
          {hotWorkers.length > 0 && (
            <div className="avail-shard-section">
              <div className="avail-shard-heading">Hot · {hotWorkers.length}</div>
              <div className="avail-hot-grid">
                {hotWorkers.map(worker => (
                  <HotWorkerCard key={worker.worker} worker={worker} />
                ))}
              </div>
            </div>
          )}
          {restWorkers.length > 0 && (
            <div className="avail-shard-section">
              <div className="avail-shard-heading">Rest · {restWorkers.length}</div>
              <div className="avail-progress-stack avail-progress-grid">
                {restWorkers.map(worker => (
                  <ProgressBlock
                    key={worker.worker}
                    label={workerLabel(worker.worker)}
                    status={worker.status}
                    pass={worker.pass}
                    done={worker.done}
                    total={worker.total}
                    current={worker.current}
                  />
                ))}
              </div>
            </div>
          )}
        </div>
      ) : (
        <div className="avail-progress-stack">
          <ProgressBlock
            label="Probe"
            status={report?.status}
            pass={report?.pass ?? 0}
            done={report?.done ?? 0}
            total={report?.total ?? 0}
            current={report?.current}
          />
        </div>
      )}
    </header>
    {error && <div className="gold-alert"><span>{error}</span></div>}
    {shardWarning && <div className="gold-alert"><span>{shardWarning}</span></div>}
    <div className="fk-watch-summary">
      <div><small>Checked</small><strong>{report?.done ?? 0}</strong></div>
      <div><small>Banner</small><strong>{stableRows.filter(row => row.banner).length}</strong></div>
      <div><small>Notify</small><strong>{stableRows.filter(row => row.notify).length}</strong></div>
      <div><small>Buyable somewhere</small><strong>{somewhere}</strong></div>
    </div>
    {stableRows.length > 0 && (
      <div className="tabs" role="tablist" aria-label={`${host} probe filters`}>
        <button type="button" className={filter === 'all' ? 'tab active' : 'tab'} onClick={() => setFilter('all')}>
          All · {counts.all}
        </button>
        <button type="button" className={filter === 'in-stock' ? 'tab active' : 'tab'} onClick={() => setFilter('in-stock')}>
          In stock · {counts.inStock}
        </button>
        <button type="button" className={filter === 'out-of-stock' ? 'tab active' : 'tab'} onClick={() => setFilter('out-of-stock')}>
          Out of stock · {counts.outOfStock}
        </button>
        <button type="button" className={filter === 'scan-alerts-off' ? 'tab active' : 'tab'} onClick={() => setFilter('scan-alerts-off')}>
          Scan alerts off · {counts.scanAlertsOff}
        </button>
        <button type="button" className={filter === 'debounce-on' ? 'tab active' : 'tab'} onClick={() => setFilter('debounce-on')}>
          Debounce on · {counts.debounceOn}
        </button>
      </div>
    )}
    {!stableRows.length && !running
      ? <div className="fk-watch-empty"><b>{host === 'VM' ? 'Waiting for VM probe' : 'Mac probe idle'}</b><p>{host === 'VM' ? 'SSH-ing the live report from the VM loop.' : 'Local loop is off — status only, does not start a Mac probe.'}</p></div>
      : !rows.length
        ? <div className="fk-watch-empty"><b>No matches</b><p>Nothing in this filter right now.</p></div>
        : <div className="avail-table-wrap">
        <table>
          <thead>
            <tr>
              <th>Watch</th>
              <th>Seller</th>
              <th>SuperCoins banner</th>
              <th>Notify button</th>
              <th>Change address</th>
              <th>Scan alerts</th>
              <th>Debounce</th>
              <th>Telegram</th>
            </tr>
          </thead>
          <tbody>
            {rows.map(row => {
              const alertsOn = alertsOnFor(row);
              const debounceOn = debounceOnFor(row);
              return <tr key={row.productId} className={row.availableSomewhere ? 'avail-hit' : undefined}>
              <td>
                <div className="avail-product">
                  {row.imageUrl
                    ? <img src={row.imageUrl} alt="" />
                    : <span className="avail-photo-fallback" aria-hidden="true" />}
                  <div>
                    <b>{row.title || row.label}</b>
                    <small>{row.productId}{row.error ? ` · ${row.error}` : ''}</small>
                    <span className="avail-links">
                      {row.extrapeUrl ? <a href={row.extrapeUrl} target="_blank" rel="noreferrer">ExtraPe</a> : <span>ExtraPe —</span>}
                      {row.earnlyUrl ? <a href={row.earnlyUrl} target="_blank" rel="noreferrer">Earnly</a> : <span>Earnly —</span>}
                    </span>
                  </div>
                </div>
              </td>
              <td><b>{row.seller || '—'}</b></td>
              <td>{row.alertsPaused ? <small>Alerts off</small> : <>{flag(row.banner)}{row.bannerText ? <small>{row.bannerText}</small> : null}</>}</td>
              <td>{row.alertsPaused ? <small>—</small> : flag(row.notify)}</td>
              <td>{row.alertsPaused ? <small>—</small> : <>{flag(row.changeAddress)}{row.addressControl ? <small>{row.addressControl}</small> : null}</>}</td>
              <td>
                <button
                  type="button"
                  className={alertsOn ? 'avail-alert on' : 'avail-alert off'}
                  disabled={savingId === row.productId}
                  onClick={() => void toggleScanAlerts(row)}
                  title={alertsOn ? 'Scan alerts are on. Click to mute this product.' : 'Scan alerts are off. Click to turn them back on.'}
                >
                  {alertsOn ? <Bell size={14}/> : <BellOff size={14}/>}
                  {alertsOn ? 'On' : 'Off'}
                </button>
              </td>
              <td>
                <button
                  type="button"
                  className={debounceOn ? 'avail-alert on' : 'avail-alert off'}
                  disabled={savingId === `debounce:${row.productId}`}
                  onClick={() => void toggleNotifyDebounce(row)}
                  title={debounceOn
                    ? 'Debounce on — Telegram after 3 consecutive buyable passes. Click to turn off.'
                    : 'Debounce off — Telegram on first buyable pass. Click to require 3 consecutive passes.'}
                >
                  <Timer size={14}/>
                  {debounceOn ? 'On' : 'Off'}
                </button>
              </td>
              <td>
                <button
                  type="button"
                  className="avail-post"
                  disabled={postingId === row.productId}
                  onClick={() => void postToTelegram(row)}
                  title="Send this product to Telegram now and mark it notified."
                >
                  <Send size={14}/>
                  {postingId === row.productId ? 'Posting…' : postedId === row.productId ? 'Posted' : 'Post'}
                </button>
              </td>
            </tr>;
            })}
          </tbody>
        </table>
      </div>}
  </section>;
}

export function AvailabilityProbePage() {
  return <div className="avail-probe-stack">
    <HotCartStockPanel
      host="VM"
      endpoint="/api/hot-cart-stock/vm"
      pollMs={3000}
    />
    <AvailabilityProbePanel
      host="VM"
      endpoint="/api/flipkart-availability-probe/vm"
      pollMs={3000}
      blurb="Live loop on the Oracle VM (pm2 dealradar-probe). In stock when SuperCoins cashback is over 50% and Notify Me is not showing. Telegram sends from this host."
    />
    <HotCartStockPanel
      host="Mac"
      endpoint="/api/hot-cart-stock"
      pollMs={2000}
    />
    <AvailabilityProbePanel
      host="Mac"
      endpoint="/api/flipkart-availability-probe"
      pollMs={2000}
      blurb="Local status only — does not start a Mac probe. Shows worker-1 / worker-2 progress when both shard reports are present."
    />
  </div>;
}
