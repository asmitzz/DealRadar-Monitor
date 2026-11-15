import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { NextResponse } from 'next/server';
import { normalizePincodeStockProductUrl } from '@/lib/flipkart-supercoins';
import { killChild } from '@/lib/flipkart-pincode-stock-process';
import { flipkartCookieHeader } from '@/lib/manual-supercoin-watches';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
/** Deep Flipkart sellers sweep across ~24k pins can take ~10–15 minutes. */
export const maxDuration = 900;

const SCRIPT = path.join(process.cwd(), 'scripts', 'flipkart-pincode-stock.py');
const ALL_INDIA_PINS = path.join(process.cwd(), 'data', 'india-all-pincodes.csv');

type Channel = 'flipkart' | 'minutes' | 'both' | 'banner';

function buildArgs(
  url: string,
  output: string,
  channel: Channel,
  deep = false,
  seller?: string,
  bannerProbe = false,
) {
  // Flipkart sellers-only ~15s on the 144-city list; deep scan covers every unique PIN.
  // Banner probe: page/fetch SuperCoins banner on metro+Tier C pins (~3k), not full 23k.
  // Minutes uses QuickCommerceMap store pin+area list — deep does not change that path.
  const effectiveChannel: Channel = bannerProbe ? 'banner' : channel;
  // Banner probe is page/fetch-only and slower per pin — run hotter than deep sellers.
  const workers = bannerProbe && effectiveChannel === 'banner'
    ? '28'
    : deep && effectiveChannel === 'flipkart'
      ? '12'
      : '8';
  const qcmPlaces = path.join(process.cwd(), 'data', 'flipkart-minutes-qcm-places.json');
  const args = [SCRIPT, url, '--workers', workers, '--channel', effectiveChannel, '--output', output];
  if (bannerProbe) {
    args.push('--banner-probe');
  } else if (deep && effectiveChannel === 'flipkart') {
    // Deep: all-India pins, no PDP Fulfilled-by probe — stream every deliverable seller
    // unless the UI input box passed an explicit --seller (post-filter; API has no seller param).
    args.push('--file', ALL_INDIA_PINS, '--no-page-seller');
  }
  if (effectiveChannel === 'minutes' || effectiveChannel === 'both') {
    // Minutes across ~766 QCM pins can exceed 6 minutes; stop early with partial hits.
    args.push('--cities-file', qcmPlaces, '--max-seconds', '300');
  }
  const sellerName = seller?.trim();
  if (sellerName && (effectiveChannel === 'flipkart' || effectiveChannel === 'banner')) {
    args.push('--seller', sellerName);
  }
  // City Flipkart check may page/fetch-fallback when product-sellers is an empty
  // stub (nationwide buy-box listings) — needs more than the old ~15s sellers-only budget.
  const limitMs = (deep || bannerProbe) && (effectiveChannel === 'flipkart' || effectiveChannel === 'banner')
    ? 900_000
    : effectiveChannel === 'flipkart'
      ? 120_000
      : 360_000;
  // Let Python stop cleanly and write partial report.json before the Node kill timer.
  // City Flipkart, deep, and banner probe. Minutes already sets its own budget above.
  if (effectiveChannel === 'flipkart' || effectiveChannel === 'banner') {
    args.push('--max-seconds', String(Math.max(20, Math.floor((limitMs - 15_000) / 1000))));
  }
  return { args, limitMs };
}

function parseSeller(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const seller = value.trim();
  if (!seller || seller.length > 120) return undefined;
  return seller;
}

function parseChannel(value: unknown): Channel {
  if (value === 'flipkart' || value === 'minutes' || value === 'both' || value === 'banner') return value;
  return 'both';
}

async function pythonEnv(): Promise<NodeJS.ProcessEnv> {
  // Ensure PDP seller lock can see the logged-in yellow-banner buy-box.
  const cookie = await flipkartCookieHeader().catch(() => '');
  return cookie
    ? { ...process.env, FLIPKART_COOKIE: cookie }
    : { ...process.env };
}

