import { execFile, spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';

export const MANUAL_SCAN_LOOP_MATCH = 'scripts/manual-supercoin-scan-loop.ts';
export const MANUAL_SCAN_LOOP_PID_FILE = path.join(process.cwd(), '.dealradar', 'manual-scan-loop.pid');
/** Match VM/UI tail path in `vm-logs.ts`. */
export const MANUAL_SCAN_LOOP_LOG = '/tmp/manual-scan-loop.log';

function readPidFile() {
  try {
    if (!existsSync(MANUAL_SCAN_LOOP_PID_FILE)) return null;
    const pid = Number(readFileSync(MANUAL_SCAN_LOOP_PID_FILE, 'utf8').trim());
    return pid > 0 ? pid : null;
  } catch {
    return null;
  }
}

function writePidFile(pid: number) {
  mkdirSync(path.dirname(MANUAL_SCAN_LOOP_PID_FILE), { recursive: true });
  writeFileSync(MANUAL_SCAN_LOOP_PID_FILE, String(pid));
}

function clearPidFile() {
  if (existsSync(MANUAL_SCAN_LOOP_PID_FILE)) unlinkSync(MANUAL_SCAN_LOOP_PID_FILE);
}

function pidAlive(pid: number) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

export function listManualScanLoopPids() {
  return new Promise<number[]>(resolve => {
    execFile('pgrep', ['-f', MANUAL_SCAN_LOOP_MATCH], (error, stdout) => {
      const fromPgrep = error
        ? []
        : stdout.trim().split('\n').map(value => Number(value)).filter(pid => pid > 0);
      const fromFile = readPidFile();
      const combined = [...new Set([
        ...(fromFile && pidAlive(fromFile) ? [fromFile] : []),
        ...fromPgrep.filter(pidAlive),
      ])];
      if (!combined.length) clearPidFile();
      resolve(combined);
    });
  });
}

export async function isManualScanLoopRunning() {
  return (await listManualScanLoopPids()).length > 0;
}

export async function startManualScanLoopProcess() {
  if (await isManualScanLoopRunning()) {
    const pids = await listManualScanLoopPids();
    return { started: false as const, alreadyRunning: true as const, pid: pids[0] ?? null };
  }

  mkdirSync(path.dirname(MANUAL_SCAN_LOOP_LOG), { recursive: true });
  // New session + nohup: must leave Cursor/agent/next-server process groups.
  // Otherwise SIGTERM to the parent group kills the loop mid-scan (seen repeatedly on Mac).
  const tsxCli = path.join(process.cwd(), 'node_modules', 'tsx', 'dist', 'cli.mjs');
  const starter = spawn(
    '/bin/bash',
    [
      '-c',
      `nohup "$1" "$2" --env-file=.env scripts/manual-supercoin-scan-loop.ts >>"$3" 2>&1 < /dev/null & echo $!`,
      'manual-scan-loop-start',
      process.execPath,
      tsxCli,
      MANUAL_SCAN_LOOP_LOG,
    ],
    {
      cwd: process.cwd(),
      env: { ...process.env },
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  );
  const pidText = await new Promise<string>((resolve, reject) => {
    let out = '';
    let err = '';
    starter.stdout?.on('data', chunk => { out += String(chunk); });
    starter.stderr?.on('data', chunk => { err += String(chunk); });
    starter.on('error', reject);
    starter.on('close', code => {
      if (code === 0) resolve(out.trim());
      else reject(new Error(err.trim() || `manual scan loop start exited ${code}`));
    });
  });
  try { starter.unref(); } catch { /* already closed */ }
  const pid = Number(pidText.split('\n').filter(Boolean).at(-1));
  if (!pid || !pidAlive(pid)) {
    throw new Error('Manual scan loop did not stay running after start');
  }
  writePidFile(pid);
  return { started: true as const, alreadyRunning: false as const, pid };
}

export async function stopManualScanLoopProcess() {
  const pids = await listManualScanLoopPids();
  for (const pid of pids) {
    try { process.kill(pid, 'SIGTERM'); } catch { /* gone */ }
    try { process.kill(-pid, 'SIGTERM'); } catch { /* not group leader */ }
  }
  await new Promise(resolve => setTimeout(resolve, 500));
  // Also stop an in-flight one-shot scan child.
  await new Promise<void>(resolve => {
    execFile('pkill', ['-f', 'scripts/flipkart-manual-supercoin-scan.ts'], () => resolve());
  });
  const remaining = await listManualScanLoopPids();
  for (const pid of remaining) {
    try { process.kill(pid, 'SIGKILL'); } catch { /* gone */ }
    try { process.kill(-pid, 'SIGKILL'); } catch { /* gone */ }
  }
  clearPidFile();
  return { stopped: true as const, killed: pids.length };
}
