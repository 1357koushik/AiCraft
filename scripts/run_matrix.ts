/**
 * Runs a regression matrix of plan and/or brain suites across one or more seeds.
 *
 *   npm run matrix -- --suite quick --dry-run
 *   npm run matrix -- --suite phase6-8 --seeds 20261109,7,42
 *   npm run matrix -- --suite full --repeat 1 --out logs/runs/my_matrix
 *   npm run matrix -- --suite fight --only 'guard_*' --skip guard_me
 *   npm run matrix -- --resume logs/runs/matrix_20261202_150000_full
 *
 * The nightly lane is `--suite full --include-long` (and `--suite endgame --include-long`): the long specs (over 20
 * minutes each) run only there. summary.json, summary.md and entries.json are written after every cell, so a
 * stopped matrix keeps what it finished, and --resume <dir> runs only the cells that dir does not have yet.
 *
 * Exit code: 0 if every run is PASS (or --dry-run), 1 otherwise, 2 on invalid arguments.
 */
import fs from 'fs';
import os from 'os';
import path from 'path';
import type { RequirementsSource } from '../src/brain/brief.js';
import { loadBrainTask, runBrainTask } from '../src/harness/brain_runner.js';
import { errorVerdict } from '../src/harness/judged_run.js';
import { resolveParallelism, runWorkerPool, spawnTsxWorker } from '../src/harness/worker_pool.js';
import {
  classifyRunFailure,
  DEFAULT_MATRIX_SEEDS,
  detectFalseSuccess,
  formatMatrixMarkdown,
  MATRIX_SUITES,
  MatrixEntry,
  MatrixSuiteName,
  resolveMatrixSuite,
  summarizeMatrix,
} from '../src/harness/matrix.js';
import { loadPlanFile, runPlanSpec } from '../src/harness/plan_runner.js';
import { cellKey, filterSpecs, loadCompletedEntries } from '../src/harness/matrix.js';
import { costUsd, loadConfig, priceFor } from '../src/config/index.js';
import { logDir } from '../src/utils/paths.js';

interface CliOptions {
  suite: MatrixSuiteName;
  seeds: string[];
  repeat: number;
  dryRun: boolean;
  includeLong: boolean;
  outDir?: string;
  only: string[];
  skip: string[];
  resume?: string;
  parallel?: 'auto' | number;
  bail: boolean;
  cell?: string;
  cellOut?: string;
}

function usage(): never {
  console.log(`Usage:
  npm run matrix -- [options]

Options:
  --suite <quick|phase6-8|full|plans|brain|fight|endgame>  Suite to run (default: quick)
  --seeds <a,b,c>                            Comma-separated seeds (default: ${DEFAULT_MATRIX_SEEDS.join(',')})
  --repeat <n>                               Repeat count per spec+seed (default: 1)
  --include-long                             Include ultra-long specs (>1200s timeout): the nightly lane
  --only <glob>                              Run only specs whose id or path matches (repeatable)
  --skip <glob>                              Leave out specs whose id or path matches (repeatable)
  --resume <dir>                             Continue the matrix in <dir>, running only cells it lacks
  --parallel [n]                             Run matrix cells across parallel worker processes (default auto = RAM-scaled)
  --bail                                     Stop scheduling remaining cells after the first non-PASS cell
  --dry-run                                  List resolved suite specs and exit 0 without starting a server
  --out <dir>                                Output directory for summary.json and summary.md
  --help                                     Show this help`);
  process.exit(2);
}

