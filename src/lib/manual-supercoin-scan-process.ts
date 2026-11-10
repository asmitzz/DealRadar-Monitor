import { execFile, execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';

export const MANUAL_SUPERCOIN_STOP_FILE = path.join(process.cwd(), '.dealradar', 'flipkart-manual-supercoin-scan.stop');
export const MANUAL_SUPERCOIN_PID_FILE = path.join(process.cwd(), '.dealradar', 'flipkart-manual-supercoin-scan.pid');
export const MANUAL_SUPERCOIN_SCAN_MATCH = 'scripts/flipkart-manual-supercoin-scan.ts';
const STOCK_SCRIPT_MATCH = 'flipkart-pincode-stock.py';

export function manualSupercoinStopRequested() {
  return existsSync(MANUAL_SUPERCOIN_STOP_FILE);
}

export function markManualSupercoinStop() {
  mkdirSync(path.dirname(MANUAL_SUPERCOIN_STOP_FILE), { recursive: true });
  writeFileSync(MANUAL_SUPERCOIN_STOP_FILE, new Date().toISOString());
}

export function clearManualSupercoinStop() {
  if (existsSync(MANUAL_SUPERCOIN_STOP_FILE)) unlinkSync(MANUAL_SUPERCOIN_STOP_FILE);
}

export function writeManualSupercoinScanPid(pid: number) {
  mkdirSync(path.dirname(MANUAL_SUPERCOIN_PID_FILE), { recursive: true });
  writeFileSync(MANUAL_SUPERCOIN_PID_FILE, String(pid));
}

export function clearManualSupercoinScanPid() {
  if (existsSync(MANUAL_SUPERCOIN_PID_FILE)) unlinkSync(MANUAL_SUPERCOIN_PID_FILE);
}

function readPidFile() {
  try {
    if (!existsSync(MANUAL_SUPERCOIN_PID_FILE)) return [];
    const pid = Number(readFileSync(MANUAL_SUPERCOIN_PID_FILE, 'utf8').trim());
    return pid > 0 ? [pid] : [];
  } catch {
    return [];
  }
}

export function listManualSupercoinScanPids() {
  return new Promise<number[]>(resolve => {
    execFile('pgrep', ['-f', MANUAL_SUPERCOIN_SCAN_MATCH], (error, stdout) => {
      const fromPgrep = error
        ? []
        : stdout.trim().split('\n').map(value => Number(value)).filter(pid => pid > 0);
      resolve([...new Set([...readPidFile(), ...fromPgrep])]);
    });
  });
}

function killPid(pid: number, signal: NodeJS.Signals = 'SIGTERM') {
  try {
    process.kill(pid, signal);
  } catch {
    // already gone
  }
  try {
    // Kill the whole process group when this pid is the session/group leader.
    process.kill(-pid, signal);
  } catch {
    // not a group leader / already gone
  }
}

function listChildPids(parentPid: number) {
  try {
    const stdout = execFileSync('pgrep', ['-P', String(parentPid)], { encoding: 'utf8' });
    return stdout.trim().split('\n').map(value => Number(value)).filter(pid => pid > 0);
  } catch {
    return [];
  }
}

function killProcessTree(pid: number, signal: NodeJS.Signals) {
  for (const child of listChildPids(pid)) killProcessTree(child, signal);
  killPid(pid, signal);
}

export async function killManualSupercoinScanProcesses() {
  const pids = await listManualSupercoinScanPids();
  for (const pid of pids) killProcessTree(pid, 'SIGTERM');
  // Stock children may outlive a killed parent briefly — only match under known scan trees.
  for (const pid of pids) {
    for (const child of listChildPids(pid)) {
      try {
        const cmdline = execFileSync('ps', ['-p', String(child), '-o', 'command='], { encoding: 'utf8' });
        if (cmdline.includes(STOCK_SCRIPT_MATCH)) killProcessTree(child, 'SIGTERM');
      } catch {
        // gone
      }
    }
  }
  await new Promise(resolve => setTimeout(resolve, 400));
  const remaining = await listManualSupercoinScanPids();
  for (const pid of remaining) killProcessTree(pid, 'SIGKILL');
  clearManualSupercoinScanPid();
  return pids;
}
