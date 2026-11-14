'use client';

import { useCallback, useEffect, useState } from 'react';
import { CheckCircle2, XCircle } from 'lucide-react';
import type { AvailabilityProbeReport } from '@/lib/manual-supercoin-availability-probe';

function flag(value: boolean) {
  return value
    ? <em className="avail-yes"><CheckCircle2 size={14}/>Yes</em>
    : <em className="avail-no"><XCircle size={14}/>No</em>;
}

export default function AvailabilityProbePanel() {
  const [report, setReport] = useState<AvailabilityProbeReport | null>(null);
  const [error, setError] = useState('');

  const load = useCallback(async () => {
    const response = await fetch('/api/flipkart-availability-probe', { cache: 'no-store' });
    if (!response.ok) throw new Error('Could not load availability probe');
    setReport(await response.json() as AvailabilityProbeReport);
  }, []);

  useEffect(() => {
    let cancelled = false;
    const boot = async () => {
      try {
        const response = await fetch('/api/flipkart-availability-probe', { method: 'POST' });
        const body = await response.json() as { error?: string; reason?: string };
        if (!response.ok && body.reason !== 'already_running') {
          throw new Error(body.error ?? 'Could not start probe');
        }
        if (!cancelled) await load();
      } catch (caught) {
        if (!cancelled) setError(caught instanceof Error ? caught.message : 'Could not start probe');
      }
    };
    void boot();
    return () => { cancelled = true; };
  }, [load]);

  useEffect(() => {
    const timer = window.setInterval(() => {
      void load().catch(() => undefined);
    }, 1500);
    return () => window.clearInterval(timer);
  }, [load]);

  const rows = [...(report?.rows ?? [])].sort((a, b) => Number(b.availableSomewhere) - Number(a.availableSomewhere) || a.label.localeCompare(b.label));
  const somewhere = rows.filter(row => row.availableSomewhere).length;
  const running = report?.status === 'running';
  const done = report?.done ?? 0;
  const total = report?.total ?? 0;
  const percent = total > 0 ? Math.min(100, Math.round((done / total) * 100)) : 0;

  return <section className="avail-probe">
    <header>
      <div>
        <b>Buy-box probe</b>
        <p>Runs on its own. Banner on, Notify off, and Change off means the watch is in stock.</p>
      </div>
      <div className="avail-progress">
        <div><span>{running ? `Pass ${report?.pass ?? 1}` : 'Waiting'}</span><b>{done}/{total}</b></div>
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
      ? <div className="fk-watch-empty"><b>Starting probe</b><p>Every Manual SuperCoins watch is checked again as soon as the pass finishes.</p></div>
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
