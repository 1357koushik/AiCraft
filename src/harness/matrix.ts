import fs from 'fs';
import path from 'path';
import type { Verdict, VerdictStatus } from '../oracle/session.js';

export type FailureLabel = 'Body' | 'Brief' | 'Brain' | 'Harness';

export type MatrixSpecKind = 'plan' | 'brain';

export type MatrixSuiteName = 'quick' | 'phase6-8' | 'full' | 'plans' | 'brain' | 'fight' | 'endgame';

export const MATRIX_SUITES: readonly MatrixSuiteName[] = ['quick', 'phase6-8', 'full', 'plans', 'brain', 'fight', 'endgame'];

export const DEFAULT_MATRIX_SEEDS = ['20261109', '7', '42'];

export interface BrainFailureContext {
  calls?: number;
  validReplies?: number;
  falseSuccess?: boolean;
  stepFailures?: string[];
  decisionNotes?: string[];
}

export interface MatrixBrainSummary extends BrainFailureContext {
  outcome?: string;
  inputTokens?: number;
  outputTokens?: number;
}

export interface MatrixEntry {
  specId: string;
  kind: MatrixSpecKind;
  family: string;
  specPath?: string;
  seed?: string;
  repeatIndex?: number;
  runId: string;
  runDir?: string;
  verdict: Verdict;
  brain?: MatrixBrainSummary;
  failureLabel?: FailureLabel | null;
  falseSuccess?: boolean;
  /** Wall-clock seconds from starting the run to its verdict, server start included. */
  wallSec?: number;
  /** Cost of the run's LLM tokens in US dollars; null when the model's price is unknown. */
  costUsd?: number | null;
}

export interface FailureBreakdown {
  Body: number;
  Brief: number;
  Brain: number;
  Harness: number;
}

export interface MatrixGroupSummary {
  group: string;
  runs: number;
  PASS: number;
  FAIL: number;
  ASSISTED: number;
  ERROR: number;
  UNVERIFIED: number;
  /** PASS / runs. ASSISTED does not count as a pass. 0 when runs === 0. */
  passRate: number;
  /** Median durationSec over all runs in the group; null when runs === 0. */
  medianDurationSec: number | null;
  /** Median durationSec over PASS runs only; null when there are no PASS runs. */
  medianPassDurationSec: number | null;
  totalDeaths: number;
  /** Median LLM calls over runs where brain.calls is defined; null when none. */
  medianLlmCalls: number | null;
  totalInputTokens: number;
  totalOutputTokens: number;
  totalTokens: number;
  falseSuccessCount: number;
  failures: FailureBreakdown;
  /** Wall-clock seconds summed over the runs. */
  totalWallSec: number;
  /** Test-server minutes used: one server per run, so wall time in minutes. */
  serverMinutes: number;
  /** Summed token cost; null when no run had a known price. */
  costUsd: number | null;
}

export interface MatrixEntrySummary {
  specId: string;
  kind: MatrixSpecKind;
  family: string;
  seed: string;
  runId: string;
  status: VerdictStatus;
  durationSec: number;
  deaths: number;
  calls: number | null;
  tokens: number;
  inputTokens: number;
  outputTokens: number;
  wallSec: number | null;
  costUsd: number | null;
  falseSuccess: boolean;
  failureLabel: FailureLabel | null;
}

export interface MatrixSummary {
  perFamily: MatrixGroupSummary[];
  perSpec: MatrixGroupSummary[];
  overall: MatrixGroupSummary;
  entries: MatrixEntrySummary[];
}

export interface MatrixSpecRef {
  kind: MatrixSpecKind;
  id: string;
  family: string;
  path: string;
  relPath: string;
  timeoutSec: number;
  /** The checkpoint the scenario starts from, if any ("end_arrival/{seed}"). */
  checkpoint?: string;
}

export interface ResolvedMatrixSuite {
  suite: MatrixSuiteName;
  specs: MatrixSpecRef[];
  skippedMissing: string[];
  skippedLong: string[];
}

const RANDOM_SEED = 'random';

