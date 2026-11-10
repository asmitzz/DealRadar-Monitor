import { execFile, spawn } from 'node:child_process';
import { existsSync, mkdirSync, openSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';

export const TELEGRAM_POLL_MATCH = 'scripts/telegram-bot-poll.ts';
export const TELEGRAM_POLL_PID_FILE = path.join(process.cwd(), '.dealradar', 'telegram-bot-poll.pid');
const TELEGRAM_POLL_LOG = path.join(process.cwd(), '.dealradar', 'telegram-bot-poll.log');

function readPidFile() {
  try {
    if (!existsSync(TELEGRAM_POLL_PID_FILE)) return null;
    const pid = Number(readFileSync(TELEGRAM_POLL_PID_FILE, 'utf8').trim());
    return pid > 0 ? pid : null;
  } catch {
    return null;
  }
}

function writePidFile(pid: number) {
  mkdirSync(path.dirname(TELEGRAM_POLL_PID_FILE), { recursive: true });
  writeFileSync(TELEGRAM_POLL_PID_FILE, String(pid));
}

function clearPidFile() {
  if (existsSync(TELEGRAM_POLL_PID_FILE)) unlinkSync(TELEGRAM_POLL_PID_FILE);
}

function pidAlive(pid: number) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

export function listTelegramPollPids() {
  return new Promise<number[]>(resolve => {
    execFile('pgrep', ['-f', TELEGRAM_POLL_MATCH], (error, stdout) => {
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

export async function isTelegramPollRunning() {
  return (await listTelegramPollPids()).length > 0;
}

export async function startTelegramPollProcess() {
  if (await isTelegramPollRunning()) {
    const pids = await listTelegramPollPids();
    return { started: false as const, alreadyRunning: true as const, pid: pids[0] ?? null };
  }

  mkdirSync(path.dirname(TELEGRAM_POLL_LOG), { recursive: true });
  const log = openSync(TELEGRAM_POLL_LOG, 'a');
  const child = spawn(
    process.execPath,
    ['./node_modules/tsx/dist/cli.mjs', '--env-file=.env', 'scripts/telegram-bot-poll.ts'],
    {
      cwd: process.cwd(),
      detached: true,
      stdio: ['ignore', log, log],
      env: { ...process.env },
    },
  );
  if (child.pid) writePidFile(child.pid);
  child.unref();
  return { started: true as const, alreadyRunning: false as const, pid: child.pid ?? null };
}

export async function stopTelegramPollProcess() {
  const pids = await listTelegramPollPids();
  for (const pid of pids) {
    try { process.kill(pid, 'SIGTERM'); } catch { /* gone */ }
    try { process.kill(-pid, 'SIGTERM'); } catch { /* not group leader */ }
  }
  await new Promise(resolve => setTimeout(resolve, 400));
  const remaining = await listTelegramPollPids();
  for (const pid of remaining) {
    try { process.kill(pid, 'SIGKILL'); } catch { /* gone */ }
    try { process.kill(-pid, 'SIGKILL'); } catch { /* gone */ }
  }
  clearPidFile();
  return { stopped: true as const, killed: pids.length };
}
