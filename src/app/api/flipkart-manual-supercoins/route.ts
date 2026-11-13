import { spawn } from 'node:child_process';
import { mkdirSync, openSync } from 'node:fs';
import path from 'node:path';
import { NextResponse } from 'next/server';
import { z } from 'zod';
import { errorResponse, requireWriteAccess } from '@/lib/api';
import {
  clearManualSupercoinStop,
  killManualSupercoinScanProcesses,
  listManualSupercoinScanPids,
  markManualSupercoinStop,
  manualSupercoinStopRequested,
  writeManualSupercoinScanPid,
} from '@/lib/manual-supercoin-scan-process';
import { stopManualScanLoopProcess } from '@/lib/manual-scan-loop-process';
import {
  assignManualSupercoinQueueWorkers,
  enqueueDueManualSupercoinScanJobs,
  manualSupercoinPanelScanPlan,
  manualSupercoinQueueWorkerSplit,
  manualSupercoinQueueActiveScans,
  manualSupercoinQueueCatalogueCounts,
  manualSupercoinQueueCatalogueView,
  refreshManualSupercoinQueueModeFromEnvFile,
} from '@/lib/manual-supercoin-scan-queue';
import { ensureManualSupercoinAffiliate } from '@/lib/manual-supercoin-affiliate';
import {
  postManualSupercoinTelegramAlert,
  postManualSupercoinTelegramAlertFromUrl,
} from '@/lib/manual-supercoin-telegram-post';
import {
  checkManualSupercoinUrl,
  deactivateManualSupercoinWatch,
  failRunningManualSupercoinScanRuns,
  failStaleManualSupercoinScanRuns,
  flipkartCookieHeader,
  getManualSupercoinAffiliateProvider,
  hasRunningManualSupercoinScan,
  isManualSupercoinScanCoolingDown,
  latestManualSupercoinScanRun,
  listManualSupercoinWatches,
  manualSupercoinNextRunAt,
  resetManualSupercoinNotifyState,
  setManualSupercoinAffiliateProvider,
  setManualSupercoinScanNotify,
  startManualSupercoinScanRun,
  upsertManualSupercoinWatch,
} from '@/lib/manual-supercoin-watches';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
/** Stock pass + Telegram can exceed the default serverless budget. */
export const maxDuration = 120;

const addSchema = z.object({
  action: z.literal('add').optional(),
  label: z.string().trim().min(1).max(180),
  url: z.string().url().max(2048),
});

const scanSchema = z.object({ action: z.literal('scan') });
const stopSchema = z.object({ action: z.literal('stop') });
const resetNotifySchema = z.object({ action: z.literal('reset-notify') });
const affiliateProviderSchema = z.object({
  action: z.literal('set-affiliate-provider'),
  provider: z.enum(['earnly', 'extrape']),
});
const removeSchema = z.object({
  action: z.literal('remove'),
  productId: z.string().trim().regex(/^[A-Z0-9]{16}$/),
});
const scanNotifySchema = z.object({
  action: z.literal('set-scan-notify'),
  productId: z.string().trim().regex(/^[A-Z0-9]{16}$/),
  scanNotify: z.boolean(),
});
const postTelegramSchema = z.object({
  action: z.literal('post-telegram'),
  productId: z.string().trim().regex(/^[A-Z0-9]{16}$/),
});
const postTelegramUrlSchema = z.object({
  action: z.literal('post-telegram-url'),
  url: z.string().url().max(2048),
});
const assignWorkersSchema = z.object({
  action: z.literal('assign-workers'),
  mode: z.enum(['balance', 'mac', 'vm']),
});

async function stopScan() {
  markManualSupercoinStop();
  const plan = manualSupercoinPanelScanPlan();
  const loop = plan.stopSignalsLoop ? await stopManualScanLoopProcess() : null;
  const pids = await killManualSupercoinScanProcesses();
  await failRunningManualSupercoinScanRuns('Scan stopped.');
  return NextResponse.json({
    stopped: true,
    killed: pids.length + (loop?.killed ?? 0),
    signaledLoop: Boolean(loop),
  }, { headers: { 'Cache-Control': 'no-store' } });
}

