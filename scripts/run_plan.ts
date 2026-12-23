/**
 * Runs a hand-written step plan with a bare bot (no agent, no LLM) on a fresh, judged world.
 *
 *   npm run plan -- scenarios/plans/stone_pickaxe.json
 *   npm run plan -- scenarios/plans/stone_pickaxe.json --seeds 20261109,7,42 --repeat 3
 *   npm run plan -- scenarios/plans/stone_pickaxe.json --no-efficiency-gate
 *
 * Exit code: 0 if every run is PASS (and passes the efficiency gate unless --no-efficiency-gate), 1 otherwise.
 */
import fs from 'fs';
import os from 'os';
import path from 'path';
import { loadPlanFile, runPlanSpec } from '../src/harness/plan_runner.js';
import { BatchRunResult, formatBatchMarkdown, summarizeBatch } from '../src/harness/batch.js';
import { resolveParallelism, runWorkerPool, spawnTsxWorker } from '../src/harness/worker_pool.js';
import { auditRunDir, writeAuditFiles } from '../src/harness/audit.js';
import { writeReplaySummary } from '../src/harness/replay_summary.js';
import type { Verdict } from '../src/oracle/session.js';
import { logDir } from '../src/utils/paths.js';

function resolvePlanPath(input?: string): string | undefined {
  if (!input) return undefined;
  if (fs.existsSync(input)) return input;
  const normalized = input.replace(/\\/g, '/');
  if (normalized.startsWith('plans/')) {
    const candidate = path.join('scenarios', normalized);
    if (fs.existsSync(candidate)) return candidate;
  }
  return input;
}

function runCountsAsPass(r: BatchRunResult, efficiencyGate: boolean): boolean {
  if (r.verdict.status !== 'PASS') return false;
  if (efficiencyGate && r.efficiencyPassed === false) return false;
  return true;
}

