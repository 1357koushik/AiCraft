/**
 * Runs a regression matrix of plan and/or brain suites across one or more seeds.
 *
 *   npm run matrix -- --suite quick --dry-run
 *   npm run matrix -- --suite phase6-8 --seeds 20261109,7,42
 *   npm run matrix -- --suite full --repeat 1 --out logs/runs/my_matrix
 *
 * Exit code: 0 if every run is PASS (or --dry-run), 1 otherwise, 2 on invalid arguments.
 */
import fs from 'fs';
import path from 'path';
import type { RequirementsSource } from '../src/brain/brief.js';
import { loadBrainTask, runBrainTask } from '../src/harness/brain_runner.js';
import { errorVerdict } from '../src/harness/judged_run.js';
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
import { logDir } from '../src/utils/paths.js';

interface CliOptions {
  suite: MatrixSuiteName;
  seeds: string[];
  repeat: number;
  dryRun: boolean;
  includeLong: boolean;
  outDir?: string;
}

function usage(): never {
  console.log(`Usage:
  npm run matrix -- [options]

Options:
  --suite <quick|phase6-8|full|plans|brain>  Suite to run (default: quick)
  --seeds <a,b,c>                            Comma-separated seeds (default: ${DEFAULT_MATRIX_SEEDS.join(',')})
  --repeat <n>                               Repeat count per spec+seed (default: 1)
  --include-long                             Include ultra-long specs (>1200s timeout) in full suite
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
      case '--help':
      case '-h':
        usage();
      default:
        console.error(`Unknown option ${flag}`);
        usage();
    }
  }

  return { suite, seeds, repeat, dryRun, includeLong, outDir };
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
  const resolved = resolveMatrixSuite(opts.suite, { includeLong: opts.includeLong });
  const totalRuns = resolved.specs.length * opts.seeds.length * opts.repeat;
  const targetDir = opts.outDir
    ? path.resolve(opts.outDir)
    : path.resolve(logDir('runs', `matrix_${stampNow()}_${opts.suite}`));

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

  const entries: MatrixEntry[] = [];
  let runNum = 0;

  for (const spec of resolved.specs) {
    for (const seed of opts.seeds) {
      for (let repeatIndex = 1; repeatIndex <= opts.repeat; repeatIndex++) {
        runNum += 1;
        console.log(`[matrix] run ${runNum}/${totalRuns}: ${spec.kind} ${spec.id} (family=${spec.family}, seed=${seed}, repeat=${repeatIndex}/${opts.repeat})`);

        try {
          if (spec.kind === 'plan') {
            const planSpec = loadPlanFile(spec.path);
            const out = await runPlanSpec({ ...planSpec, seed });
            const stepFailures = (out.plan?.steps ?? [])
              .filter((s) => s.result.status !== 'done')
              .map((s) => `${s.step.skill}: ${s.result.cause ?? s.result.status} (${s.result.message})`);
            const failureLabel = classifyRunFailure(out.verdict, { stepFailures });
            entries.push({
              specId: spec.id,
              kind: spec.kind,
              family: spec.family,
              specPath: spec.relPath,
              seed,
              repeatIndex,
              runId: out.runId,
              runDir: out.runDir,
              verdict: out.verdict,
              failureLabel,
              falseSuccess: false,
            });
          } else {
            const brainSpec = loadBrainTask(spec.path);
            const out = await runBrainTask({ ...brainSpec, seed }, { requirements });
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
            entries.push({
              specId: spec.id,
              kind: spec.kind,
              family: spec.family,
              specPath: spec.relPath,
              seed,
              repeatIndex,
              runId: out.runId,
              runDir: out.runDir,
              verdict: out.verdict,
              brain: brainSummary,
              failureLabel,
              falseSuccess,
            });
          }
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          console.error(`[matrix] run ${runNum}/${totalRuns} threw: ${message}`);
          const verdict = errorVerdict(message);
          entries.push({
            specId: spec.id,
            kind: spec.kind,
            family: spec.family,
            specPath: spec.relPath,
            seed,
            repeatIndex,
            runId: `error_${runNum}`,
            verdict,
            failureLabel: classifyRunFailure(verdict),
            falseSuccess: false,
          });
        }
      }
    }
  }

  const summary = summarizeMatrix(entries);
  const md = formatMatrixMarkdown(entries, `Matrix: ${opts.suite}`);
  fs.mkdirSync(targetDir, { recursive: true });
  fs.writeFileSync(
    path.join(targetDir, 'summary.json'),
    JSON.stringify(
      {
        suite: opts.suite,
        seeds: opts.seeds,
        repeat: opts.repeat,
        skippedMissing: resolved.skippedMissing,
        skippedLong: resolved.skippedLong,
        ...summary,
      },
      null,
      2,
    ),
  );
  fs.writeFileSync(path.join(targetDir, 'summary.md'), md);

  console.log(`\n${md}\n[matrix] summary written to ${targetDir}`);
  process.exit(summary.overall.runs > 0 && summary.overall.PASS === summary.overall.runs ? 0 : 1);
}

main().catch((err) => {
  console.error(`[matrix] fatal: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(2);
});