function parseArgs(argv: string[]): CliOptions {
  let suite: MatrixSuiteName = 'quick';
  let seeds = [...DEFAULT_MATRIX_SEEDS];
  let repeat = 1;
  let dryRun = false;
  let includeLong = false;
  let outDir: string | undefined;
  const only: string[] = [];
  const skip: string[] = [];
  let resume: string | undefined;
  let parallel: 'auto' | number | undefined;
  let bail = false;
  let cell: string | undefined;
  let cellOut: string | undefined;

  const args = [...argv];
  while (args.length > 0) {
    const flag = args.shift()!;
    const takeValue = (): string => {
      const v = args.shift();
      if (v === undefined) {
        console.error(`Option ${flag} requires a value`);
        usage();
      }
      return v;
    };

    switch (flag) {
      case '--suite': {
        const val = takeValue() as MatrixSuiteName;
        if (!MATRIX_SUITES.includes(val)) {
          console.error(`Unknown suite "${val}". Valid suites: ${MATRIX_SUITES.join(', ')}`);
          usage();
        }
        suite = val;
        break;
      }
      case '--seeds': {
        const parsed = takeValue()
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean);
        if (parsed.length === 0) {
          console.error('--seeds requires at least one seed');
          usage();
        }
        seeds = parsed;
        break;
      }
      case '--repeat': {
        const n = parseInt(takeValue(), 10);
        if (!Number.isInteger(n) || n < 1) {
          console.error('--repeat must be a positive integer');
          usage();
        }
        repeat = n;
        break;
      }
      case '--dry-run':
        dryRun = true;
        break;
      case '--include-long':
        includeLong = true;
        break;
      case '--out':
        outDir = takeValue();
        break;
      case '--only':
        only.push(takeValue());
        break;
      case '--skip':
        skip.push(takeValue());
        break;
      case '--resume':
        resume = takeValue();
        break;
      case '--parallel': {
        const next = args[0];
        if (next && !next.startsWith('--')) {
          const n = parseInt(args.shift()!, 10);
          if (!Number.isInteger(n) || n < 1) {
            console.error('--parallel count must be a positive integer');
            usage();
          }
          parallel = n;
        } else {
          parallel = 'auto';
        }
        break;
      }
      case '--bail':
        bail = true;
        break;
      case '--cell':
        cell = takeValue();
        break;
      case '--cell-out':
        cellOut = takeValue();
        break;
      case '--help':
      case '-h':
        usage();
      default:
        console.error(`Unknown option ${flag}`);
        usage();
    }
  }

  return { suite, seeds, repeat, dryRun, includeLong, outDir, only, skip, resume, parallel, bail, cell, cellOut };
}

async function loadRequirements(): Promise<RequirementsSource | undefined> {
  try {
    const mod: any = await import('../src/brain/requirements.js');
    if (typeof mod.missingFor === 'function' && typeof mod.craftableNow === 'function') {
      return { missingFor: mod.missingFor, craftableNow: mod.craftableNow };
    }
  } catch {
    // Brief falls back cleanly when requirements calculator is unavailable.
  }
  return undefined;
}

function readBrainDecisionStats(runDir: string): { validReplies?: number; decisionNotes: string[] } {
  const decisionsFile = path.join(runDir, 'decisions.ndjson');
  if (!fs.existsSync(decisionsFile)) return { decisionNotes: [] };

  let validReplies = 0;
  let sawDecision = false;
  const decisionNotes: string[] = [];
  const lines = fs.readFileSync(decisionsFile, 'utf8').split(/\r?\n/).filter(Boolean);

  for (const line of lines) {
    try {
      const entry = JSON.parse(line) as { kind?: string; valid?: boolean; error?: string };
      if (entry.kind === 'decision') {
        sawDecision = true;
        if (entry.valid) validReplies += 1;
        else if (entry.error) decisionNotes.push(`repair rejected: ${entry.error}`);
      } else if (entry.kind === 'llm_error' && entry.error) {
        decisionNotes.push(`llm_error: ${entry.error}`);
      }
    } catch {
      // Ignore malformed trailing line if stream closed mid-write.
    }
  }

  return { validReplies: sawDecision ? validReplies : undefined, decisionNotes };
}

function stampNow(): string {
  return new Date().toISOString().replace(/[-:]/g, '').replace(/\..+$/, '').replace('T', '_');
}

