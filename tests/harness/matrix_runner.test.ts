import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  classifyRunFailure,
  detectFalseSuccess,
  formatMatrixMarkdown,
  MatrixEntry,
  resolveMatrixSuite,
  summarizeMatrix,
} from '../../src/harness/matrix.js';
import type { Verdict, VerdictStatus } from '../../src/oracle/session.js';

function makeVerdict(
  status: VerdictStatus,
  opts: Partial<Omit<Verdict, 'status'>> = {},
): Verdict {
  return {
    status,
    reason: opts.reason ?? '',
    checks: opts.checks ?? [],
    assists: opts.assists ?? [],
    deaths: opts.deaths ?? 0,
    deathMessages: opts.deathMessages ?? [],
    discrepancies: opts.discrepancies ?? [],
    startedAt: opts.startedAt ?? '2026-11-29T00:00:00.000Z',
    endedAt: opts.endedAt ?? '2026-11-29T00:01:00.000Z',
    durationSec: opts.durationSec ?? 60,
    finalSnapshot: opts.finalSnapshot ?? null,
  };
}

const tempDirs: string[] = [];
afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('detectFalseSuccess', () => {
  it('returns true only when brain outcome is done and oracle verdict is not PASS', () => {
    expect(detectFalseSuccess(makeVerdict('FAIL'), 'done')).toBe(true);
    expect(detectFalseSuccess(makeVerdict('ERROR'), 'done')).toBe(true);
    expect(detectFalseSuccess(makeVerdict('UNVERIFIED'), 'done')).toBe(true);
    expect(detectFalseSuccess(makeVerdict('ASSISTED'), 'done')).toBe(true);
    expect(detectFalseSuccess(makeVerdict('PASS'), 'done')).toBe(false);
    expect(detectFalseSuccess(makeVerdict('FAIL'), 'gave_up')).toBe(false);
    expect(detectFalseSuccess(makeVerdict('FAIL'), 'answered')).toBe(false);
    expect(detectFalseSuccess(makeVerdict('FAIL'), undefined)).toBe(false);
  });
});

describe('classifyRunFailure', () => {
  it('returns null when verdict is PASS', () => {
    expect(classifyRunFailure(makeVerdict('PASS'))).toBeNull();
  });

  it('classifies ERROR, ASSISTED, and harness timeout/lock errors as Harness', () => {
    expect(classifyRunFailure(makeVerdict('ERROR', { reason: 'Server failed to start' }))).toBe('Harness');
    expect(classifyRunFailure(makeVerdict('ASSISTED', { assists: ['give dragonai diamond 1'] }))).toBe('Harness');
    expect(classifyRunFailure(makeVerdict('FAIL', { reason: 'Timed out waiting for harness lock' }))).toBe('Harness');
    expect(classifyRunFailure(makeVerdict('FAIL', { reason: 'The bot_oracle t0 mark never appeared' }))).toBe('Harness');
  });

  it('classifies false success, invalid JSON/plan replies, and wrong done_when as Brain', () => {
    expect(
      classifyRunFailure(makeVerdict('FAIL', { reason: 'missing oak_planks' }), {
        calls: 1,
        validReplies: 1,
        falseSuccess: true,
      }),
    ).toBe('Brain');

    expect(
      classifyRunFailure(makeVerdict('FAIL', { reason: 'No valid decision' }), {
        calls: 2,
        validReplies: 0,
        decisionNotes: ['repair rejected: invalid JSON'],
      }),
    ).toBe('Brain');

    expect(
      classifyRunFailure(makeVerdict('FAIL', { reason: 'Decision check failed: answer mentions "10"' }), {
        calls: 1,
        validReplies: 1,
      }),
    ).toBe('Brain');

    expect(
      classifyRunFailure(makeVerdict('FAIL', { reason: 'brain stalled' }), {
        calls: 3,
        validReplies: 3,
        decisionNotes: ['wrong done_when checked log instead of planks'],
      }),
    ).toBe('Brain');
  });

  it('classifies missing/misleading info or missing entity/place hints as Brief', () => {
    expect(
      classifyRunFailure(makeVerdict('FAIL', { reason: 'asked_owner for target' }), {
        calls: 1,
        validReplies: 1,
        decisionNotes: ['missing entity hint in brief for villager coordinates'],
      }),
    ).toBe('Brief');

    expect(
      classifyRunFailure(makeVerdict('FAIL', { reason: 'missing place hint' }), {
        calls: 2,
        validReplies: 2,
        decisionNotes: ['misleading brief coordinate for chest'],
      }),
    ).toBe('Brief');
  });

  it('classifies deaths, step failures, skill causes, and item losses as Body', () => {
    expect(classifyRunFailure(makeVerdict('FAIL', { deaths: 1, reason: 'bot died' }))).toBe('Body');
    expect(
      classifyRunFailure(makeVerdict('FAIL', { reason: 'brain stalled' }), {
        calls: 3,
        validReplies: 3,
        stepFailures: ['mine: unreachable (no path to stone)'],
      }),
    ).toBe('Body');
    expect(
      classifyRunFailure(makeVerdict('FAIL', { reason: 'plan failed: missing_tool', discrepancies: ['lost item count'] })),
    ).toBe('Body');
  });
});

