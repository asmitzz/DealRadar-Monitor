import dns from 'node:dns';
import { Pool, type PoolClient, type QueryResultRow } from 'pg';
import { requireDatabaseUrl } from './env';

declare global {
  var dealRadarPool: Pool | undefined;
  var dealRadarDnsFallbackInstalled: boolean | undefined;
  var dealRadarDnsCache: Map<string, { ip: string; expiresAt: number }> | undefined;
}

const PUBLIC_DNS = ['8.8.8.8', '1.1.1.1'];
/** Cached A records — survives Wi‑Fi switches without re-hitting broken router DNS. */
const DNS_CACHE_TTL_MS = 5 * 60 * 1000;

/** Local aliases — `@types/node` no longer exports `dns.LookupCallback` / `LookupAllCallback`. */
type DnsLookupCallback = (
  err: NodeJS.ErrnoException | null,
  address?: string,
  family?: number,
) => void;
type DnsLookupAllCallback = (
  err: NodeJS.ErrnoException | null,
  addresses?: dns.LookupAddress[],
) => void;

function dnsCache() {
  global.dealRadarDnsCache ??= new Map();
  return global.dealRadarDnsCache;
}

export function clearDealRadarDnsCache(hostname?: string) {
  const cache = dnsCache();
  if (!hostname) {
    cache.clear();
    return;
  }
  cache.delete(hostname.toLowerCase());
}

/**
 * Permanent Wi‑Fi / router DNS fix for Neon.
 *
 * node-pg uses dns.lookup → libc getaddrinfo (router DNS). After a Wi‑Fi switch,
 * that often returns ENOTFOUND while 8.8.8.8 still works (`dig` OK, Node not).
 *
 * Strategy: prefer a private Resolver on public DNS first (skip broken libc),
 * cache IPs for a few minutes, then fall back to system lookup only if needed.
 */
function installDnsLookupFallback() {
  if (global.dealRadarDnsFallbackInstalled) return;
  global.dealRadarDnsFallbackInstalled = true;
  try {
    dns.setDefaultResultOrder('ipv4first');
  } catch {
    /* older Node */
  }
  const originalLookup = dns.lookup.bind(dns);
  const logged = new Set<string>();

  const finishWithIp = (
    hostname: string,
    ip: string,
    wantAll: boolean,
    finish: DnsLookupCallback,
    allCb: DnsLookupAllCallback,
    via: 'cache' | 'public' | 'system',
  ) => {
    if (via !== 'cache' && !logged.has(`${hostname}:${via}`)) {
      logged.add(`${hostname}:${via}`);
      console.error(JSON.stringify({
        level: 'warn',
        event: via === 'public' ? 'pg_dns_public' : 'pg_dns_system',
        at: new Date().toISOString(),
        hostname,
        ip,
        via,
      }));
    }
    if (wantAll) allCb(null, [{ address: ip, family: 4 }]);
    else finish(null, ip, 4);
  };

  const lookupViaPublicDns = (
    hostname: string,
    wantAll: boolean,
    finish: DnsLookupCallback,
    allCb: DnsLookupAllCallback,
    onMiss: () => void,
  ) => {
    const resolver = new dns.Resolver();
    try {
      resolver.setServers(PUBLIC_DNS);
    } catch {
      onMiss();
      return;
    }
    resolver.resolve4(hostname, (resolveError, addresses) => {
      const ip = addresses?.[0];
      if (resolveError || !ip) {
        onMiss();
        return;
      }
      dnsCache().set(hostname.toLowerCase(), {
        ip,
        expiresAt: Date.now() + DNS_CACHE_TTL_MS,
      });
      finishWithIp(hostname, ip, wantAll, finish, allCb, 'public');
    });
  };

  const lookupWithFallback: typeof dns.lookup = ((
    hostname: string,
    options?: dns.LookupOneOptions | dns.LookupAllOptions | number,
    callback?: DnsLookupCallback | DnsLookupAllCallback,
  ) => {
    let opts: dns.LookupOneOptions | dns.LookupAllOptions | undefined;
    let cb: DnsLookupCallback | DnsLookupAllCallback | undefined;
    if (typeof options === 'function') {
      cb = options;
      opts = undefined;
    } else {
      opts = typeof options === 'number' ? { family: options } : options;
      cb = callback;
    }
    if (!cb) throw new Error('dns.lookup callback required');

    const wantAll = Boolean(opts && 'all' in opts && opts.all);
    const finish = cb as DnsLookupCallback;
    const allCb = cb as DnsLookupAllCallback;
    const forcedFamily = typeof opts === 'object' && opts && 'family' in opts ? opts.family : undefined;

    // IPv6-only callers keep system lookup.
    if (forcedFamily === 6) {
      originalLookup(hostname, opts as dns.LookupOneOptions, cb as DnsLookupCallback);
      return;
    }

    const key = hostname.toLowerCase();
    const cached = dnsCache().get(key);
    if (cached && cached.expiresAt > Date.now()) {
      finishWithIp(hostname, cached.ip, wantAll, finish, allCb, 'cache');
      return;
    }

    const lookupOpts: dns.LookupOneOptions = {
      ...(typeof opts === 'object' && opts ? opts : {}),
      family: 4,
      all: false,
      verbatim: false,
    };

    // Prefer public DNS first — avoids multi-second ENOTFOUND from broken router DNS.
    lookupViaPublicDns(hostname, wantAll, finish, allCb, () => {
      originalLookup(hostname, lookupOpts, (error, address) => {
        if (!error && address) {
          const ip = address as string;
          dnsCache().set(key, { ip, expiresAt: Date.now() + DNS_CACHE_TTL_MS });
          finishWithIp(hostname, ip, wantAll, finish, allCb, 'system');
          return;
        }
        finish(
          error
            ?? Object.assign(new Error(`ENOTFOUND ${hostname}`), { code: 'ENOTFOUND' }),
        );
      });
    });
  }) as typeof dns.lookup;

  (dns as { lookup: typeof dns.lookup }).lookup = lookupWithFallback;
}

installDnsLookupFallback();

export const db = global.dealRadarPool ?? new Pool({ connectionString: requireDatabaseUrl(), max: 10 });
if (process.env.NODE_ENV !== 'production') global.dealRadarPool = db;
// Neon/idle disconnects emit 'error' on the pool; without a listener Node can crash the worker.
db.on('error', (error) => {
  // Wi‑Fi switch may leave a stale cached A record unreachable — force re-resolve.
  clearDealRadarDnsCache();
  console.error(JSON.stringify({
    level: 'error',
    event: 'pg_pool_error',
    at: new Date().toISOString(),
    error: error instanceof Error ? error.message : String(error),
    dnsCacheCleared: true,
  }));
});

export async function query<T extends QueryResultRow = QueryResultRow>(text: string, values: unknown[] = []) {
  return db.query<T>(text, values);
}
export async function transaction<T>(work: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await db.connect();
  try { await client.query('BEGIN'); const result = await work(client); await client.query('COMMIT'); return result; }
  catch (error) { await client.query('ROLLBACK'); throw error; }
  finally { client.release(); }
}