function auditFinishedRun(runDir: string, efficiencyGate: boolean): { efficiencyPassed: boolean; gateFailures: string[] } {
  try {
    const report = auditRunDir(runDir);
    const out = writeAuditFiles(runDir, report);
    const replayPath = writeReplaySummary(runDir, report);
    console.log(`[audit] wrote ${out.jsonPath}, ${out.mdPath}, and ${replayPath} (gate: ${report.efficiencyPassed ? 'PASS' : 'FAIL'})`);
    if (!report.efficiencyPassed) {
      const rules = report.gateFailures.map((g) => `${g.rule}: ${g.message}`);
      console.log(`[audit] efficiency gate ${efficiencyGate ? 'FAILED' : 'WARNED (--no-efficiency-gate)'}: ${rules.join(' | ')}`);
      const verdictMdPath = path.join(runDir, 'verdict.md');
      if (fs.existsSync(verdictMdPath)) {
        const section = [
          '',
          `## Efficiency Gate (${efficiencyGate ? 'FAILED' : 'WARNED - overridden'})`,
          '',
          ...report.gateFailures.map((g) => `- **${g.rule}** (${g.value}, limit ${g.threshold}): ${g.message}`),
          '',
        ].join('\n');
        fs.appendFileSync(verdictMdPath, section);
      }
      return { efficiencyPassed: false, gateFailures: rules };
    }
    return { efficiencyPassed: true, gateFailures: [] };
  } catch (err) {
    console.log(`[audit] could not audit ${runDir}: ${(err as Error).message}`);
    return { efficiencyPassed: true, gateFailures: [] };
  }
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const file = resolvePlanPath(args.shift());
  if (!file || !fs.existsSync(file)) {
    console.log('Usage: npm run plan -- <scenarios/plans/plan.json> [--seeds a,b,c] [--repeat n] [--save-checkpoint name] [--from-checkpoint name] [--save-micro-checkpoints] [--fast-night] [--parallel [n]] [--bail] [--no-efficiency-gate]');
    process.exit(2);
  }
  const spec = loadPlanFile(file);
  let seeds: Array<string | undefined> = [spec.seed];
  let repeat = 1;
  let saveCheckpoint: string | undefined;
  let fromCheckpoint: string | undefined;
  let saveMicroCheckpoints = false;
  let fastNight = false;
  let parallelMode: 'auto' | number | undefined;
  let bail = false;
  let workerOut: string | undefined;
  let efficiencyGate = true;
  while (args.length) {
    const flag = args.shift();
    if (flag === '--seeds') seeds = (args.shift() ?? '').split(',').map((s) => s.trim()).filter(Boolean);
    else if (flag === '--repeat') repeat = Math.max(1, parseInt(args.shift() ?? '1', 10));
    else if (flag === '--save-checkpoint') saveCheckpoint = args.shift();
    else if (flag === '--from-checkpoint') fromCheckpoint = args.shift();
    else if (flag === '--save-micro-checkpoints') saveMicroCheckpoints = true;
    else if (flag === '--fast-night') fastNight = true;
    else if (flag === '--parallel') {
      const next = args[0];
      if (next && !next.startsWith('--')) {
        const n = parseInt(args.shift()!, 10);
        if (!Number.isInteger(n) || n < 1) throw new Error('--parallel count must be a positive integer');
        parallelMode = n;
      } else {
        parallelMode = 'auto';
      }
    } else if (flag === '--bail') bail = true;
    else if (flag === '--worker-out') workerOut = args.shift();
    else if (flag === '--no-efficiency-gate') efficiencyGate = false;
    else throw new Error(`Unknown option ${flag}`);
  }

  const jobs: Array<{ seed: string | undefined; repeatIndex: number }> = [];
  for (const seed of seeds) {
    for (let i = 0; i < repeat; i++) jobs.push({ seed, repeatIndex: i + 1 });
  }
  const total = jobs.length;
  const concurrency = workerOut ? 1 : resolveParallelism(parallelMode, total);
  const results: BatchRunResult[] = [];

  if (concurrency > 1) {
    console.log(`[batch] running ${total} job(s) in parallel (concurrency=${concurrency}${bail ? ', bail=true' : ''}${efficiencyGate ? '' : ', efficiencyGate=off'})`);
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aicraft-plan-pool-'));
    try {
      const pool = await runWorkerPool<typeof jobs[number], BatchRunResult>(
        jobs,
        concurrency,
        {
          bail,
          isPass: (r) => runCountsAsPass(r, efficiencyGate),
        },
        async (job, idx) => {
          const outFile = path.join(tmpDir, `job-${idx}.json`);
          const childArgs = [file, '--worker-out', outFile];
          if (job.seed !== undefined) childArgs.push('--seeds', job.seed);
          if (saveCheckpoint) childArgs.push('--save-checkpoint', saveCheckpoint);
          if (fromCheckpoint) childArgs.push('--from-checkpoint', fromCheckpoint);
          if (saveMicroCheckpoints) childArgs.push('--save-micro-checkpoints');
          if (fastNight) childArgs.push('--fast-night');
          if (!efficiencyGate) childArgs.push('--no-efficiency-gate');
          const { code } = await spawnTsxWorker('scripts/run_plan.ts', childArgs, {
            label: `seed:${job.seed ?? 'random'}#${job.repeatIndex}`,
          });
          if (fs.existsSync(outFile)) {
            return JSON.parse(fs.readFileSync(outFile, 'utf8')) as BatchRunResult;
          }
          const now = new Date().toISOString();
          return {
            runId: `error_${idx + 1}`,
            seed: job.seed,
            verdict: { status: 'ERROR', reason: `worker exited ${code} without output`, checks: [], assists: [], deaths: 0, deathMessages: [], discrepancies: [], startedAt: now, endedAt: now, durationSec: 0, finalSnapshot: null },
          };
        },
      );
      for (const r of pool.results) if (r) results.push(r);
      if (pool.stoppedEarly && pool.skipped > 0) {
        console.log(`[batch] stopped early on failure (--bail): skipped ${pool.skipped} queued job(s)`);
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  } else {
    for (let idx = 0; idx < jobs.length; idx++) {
      const { seed } = jobs[idx];
      if (total > 1) console.log(`[batch] run ${idx + 1}/${total} (seed ${seed ?? 'random'})`);
      let entry: BatchRunResult = {
        runId: `error_${idx + 1}`,
        seed,
        verdict: { status: 'ERROR', reason: 'uninitialized', checks: [], assists: [], deaths: 0, deathMessages: [], discrepancies: [], startedAt: '', endedAt: '', durationSec: 0, finalSnapshot: null },
      };
      try {
        const effectiveCheckpoint = fromCheckpoint ?? spec.checkpoint;
        if (fromCheckpoint?.startsWith('micro:')) {
          console.log(`[plan] iterating from micro-checkpoint ${fromCheckpoint} (not an acceptance run)`);
        }
        if (fastNight) {
          console.log('[plan] --fast-night enabled: skipping shelter until-morning waits via RCON time set day (non-acceptance; official checkpoint saves disabled)');
        }
        const out = await runPlanSpec(
          { ...spec, seed, checkpoint: effectiveCheckpoint },
          { saveCheckpoint: fromCheckpoint?.startsWith('micro:') || fastNight ? undefined : saveCheckpoint, saveMicroCheckpoints, fastNight },
        );
        const audit = auditFinishedRun(out.runDir, efficiencyGate);
        entry = {
          runId: out.runId,
          seed,
          verdict: out.verdict,
          efficiencyPassed: audit.efficiencyPassed,
          gateFailures: audit.gateFailures,
        };
      } catch (err) {
        const now = new Date().toISOString();
        const verdict: Verdict = { status: 'ERROR', reason: (err as Error).message, checks: [], assists: [], deaths: 0, deathMessages: [], discrepancies: [], startedAt: now, endedAt: now, durationSec: 0, finalSnapshot: null };
        console.error(`[batch] run ${idx + 1} threw: ${(err as Error).message}`);
        entry = { runId: `error_${idx + 1}`, seed, verdict };
      }
      results.push(entry);
      if (workerOut) {
        fs.mkdirSync(path.dirname(workerOut), { recursive: true });
        fs.writeFileSync(workerOut, JSON.stringify(entry));
        break;
      }
      if (bail && !runCountsAsPass(entry, efficiencyGate)) {
        if (idx + 1 < jobs.length) console.log(`[batch] stopped early on failure (--bail): skipped ${jobs.length - idx - 1} queued job(s)`);
        break;
      }
    }
  }

  if (total > 1 && !workerOut) {
    const summary = summarizeBatch(results);
    const md = formatBatchMarkdown(summary, `plan ${spec.id}`);
    const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\..+$/, '').replace('T', '_');
    const dir = path.resolve(logDir('runs', `batch_${stamp}_plan_${spec.id.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 40)}`));
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'summary.json'), JSON.stringify({ planId: spec.id, efficiencyGate, ...summary }, null, 2));
    fs.writeFileSync(path.join(dir, 'summary.md'), md);
    console.log(`\n${md}\n[batch] summary written to ${dir}`);
  }
  process.exit(results.every((r) => runCountsAsPass(r, efficiencyGate)) ? 0 : 1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