describe('resolveMatrixSuite', () => {
  it('resolves phase6-8 core specs and skips missing optional files gracefully', () => {
    const resolved = resolveMatrixSuite('phase6-8');
    const ids = resolved.specs.map((s) => `${s.kind}:${s.id}`);
    expect(ids).toContain('plan:fuel_furnace');
    expect(ids).toContain('plan:phase6_golems');
    expect(ids).toContain('plan:phase6_clear_build');
    expect(ids).toContain('plan:phase6_farm_sort');
    expect(ids).toContain('brain:build_golems');
    expect(ids).toContain('plan:phase7_interactions');
    expect(ids).toContain('plan:phase8_nether_portal');
    expect(ids).toContain('plan:phase8_barter');
    expect(ids).toContain('plan:phase8_end_portal');
    expect(resolved.skippedMissing).toEqual([]);
  });

  it('includes optional phase6-8 specs when present on disk and skips missing ones without throwing', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'matrix-suite-'));
    tempDirs.push(tmp);
    fs.mkdirSync(path.join(tmp, 'scenarios', 'plans'), { recursive: true });
    fs.mkdirSync(path.join(tmp, 'scenarios', 'brain'), { recursive: true });
    fs.writeFileSync(path.join(tmp, 'scenarios', 'plans', 'fuel_furnace.json'), JSON.stringify({ id: 'fuel_furnace', timeoutSec: 120 }));
    fs.writeFileSync(path.join(tmp, 'scenarios', 'plans', 'phase7_stations_full.json'), JSON.stringify({ id: 'phase7_stations_full', timeoutSec: 300 }));
    fs.writeFileSync(path.join(tmp, 'scenarios', 'brain', 'build_golems.json'), JSON.stringify({ id: 'build_golems', timeoutSec: 120 }));

    const resolved = resolveMatrixSuite('phase6-8', { rootDir: tmp });
    expect(resolved.specs.map((s) => s.id)).toEqual(['fuel_furnace', 'build_golems', 'phase7_stations_full']);
    expect(resolved.skippedMissing).toContain('scenarios/plans/phase6_golems.json');
  });

  it('resolves quick, plans, brain, and full suites with ultra-long filtering', () => {
    const quick = resolveMatrixSuite('quick');
    expect(quick.specs.some((s) => s.kind === 'plan')).toBe(true);
    expect(quick.specs.some((s) => s.kind === 'brain')).toBe(true);
    expect(new Set(quick.specs.map((s) => s.family)).size).toBeGreaterThanOrEqual(5);

    const plansOnly = resolveMatrixSuite('plans');
    expect(plansOnly.specs.length).toBeGreaterThan(0);
    expect(plansOnly.specs.every((s) => s.kind === 'plan')).toBe(true);

    const brainOnly = resolveMatrixSuite('brain');
    expect(brainOnly.specs.length).toBeGreaterThan(0);
    expect(brainOnly.specs.every((s) => s.kind === 'brain')).toBe(true);

    const fullDefault = resolveMatrixSuite('full');
    expect(fullDefault.skippedLong).toContain('scenarios/plans/obtain_diamonds.json');
    expect(fullDefault.skippedLong).toContain('scenarios/plans/obtain_diamond_armor.json');

    const fullWithLong = resolveMatrixSuite('full', { includeLong: true });
    expect(fullWithLong.skippedLong).toEqual([]);
    expect(fullWithLong.specs.some((s) => s.id === 'obtain_diamonds')).toBe(true);
  });
});

