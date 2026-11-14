'use client';

import { useCallback, useEffect, useState } from 'react';
import { CheckCircle2, XCircle } from 'lucide-react';
import type { AvailabilityProbeReport } from '@/lib/manual-supercoin-availability-probe';

function flag(value: boolean) {
  return value
    ? <em className="avail-yes"><CheckCircle2 size={14}/>Yes</em>
    : <em className="avail-no"><XCircle size={14}/>No</em>;
}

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

  const load = useCallback(async () => {
    const response = await fetch(endpoint, { cache: 'no-store' });
    if (!response.ok) {
      const body = await response.json().catch(() => ({})) as { error?: string };
      throw new Error(body.error ?? `Could not load ${host} probe`);
    }
    setReport(await response.json() as AvailabilityProbeReport);
    setError('');
  }, [endpoint, host]);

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

  const rows = [...(report?.rows ?? [])].sort((a, b) => Number(b.availableSomewhere) - Number(a.availableSomewhere) || a.label.localeCompare(b.label));
  const somewhere = rows.filter(row => row.availableSomewhere).length;
  const running = report?.status === 'running';
  const done = report?.done ?? 0;
  const total = report?.total ?? 0;
  const percent = total > 0 ? Math.min(100, Math.round((done / total) * 100)) : 0;

  return <section className={`avail-probe avail-probe-${host.toLowerCase()}`}>
    <header>
      <div>
        <b>Buy-box probe · {host}</b>
        <p>{blurb}</p>
      </div>
      <div className="avail-progress">
        <div><span>{running ? `Pass ${report?.pass ?? 1}` : (report?.status === 'stopped' ? 'Stopped' : 'Waiting')}</span><b>{done}/{total}</b></div>
        <div className="avail-bar"><i style={{ width: `${percent}%` }}/></div>
        {report?.current ? <small>{report.current}</small> : null}
      </div>
    </header>
    {error && <div className="gold-alert"><span>{error}</span></div>}
    <div className="fk-watch-summary">
      <div><small>Checked</small><strong>{report?.done ?? 0}</strong></div>
      <div><small>Banner</small><strong>{rows.filter(row => row.banner).length}</strong></div>
      <div><small>Notify</small><strong>{rows.filter(row => row.notify).length}</strong></div>
      <div><small>Buyable somewhere</small><strong>{somewhere}</strong></div>
    </div>
    {!rows.length && !running
      ? <div className="fk-watch-empty"><b>{host === 'VM' ? 'Waiting for VM probe' : 'Mac probe idle'}</b><p>{host === 'VM' ? 'SSH-ing the live report from the VM loop.' : 'Local loop is off — status only, does not start a Mac probe.'}</p></div>
      : <div className="avail-table-wrap">
        <table>
          <thead>
            <tr>
              <th>Watch</th>
              <th>Seller</th>
              <th>SuperCoins banner</th>
              <th>Notify button</th>
              <th>Change address</th>
            </tr>
          </thead>
          <tbody>
            {rows.map(row => <tr key={row.productId} className={row.availableSomewhere ? 'avail-hit' : undefined}>
              <td>
                <b>{row.title || row.label}</b>
                <small>{row.productId}{row.error ? ` · ${row.error}` : ''}</small>
                <span className="avail-links">
                  {row.extrapeUrl ? <a href={row.extrapeUrl} target="_blank" rel="noreferrer">ExtraPe</a> : <span>ExtraPe —</span>}
                  {row.earnlyUrl ? <a href={row.earnlyUrl} target="_blank" rel="noreferrer">Earnly</a> : <span>Earnly —</span>}
                </span>
              </td>
              <td><b>{row.seller || '—'}</b></td>
              <td>{flag(row.banner)}{row.bannerText ? <small>{row.bannerText}</small> : null}</td>
              <td>{flag(row.notify)}</td>
              <td>{flag(row.changeAddress)}{row.addressControl ? <small>{row.addressControl}</small> : null}</td>
            </tr>)}
          </tbody>
        </table>
      </div>}
  </section>;
}

export function AvailabilityProbePage() {
  return <div className="avail-probe-stack">
    <AvailabilityProbePanel
      host="VM"
      endpoint="/api/flipkart-availability-probe/vm"
      pollMs={3000}
      blurb="Live loop on the Oracle VM (pm2 dealradar-probe). Banner on, Notify off, and Change off means in stock. Telegram sends from this host."
    />
    <AvailabilityProbePanel
      host="Mac"
      endpoint="/api/flipkart-availability-probe"
      pollMs={2000}
      blurb="Local status only — does not start a Mac probe. Keep this off while the VM owns the loop."
    />
  </div>;
}