const HARNESS_ERROR_RE =
  /\b(harness|lock|rcon|datapack|bot_oracle|econnrefused|econnreset|etimedout|timed out waiting|did not spawn|kicked|server (?:crashed|failed|timeout|stopped)|final rcon read failed|could not be reached|high demand|overloaded)\b/i;

const BRIEF_HINT_RE =
  /\b(brief|misleading|ambiguous|unclear (?:brief|prompt|task)|missing (?:entity|place|coord|coordinates|location|target|hint|info|information|context|expectation)|no (?:entity|place|location|server-checkable) (?:hint|expectations))\b/i;

const BRAIN_MISTAKE_RE =
  /\b(invalid json|unterminated json|no json|wrong done_when|bad done_when|invalid plan|plan mistake|decision check failed|schema|parsedecision|repair rejected)\b/i;

const BRAIN_STOP_RE = /\b(llm_error|budget_exhausted|stalled|gave_up|asked_owner|no valid decision)\b/i;

const BODY_CAUSE_RE =
  /\b(missing_item|missing_tool|missing_station|not_found_nearby|unreachable|blocked|too_dangerous|interrupted|no_progress|inventory_full|server_rejected|step failure|plan failed|lost item|died|death)\b/i;

/**
 * True when the brain loop claimed `'done'` while the server oracle did not confirm `'PASS'`.
 */
export function detectFalseSuccess(verdict: Verdict, brainOutcome?: string): boolean {
  if (!brainOutcome) return false;
  return brainOutcome.trim().toLowerCase() === 'done' && verdict.status !== 'PASS';
}

/**
 * Classifies a non-passing run into Body, Brief, Brain, or Harness; returns null for PASS.
 */
export function classifyRunFailure(verdict: Verdict, brainSummary?: BrainFailureContext): FailureLabel | null {
  if (verdict.status === 'PASS') return null;
  // The judge itself said the harness failed (a check it could not make), whatever else went wrong.
  if ((verdict as any).harnessFault) return 'Harness';

  const notesText = (brainSummary?.decisionNotes ?? []).join('\n');
  const stepFailures = brainSummary?.stepFailures ?? [];
  const combinedText = [verdict.reason, ...verdict.discrepancies, notesText].filter(Boolean).join('\n');

  if (verdict.status === 'ERROR' || verdict.status === 'ASSISTED' || HARNESS_ERROR_RE.test(combinedText)) {
    return 'Harness';
  }

  if (brainSummary?.falseSuccess) {
    return 'Brain';
  }

  if (
    brainSummary &&
    brainSummary.calls !== undefined &&
    brainSummary.calls > 0 &&
    brainSummary.validReplies !== undefined &&
    brainSummary.validReplies === 0
  ) {
    return 'Brain';
  }

  if (BRIEF_HINT_RE.test(combinedText)) {
    return 'Brief';
  }

  if (BRAIN_MISTAKE_RE.test(combinedText)) {
    return 'Brain';
  }

  if (
    brainSummary &&
    brainSummary.calls !== undefined &&
    brainSummary.validReplies !== undefined &&
    brainSummary.validReplies < brainSummary.calls &&
    stepFailures.length === 0 &&
    verdict.deaths === 0
  ) {
    return 'Brain';
  }

  if (BRAIN_STOP_RE.test(combinedText) && stepFailures.length === 0 && verdict.deaths === 0 && !BODY_CAUSE_RE.test(combinedText)) {
    return 'Brain';
  }

  if (verdict.deaths > 0 || stepFailures.length > 0 || BODY_CAUSE_RE.test(combinedText) || verdict.discrepancies.length > 0) {
    return 'Body';
  }

  return 'Body';
}