export async function GET() {
  try {
    await failStaleManualSupercoinScanRuns();
    const [items, latestScan, scanning, affiliateProvider] = await Promise.all([
      listManualSupercoinWatches({ activeOnly: true }),
      latestManualSupercoinScanRun(),
      hasRunningManualSupercoinScan(),
      getManualSupercoinAffiliateProvider(),
    ]);
    const processRunning = (await listManualSupercoinScanPids()).length > 0;
    const withBanner = items.filter(item => item.hasBanner);
    const eligible = items.filter(item => item.eligible);
    const inStock = withBanner.filter(item => item.inStock === true).length;
    const queueMode = refreshManualSupercoinQueueModeFromEnvFile();
    const queueCounts = queueMode
      ? await manualSupercoinQueueCatalogueCounts().catch(() => null)
      : null;
    const queueActive = queueMode
      ? await manualSupercoinQueueActiveScans().catch(() => [])
      : [];
    const workers = queueMode
      ? await manualSupercoinQueueWorkerSplit().catch(() => null)
      : null;
    const queueView = queueCounts ? manualSupercoinQueueCatalogueView(queueCounts) : null;
    const running = queueView ? queueView.running : (scanning || processRunning);
    const stopped = manualSupercoinStopRequested();
    // Stop clears the cooldown so the UI does not keep showing "Next scan".
    const nextRunAt = running || stopped ? null : manualSupercoinNextRunAt(queueView ? {
      id: 'queue',
      startedAt: queueView.startedAt ?? new Date().toISOString(),
      completedAt: queueView.completedAt,
      status: 'success',
      productsChecked: queueView.checked,
      productsTotal: queueView.total,
      productsWithBanner: 0,
      productsEligible: 0,
      productsFailed: queueView.failed,
      progressLabel: queueView.label,
      errorMessage: null,
    } : latestScan);
    const waiting = Boolean(nextRunAt && Date.now() < Date.parse(nextRunAt));
    const checked = queueView?.checked ?? latestScan?.productsChecked ?? 0;
    const total = queueView?.total || latestScan?.productsTotal || items.length;
    const progressLabel = queueView?.label ?? latestScan?.progressLabel ?? null;
    const failed = queueView?.failed ?? latestScan?.productsFailed ?? 0;
    return NextResponse.json({
      thresholdPercentage: 50,
      status: running ? 'running' : stopped ? 'stopped' : waiting ? 'waiting' : queueView ? 'success' : latestScan?.status ?? 'not_started',
      stopped,
      nextRunAt,
      progress: {
        checked,
        total,
        percent: total > 0 ? Math.round((checked / total) * 100) : 0,
        label: progressLabel,
        withBanner: latestScan?.productsWithBanner ?? 0,
        eligible: latestScan?.productsEligible ?? 0,
        failed,
        active: queueActive,
      },
      workers,
      coverage: {
        total: items.length,
        withBanner: withBanner.length,
        eligible: eligible.length,
        inStock,
      },
      affiliateProvider,
      latestScan: queueView ? {
        status: queueView.running ? 'running' : 'success',
        startedAt: queueView.startedAt ?? new Date().toISOString(),
        completedAt: queueView.completedAt,
        productsChecked: queueView.checked,
        productsTotal: queueView.total,
        productsWithBanner: latestScan?.productsWithBanner ?? 0,
        productsEligible: latestScan?.productsEligible ?? 0,
        productsFailed: queueView.failed,
        progressLabel: queueView.label,
        errorMessage: null,
      } : latestScan,
      items: withBanner,
      allActive: items,
    }, { headers: { 'Cache-Control': 'no-store' } });
  } catch (error) {
    return errorResponse(error);
  }
}

