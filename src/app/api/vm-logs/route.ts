import { NextResponse } from 'next/server';
import {
  fetchVmLogTail,
  parseVmLogSource,
  spawnVmLogFollow,
  vmLogFile,
  vmSshConfig,
} from '@/lib/vm-logs';
import { errorResponse } from '@/lib/api';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

function liveViewerHtml(source: 'scan' | 'poll') {
  const other = source === 'scan' ? 'poll' : 'scan';
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8"/>
  <meta name="viewport" content="width=device-width, initial-scale=1"/>
  <title>VM logs · ${source}</title>
  <style>
    :root { color-scheme: dark; }
    body { margin: 0; font: 13px/1.45 ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; background: #090d18; color: #c9d2ea; }
    header { position: sticky; top: 0; display: flex; gap: 12px; align-items: center; justify-content: space-between; flex-wrap: wrap; padding: 12px 16px; background: #0f1424; border-bottom: 1px solid #24304d; }
    header b { color: #eef2ff; }
    header span { color: #8b93ab; }
    header a { color: #9eb6ff; text-decoration: none; margin-left: 10px; }
    #status { color: #7f9adf; }
    #status.live { color: #5ddea0; }
    #status.err { color: #ff8f8f; }
    pre { margin: 0; padding: 16px; white-space: pre-wrap; word-break: break-word; }
  </style>
</head>
<body>
  <header>
    <div>
      <b id="meta">Connecting ${source}…</b><br/>
      <span id="status">starting</span>
    </div>
    <div>
      <a href="/api/vm-logs?source=${source}">${source}</a>
      <a href="/api/vm-logs?source=${other}">${other}</a>
      <a href="/api/vm-logs?source=${source}&format=text">snapshot</a>
    </div>
  </header>
  <pre id="log">Waiting for log lines…</pre>
  <script>
    const source = ${JSON.stringify(source)};
    const logEl = document.getElementById('log');
    const metaEl = document.getElementById('meta');
    const statusEl = document.getElementById('status');
    let started = false;
    const maxChars = 120000;
    const es = new EventSource('/api/vm-logs?source=' + encodeURIComponent(source) + '&stream=1&lines=120');

    function append(text) {
      if (!started) { logEl.textContent = ''; started = true; }
      logEl.textContent += text;
      if (logEl.textContent.length > maxChars) {
        logEl.textContent = logEl.textContent.slice(logEl.textContent.length - maxChars);
      }
      window.scrollTo(0, document.body.scrollHeight);
    }

    es.addEventListener('meta', (event) => {
      try {
        const body = JSON.parse(event.data);
        metaEl.textContent = (body.source || source) + ' · ' + (body.host || 'vm') + ' · ' + (body.file || '');
        statusEl.textContent = 'live';
        statusEl.className = 'live';
      } catch {}
    });
    es.addEventListener('log', (event) => {
      try {
        const body = JSON.parse(event.data);
        if (body.text) append(body.text);
      } catch {}
    });
    es.addEventListener('error', (event) => {
      if (event.data) {
        try {
          const body = JSON.parse(event.data);
          if (body.text) {
            statusEl.textContent = body.text;
            statusEl.className = 'err';
          }
        } catch {}
      }
    });
    es.addEventListener('end', () => {
      statusEl.textContent = 'ended — refresh to reconnect';
      statusEl.className = 'err';
      es.close();
    });
    es.onerror = () => {
      statusEl.textContent = 'disconnected — refresh to reconnect';
      statusEl.className = 'err';
    };
  </script>
</body>
</html>`;
}

/**
 * Live Oracle VM worker logs (scan loop / telegram poller).
 *
 * Examples:
 *   /api/vm-logs                  → live HTML viewer (auto-updating)
 *   /api/vm-logs?source=poll      → live HTML for telegram poller
 *   /api/vm-logs?format=text      → one-shot text snapshot
 *   /api/vm-logs?format=json      → JSON snapshot
 *   /api/vm-logs?stream=1         → raw SSE for the UI / EventSource
 */
export async function GET(request: Request) {
  try {
    const url = new URL(request.url);
    const source = parseVmLogSource(url.searchParams.get('source'));
    const lines = Number(url.searchParams.get('lines') ?? 120);
    const stream = url.searchParams.get('stream') === '1';
    const format = (url.searchParams.get('format') || '').toLowerCase();
    const accept = request.headers.get('accept') ?? '';
    const wantsJson = format === 'json' || accept.includes('application/json');
    const wantsText = format === 'text';
    const wantsHtml = !stream && !wantsJson && !wantsText;

    if (wantsHtml) {
      return new Response(liveViewerHtml(source), {
        headers: {
          'Content-Type': 'text/html; charset=utf-8',
          'Cache-Control': 'no-store',
        },
      });
    }

    if (stream) {
      const encoder = new TextEncoder();
      const child = spawnVmLogFollow(source, lines);
      let closed = false;
      let streamClosed = false;
      const detach = () => {
        child.stdout?.removeAllListeners('data');
        child.stderr?.removeAllListeners('data');
        child.removeAllListeners('close');
        child.removeAllListeners('error');
      };
      const close = () => {
        if (closed) return;
        closed = true;
        detach();
        try { child.kill('SIGTERM'); } catch { /* already gone */ }
      };

      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          const send = (event: string, data: unknown) => {
            if (streamClosed) return;
            try {
              controller.enqueue(encoder.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`));
            } catch {
              streamClosed = true;
              close();
            }
          };
          const finish = () => {
            if (streamClosed) {
              close();
              return;
            }
            streamClosed = true;
            try { controller.close(); } catch { /* already closed */ }
            close();
          };
          send('meta', {
            source,
            file: vmLogFile(source),
            host: vmSshConfig().host,
            at: new Date().toISOString(),
          });
          child.stdout?.on('data', (chunk: Buffer) => {
            send('log', { text: chunk.toString('utf8') });
          });
          child.stderr?.on('data', (chunk: Buffer) => {
            send('error', { text: chunk.toString('utf8') });
          });
          child.on('close', code => {
            send('end', { code });
            finish();
          });
          child.on('error', error => {
            send('error', { text: error instanceof Error ? error.message : String(error) });
            finish();
          });
          request.signal.addEventListener('abort', () => {
            finish();
          });
        },
        cancel() {
          streamClosed = true;
          close();
        },
      });

      return new Response(body, {
        headers: {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache, no-transform',
          Connection: 'keep-alive',
        },
      });
    }

    const result = await fetchVmLogTail(source, lines);
    if (wantsJson) {
      return NextResponse.json({
        source,
        host: result.host,
        file: result.file,
        lines,
        fetchedAt: new Date().toISOString(),
        text: result.text,
      }, { headers: { 'Cache-Control': 'no-store' } });
    }

    const header = `# ${source} · ${result.host} · ${result.file}\n# fetched ${new Date().toISOString()}\n\n`;
    return new Response(header + result.text, {
      headers: {
        'Content-Type': 'text/plain; charset=utf-8',
        'Cache-Control': 'no-store',
      },
    });
  } catch (error) {
    return errorResponse(error);
  }
}
