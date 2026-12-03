import fs from 'fs';
import path from 'path';

/**
 * Lifetime records from the run folders: every judged run of a scenario, per seed, not only the last batch. The first
 * independent audit found STATUS quoting "3 of 3" for scenarios whose record was 5 of 24; this is what the docs quote now.
 */

export interface RunRecord {
  scenario: string;
  kind: string;
  seed: string;
  status: string;
  /** Run folder name, which starts with the timestamp. */
  runId: string;
  commit?: string;
}

/** "plan_20261202_204828_phase8_end_walk-2" -> { kind: "plan", scenario: "phase8_end_walk" }; null for other folders. */
export function parseRunId(runId: string): { kind: string; scenario: string } | null {
  const m = runId.match(/^(plan|brain|task)_\d{8}_\d{6}_(.+?)(-\d+)?$/);
  return m ? { kind: m[1], scenario: m[2].replace(/^companion_/, '') } : null;
}

function readJson(file: string): any {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

/**
 * The status a run counts as. A plan PASS whose plan stopped at a failed step counts as FAIL: before verdicts
 * refused it (2026-12-03), 39 such runs were judged PASS because their end checks happened to hold.
 */
export function recordedStatus(status: string, steps: { outcome?: string } | null): string {
  return status === 'PASS' && steps?.outcome && steps.outcome !== 'completed' ? 'FAIL' : status;
}

/** Reads every run folder under `runsDir` that has a verdict. */
export function readRunRecords(runsDir: string): RunRecord[] {
  const out: RunRecord[] = [];
  for (const runId of fs.readdirSync(runsDir)) {
    const id = parseRunId(runId);
    if (!id) continue;
    const dir = path.join(runsDir, runId);
    let verdict: any;
    try {
      verdict = JSON.parse(fs.readFileSync(path.join(dir, 'verdict.json'), 'utf8'));
    } catch {
      continue;
    }
    let seed: string | undefined = verdict.seed;
    if (!seed) {
      for (const f of ['task.json', 'plan.json', 'companion.json']) {
        try {
          const spec = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'));
          if (spec.seed !== undefined) {
            seed = String(spec.seed);
            break;
          }
        } catch {
          // not this file
        }
      }
    }
    out.push({ scenario: id.scenario, kind: id.kind, seed: seed ?? 'random', status: recordedStatus(verdict.status, readJson(path.join(dir, 'steps.json'))), runId, commit: verdict.commit });
  }
  return out.sort((a, b) => a.runId.slice(a.kind.length + 1).localeCompare(b.runId.slice(b.kind.length + 1)));
}

export interface ScenarioRecord {
  scenario: string;
  runs: number;
  pass: number;
  /** seed -> "pass/runs" */
  bySeed: Record<string, string>;
  /** The last few results, oldest first: P, F, E, A, U. */
  recent: string;
}

const letter = (s: string) => ({ PASS: 'P', FAIL: 'F', ERROR: 'E', ASSISTED: 'A', UNVERIFIED: 'U' }[s] ?? '?');

/** Per-scenario lifetime totals (PASS counts only PASS), with a per-seed split and the last `recentN` results. */
export function summarizeRecords(records: RunRecord[], recentN = 6): ScenarioRecord[] {
  const by = new Map<string, RunRecord[]>();
  for (const r of records) by.set(r.scenario, [...(by.get(r.scenario) ?? []), r]);
  return [...by.entries()]
    .map(([scenario, rs]) => {
      const bySeed: Record<string, string> = {};
      for (const seed of [...new Set(rs.map((r) => r.seed))].sort()) {
        const s = rs.filter((r) => r.seed === seed);
        bySeed[seed] = `${s.filter((r) => r.status === 'PASS').length}/${s.length}`;
      }
      return { scenario, runs: rs.length, pass: rs.filter((r) => r.status === 'PASS').length, bySeed, recent: rs.slice(-recentN).map((r) => letter(r.status)).join('') };
    })
    .sort((a, b) => a.scenario.localeCompare(b.scenario));
}

/** A markdown table of the records. */
export function formatRecords(rows: ScenarioRecord[], seeds = ['20261109', '7', '42']): string {
  const lines = [`| Scenario | Lifetime | ${seeds.map((s) => `seed ${s}`).join(' | ')} | Last runs |`, `| --- | --- | ${seeds.map(() => '---').join(' | ')} | --- |`];
  for (const r of rows) lines.push(`| ${r.scenario} | ${r.pass}/${r.runs} | ${seeds.map((s) => r.bySeed[s] ?? '-').join(' | ')} | ${r.recent} |`);
  return lines.join('\n');
}