export async function POST(request: Request) {
  try {
    requireWriteAccess(request);
    const body = await request.json() as unknown;
    const action = typeof body === 'object' && body && 'action' in body
      ? String((body as { action?: string }).action ?? 'add')
      : 'add';

    if (action === 'stop') {
      stopSchema.parse(body);
      return stopScan();
    }

    if (action === 'reset-notify') {
      resetNotifySchema.parse(body);
      const reset = await resetManualSupercoinNotifyState();
      return NextResponse.json({
        reset: true,
        count: reset,
      }, { headers: { 'Cache-Control': 'no-store' } });
    }

    if (action === 'scan') {
      scanSchema.parse(body);
      const watches = await listManualSupercoinWatches({ activeOnly: true });
      if (!watches.length) {
        return NextResponse.json({ error: 'No manual watches to scan.' }, { status: 400 });
      }
      const plan = manualSupercoinPanelScanPlan();
      if (plan.enqueueJobs) {
        clearManualSupercoinStop();
        const queued = await enqueueDueManualSupercoinScanJobs();
        return NextResponse.json({
          started: true,
          mode: 'enqueue',
          ...queued,
        }, { headers: { 'Cache-Control': 'no-store' } });
      }
      if (await hasRunningManualSupercoinScan() || (await listManualSupercoinScanPids()).length > 0) {
        return NextResponse.json({ error: 'A manual SuperCoins scan is already running.' }, { status: 409 });
      }
      const latest = await latestManualSupercoinScanRun();
      if (!manualSupercoinStopRequested() && isManualSupercoinScanCoolingDown(latest)) {
        const nextRunAt = manualSupercoinNextRunAt(latest);
        const seconds = nextRunAt ? Math.max(1, Math.ceil((Date.parse(nextRunAt) - Date.now()) / 1000)) : 30;
        return NextResponse.json({
          error: `Next automatic scan starts in ${seconds}s.`,
          nextRunAt,
        }, { status: 429 });
      }
      clearManualSupercoinStop();
      const runId = await startManualSupercoinScanRun(watches.length);
      const directory = path.join(process.cwd(), '.dealradar');
      mkdirSync(directory, { recursive: true });
      const log = openSync(path.join(directory, 'flipkart-manual-supercoin-scan.log'), 'a');
      // Spawn tsx directly so stop can kill the process group cleanly.
      const child = spawn(
        process.execPath,
        ['./node_modules/tsx/dist/cli.mjs', '--env-file=.env', 'scripts/flipkart-manual-supercoin-scan.ts'],
        {
          cwd: process.cwd(),
          detached: true,
          stdio: ['ignore', log, log],
          env: { ...process.env, MANUAL_SUPERCOIN_SCAN_RUN_ID: runId },
        },
      );
      if (child.pid) writeManualSupercoinScanPid(child.pid);
      child.unref();
      return NextResponse.json({ started: true, runId, pid: child.pid ?? null }, { headers: { 'Cache-Control': 'no-store' } });
    }

    if (action === 'assign-workers') {
      const parsed = assignWorkersSchema.parse(body);
      if (!refreshManualSupercoinQueueModeFromEnvFile()) {
        return NextResponse.json({ error: 'Queue mode is off.' }, { status: 409 });
      }
      const workers = await assignManualSupercoinQueueWorkers(parsed.mode);
      return NextResponse.json({ ok: true, workers }, { headers: { 'Cache-Control': 'no-store' } });
    }

    if (action === 'set-affiliate-provider') {
      const parsed = affiliateProviderSchema.parse(body);
      const provider = await setManualSupercoinAffiliateProvider(parsed.provider);
      return NextResponse.json({ ok: true, affiliateProvider: provider }, { headers: { 'Cache-Control': 'no-store' } });
    }

    if (action === 'remove') {
      const parsed = removeSchema.parse(body);
      await deactivateManualSupercoinWatch(parsed.productId);
      return NextResponse.json({ removed: true, productId: parsed.productId }, { headers: { 'Cache-Control': 'no-store' } });
    }

    if (action === 'set-scan-notify') {
      const parsed = scanNotifySchema.parse(body);
      const watch = await setManualSupercoinScanNotify(parsed.productId, parsed.scanNotify);
      if (!watch) {
        return NextResponse.json({ error: 'Watch not found.' }, { status: 404 });
      }
      return NextResponse.json({
        ok: true,
        productId: watch.productId,
        scanNotify: watch.scanNotify,
      }, { headers: { 'Cache-Control': 'no-store' } });
    }

    if (action === 'post-telegram') {
      const parsed = postTelegramSchema.parse(body);
      const result = await postManualSupercoinTelegramAlert(parsed.productId);
      if (!result.posted) {
        const status = result.reason === 'out_of_stock' || result.reason === 'no_seller'
          ? 409
          : result.reason === 'missing_watch'
            ? 404
            : 422;
        return NextResponse.json(result, { status, headers: { 'Cache-Control': 'no-store' } });
      }
      return NextResponse.json(result, { headers: { 'Cache-Control': 'no-store' } });
    }

    if (action === 'post-telegram-url') {
      const parsed = postTelegramUrlSchema.parse(body);
      const result = await postManualSupercoinTelegramAlertFromUrl(parsed.url);
      if (!result.posted) {
        const status = result.reason === 'out_of_stock' || result.reason === 'no_seller'
          ? 409
          : result.reason === 'invalid_url'
            ? 400
            : 422;
        return NextResponse.json(result, { status, headers: { 'Cache-Control': 'no-store' } });
      }
      return NextResponse.json(result, { headers: { 'Cache-Control': 'no-store' } });
    }

    const parsed = addSchema.parse(body);
    const cookie = await flipkartCookieHeader();
    const check = await checkManualSupercoinUrl({
      label: parsed.label,
      sourceShortUrl: parsed.url,
      url: parsed.url,
      cookie,
    });
    if (!check.hasBanner) {
      return NextResponse.json({
        added: false,
        reason: 'No SuperCoins banner on this listing right now.',
        check,
      }, { status: 422 });
    }
    await upsertManualSupercoinWatch(check, true);
    const withAffiliate = await ensureManualSupercoinAffiliate(check.productId, check.productUrl, {
      convertEarnly: true,
    });
    return NextResponse.json({
      added: true,
      item: withAffiliate ?? check,
    }, { headers: { 'Cache-Control': 'no-store' } });
  } catch (error) {
    if (error instanceof Response) return error;
    return errorResponse(error);
  }
}
