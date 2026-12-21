import { describe, expect, it, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { evaluateSpatialWindow, findSpatialLoops, TrajectorySample } from '../../src/harness/spatial_loop.js';
import { evaluateHeartbeat, buildWatchdogDump } from '../../src/harness/heartbeat_watchdog.js';
import { auditRunDir } from '../../src/harness/audit.js';
import { generateReplaySummary, writeReplaySummary } from '../../src/harness/replay_summary.js';

const tmpDirs: string[] = [];
function makeTmpDir(): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'aicraft-sys-'));
  tmpDirs.push(d);
  return d;
}

afterEach(() => {
  while (tmpDirs.length) fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
});

function makeCircleLoop(startMs: number, count = 17, radius = 6): TrajectorySample[] {
  // 17 points spaced 10s apart = 160s window; radius 6m => bbox ~12m, circumference ~37m/lap * ~2 laps = ~75m.
  return Array.from({ length: count }, (_, i) => {
    const a = (i * Math.PI) / 4; // 8 points per lap
    return {
      ms: startMs + i * 10_000,
      pos: [Math.cos(a) * radius, 64, Math.sin(a) * radius] as [number, number, number],
      dim: 'minecraft:the_nether',
      items: { iron_sword: 1 },
    };
  });
}

describe('spatial-loop detector and watchdog abort', () => {
  it('flags walking >= 40m inside a small bounding box over >= 150s with zero progress', () => {
    const start = Date.parse('2026-12-21T08:00:00.000Z');
    const samples = makeCircleLoop(start, 17, 6);
    const res = evaluateSpatialWindow(samples);
    expect(res?.looped).toBe(true);
    expect(res?.kind).toBe('small_bbox_loop');
    expect(res?.pathLength).toBeGreaterThanOrEqual(40);
    expect(res?.bboxDiameter).toBeLessThanOrEqual(20);
  });

  it('does not flag genuine linear travel, inventory progress, or excluded combat/smelting', () => {
    const start = Date.parse('2026-12-21T08:00:00.000Z');
    const linear: TrajectorySample[] = Array.from({ length: 17 }, (_, i) => ({
      ms: start + i * 10_000,
      pos: [i * 5, 64, 0],
      dim: 'minecraft:the_nether',
      items: { iron_sword: 1 },
    }));
    expect(evaluateSpatialWindow(linear)?.looped).toBe(false);

    const withGain = makeCircleLoop(start, 17, 6);
    withGain[withGain.length - 1].items = { iron_sword: 1, blaze_rod: 1 };
    expect(evaluateSpatialWindow(withGain)?.looped).toBe(false);

    // Incidental junk items must NOT suppress loop detection unless explicitly targeted.
    const withJunk = makeCircleLoop(start, 17, 6);
    withJunk[withJunk.length - 1].items = { iron_sword: 1, netherrack: 5, dirt: 3, rotten_flesh: 1 };
    expect(evaluateSpatialWindow(withJunk)?.looped).toBe(true);
    expect(evaluateSpatialWindow(withJunk, {}, { targetItem: 'netherrack' })?.looped).toBe(false);

    expect(evaluateSpatialWindow(makeCircleLoop(start, 17, 6), {}, { excluded: true })?.looped).toBe(false);
    expect(evaluateSpatialWindow(makeCircleLoop(start, 17, 6), {}, { stepProgress: true })?.looped).toBe(false);
  });

  it('triggers watchdog loop abort and resets stationary clock after smelting exclusion ends', () => {
    const start = Date.parse('2026-12-21T08:00:00.000Z');
    const loopSamples = makeCircleLoop(start, 17, 6);
    const verdict = evaluateHeartbeat(
      {
        lastMoveMs: start + 155_000,
        lastMovePos: loopSamples[loopSamples.length - 1].pos,
        lastProgressLogMs: start + 155_000,
        lastProgressLogLine: 'walking',
        startedAtMs: start,
        trajectory: loopSamples,
        excluded: null,
      },
      start + 160_000,
    );
    expect(verdict.trigger).toBe('loop');
    expect(verdict.loop?.looped).toBe(true);

    const dump = buildWatchdogDump({
      triggerType: 'loop',
      reason: verdict.reason!,
      elapsedSinceMoveMs: verdict.elapsedSinceMoveMs,
      elapsedSinceLogMs: verdict.elapsedSinceLogMs,
      loop: verdict.loop,
      bot: null,
      nowMs: start + 160_000,
      lastTimelineEvents: [],
      lastPlanLogLines: [],
    });
    expect(dump.triggerType).toBe('loop');
    expect(dump.loop?.bbox).toBeDefined();
    expect(dump.loop?.uniqueCells).toBeGreaterThan(0);

    // Post-smelting grace: even if lastMoveMs was 230s ago, excludedEndedAtMs 5s ago prevents instant abort.
    const postSmelt = evaluateHeartbeat(
      {
        lastMoveMs: start,
        lastMovePos: [0, 64, 0],
        lastProgressLogMs: start,
        lastProgressLogLine: 'smelted',
        startedAtMs: start,
        lastExcludedEndedAtMs: start + 225_000,
        excluded: null,
      },
      start + 230_000,
    );
    expect(postSmelt.trigger).toBeNull();
  });

  it('finds non-overlapping loops in a full trajectory', () => {
    const start = Date.parse('2026-12-21T08:00:00.000Z');
    const found = findSpatialLoops(makeCircleLoop(start, 20, 6));
    expect(found.length).toBe(1);
    expect(found[0].looped).toBe(true);
  });
});