describe('summarizeMatrix and formatMatrixMarkdown', () => {
  it('computes per-family metrics, failure breakdown, false successes, tokens, and markdown tables', () => {
    const entries: MatrixEntry[] = [
      {
        specId: 'phase6_golems',
        kind: 'plan',
        family: 'build',
        seed: '20261109',
        runId: 'plan_1',
        verdict: makeVerdict('PASS', { durationSec: 16, deaths: 0 }),
      },
      {
        specId: 'phase6_clear_build',
        kind: 'plan',
        family: 'build',
        seed: '7',
        runId: 'plan_2',
        verdict: makeVerdict('FAIL', { durationSec: 40, deaths: 1, reason: 'bot died during clear' }),
      },
      {
        specId: 'build_golems',
        kind: 'brain',
        family: 'build',
        seed: '42',
        runId: 'brain_1',
        verdict: makeVerdict('FAIL', { durationSec: 20, deaths: 0, reason: 'missing snow_golem' }),
        brain: { outcome: 'done', calls: 2, validReplies: 2, inputTokens: 1000, outputTokens: 250 },
      },
      {
        specId: 'phase8_barter',
        kind: 'plan',
        family: 'dimensions',
        seed: '20261109',
        runId: 'plan_3',
        verdict: makeVerdict('ERROR', { durationSec: 5, reason: 'RCON connection failed' }),
      },
      {
        specId: 'find_sand',
        kind: 'brain',
        family: 'go',
        seed: '7',
        runId: 'brain_2',
        verdict: makeVerdict('FAIL', { durationSec: 30, reason: 'missing place hint' }),
        brain: {
          outcome: 'gave_up',
          calls: 4,
          validReplies: 4,
          inputTokens: 2000,
          outputTokens: 500,
          decisionNotes: ['missing place hint in brief'],
        },
      },
    ];

    const summary = summarizeMatrix(entries);
    expect(summary.overall).toMatchObject({
      runs: 5,
      PASS: 1,
      FAIL: 3,
      ERROR: 1,
      passRate: 0.2,
      medianDurationSec: 20,
      medianPassDurationSec: 16,
      totalDeaths: 1,
      medianLlmCalls: 3,
      totalInputTokens: 3000,
      totalOutputTokens: 750,
      totalTokens: 3750,
      falseSuccessCount: 1,
      failures: { Body: 1, Brief: 1, Brain: 1, Harness: 1 },
    });

    const buildFam = summary.perFamily.find((f) => f.group === 'build')!;
    expect(buildFam).toMatchObject({
      runs: 3,
      PASS: 1,
      FAIL: 2,
      medianDurationSec: 20,
      totalDeaths: 1,
      medianLlmCalls: 2,
      totalTokens: 1250,
      falseSuccessCount: 1,
      failures: { Body: 1, Brief: 0, Brain: 1, Harness: 0 },
    });

    const md = formatMatrixMarkdown(entries, 'Phase 6-8 Matrix');
    expect(md).toContain('# Phase 6-8 Matrix');
    expect(md).toContain('## By Family');
    expect(md).toContain('## By Spec');
    expect(md).toContain('| build | 3 | 1 | 2 | 0 | 0 | 0 | 33% | 20s | 1 | 2 | 1250 | 1 | 1 | 0 | 1 | 0 |');
    expect(md).toContain('| **Total** | 5 | 1 | 3 | 0 | 1 | 0 | 20% | 20s | 1 | 3 | 3750 | 1 | 1 | 1 | 1 | 1 |');
    expect(md).toContain('FALSE_SUCCESS');
    expect(md).toContain('failure=Harness');
    expect(md).toContain('failure=Brief');
  });

  it('handles an empty entry list cleanly', () => {
    const md = formatMatrixMarkdown([], 'Empty Matrix');
    expect(md).toContain('# Empty Matrix');
    expect(md).toContain('| **Total** | 0 | 0 | 0 | 0 | 0 | 0 | 0% | - | 0 | - | 0 | 0 | 0 | 0 | 0 | 0 |');
    expect(md).toContain('_No runs recorded._');
  });
});

