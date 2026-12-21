/**
 * Automated post-run efficiency & anomaly auditor for any `logs/runs/<run>/` folder.
 * Usage: npx tsx scripts/audit_run.ts [<run-folder-or-path>] [--write] [--gate]
 */
import { readdirSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { auditRunDir, fmtDur, writeAuditFiles } from '../src/harness/audit.js';
import { writeReplaySummary } from '../src/harness/replay_summary.js';

function latestRunDir(): string {
  const base = resolve('logs/runs');
  const dirs = readdirSync(base)
    .map((n) => join(base, n))
    .filter((p) => statSync(p).isDirectory())
    .sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs);
  if (!dirs.length) throw new Error('No runs found in logs/runs');
  return dirs[0];
}

function main(): void {
  const args = process.argv.slice(2);
  let write = false;
  let gate = false;
  let target: string | undefined;
  for (const a of args) {
    if (a === '--write') write = true;
    else if (a === '--gate') gate = true;
    else if (!target) target = a;
    else throw new Error(`Unknown argument: ${a}`);
  }

  const dir = target ? resolve(target) : latestRunDir();
  const report = auditRunDir(dir);
  if (write) {
    const out = writeAuditFiles(dir, report);
    const replayPath = writeReplaySummary(dir, report);
    console.log(`[audit] wrote ${out.jsonPath}, ${out.mdPath}, and ${replayPath}`);
  }

  console.log(`\n=== Audit: ${report.runDir} ===`);
  if (report.commit) {
    console.log(`Code: ${report.commit} (dirty: ${report.dirty ? 'yes' : 'no'})`);
  }
  if (report.steps.length) {
    console.log('\nSlowest steps:');
    for (const s of [...report.steps].sort((a, b) => b.durationMs - a.durationMs).slice(0, 8)) {
      console.log(`  step ${s.step.padEnd(3)} ${fmtDur(s.durationMs).padStart(7)} (${s.pct.toFixed(1).padStart(4)}%) [${s.status}] ${s.detail}`);
    }
  }
  if (report.metrics.exploreMetrics.length) {
    console.log('\nExploration progress:');
    for (const em of report.metrics.exploreMetrics) {
      console.log(`  step ${em.step.padEnd(3)} net=${em.netDisplacement.toFixed(0)}m traveled=${em.distanceTraveled.toFixed(0)}m eff=${(em.efficiency * 100).toFixed(0)}%`);
    }
  }

  console.log('\nEfficiency & anomaly findings:');
  if (!report.findings.length) console.log('  (none)');
  else for (const f of report.findings) console.log(`  - ${f}`);

  console.log(`\nEfficiency gate: ${report.efficiencyPassed ? 'PASS' : 'FAIL'}`);
  if (!report.efficiencyPassed) {
    for (const g of report.gateFailures) {
      console.log(`  - [${g.rule}] ${g.message} (limit ${g.threshold})`);
    }
  }
  console.log('');

  if (gate && !report.efficiencyPassed) process.exit(1);
}

main();
