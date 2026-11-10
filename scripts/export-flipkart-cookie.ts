/**
 * Print Flipkart cookie header from the local Chrome/Playwright profile.
 * Use on Mac, then set FLIPKART_COOKIE on the VM.
 */
import { flipkartCookieHeader } from '../src/lib/manual-supercoin-watches';

async function main() {
  const header = await flipkartCookieHeader();
  process.stdout.write(`${header}\n`);
}

main().catch(error => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
