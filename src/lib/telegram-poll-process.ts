import { execFile, spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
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
  // New session + nohup: poll must leave next-server / Cursor shell process groups.
  // nohup alone ignores SIGHUP only — SIGTERM to the parent group still kills the poller.
  const tsxCli = path.join(process.cwd(), 'node_modules', 'tsx', 'dist', 'cli.mjs');
  const starter = spawn(
    '/bin/bash',
    [
      '-c',
      `nohup "$1" "$2" --env-file=.env scripts/telegram-bot-poll.ts >>"$3" 2>&1 < /dev/null & echo $!`,
      'telegram-poll-start',
      process.execPath,
      tsxCli,
      TELEGRAM_POLL_LOG,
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
      else reject(new Error(err.trim() || `telegram poll start exited ${code}`));
    });
  });
  try { starter.unref(); } catch { /* already closed */ }
  const pid = Number(pidText.split('\n').filter(Boolean).at(-1));
  if (!pid || !pidAlive(pid)) {
    throw new Error('Telegram poller did not stay running after start');
  }
  writePidFile(pid);
  return { started: true as const, alreadyRunning: false as const, pid };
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