async function main(): Promise<void> {
  const opts = parseArgs(process.argv.slice(2));
  // Resuming takes the earlier run's settings, so the same cells are meant.
  if (opts.resume) {
    try {
      const prior = JSON.parse(fs.readFileSync(path.join(opts.resume, 'summary.json'), 'utf8'));
      if (prior.suite) opts.suite = prior.suite;
      if (Array.isArray(prior.seeds)) opts.seeds = prior.seeds;
      if (prior.repeat) opts.repeat = prior.repeat;
      if (Array.isArray(prior.only) && !opts.only.length) opts.only.push(...prior.only);
      if (Array.isArray(prior.skip) && !opts.skip.length) opts.skip.push(...prior.skip);
      if (prior.includeLong) opts.includeLong = true;
    } catch {
      console.error(`[matrix] --resume: no summary.json in ${opts.resume}`);
      process.exit(2);
    }
  }
  const resolvedAll = resolveMatrixSuite(opts.suite, { includeLong: opts.includeLong });
  const resolved = { ...resolvedAll, specs: filterSpecs(resolvedAll.specs, opts.only, opts.skip) };
  const totalRuns = resolved.specs.length * opts.seeds.length * opts.repeat;
  const targetDir = opts.resume
    ? path.resolve(opts.resume)
    : opts.outDir
    ? path.resolve(opts.outDir)
    : path.resolve(logDir('runs', `matrix_${stampNow()}_${opts.suite}`));
  const llm = (() => {
    try {
      return loadConfig().llm;
    } catch {
      return undefined;
    }
  })();
  const price = priceFor(llm?.model, (llm as any)?.priceUsdPerMTok ?? null);

  if (opts.dryRun) {
    console.log(`[matrix] dry-run suite="${opts.suite}" specs=${resolved.specs.length} seeds=[${opts.seeds.join(',')}] repeat=${opts.repeat} totalRuns=${totalRuns}`);
    console.log(`[matrix] output dir (when live): ${targetDir}`);
    resolved.specs.forEach((spec, idx) => {
      console.log(`  ${String(idx + 1).padStart(2)}. [${spec.kind}] ${spec.id} (family=${spec.family}, timeout=${spec.timeoutSec}s) -> ${spec.relPath}`);
    });
    if (resolved.skippedMissing.length > 0) {
      console.log(`[matrix] skipped missing (${resolved.skippedMissing.length}): ${resolved.skippedMissing.join(', ')}`);
    }
    if (resolved.skippedLong.length > 0) {
      console.log(`[matrix] skipped ultra-long (${resolved.skippedLong.length}, pass --include-long to run): ${resolved.skippedLong.join(', ')}`);
    }
    process.exit(0);
  }

  if (resolved.specs.length === 0) {
    console.error(`[matrix] suite "${opts.suite}" resolved 0 specs.`);
    process.exit(1);
  }

  const hasBrain = resolved.specs.some((s) => s.kind === 'brain');
  const requirements = hasBrain ? await loadRequirements() : undefined;

  const entries: MatrixEntry[] = opts.cellOut ? [] : opts.resume ? loadCompletedEntries(targetDir) : [];
  const done = new Set(entries.map(cellKey));
  if (opts.resume && !opts.cellOut) console.log(`[matrix] resuming ${targetDir}: ${done.size} cell(s) already finished`);
  const writeSummary = () => {
    const summary = summarizeMatrix(entries);
    fs.mkdirSync(targetDir, { recursive: true });
    fs.writeFileSync(
      path.join(targetDir, 'summary.json'),
      JSON.stringify(
        {
          suite: opts.suite,
          seeds: opts.seeds,
          repeat: opts.repeat,
          only: opts.only,
          skip: opts.skip,
          includeLong: opts.includeLong,
          model: llm?.model ?? null,
          skippedMissing: resolved.skippedMissing,
          skippedLong: resolved.skippedLong,
          ...summary,
        },
        null,
        2,
      ),
    );
    fs.writeFileSync(path.join(targetDir, 'entries.json'), JSON.stringify(entries, null, 2));
    const md = formatMatrixMarkdown(entries, `Matrix: ${opts.suite}`);
    fs.writeFileSync(path.join(targetDir, 'summary.md'), md);
    return { summary, md };
  };

  type PendingCell = { spec: (typeof resolved.specs)[number]; seed: string; repeatIndex: number; runNum: number };
  const allCells: PendingCell[] = [];
  let seqNum = 0;
  for (const spec of resolved.specs) {
    for (const seed of opts.seeds) {
      for (let repeatIndex = 1; repeatIndex <= opts.repeat; repeatIndex++) {
        seqNum += 1;
        allCells.push({ spec, seed, repeatIndex, runNum: seqNum });
      }
    }
  }

  const executeCell = async (c: PendingCell): Promise<MatrixEntry> => {
    const startedAt = Date.now();
    console.log(`[matrix] run ${c.runNum}/${totalRuns}: ${c.spec.kind} ${c.spec.id} (family=${c.spec.family}, seed=${c.seed}, repeat=${c.repeatIndex}/${opts.repeat})`);
    let entry: MatrixEntry;
    try {
      if (c.spec.kind === 'plan') {
        const planSpec = loadPlanFile(c.spec.path);
        const out = await runPlanSpec({ ...planSpec, seed: c.seed });
        const stepFailures = (out.plan?.steps ?? [])
          .filter((s) => s.result.status !== 'done')
          .map((s) => `${s.step.skill}: ${s.result.cause ?? s.result.status} (${s.result.message})`);
        const failureLabel = classifyRunFailure(out.verdict, { stepFailures });
        entry = {
          specId: c.spec.id,
          kind: c.spec.kind,
          family: c.spec.family,
          specPath: c.spec.relPath,
          seed: c.seed,
          repeatIndex: c.repeatIndex,
          runId: out.runId,
          runDir: out.runDir,
          verdict: out.verdict,
          failureLabel,
          falseSuccess: false,
        };
      } else {
        const brainSpec = loadBrainTask(c.spec.path);
        const out = await runBrainTask({ ...brainSpec, seed: c.seed }, { requirements });
        const { validReplies, decisionNotes } = readBrainDecisionStats(out.runDir);
        if (out.brain && out.brain.outcome !== 'done') {
          decisionNotes.push(`${out.brain.outcome}: ${out.brain.message}`);
        }
        const stepFailures = (out.brain?.steps ?? [])
          .filter((s) => s.result.status !== 'done')
          .map((s) => `${s.step.skill}: ${s.result.cause ?? s.result.status} (${s.result.message})`);
        const falseSuccess = detectFalseSuccess(out.verdict, out.brain?.outcome);
        const brainSummary = {
          outcome: out.brain?.outcome,
          calls: out.brain?.calls,
          validReplies,
          inputTokens: out.brain?.inputTokens,
          outputTokens: out.brain?.outputTokens,
          falseSuccess,
          stepFailures,
          decisionNotes,
        };
        const failureLabel = classifyRunFailure(out.verdict, brainSummary);
        entry = {
          specId: c.spec.id,
          kind: c.spec.kind,
          family: c.spec.family,
          specPath: c.spec.relPath,
          seed: c.seed,
          repeatIndex: c.repeatIndex,
          runId: out.runId,
          runDir: out.runDir,
          verdict: out.verdict,
          brain: brainSummary,
          failureLabel,
          falseSuccess,
        };
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      console.error(`[matrix] run ${c.runNum}/${totalRuns} threw: ${message}`);
      const verdict = errorVerdict(message);
      entry = {
        specId: c.spec.id,
        kind: c.spec.kind,
        family: c.spec.family,
        specPath: c.spec.relPath,
        seed: c.seed,
        repeatIndex: c.repeatIndex,
        runId: `error_${c.runNum}`,
        verdict,
        failureLabel: classifyRunFailure(verdict),
        falseSuccess: false,
      };
    }
    entry.wallSec = Math.round((Date.now() - startedAt) / 1000);
    entry.costUsd = costUsd(price, entry.brain?.inputTokens ?? 0, entry.brain?.outputTokens ?? 0);
    return entry;
  };

  if (opts.cellOut && opts.cell) {
    const match = allCells.find((c) => `${c.spec.id}:${c.seed}:${c.repeatIndex}` === opts.cell);
    if (!match) throw new Error(`Cell not found in suite: ${opts.cell}`);
    const entry = await executeCell(match);
    fs.mkdirSync(path.dirname(opts.cellOut), { recursive: true });
    fs.writeFileSync(opts.cellOut, JSON.stringify(entry));
    process.exit(entry.verdict.status === 'PASS' ? 0 : 1);
  }

  const pending: PendingCell[] = [];
  for (const c of allCells) {
    if (done.has(cellKey({ kind: c.spec.kind, specId: c.spec.id, seed: c.seed, repeatIndex: c.repeatIndex }))) {
      console.log(`[matrix] run ${c.runNum}/${totalRuns}: ${c.spec.id} seed=${c.seed} already done, skipped`);
    } else {
      pending.push(c);
    }
  }

  const concurrency = resolveParallelism(opts.parallel, pending.length);
  if (concurrency > 1) {
    console.log(`[matrix] running ${pending.length} pending cell(s) in parallel (concurrency=${concurrency}${opts.bail ? ', bail=true' : ''})`);
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aicraft-matrix-pool-'));
    try {
      const pool = await runWorkerPool<PendingCell, MatrixEntry>(
        pending,
        concurrency,
        {
          bail: opts.bail,
          isPass: (e) => e.verdict.status === 'PASS',
          onResult: (_c, entry) => {
            entries.push(entry);
            writeSummary();
          },
        },
        async (c, idx) => {
          const outFile = path.join(tmpDir, `cell-${idx}.json`);
          const childArgs = [
            '--suite', opts.suite,
            '--seeds', opts.seeds.join(','),
            '--repeat', String(opts.repeat),
            '--out', targetDir,
            '--cell', `${c.spec.id}:${c.seed}:${c.repeatIndex}`,
            '--cell-out', outFile,
          ];
          if (opts.includeLong) childArgs.push('--include-long');
          for (const g of opts.only) childArgs.push('--only', g);
          for (const g of opts.skip) childArgs.push('--skip', g);
          const { code } = await spawnTsxWorker('scripts/run_matrix.ts', childArgs, { label: `${c.spec.id}:${c.seed}` });
          if (fs.existsSync(outFile)) {
            return JSON.parse(fs.readFileSync(outFile, 'utf8')) as MatrixEntry;
          }
          const verdict = errorVerdict(`worker exited ${code} without cell output`);
          return {
            specId: c.spec.id,
            kind: c.spec.kind,
            family: c.spec.family,
            specPath: c.spec.relPath,
            seed: c.seed,
            repeatIndex: c.repeatIndex,
            runId: `error_${c.runNum}`,
            verdict,
            failureLabel: classifyRunFailure(verdict),
            falseSuccess: false,
          };
        },
      );
      if (pool.stoppedEarly && pool.skipped > 0) {
        console.log(`[matrix] stopped early on failure (--bail): skipped ${pool.skipped} queued cell(s)`);
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  } else {
    for (let i = 0; i < pending.length; i++) {
      const entry = await executeCell(pending[i]);
      entries.push(entry);
      writeSummary();
      if (opts.bail && entry.verdict.status !== 'PASS') {
        if (i + 1 < pending.length) console.log(`[matrix] stopped early on failure (--bail): skipped ${pending.length - i - 1} queued cell(s)`);
        break;
      }
    }
  }

  const { summary, md } = writeSummary();

  console.log(`\n${md}\n[matrix] summary written to ${targetDir}`);
  process.exit(summary.overall.runs > 0 && summary.overall.PASS === summary.overall.runs ? 0 : 1);
}

main().catch((err) => {
  console.error(`[matrix] fatal: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(2);
});
