'use client';

import { useMemo, useState } from 'react';
import { Loader2, Search, Sparkles } from 'lucide-react';
import { DEAL_FINDER_QUERIES } from '@/lib/deal-finder-queries';

type BannerRow = {
  productId: string;
  hasBanner: boolean;
  coinAmount: number | null;
  price: number | null;
  mrp: number | null;
  percentage: number | null;
  mrpDiscountPct: number | null;
  seller: string | null;
  title: string | null;
  imageUrl: string | null;
  productUrl: string;
  error: string | null;
};

type ScFilter = 'warm' | 'hot' | 'any';

const money = (value: number) => new Intl.NumberFormat('en-IN', {
  style: 'currency',
  currency: 'INR',
  maximumFractionDigits: 0,
}).format(value);

function isExcludedTitle(title: string | null | undefined) {
  const t = (title || '').toLowerCase();
  if (!t) return false;
  if (/\bbrillare(?:science)?\b/.test(t)) return true;
  if (/\b(watch|watches|wristwatch|smartwatch)\b/.test(t)) return true;
  return false;
}

function scTier(row: BannerRow): 'hot' | 'warm' | 'low' | 'none' {
  const pct = row.percentage;
  if (pct == null || !(pct > 0)) return 'none';
  if (pct > 50 || row.hasBanner) return 'hot';
  if (pct >= 20) return 'warm';
  return 'low';
}

const MAX_SEARCH_PAGES = 25;
const DEFAULT_PAGES = 3;

