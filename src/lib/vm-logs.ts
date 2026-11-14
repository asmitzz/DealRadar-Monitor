import { spawn } from 'node:child_process';
import { homedir } from 'node:os';
import path from 'node:path';

export type VmLogSource = 'scan' | 'poll';

const LOG_FILES: Record<VmLogSource, string> = {
  scan: '/tmp/manual-scan-loop.log',
  poll: '/tmp/telegram-poll.log',
};

/** Live buy-box probe status written by the VM availability loop. */
export const VM_AVAILABILITY_PROBE_FILE =
  '/home/ubuntu/DealRadar-Monitor/.dealradar/manual-supercoin-availability-probe.json';

export function vmLogFile(source: VmLogSource) {
  return LOG_FILES[source];
}

function expandHome(value: string) {
  if (value === '~') return homedir();
  if (value.startsWith('~/')) return path.join(homedir(), value.slice(2));
  return value;
}

export function vmSshConfig() {
  // Default = current Mumbai E3.Flex (old Micro 130.210.111.99 is gone).
  const host = (process.env.VM_HOST || 'ubuntu@130.210.34.20').trim();
  const key = expandHome(
    (process.env.SSH_KEY || path.join(homedir(), '.ssh', 'id_ed25519')).trim(),
  );
  return { host, key };
}

export function parseVmLogSource(value: string | null): VmLogSource {
  return value === 'poll' ? 'poll' : 'scan';
}

export async function fetchVmLogTail(source: VmLogSource, lines = 120) {
  const safeLines = Math.min(Math.max(Math.floor(lines) || 120, 20), 500);
  const { host, key } = vmSshConfig();
  const file = vmLogFile(source);
  const remote = `tail -n ${safeLines} ${file} 2>/dev/null || echo "(log missing: ${file})"`;

  return await new Promise<{ text: string; host: string; file: string }>((resolve, reject) => {
    const child = spawn(
      'ssh',
      [
        '-i', key,
        '-o', 'BatchMode=yes',
        '-o', 'StrictHostKeyChecking=no',
        '-o', 'ConnectTimeout=8',
        host,
        remote,
      ],
      { stdio: ['ignore', 'pipe', 'pipe'] },
    );
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error(`SSH timed out while reading ${file}`));
    }, 15_000);
    child.stdout.on('data', chunk => { stdout += String(chunk); });
    child.stderr.on('data', chunk => { stderr += String(chunk); });
    child.on('error', error => {
      clearTimeout(timer);
      reject(error);
    });
    child.on('close', code => {
      clearTimeout(timer);
      if (code === 0) {
        resolve({ text: stdout.replace(/\s+$/, '') + '\n', host, file });
        return;
      }
      reject(new Error(stderr.trim() || `SSH exited with code ${code}`));
    });
  });
}

/** Read the VM probe JSON over SSH (same file the VM loop writes). */
export async function fetchVmAvailabilityProbeRaw() {
  const { host, key } = vmSshConfig();
  const file = VM_AVAILABILITY_PROBE_FILE;
  const remote = `cat ${file} 2>/dev/null || echo '{}'`;

  return await new Promise<{ text: string; host: string; file: string }>((resolve, reject) => {
    const child = spawn(
      'ssh',
      [
        '-i', key,
        '-o', 'BatchMode=yes',
        '-o', 'StrictHostKeyChecking=no',
        '-o', 'ConnectTimeout=8',
        host,
        remote,
      ],
      { stdio: ['ignore', 'pipe', 'pipe'] },
    );
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error(`SSH timed out while reading ${file}`));
    }, 15_000);
    child.stdout.on('data', chunk => { stdout += String(chunk); });
    child.stderr.on('data', chunk => { stderr += String(chunk); });
    child.on('error', error => {
      clearTimeout(timer);
      reject(error);
    });
    child.on('close', code => {
      clearTimeout(timer);
      if (code === 0) {
        resolve({ text: stdout, host, file });
        return;
      }
      reject(new Error(stderr.trim() || `SSH exited with code ${code}`));
    });
  });
}

export function spawnVmLogFollow(source: VmLogSource, lines = 80) {
  const safeLines = Math.min(Math.max(Math.floor(lines) || 80, 20), 300);
  const { host, key } = vmSshConfig();
  const file = vmLogFile(source);
  const remote = `tail -n ${safeLines} -f ${file}`;
  return spawn(
    'ssh',
    [
      '-i', key,
      '-o', 'BatchMode=yes',
      '-o', 'StrictHostKeyChecking=no',
      '-o', 'ConnectTimeout=8',
      '-o', 'ServerAliveInterval=15',
      host,
      remote,
    ],
    { stdio: ['ignore', 'pipe', 'pipe'] },
  );
}