describe('audit tactical invariants and replay_summary.md', () => {
  it('flags spatial_loop, unrecovered_station_drop, and missing pre-Nether respawn staging, and writes compact replay summary', () => {
    const dir = makeTmpDir();
    const start = Date.parse('2026-12-21T08:00:00.000Z');
    const loop = makeCircleLoop(start, 17, 6);

    const logLines = [
      `${new Date(start).toISOString()} [version] commit=abc9999 dirty=false`,
      `${new Date(start + 1_000).toISOString()} [plan] step 1/2: portal {"action":"enter_nether"}`,
      `${new Date(start + 5_000).toISOString()} [station] recovery_missed white_bed at (1,64,1) (0->0)`,
      `${new Date(start + 10_000).toISOString()} [plan] step 1 -> done: Entered nether_portal: now in the_nether.`,
      `${new Date(start + 15_000).toISOString()} [plan] step 2/2: explore_for {"target":"fortress"}`,
      `${new Date(start + 165_000).toISOString()} [explore_for] found warped_forest`,
      `${new Date(start + 170_000).toISOString()} [plan] step 2 -> failed (not_found_nearby): looped`,
    ];
    fs.writeFileSync(path.join(dir, 'plan.log'), logLines.join('\n'));

    const tlLines = [
      JSON.stringify({
        at: new Date(start + 2_000).toISOString(),
        kind: 'snapshot',
        player: { name: 'dragonai', online: true, pos: [0, 64, 0], dimension: 'minecraft:overworld', items: { white_bed: 1 }, equipment: {} },
      }),
      ...loop.map((s) =>
        JSON.stringify({
          at: new Date(s.ms + 12_000).toISOString(),
          kind: 'snapshot',
          player: { name: 'dragonai', online: true, pos: s.pos, dimension: s.dim, items: s.items, equipment: {} },
        }),
      ),
    ];
    fs.writeFileSync(path.join(dir, 'timeline.ndjson'), tlLines.join('\n'));

    const report = auditRunDir(dir);
    const rules = report.gateFailures.map((g) => g.rule);
    expect(rules).toContain('spatial_loop');
    expect(rules).toContain('unrecovered_station_drop');
    expect(report.metrics.tactical.respawnCheckStatus).toBe('WARN');

    const md = generateReplaySummary(dir, report);
    expect(md).toContain('# Replay Summary');
    expect(md).toContain('## Tactical Survival Rubric');
    expect(md).toContain('warped_forest');
    expect(md).toContain('MISS:1');
    expect(md.split('\n').length).toBeLessThan(65);

    const outPath = writeReplaySummary(dir, report);
    expect(fs.existsSync(outPath)).toBe(true);
  });
});