export default function SupercoinDealFinderPanel() {
  const [query, setQuery] = useState(DEAL_FINDER_QUERIES[0] ?? 'bedsheet');
  const [pages, setPages] = useState(DEFAULT_PAGES);
  const [filter, setFilter] = useState<ScFilter>('warm');
  const [excludeNoise, setExcludeNoise] = useState(true);
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [rows, setRows] = useState<BannerRow[]>([]);
  const [meta, setMeta] = useState<{
    searchCount: number;
    probed: number;
    pagesDone: number;
    ms: number;
    queriesDone?: number;
    queriesTotal?: number;
  } | null>(null);

  const visible = useMemo(() => {
    let list = rows.filter((row) => !row.error);
    if (excludeNoise) list = list.filter((row) => !isExcludedTitle(row.title));
    if (filter === 'hot') list = list.filter((row) => scTier(row) === 'hot');
    else if (filter === 'warm') list = list.filter((row) => {
      const tier = scTier(row);
      return tier === 'hot' || tier === 'warm';
    });
    else list = list.filter((row) => (row.percentage ?? 0) > 0 || row.coinAmount != null);
    return [...list].sort((a, b) => (b.percentage ?? -1) - (a.percentage ?? -1));
  }, [rows, filter, excludeNoise]);

  const mergeRows = (prev: BannerRow[], next: BannerRow[]) => {
    const map = new Map(prev.map((row) => [row.productId, row]));
    for (const row of next) map.set(row.productId, row);
    return [...map.values()];
  };

  const searchPages = async (q: string, pageCount: number, globalSeen: Set<string>) => {
    const pids: string[] = [];
    let pagesDone = 0;
    for (let page = 1; page <= pageCount; page += 1) {
      const searchRes = await fetch('/api/supercoin-deal-finder', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ query: q, page }),
        cache: 'no-store',
      });
      const searchBody = await searchRes.json() as { pids?: string[]; error?: string };
      if (!searchRes.ok) throw new Error(searchBody.error || `Search HTTP ${searchRes.status}`);
      const pagePids = Array.isArray(searchBody.pids) ? searchBody.pids : [];
      if (!pagePids.length) break;
      pagesDone = page;
      for (const pid of pagePids) {
        if (globalSeen.has(pid)) continue;
        globalSeen.add(pid);
        pids.push(pid);
      }
    }
    return { pids, pagesDone };
  };

  const probePids = async (pids: string[], onChunk: (rows: BannerRow[]) => void) => {
    const allRows: BannerRow[] = [];
    for (let i = 0; i < pids.length; i += 40) {
      const chunk = pids.slice(i, i + 40);
      const bannerRes = await fetch('/api/supercoin-deal-finder/banner', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ pids: chunk }),
        cache: 'no-store',
      });
      const bannerBody = await bannerRes.json() as { rows?: BannerRow[]; error?: string };
      if (!bannerRes.ok) throw new Error(bannerBody.error || `Banner HTTP ${bannerRes.status}`);
      const chunkRows = bannerBody.rows ?? [];
      allRows.push(...chunkRows);
      onChunk(chunkRows);
    }
    return allRows;
  };

  const runScan = async () => {
    const q = query.trim();
    if (!q) {
      setError('Enter a Flipkart search query');
      return;
    }
    const pageCount = Math.max(1, Math.min(MAX_SEARCH_PAGES, Math.floor(pages) || DEFAULT_PAGES));
    setBusy(true);
    setError(null);
    setStatus(null);
    setRows([]);
    setMeta(null);
    const started = Date.now();
    try {
      const globalSeen = new Set<string>();
      setStatus(`Searching ${q}…`);
      const { pids, pagesDone } = await searchPages(q, pageCount, globalSeen);
      if (!pids.length) {
        setMeta({ searchCount: 0, probed: 0, pagesDone, ms: Date.now() - started });
        setError('No product IDs on these search pages — try another query.');
        return;
      }
      const allRows = await probePids(pids, (chunk) => {
        setRows((prev) => mergeRows(prev, chunk));
        setStatus(`Probing ${Math.min(pids.length, (chunk.length))}…`);
      });
      setRows(allRows);
      setMeta({
        searchCount: pids.length,
        probed: allRows.length,
        pagesDone,
        ms: Date.now() - started,
      });
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setStatus(null);
      setBusy(false);
    }
  };

  const runAllPresets = async () => {
    const pageCount = Math.max(1, Math.min(MAX_SEARCH_PAGES, Math.floor(pages) || DEFAULT_PAGES));
    setBusy(true);
    setError(null);
    setStatus(null);
    setRows([]);
    setMeta(null);
    const started = Date.now();
    const globalSeen = new Set<string>();
    let probed = 0;
    let pagesDoneMax = 0;
    let accumulated: BannerRow[] = [];
    try {
      for (let i = 0; i < DEAL_FINDER_QUERIES.length; i += 1) {
        const q = DEAL_FINDER_QUERIES[i];
        setQuery(q);
        setStatus(`Query ${i + 1}/${DEAL_FINDER_QUERIES.length}: ${q}`);
        const { pids, pagesDone } = await searchPages(q, pageCount, globalSeen);
        pagesDoneMax = Math.max(pagesDoneMax, pagesDone);
        if (!pids.length) {
          setMeta({
            searchCount: globalSeen.size,
            probed,
            pagesDone: pagesDoneMax,
            ms: Date.now() - started,
            queriesDone: i + 1,
            queriesTotal: DEAL_FINDER_QUERIES.length,
          });
          continue;
        }
        await probePids(pids, (chunk) => {
          probed += chunk.length;
          accumulated = mergeRows(accumulated, chunk);
          setRows([...accumulated]);
          setMeta({
            searchCount: globalSeen.size,
            probed,
            pagesDone: pagesDoneMax,
            ms: Date.now() - started,
            queriesDone: i + 1,
            queriesTotal: DEAL_FINDER_QUERIES.length,
          });
        });
      }
      setMeta({
        searchCount: globalSeen.size,
        probed,
        pagesDone: pagesDoneMax,
        ms: Date.now() - started,
        queriesDone: DEAL_FINDER_QUERIES.length,
        queriesTotal: DEAL_FINDER_QUERIES.length,
      });
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setStatus(null);
      setBusy(false);
    }
  };

  return (
    <div className="sources-panel" style={{ padding: 18 }}>
      <div className="panel-head" style={{ alignItems: 'flex-start' }}>
        <div>
          <b>SuperCoin deal finder</b>
          <p>
            {DEAL_FINDER_QUERIES.length} famous Flipkart searches · {DEFAULT_PAGES} pages each · filter ≥20% (warm) or &gt;50% (hot).
            Live probe alerts stay &gt;50%. Background batch also writes <code>.tmp/deal-finder-batch/</code>.
          </p>
        </div>
      </div>

      <div style={{
        display: 'flex',
        flexWrap: 'wrap',
        gap: 6,
        marginBottom: 12,
        maxHeight: 140,
        overflowY: 'auto',
        paddingBottom: 4,
      }}
      >
        {DEAL_FINDER_QUERIES.map((preset) => (
          <button
            key={preset}
            type="button"
            className="tool-btn"
            disabled={busy}
            onClick={() => setQuery(preset)}
            style={{ fontSize: 10, padding: '4px 8px' }}
          >
            {preset}
          </button>
        ))}
      </div>

      <div className="toolbar" style={{ marginBottom: 12, flexWrap: 'wrap', gap: 8 }}>
        <label className="search" style={{ flex: 1, minWidth: 220 }}>
          <Search size={14} />
          <input
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !busy) void runScan();
            }}
            placeholder="Flipkart search query"
            disabled={busy}
          />
        </label>
        <label style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 11, color: '#777d8d' }}>
          Pages
          <input
            type="number"
            min={1}
            max={MAX_SEARCH_PAGES}
            value={pages}
            disabled={busy}
            onChange={(e) => setPages(Math.max(1, Math.min(MAX_SEARCH_PAGES, Number(e.target.value) || DEFAULT_PAGES)))}
            style={{ width: 56, padding: '6px 8px', border: '1px solid #e5e7ef', borderRadius: 8 }}
          />
        </label>
        <button type="button" className="tool-btn" disabled={busy} onClick={() => void runScan()}>
          {busy
            ? <Loader2 size={14} style={{ animation: 'spin 1s linear infinite' }} />
            : <Sparkles size={14} />}
          {busy ? (status || 'Scanning…') : `Scan ${pages} page${pages === 1 ? '' : 's'}`}
        </button>
        <button
          type="button"
          className="tool-btn"
          disabled={busy}
          onClick={() => void runAllPresets()}
          title="Runs all presets in this browser tab (keep tab open)"
        >
          Scan all {DEAL_FINDER_QUERIES.length}
        </button>
      </div>

      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, marginBottom: 14, alignItems: 'center' }}>
        {([
          ['warm', '≥20% warm'],
          ['hot', '>50% hot'],
          ['any', 'Any SC text'],
        ] as const).map(([id, label]) => (
          <button
            key={id}
            type="button"
            className={filter === id ? 'tool-btn active' : 'tool-btn'}
            onClick={() => setFilter(id)}
          >
            {label}
          </button>
        ))}
        <label style={{ marginLeft: 'auto', display: 'flex', alignItems: 'center', gap: 6, fontSize: 11, color: '#777d8d' }}>
          <input
            type="checkbox"
            checked={excludeNoise}
            onChange={(e) => setExcludeNoise(e.target.checked)}
          />
          Hide watches + Brillare titles
        </label>
      </div>

      {error && (
        <p style={{ color: '#c0392b', fontSize: 12, marginBottom: 10 }}>{error}</p>
      )}
      {(status || meta) && (
        <p style={{ color: '#969baa', fontSize: 11, marginBottom: 10 }}>
          {status ? `${status} · ` : ''}
          {meta
            ? [
              meta.queriesDone != null ? `queries ${meta.queriesDone}/${meta.queriesTotal}` : null,
              `pages ${meta.pagesDone}`,
              `unique PIDs ${meta.searchCount}`,
              `probed ${meta.probed}`,
              `showing ${visible.length}`,
              `${meta.ms}ms`,
            ].filter(Boolean).join(' · ')
            : null}
        </p>
      )}

      <div style={{ overflowX: 'auto' }}>
        <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 12 }}>
          <thead>
            <tr style={{ textAlign: 'left', color: '#969baa', borderBottom: '1px solid #f0f1f5' }}>
              <th style={{ padding: '8px 6px' }}>Product</th>
              <th style={{ padding: '8px 6px' }}>SC%</th>
              <th style={{ padding: '8px 6px' }}>Coins</th>
              <th style={{ padding: '8px 6px' }}>Price</th>
              <th style={{ padding: '8px 6px' }}>Seller</th>
              <th style={{ padding: '8px 6px' }}>Tier</th>
            </tr>
          </thead>
          <tbody>
            {visible.map((row) => {
              const tier = scTier(row);
              return (
                <tr key={row.productId} style={{ borderBottom: '1px solid #f0f1f5' }}>
                  <td style={{ padding: '10px 6px', maxWidth: 360 }}>
                    <a
                      href={row.productUrl}
                      target="_blank"
                      rel="noreferrer"
                      style={{ color: '#1f2430', fontWeight: 600, textDecoration: 'none' }}
                    >
                      {row.title || row.productId}
                    </a>
                    <div style={{ color: '#a5a9b5', fontSize: 10, marginTop: 3 }}>{row.productId}</div>
                  </td>
                  <td style={{ padding: '10px 6px', fontWeight: 700 }}>
                    {row.percentage != null ? `${row.percentage}%` : '—'}
                  </td>
                  <td style={{ padding: '10px 6px' }}>{row.coinAmount ?? '—'}</td>
                  <td style={{ padding: '10px 6px' }}>{row.price != null ? money(row.price) : '—'}</td>
                  <td style={{ padding: '10px 6px', color: '#777d8d' }}>{row.seller || '—'}</td>
                  <td style={{ padding: '10px 6px' }}>
                    <span style={{
                      fontSize: 10,
                      fontWeight: 700,
                      padding: '3px 7px',
                      borderRadius: 999,
                      background: tier === 'hot' ? '#e8ffb5' : tier === 'warm' ? '#fff3cd' : '#f0f1f5',
                      color: '#1f2430',
                    }}
                    >
                      {tier}
                    </span>
                  </td>
                </tr>
              );
            })}
            {!busy && !visible.length && (
              <tr>
                <td colSpan={6} style={{ padding: 16, color: '#969baa' }}>
                  {meta
                    ? filter === 'warm' || filter === 'hot'
                      ? `0 matches for this filter. Probed ${meta.probed} — usually Plus “10 SuperCoins” chrome (~1%).`
                      : `0 rows with SuperCoin text (${meta.probed} probed).`
                    : 'No rows yet — Scan all, or pick a preset.'}
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
    </div>
  );
}
