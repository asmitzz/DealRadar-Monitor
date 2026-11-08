import { execFileSync } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';

/** Matches CLI + UI spawns of scripts/flipkart-pincode-stock.py */
const SCRIPT_PATTERN = 'flipkart-pincode-stock.py';

/**
 * Kill every running Flipkart pincode/Minutes scanner on this machine.
 * Orphaned python scans are the main reason a fresh UI run feels randomly slow.
 */
export function killAllPincodeStockScripts() {
  try {
    execFileSync('pkill', ['-TERM', '-f', SCRIPT_PATTERN], { stdio: 'ignore' });
  } catch {
    // pkill exits 1 when nothing matched
  }
  try {
    execFileSync('pkill', ['-KILL', '-f', SCRIPT_PATTERN], { stdio: 'ignore' });
  } catch {
    // nothing left
  }
}

export function killChild(child: ChildProcess | null | undefined) {
  if (!child || child.killed || child.exitCode != null) return;
  try {
    child.kill('SIGTERM');
  } catch {
    // already gone
  }
  setTimeout(() => {
    if (child.killed || child.exitCode != null) return;
    try {
      child.kill('SIGKILL');
    } catch {
      // already gone
    }
  }, 1200).unref?.();
}