function runCheck(
  url: string,
  output: string,
  channel: Channel,
  signal?: AbortSignal,
  deep = false,
  env?: NodeJS.ProcessEnv,
  seller?: string,
  bannerProbe = false,
) {
  return new Promise<void>((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error('Scan cancelled.'));
      return;
    }
    // Do not pkill all flipkart-pincode-stock.py — that kills in-flight View locations.
    // Orphans: use POST /api/flipkart-pincode-stock/stop. This run only tracks its own child.
    const { args, limitMs } = buildArgs(url, output, channel, deep, seller, bannerProbe);
    const child = spawn('python3', args, { cwd: process.cwd(), env: env ?? process.env });
    let stderr = '';
    let settled = false;

    const finish = (error?: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      if (error) reject(error);
      else resolve();
    };

    const onAbort = () => {
      killChild(child);
      finish(new Error('Scan cancelled.'));
    };

    const timer = setTimeout(() => {
      killChild(child);
      finish(new Error(
        bannerProbe
          ? 'Banner probe took too long. Partial results may still be available — try again.'
          : channel === 'flipkart'
            ? (deep ? 'Deep Flipkart scan took too long. Try again.' : 'Flipkart check took too long. Try again.')
            : 'The pincode check took too long. Try again.',
      ));
    }, limitMs);

    signal?.addEventListener('abort', onAbort, { once: true });

    child.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString();
    });
    child.on('error', (error) => {
      finish(error);
    });
    child.on('close', (code) => {
      if (signal?.aborted) {
        finish(new Error('Scan cancelled.'));
        return;
      }
      if (code === 0) {
        finish();
        return;
      }
      const message = stderr.trim().split('\n').filter(Boolean).at(-1) ?? '';
      finish(new Error(message && !message.startsWith('Traceback') ? message : 'Flipkart did not return a pincode check.'));
    });
  });
}

function streamCheck(
  url: string,
  output: string,
  channel: Channel,
  signal?: AbortSignal,
  deep = false,
  env?: NodeJS.ProcessEnv,
  seller?: string,
  bannerProbe = false,
) {
  // Do not pkill all scanners — View locations / other tabs share the same script name.
  const { args, limitMs } = buildArgs(url, output, channel, deep, seller, bannerProbe);
  const encoder = new TextEncoder();
  let stderr = '';
  let closed = false;
  let child: ChildProcess | null = null;

  // Only kill THIS request's python child. Global pkill here would stop scans
  // started from other browser tabs / Telegram View locations.
  const cleanup = () => {
    killChild(child);
  };

  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      const send = (payload: unknown) => {
        if (closed) return;
        try {
          controller.enqueue(encoder.encode(`${JSON.stringify(payload)}\n`));
        } catch {
          // consumer already gone
        }
      };

      if (signal?.aborted) {
        closed = true;
        controller.close();
        void rm(path.dirname(output), { recursive: true, force: true });
        return;
      }

      const proc = spawn('python3', args, { cwd: process.cwd(), env: env ?? process.env });
      child = proc;
      const timer = setTimeout(() => {
        cleanup();
      }, limitMs);

      const onAbort = () => {
        cleanup();
      };
      signal?.addEventListener('abort', onAbort, { once: true });

      let stderrBuffer = '';
      proc.stderr?.on('data', (chunk: Buffer) => {
        const text = chunk.toString();
        stderr += text;
        stderrBuffer += text;
        const lines = stderrBuffer.split('\n');
        stderrBuffer = lines.pop() ?? '';
        for (const line of lines) {
          if (!line.startsWith('PROGRESS\t')) continue;
          try {
            send(JSON.parse(line.slice('PROGRESS\t'.length)) as unknown);
          } catch {
            // ignore malformed progress lines
          }
        }
      });

      proc.on('error', (error) => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        send({ type: 'error', error: error.message || 'Could not start pincode check.' });
        closed = true;
        try {
          controller.close();
        } catch {
          // already closed
        }
        void rm(path.dirname(output), { recursive: true, force: true });
      });

      proc.on('close', (code) => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        void (async () => {
          try {
            if (signal?.aborted) {
              // Client refreshed / cancelled — do not send a final error payload.
              return;
            }
            if (code === 0) {
              const report = JSON.parse(await readFile(output, 'utf8')) as unknown;
              send({ type: 'done', report });
              return;
            }
            // Node kill / soft cancel: still prefer a partial report if Python wrote one.
            try {
              const partial = JSON.parse(await readFile(output, 'utf8')) as Record<string, unknown>;
              send({
                type: 'done',
                report: { ...partial, complete: false, pinsPartial: true },
              });
              return;
            } catch {
              // no report on disk
            }
            if (code === null) {
              send({ type: 'error', error: 'Scan cancelled.' });
            } else {
              const message = stderr.trim().split('\n').filter(Boolean).at(-1) ?? '';
              send({
                type: 'error',
                error: message && !message.startsWith('Traceback') && !message.startsWith('PROGRESS\t')
                  ? message.replace(/^PROGRESS\t/, '')
                  : 'Flipkart did not return a pincode check.',
              });
            }
          } catch (error) {
            if (!signal?.aborted) {
              send({
                type: 'error',
                error: error instanceof Error ? error.message : 'Could not read pincode report.',
              });
            }
          } finally {
            closed = true;
            try {
              controller.close();
            } catch {
              // already closed
            }
            await rm(path.dirname(output), { recursive: true, force: true });
          }
        })();
      });
    },
    cancel() {
      closed = true;
      cleanup();
    },
  });

  return new Response(stream, {
    headers: {
      'Content-Type': 'application/x-ndjson; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Accel-Buffering': 'no',
    },
  });
}