function median(values: number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

function resolveFalseSuccess(entry: MatrixEntry): boolean {
  if (entry.falseSuccess !== undefined) return entry.falseSuccess;
  if (entry.brain?.falseSuccess !== undefined) return entry.brain.falseSuccess;
  return detectFalseSuccess(entry.verdict, entry.brain?.outcome);
}

function resolveFailureLabel(entry: MatrixEntry): FailureLabel | null {
  if (entry.verdict.status === 'PASS') return null;
  if (entry.failureLabel !== undefined) return entry.failureLabel;
  return classifyRunFailure(entry.verdict, {
    ...entry.brain,
    falseSuccess: resolveFalseSuccess(entry),
  });
}

function summarizeGroup(group: string, entries: MatrixEntry[]): MatrixGroupSummary {
  const failures: FailureBreakdown = { Body: 0, Brief: 0, Brain: 0, Harness: 0 };
  const summary: MatrixGroupSummary = {
    group,
    runs: entries.length,
    PASS: 0,
    FAIL: 0,
    ASSISTED: 0,
    ERROR: 0,
    UNVERIFIED: 0,
    passRate: 0,
    medianDurationSec: null,
    medianPassDurationSec: null,
    totalDeaths: 0,
    medianLlmCalls: null,
    totalInputTokens: 0,
    totalOutputTokens: 0,
    totalTokens: 0,
    falseSuccessCount: 0,
    failures,
    totalWallSec: 0,
    serverMinutes: 0,
    costUsd: null,
  };

  const durations: number[] = [];
  const passDurations: number[] = [];
  const llmCalls: number[] = [];

  for (const entry of entries) {
    const { verdict, brain } = entry;
    summary[verdict.status] += 1;
    summary.totalDeaths += verdict.deaths;
    durations.push(verdict.durationSec);
    if (verdict.status === 'PASS') passDurations.push(verdict.durationSec);

    if (brain) {
      if (brain.calls !== undefined) llmCalls.push(brain.calls);
      summary.totalInputTokens += brain.inputTokens ?? 0;
      summary.totalOutputTokens += brain.outputTokens ?? 0;
    }

    if (resolveFalseSuccess(entry)) {
      summary.falseSuccessCount += 1;
    }
    summary.totalWallSec += entry.wallSec ?? 0;
    if (typeof entry.costUsd === 'number') summary.costUsd = (summary.costUsd ?? 0) + entry.costUsd;

    const label = resolveFailureLabel(entry);
    if (label) {
      failures[label] += 1;
    }
  }

  summary.passRate = summary.runs > 0 ? summary.PASS / summary.runs : 0;
  summary.medianDurationSec = median(durations);
  summary.medianPassDurationSec = median(passDurations);
  summary.medianLlmCalls = median(llmCalls);
  summary.totalTokens = summary.totalInputTokens + summary.totalOutputTokens;
  summary.serverMinutes = Number((summary.totalWallSec / 60).toFixed(1));
  return summary;
}

/**
 * Aggregates matrix entries per family, per spec, and overall.
 */
export function summarizeMatrix(entries: MatrixEntry[]): MatrixSummary {
  const byFamily = new Map<string, MatrixEntry[]>();
  const bySpec = new Map<string, MatrixEntry[]>();

  for (const entry of entries) {
    const famGroup = byFamily.get(entry.family);
    if (famGroup) famGroup.push(entry);
    else byFamily.set(entry.family, [entry]);

    const specKey = `${entry.kind}:${entry.specId}`;
    const specGroup = bySpec.get(specKey);
    if (specGroup) specGroup.push(entry);
    else bySpec.set(specKey, [entry]);
  }

  return {
    perFamily: [...byFamily.entries()].map(([family, group]) => summarizeGroup(family, group)),
    perSpec: [...bySpec.entries()].map(([spec, group]) => summarizeGroup(spec, group)),
    overall: summarizeGroup('Total', entries),
    entries: entries.map((entry) => {
      const input = entry.brain?.inputTokens ?? 0;
      const output = entry.brain?.outputTokens ?? 0;
      return {
        specId: entry.specId,
        kind: entry.kind,
        family: entry.family,
        seed: entry.seed ?? RANDOM_SEED,
        runId: entry.runId,
        status: entry.verdict.status,
        durationSec: entry.verdict.durationSec,
        deaths: entry.verdict.deaths,
        calls: entry.brain?.calls ?? null,
        tokens: input + output,
        inputTokens: input,
        outputTokens: output,
        wallSec: entry.wallSec ?? null,
        costUsd: entry.costUsd ?? null,
        falseSuccess: resolveFalseSuccess(entry),
        failureLabel: resolveFailureLabel(entry),
      };
    }),
  };
}

function formatPercent(rate: number): string {
  return `${(rate * 100).toFixed(0)}%`;
}

function formatDuration(sec: number | null): string {
  return sec === null ? '-' : `${Math.round(sec)}s`;
}

function formatCalls(calls: number | null): string {
  if (calls === null) return '-';
  return Number.isInteger(calls) ? String(calls) : calls.toFixed(1);
}

function formatCost(usd: number | null): string {
  return usd === null ? 'unknown' : `$${usd.toFixed(usd < 1 ? 4 : 2)}`;
}

/** "x/n" per seed for one spec's runs: how many of the runs on that seed passed. */
export function perSeedCells(entries: MatrixEntry[], seeds: string[]): string[] {
  return seeds.map((seed) => {
    const mine = entries.filter((e) => (e.seed ?? RANDOM_SEED) === seed);
    return mine.length ? `${mine.filter((e) => e.verdict.status === 'PASS').length}/${mine.length}` : '-';
  });
}

function formatRow(label: string, s: MatrixGroupSummary): string {
  return `| ${label} | ${s.runs} | ${s.PASS} | ${s.FAIL} | ${s.ASSISTED} | ${s.ERROR} | ${s.UNVERIFIED} | ${formatPercent(s.passRate)} | ${formatDuration(s.medianDurationSec)} | ${s.totalDeaths} | ${formatCalls(s.medianLlmCalls)} | ${s.totalTokens} | ${s.falseSuccessCount} | ${s.failures.Body} | ${s.failures.Brief} | ${s.failures.Brain} | ${s.failures.Harness} |`;
}

/**
 * Formats a markdown matrix report with per-family, per-spec, and per-run details.
 */
export function formatMatrixMarkdown(entries: MatrixEntry[], title = 'Regression Matrix'): string {
  const summary = summarizeMatrix(entries);
  const header = (firstCol: string) => [
    `| ${firstCol} | Runs | PASS | FAIL | ASSISTED | ERROR | UNVERIFIED | Pass rate | Median duration | Deaths | Median LLM calls | Tokens | False success | Body | Brief | Brain | Harness |`,
    '| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |',
  ];

  const lines: string[] = [
    `# ${title}`,
    '',
    '## By Family',
    '',
    ...header('Family'),
    ...summary.perFamily.map((g) => formatRow(g.group, g)),
    formatRow('**Total**', summary.overall),
    '',
  ];

  if (summary.perSpec.length > 0) {
    lines.push(
      '## By Spec',
      '',
      ...header('Spec'),
      ...summary.perSpec.map((g) => formatRow(g.group, g)),
      formatRow('**Total**', summary.overall),
      '',
    );
    const seeds = [...new Set(entries.map((e) => e.seed ?? RANDOM_SEED))];
    const bySpec = new Map<string, MatrixEntry[]>();
    for (const e of entries) {
      const k = `${e.kind}:${e.specId}`;
      bySpec.set(k, [...(bySpec.get(k) ?? []), e]);
    }
    lines.push(
      '## By Seed',
      '',
      `| Spec | ${seeds.map((s) => `seed ${s}`).join(' | ')} |`,
      `| --- | ${seeds.map(() => '---').join(' | ')} |`,
      ...[...bySpec.entries()].map(([k, es]) => `| ${k} | ${perSeedCells(es, seeds).join(' | ')} |`),
      '',
    );
  }
  const o = summary.overall;
  lines.push(
    '## Cost',
    '',
    '| Wall time | Server minutes | Input tokens | Output tokens | Cost (USD) |',
    '| --- | --- | --- | --- | --- |',
    `| ${formatDuration(o.totalWallSec)} | ${o.serverMinutes} | ${o.totalInputTokens} | ${o.totalOutputTokens} | ${formatCost(o.costUsd)} |`,
    '',
  );

  lines.push('## Runs', '');
  if (summary.entries.length === 0) {
    lines.push('_No runs recorded._', '');
  } else {
    for (const r of summary.entries) {
      const extras = [
        `${r.durationSec}s`,
        r.wallSec !== null ? `wall ${Math.round(r.wallSec)}s` : null,
        r.costUsd !== null ? formatCost(r.costUsd) : null,
        `deaths=${r.deaths}`,
        r.calls !== null ? `calls=${r.calls}` : null,
        r.tokens > 0 ? `tokens=${r.tokens}` : null,
        r.failureLabel ? `failure=${r.failureLabel}` : null,
        r.falseSuccess ? 'FALSE_SUCCESS' : null,
      ]
        .filter(Boolean)
        .join(' · ');
      lines.push(`- ${r.specId} (${r.kind}, ${r.family}, seed ${r.seed}): ${r.status} · ${extras} (${r.runId})`);
    }
    lines.push('');
  }

  return lines.join('\n');
}

/**
 * Maps a spec id and optional path into a functional capability family.
 */
export function inferSpecFamily(specId: string, relPath = ''): string {
  const id = specId.toLowerCase();
  const rel = relPath.toLowerCase();
  if (id.startsWith('question_')) return 'question';
  if (id.startsWith('cannot_')) return 'cannot_do';
  if (id.startsWith('phase8_') || id.includes('portal') || id.includes('barter') || id.includes('dragon')) return 'dimensions';
  if (id.startsWith('phase7_') || id === 'flip_lever') return 'interact';
  if (id === 'phase6_farm_sort' || id.startsWith('hunt_')) return 'farm';
  if (id === 'phase6_clear_build' || id.startsWith('build_') || id.startsWith('shelter_')) return 'build';
  if (id === 'phase6_golems') return 'build';
  if (id.startsWith('clear_')) return 'dig';
  if (id.startsWith('store_') || id === 'storage' || id.startsWith('bring_')) return 'storage';
  if (
    id === 'fuel_furnace' ||
    id === 'stations' ||
    id.startsWith('smelt_') ||
    id.startsWith('cook_') ||
    id === 'obtain_cooked_beef' ||
    id === 'phase6_library_smelter'
  ) {
    return 'process';
  }
  if (
    id.startsWith('go_to') ||
    id === 'come_here' ||
    id === 'follow_me' ||
    id.startsWith('explore_') ||
    id.startsWith('find_') ||
    id.startsWith('remember_') ||
    id === 'move_place'
  ) {
    return 'go';
  }
  if (id.startsWith('guard_') || id.startsWith('kill_') || id === 'reflex_fight') return 'fight';
  if (id === 'sleep_bed' || id === 'survive_night' || id === 'death_recovery' || id === 'armor_upkeep') return 'survival';
  if (id === 'stone_pickaxe' || id === 'obtain_stone_pickaxe') return 'progression';
  if (id.startsWith('obtain_') || id.startsWith('chop_') || id.startsWith('mine_') || id.startsWith('craft_') || id.startsWith('collect_') || id === 'enchanted_dig' || id === 'world_checks') {
    return 'obtain';
  }
  if (rel.startsWith('scenarios/brain/') || rel.startsWith('brain_tasks/')) return 'brain';
  if (rel.startsWith('scenarios/plans/') || rel.startsWith('plans/')) return 'plans';
  return 'other';
}

const QUICK_REL_PATHS = [
  'scenarios/plans/stone_pickaxe.json',
  'scenarios/plans/fuel_furnace.json',
  'scenarios/plans/phase6_golems.json',
  'scenarios/plans/phase7_interactions.json',
  'scenarios/plans/phase8_nether_portal.json',
  'scenarios/brain/obtain_logs.json',
  'scenarios/brain/store_cobblestone.json',
  'scenarios/brain/build_pillar.json',
  'scenarios/brain/clear_row.json',
  'scenarios/brain/flip_lever.json',
  'scenarios/brain/go_to_point.json',
  'scenarios/brain/kill_zombie.json',
  'scenarios/brain/question_inventory.json',
  'scenarios/brain/cannot_command_block.json',
];

/** The fight family: one command proves the guard and kill scenarios together (step fight-6). */
const FIGHT_REL_PATHS = [
  'scenarios/brain/guard_night.json',
  'scenarios/brain/guard_me.json',
  'scenarios/brain/guard_creeper.json',
  'scenarios/brain/kill_zombie.json',
  'scenarios/brain/kill_zombie_far.json',
  'scenarios/plans/reflex_fight.json',
];

/**
 * The endgame chain (stronghold, End, dragon). Every entry is long, so the suite runs only with --include-long: the
 * nightly lane. Endgame steps append their scenarios here.
 */
export const ENDGAME_REL_PATHS: string[] = ['scenarios/plans/checkpoint_smoke.json', 'scenarios/plans/phase8_end_walk.json'];

const PHASE6_8_CORE_REL_PATHS = [
  'scenarios/plans/fuel_furnace.json',
  'scenarios/plans/phase6_golems.json',
  'scenarios/plans/phase6_clear_build.json',
  'scenarios/plans/phase6_farm_sort.json',
  'scenarios/brain/build_golems.json',
  'scenarios/plans/phase7_interactions.json',
  'scenarios/plans/phase8_nether_portal.json',
  'scenarios/plans/phase8_barter.json',
  'scenarios/plans/phase8_end_portal.json',
];

const PHASE6_8_OPTIONAL_NAMES = [
  'phase7_stations_full',
  'phase7_animals_trade',
  'phase6_library_smelter',
  'phase8_dragon_crystals',
];

function readSpecRef(rootDir: string, relPath: string, kind: MatrixSpecKind): MatrixSpecRef | null {
  const normalizedRel = relPath.replace(/\\/g, '/');
  const fullPath = path.join(rootDir, normalizedRel);
  if (!fs.existsSync(fullPath)) return null;
  const raw = JSON.parse(fs.readFileSync(fullPath, 'utf8')) as { id?: string; timeoutSec?: number; checkpoint?: string };
  const id = raw.id ?? path.basename(normalizedRel, '.json');
  const timeoutSec = typeof raw.timeoutSec === 'number' ? raw.timeoutSec : 600;
  return {
    kind,
    id,
    family: inferSpecFamily(id, normalizedRel),
    path: fullPath,
    relPath: normalizedRel,
    timeoutSec,
    ...(raw.checkpoint ? { checkpoint: raw.checkpoint } : {}),
  };
}

function resolveKindDir(rootDir: string, kind: MatrixSpecKind): string {
  const preferred = kind === 'plan' ? 'scenarios/plans' : 'scenarios/brain';
  if (fs.existsSync(path.join(rootDir, preferred))) return preferred;
  return kind === 'plan' ? 'plans' : 'brain_tasks';
}

function listJsonSpecs(rootDir: string, kind: MatrixSpecKind): MatrixSpecRef[] {
  const dirName = resolveKindDir(rootDir, kind);
  const dir = path.join(rootDir, dirName);
  if (!fs.existsSync(dir)) return [];
  const files = fs
    .readdirSync(dir)
    .filter((f) => f.endsWith('.json'))
    .sort();
  const out: MatrixSpecRef[] = [];
  for (const file of files) {
    const ref = readSpecRef(rootDir, `${dirName}/${file}`, kind);
    if (ref) out.push(ref);
  }
  return out;
}

/**
 * Resolves a named matrix suite into ordered plan/brain specs, skipping missing optional files cleanly.
 */
export function resolveMatrixSuite(
  suite: MatrixSuiteName,
  opts: { rootDir?: string; includeLong?: boolean; ultraLongThresholdSec?: number } = {},
): ResolvedMatrixSuite {
  const rootDir = path.resolve(opts.rootDir ?? process.cwd());
  const includeLong = opts.includeLong ?? false;
  const ultraLongThresholdSec = opts.ultraLongThresholdSec ?? 1200;
  const specs: MatrixSpecRef[] = [];
  const skippedMissing: string[] = [];
  const skippedLong: string[] = [];
  const seen = new Set<string>();
  const plansDir = resolveKindDir(rootDir, 'plan');
  const brainDir = resolveKindDir(rootDir, 'brain');

  const pushRel = (relPath: string, required: boolean) => {
    const norm = relPath.replace(/\\/g, '/');
    if (seen.has(norm)) return;
    const kind: MatrixSpecKind = norm.startsWith('scenarios/brain/') || norm.startsWith('brain_tasks/') ? 'brain' : 'plan';
    const ref = readSpecRef(rootDir, norm, kind);
    if (!ref) {
      if (required) skippedMissing.push(norm);
      return;
    }
    seen.add(norm);
    specs.push(ref);
  };

  if (suite === 'quick') {
    for (const rel of QUICK_REL_PATHS) {
      const remapped = rel.startsWith('scenarios/plans/')
        ? `${plansDir}/${rel.slice('scenarios/plans/'.length)}`
        : `${brainDir}/${rel.slice('scenarios/brain/'.length)}`;
      pushRel(remapped, true);
    }
  } else if (suite === 'phase6-8') {
    for (const rel of PHASE6_8_CORE_REL_PATHS) {
      const remapped = rel.startsWith('scenarios/plans/')
        ? `${plansDir}/${rel.slice('scenarios/plans/'.length)}`
        : `${brainDir}/${rel.slice('scenarios/brain/'.length)}`;
      pushRel(remapped, true);
    }
    for (const name of PHASE6_8_OPTIONAL_NAMES) {
      pushRel(`${plansDir}/${name}.json`, false);
      pushRel(`${brainDir}/${name}.json`, false);
    }
    for (const ref of [...listJsonSpecs(rootDir, 'plan'), ...listJsonSpecs(rootDir, 'brain')]) {
      if (/^phase[678]_/i.test(path.basename(ref.relPath, '.json')) && !seen.has(ref.relPath)) {
        seen.add(ref.relPath);
        specs.push(ref);
      }
    }
  } else if (suite === 'plans') {
    specs.push(...listJsonSpecs(rootDir, 'plan'));
  } else if (suite === 'brain') {
    specs.push(...listJsonSpecs(rootDir, 'brain'));
  } else if (suite === 'fight') {
    for (const rel of FIGHT_REL_PATHS) {
      const remapped = rel.startsWith('scenarios/plans/')
        ? `${plansDir}/${rel.slice('scenarios/plans/'.length)}`
        : `${brainDir}/${rel.slice('scenarios/brain/'.length)}`;
      pushRel(remapped, true);
    }
  } else if (suite === 'endgame') {
    for (const rel of ENDGAME_REL_PATHS) {
      if (includeLong) pushRel(rel, true);
      else skippedLong.push(rel);
    }
  } else if (suite === 'full') {
    for (const ref of [...listJsonSpecs(rootDir, 'plan'), ...listJsonSpecs(rootDir, 'brain')]) {
      // Long specs, and those that start from a checkpoint (made by an earlier stage), run in the nightly lane only.
      if (!includeLong && (ref.timeoutSec > ultraLongThresholdSec || ref.checkpoint)) {
        skippedLong.push(ref.relPath);
        continue;
      }
      specs.push(ref);
    }
  }

  return { suite, specs, skippedMissing, skippedLong };
}

// ---------------------------------------------------------------------------------------------
// Filters and resume
// ---------------------------------------------------------------------------------------------

/** A shell-style glob (* and ?) as a whole-string, case-insensitive match. */
export function globMatch(glob: string, text: string): boolean {
  const re = new RegExp(`^${glob.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.')}$`, 'i');
  return re.test(text);
}

/** Keeps the specs whose id or path matches one of `only` (all when empty) and none of `skip`. */
export function filterSpecs(specs: MatrixSpecRef[], only: string[], skip: string[]): MatrixSpecRef[] {
  const hit = (s: MatrixSpecRef, globs: string[]) => globs.some((g) => globMatch(g, s.id) || globMatch(g, s.relPath));
  return specs.filter((s) => (only.length === 0 || hit(s, only)) && !hit(s, skip));
}

/** The key of one matrix cell: spec, seed and repeat. */
export function cellKey(e: { kind: MatrixSpecKind; specId: string; seed?: string; repeatIndex?: number }): string {
  return `${e.kind}:${e.specId}|${e.seed ?? RANDOM_SEED}|${e.repeatIndex ?? 1}`;
}

/**
 * The cells of an earlier matrix run that finished (any verdict but a harness ERROR, which is worth running again),
 * read from its entries.json. Missing or unreadable file: none.
 */
export function loadCompletedEntries(dir: string): MatrixEntry[] {
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(dir, 'entries.json'), 'utf8'));
    return Array.isArray(raw) ? (raw as MatrixEntry[]).filter((e) => e?.verdict && e.verdict.status !== 'ERROR') : [];
  } catch {
    return [];
  }
}
