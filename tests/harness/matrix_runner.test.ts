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