export async function POST(request: Request) {
  let body: {
    url?: unknown;
    channel?: unknown;
    stream?: unknown;
    deep?: unknown;
    seller?: unknown;
    bannerProbe?: unknown;
  };
  try {
    body = await request.json() as {
      url?: unknown;
      channel?: unknown;
      stream?: unknown;
      deep?: unknown;
      seller?: unknown;
      bannerProbe?: unknown;
    };
  } catch {
    return NextResponse.json({ error: 'Paste a Flipkart product URL.' }, { status: 400 });
  }
  const rawUrl = typeof body.url === 'string' ? body.url.trim() : '';
  if (!rawUrl || rawUrl.length > 2000) return NextResponse.json({ error: 'Paste a Flipkart product URL.' }, { status: 400 });
  const url = normalizePincodeStockProductUrl(rawUrl);
  if (!url) return NextResponse.json({ error: 'Paste a Flipkart product URL.' }, { status: 400 });
  const bannerProbe = body.bannerProbe === true;
  const channel = bannerProbe ? 'banner' : parseChannel(body.channel);
  const deep = body.deep === true && channel === 'flipkart' && !bannerProbe;
  const seller = parseSeller(body.seller);
  const wantStream = body.stream === true || channel === 'minutes' || deep || bannerProbe;

  const directory = await mkdtemp(path.join(os.tmpdir(), 'fk-pin-'));
  const output = path.join(directory, 'report.json');
  const env = await pythonEnv();

  if (wantStream) {
    return streamCheck(url, output, channel, request.signal, deep, env, seller, bannerProbe);
  }

  try {
    await runCheck(url, output, channel, request.signal, deep, env, seller, bannerProbe);
    const report = JSON.parse(await readFile(output, 'utf8')) as unknown;
    return NextResponse.json(report, { headers: { 'Cache-Control': 'no-store' } });
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Could not check pincodes.';
    if (message === 'Scan cancelled.' || request.signal.aborted) {
      return NextResponse.json({ error: 'Scan cancelled.' }, { status: 499 });
    }
    // Hard Node timeout: prefer a partial report Python may have written via --max-seconds.
    if (message.includes('took too long')) {
      try {
        const partial = JSON.parse(await readFile(output, 'utf8')) as Record<string, unknown>;
        return NextResponse.json(
          { ...partial, complete: false, pinsPartial: true },
          { headers: { 'Cache-Control': 'no-store' } },
        );
      } catch {
        // fall through to error
      }
    }
    const status = message.includes('pid') || message.includes('pincode') || message.includes('Paste') ? 400 : 502;
    return NextResponse.json({ error: message }, { status });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}
