/**
 * Background loop for Manual SuperCoins scans on a VM.
 * Runs one full scan, then waits MANUAL_SUPERCOIN_SCAN_INTERVAL_MS (default 60s).
 */
import { spawn } from 'node:child_process';
import path from 'node:path';

const INTERVAL_MS = Math.max(
  10_000,
  Number(process.env.MANUAL_SUPERCOIN_SCAN_INTERVAL_MS || '60000') || 60_000,
);
const SCAN_SCRIPT = path.join(process.cwd(), 'scripts', 'flipkart-manual-supercoin-scan.ts');
const TSX = path.join(process.cwd(), 'node_modules', 'tsx', 'dist', 'cli.mjs');

let stopping = false;
process.on('SIGTERM', () => { stopping = true; });
process.on('SIGINT', () => { stopping = true; });
// Agent/terminal hangup must not tear down a LaunchAgent / nohup loop.
process.on('SIGHUP', () => {
  console.log(JSON.stringify({ event: 'manual_supercoin_scan_loop_sighup_ignored' }));
});

function sleep(ms: number) {
  return new Promise<void>(resolve => setTimeout(resolve, ms));
}

function runScan() {
  return new Promise<number>(resolve => {
    const child = spawn(process.execPath, [TSX, '--env-file=.env', SCAN_SCRIPT], {
      cwd: process.cwd(),
      stdio: 'inherit',
      env: process.env,
      // Keep child in this session so SIGTERM to the loop can stop a mid-scan cleanly,
      // but do not attach to a controlling TTY that Cursor may close.
      detached: false,
    });
    child.on('error', error => {
      console.error(JSON.stringify({ event: 'scan_spawn_failed', error: error.message }));
      resolve(1);
    });
    child.on('close', code => resolve(code ?? 1));
  });
}

async function main() {
  console.log(JSON.stringify({
    event: 'manual_supercoin_scan_loop_started',
    intervalMs: INTERVAL_MS,
    pid: process.pid,
  }));

  while (!stopping) {
    const started = Date.now();
    console.log(JSON.stringify({ event: 'loop_scan_begin', at: new Date().toISOString() }));
    const code = await runScan();
    const durationMs = Date.now() - started;
    console.log(JSON.stringify({
      event: 'loop_scan_end',
      code,
      durationMs,
      at: new Date().toISOString(),
    }));
    if (stopping) break;
    console.log(JSON.stringify({ event: 'loop_sleep', sleepMs: INTERVAL_MS }));
    await sleep(INTERVAL_MS);
  }

  console.log(JSON.stringify({ event: 'manual_supercoin_scan_loop_stopped' }));
}

main().catch(error => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