describe('matrix cost, filters, resume and per-seed columns (hard-2)', () => {
  const entry = (specId: string, seed: string, status: VerdictStatus, extra: Partial<MatrixEntry> = {}): MatrixEntry => ({
    specId,
    kind: 'brain',
    family: 'fight',
    seed,
    repeatIndex: 1,
    runId: `${specId}_${seed}`,
    verdict: makeVerdict(status),
    ...extra,
  });

  it('cost per cell from tokens and price table', async () => {
    const { costUsd, priceFor, MODEL_PRICES } = await import('../../src/config/index.js');
    expect(priceFor('some-model', null)).toBeNull();
    expect(costUsd(null, 1000, 1000)).toBeNull();
    const price = priceFor('some-model', { input: 0.5, output: 2 })!;
    expect(costUsd(price, 2_000_000, 500_000)).toBeCloseTo(2);
    MODEL_PRICES['table-model'] = { input: 1, output: 4 };
    expect(costUsd(priceFor('table-model'), 1_000_000, 1_000_000)).toBeCloseTo(5);
    delete MODEL_PRICES['table-model'];
    const s = summarizeMatrix([
      entry('a', '7', 'PASS', { wallSec: 120, costUsd: 0.25 }),
      entry('b', '7', 'PASS', { wallSec: 60, costUsd: null }),
    ]);
    expect(s.overall).toMatchObject({ totalWallSec: 180, serverMinutes: 3, costUsd: 0.25 });
    expect(summarizeMatrix([entry('b', '7', 'PASS', { wallSec: 60 })]).overall.costUsd).toBeNull();
    const md = formatMatrixMarkdown([entry('a', '7', 'PASS', { wallSec: 120, costUsd: 0.25 })]);
    expect(md).toMatch(/## Cost/);
    expect(md).toMatch(/\| 120s \| 2 \| 0 \| 0 \| \$0\.2500 \|/);
  });

  it('only/skip filter', async () => {
    const { filterSpecs, globMatch } = await import('../../src/harness/matrix.js');
    const ref = (id: string) => ({ kind: 'brain' as const, id, family: 'fight', path: id, relPath: `scenarios/brain/${id}.json`, timeoutSec: 60 });
    const specs = ['guard_night', 'guard_me', 'kill_zombie'].map(ref);
    expect(filterSpecs(specs, ['guard_*'], ['guard_me']).map((s) => s.id)).toEqual(['guard_night']);
    expect(filterSpecs(specs, [], ['kill_*']).map((s) => s.id)).toEqual(['guard_night', 'guard_me']);
    expect(filterSpecs(specs, ['scenarios/brain/kill_*'], []).map((s) => s.id)).toEqual(['kill_zombie']);
    expect(globMatch('guard_?e', 'guard_me')).toBe(true);
    expect(globMatch('guard', 'guard_me')).toBe(false);
  });

  it('resume skips completed cells', async () => {
    const { cellKey, loadCompletedEntries } = await import('../../src/harness/matrix.js');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'matrix-resume-'));
    tempDirs.push(dir);
    const finished = [entry('guard_night', '7', 'PASS'), entry('guard_night', '42', 'FAIL'), entry('guard_me', '7', 'ERROR')];
    fs.writeFileSync(path.join(dir, 'entries.json'), JSON.stringify(finished));
    const kept = loadCompletedEntries(dir);
    // A harness ERROR is run again; PASS and FAIL are kept.
    expect(kept.map(cellKey)).toEqual(['brain:guard_night|7|1', 'brain:guard_night|42|1']);
    const done = new Set(kept.map(cellKey));
    const todo = ['7', '42', '20261109'].filter((seed) => !done.has(cellKey({ kind: 'brain', specId: 'guard_night', seed, repeatIndex: 1 })));
    expect(todo).toEqual(['20261109']);
    expect(loadCompletedEntries(path.join(dir, 'nope'))).toEqual([]);
  });

  it('per-seed column renders x/3', async () => {
    const { perSeedCells } = await import('../../src/harness/matrix.js');
    const runs = [
      entry('guard_night', '7', 'PASS', { repeatIndex: 1 }),
      entry('guard_night', '7', 'FAIL', { repeatIndex: 2 }),
      entry('guard_night', '7', 'PASS', { repeatIndex: 3 }),
      entry('guard_night', '42', 'PASS'),
    ];
    expect(perSeedCells(runs, ['7', '42', '20261109'])).toEqual(['2/3', '1/1', '-']);
    const md = formatMatrixMarkdown(runs);
    expect(md).toMatch(/## By Seed/);
    expect(md).toMatch(/\| brain:guard_night \| 2\/3 \| 1\/1 \|/);
  });

  it('harnessFault labels Harness', () => {
    const v = { ...makeVerdict('FAIL', { discrepancies: ['owner damage taken'] }), harnessFault: 'locate failed' } as any;
    expect(classifyRunFailure(v, { stepFailures: ['guard: no_progress'] })).toBe('Harness');
    expect(classifyRunFailure(makeVerdict('FAIL', { discrepancies: ['owner damage taken'] }), { stepFailures: ['guard: no_progress'] })).toBe('Body');
    // The LLM provider being down is not the brain's mistake.
    const outage = makeVerdict('FAIL', { reason: 'brain llm_error: The LLM could not be reached: openai 503: high demand' });
    expect(classifyRunFailure(outage, { decisionNotes: ['llm_error: openai 503'] })).toBe('Harness');
  });

  it('resolves the fight suite and keeps the endgame suite for the long lane', () => {
    const fight = resolveMatrixSuite('fight');
    expect(fight.specs.map((s) => s.id)).toEqual(['guard_night', 'guard_me', 'guard_creeper', 'kill_zombie', 'kill_zombie_far', 'reflex_fight']);
    const endgame = resolveMatrixSuite('endgame');
    expect(endgame.specs).toEqual([]);
    expect(endgame.skippedLong).toContain('scenarios/plans/phase8_end_walk.json');
    expect(resolveMatrixSuite('endgame', { includeLong: true }).specs.map((s) => s.id)).toContain('phase8_end_walk');
  });
});
