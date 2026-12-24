import { describe, expect, it, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { evaluateConstructionWaste, NavBlockEvent } from '../../src/harness/construction_waste.js';
import { evaluateHeartbeat, buildWatchdogDump, parseTimelineProgress } from '../../src/harness/heartbeat_watchdog.js';
import { auditRunDir } from '../../src/harness/audit.js';
import { generateReplaySummary, renderAsciiMiniMap } from '../../src/harness/replay_summary.js';
import { measureDropBelow } from '../../src/utils/nav_telemetry.js';
import { shouldBridgeCell } from '../../src/skills/void_bridge.js';

const tmpDirs: string[] = [];
function makeTmpDir(): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'aicraft-cw-'));
  tmpDirs.push(d);
  return d;
}

afterEach(() => {
  while (tmpDirs.length) fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
});

function makePlusBridge(baseMs: number): NavBlockEvent[] {
  const pts: Array<[number, number, number]> = [
    // East arm
    [2, 80, 0], [3, 80, 0], [4, 80, 0],
    // West arm
    [-2, 80, 0], [-3, 80, 0], [-4, 80, 0],
    // North arm
    [0, 80, -2], [0, 80, -3],
    // South arm
    [0, 80, 2], [0, 80, 3],
  ];
  return pts.map((pos, i) => ({
    ms: baseMs + i * 2000,
    at: new Date(baseMs + i * 2000).toISOString(),
    pos,
    block: 'cobblestone',
    reason: 'bridge',
    dropBelow: 10,
    hazardBelow: 'lava',
  }));
}

describe('construction-waste and multi-direction bridge detector', () => {
  it('flags + / T multi-direction bridge clusters, wasted construction, and shallow unnecessary bridging', () => {
    const start = Date.parse('2026-12-21T08:00:00.000Z');
    const plus = evaluateConstructionWaste(makePlusBridge(start));
    expect(plus.multiDirBridge).toBe(true);
    expect(plus.cardinalDirs.length).toBeGreaterThanOrEqual(3);
    expect(plus.primaryTrigger).toBe('multi_dir_bridge');

    const wastedBlocks: NavBlockEvent[] = Array.from({ length: 13 }, (_, i) => ({
      ms: start + i * 3000,
      at: new Date(start + i * 3000).toISOString(),
      pos: [i % 2, 80, Math.floor(i / 2) % 2] as [number, number, number],
      block: 'netherrack',
      reason: 'floor_fill',
      dropBelow: 1,
      hazardBelow: null,
    }));
    const wasted = evaluateConstructionWaste(wastedBlocks);
    expect(wasted.wastedConstruction).toBe(true);
    expect(wasted.unnecessaryBridging).toBe(true);
  });

  it('allows a single straight bridge across a deep drop or lava hazard', () => {
    const start = Date.parse('2026-12-21T08:00:00.000Z');
    const straight: NavBlockEvent[] = Array.from({ length: 10 }, (_, i) => ({
      ms: start + i * 1500,
      at: new Date(start + i * 1500).toISOString(),
      pos: [i, 80, 0] as [number, number, number],
      block: 'cobblestone',
      reason: 'bridge',
      dropBelow: 15,
      hazardBelow: 'lava',
    }));
    const res = evaluateConstructionWaste(straight);
    expect(res.wastedConstruction).toBe(false);
    expect(res.multiDirBridge).toBe(false);
    expect(res.unnecessaryBridging).toBe(false);
  });

  it('anchors window evaluation to nowMs so stale historical bridge blocks expire live', () => {
    const start = Date.parse('2026-12-21T08:00:00.000Z');
    const oldPlus = makePlusBridge(start);
    // Without nowMs (offline audit), historical cluster is detected.
    expect(evaluateConstructionWaste(oldPlus).multiDirBridge).toBe(true);
    // With nowMs 10 minutes later (live watchdog), stale blocks no longer trigger.
    const stale = evaluateConstructionWaste(oldPlus, {}, start + 600_000);
    expect(stale.multiDirBridge).toBe(false);
    expect(stale.wastedConstruction).toBe(false);
    expect(stale.unnecessaryBridging).toBe(false);
    expect(stale.recentBlockCount).toBe(0);
  });

  it('does not false-positive parallel straight eastbound bridges at different elevations as multi_dir_bridge', () => {
    const start = Date.parse('2026-12-21T12:25:00.000Z');
    const blocks: NavBlockEvent[] = [
      // Bridge 1 straight east at y=81, z=85
      ...[108, 109, 110, 111, 112, 113, 114, 115].map((x, i) => ({
        ms: start + i * 1000,
        at: new Date(start + i * 1000).toISOString(),
        pos: [x, 81, 85] as [number, number, number],
        block: 'cobblestone',
        reason: 'bridge',
        dropBelow: 24,
        hazardBelow: null,
      })),
      // Bridge 2 straight east at y=89, z=76
      ...[126, 127, 128, 129, 130, 131].map((x, i) => ({
        ms: start + 50_000 + i * 1000,
        at: new Date(start + 50_000 + i * 1000).toISOString(),
        pos: [x, 89, 76] as [number, number, number],
        block: 'cobblestone',
        reason: 'bridge',
        dropBelow: 24,
        hazardBelow: null,
      })),
      // Bridge 3 straight east at y=96, z=51
      ...[128, 129, 130, 131].map((x, i) => ({
        ms: start + 115_000 + i * 1000,
        at: new Date(start + 115_000 + i * 1000).toISOString(),
        pos: [x, 96, 51] as [number, number, number],
        block: 'cobblestone',
        reason: 'bridge',
        dropBelow: 24,
        hazardBelow: null,
      })),
    ];
    const res = evaluateConstructionWaste(blocks, {}, start + 120_000);
    expect(res.multiDirBridge).toBe(false);
    expect(res.cardinalDirs).toEqual(['E']);
  });

  it('ignores tiny separated bridge + diagonal floor_fill clusters (5 blocks total)', () => {
    const start = Date.parse('2026-12-21T13:05:35.000Z');
    const blocks: NavBlockEvent[] = [
      { ms: start, at: new Date(start).toISOString(), pos: [-21, 57, 10], block: 'cobblestone', reason: 'bridge', dropBelow: 10, hazardBelow: null },
      { ms: start + 1000, at: new Date(start + 1000).toISOString(), pos: [-21, 57, 9], block: 'cobblestone', reason: 'bridge', dropBelow: 15, hazardBelow: 'lava' },
      { ms: start + 2000, at: new Date(start + 2000).toISOString(), pos: [-21, 57, 8], block: 'cobblestone', reason: 'bridge', dropBelow: 15, hazardBelow: 'lava' },
      { ms: start + 120_000, at: new Date(start + 120_000).toISOString(), pos: [4, 60, 5], block: 'cobblestone', reason: 'floor_fill', dropBelow: 0, hazardBelow: null },
      { ms: start + 122_000, at: new Date(start + 122_000).toISOString(), pos: [5, 60, 4], block: 'cobblestone', reason: 'floor_fill', dropBelow: 0, hazardBelow: null },
    ];
    const res = evaluateConstructionWaste(blocks, {}, start + 123_000);
    expect(res.multiDirBridge).toBe(false);
    expect(res.unnecessaryBridging).toBe(false);
  });

  it('does not false-positive a single straight NE diagonal bridge split by an elevation drop, and exempts level tunnelToward floor fills', () => {
    const start = Date.parse('2026-12-21T13:49:38.000Z');
    const diag: NavBlockEvent[] = [
      // Arm 1: stair-step NE at y=35
      ...([[7, 35, -61], [7, 35, -62], [8, 35, -62], [8, 35, -63], [9, 35, -63], [9, 35, -64], [10, 35, -64], [10, 35, -65], [11, 35, -65], [11, 35, -66]] as Array<[number, number, number]>).map((pos, i) => ({
        ms: start + i * 1000,
        at: new Date(start + i * 1000).toISOString(),
        pos,
        block: 'netherrack',
        reason: 'bridge',
        dropBelow: 3,
        hazardBelow: 'lava' as const,
      })),
      // Arm 2: same NE diagonal heading after dropping to y=32
      ...([[15, 32, -70], [16, 32, -71], [17, 32, -72], [18, 32, -73], [19, 32, -74]] as Array<[number, number, number]>).map((pos, i) => ({
        ms: start + 14_000 + i * 1500,
        at: new Date(start + 14_000 + i * 1500).toISOString(),
        pos,
        block: 'dirt',
        reason: 'bridge',
        dropBelow: 0,
        hazardBelow: 'lava' as const,
      })),
    ];
    const diagRes = evaluateConstructionWaste(diag, {}, start + 25_000);
    expect(diagRes.multiDirBridge).toBe(false);

    const tunnelFills: NavBlockEvent[] = [0, 1, 2, 3, 4, 5].map((i) => ({
      ms: start + i * 1000,
      at: new Date(start + i * 1000).toISOString(),
      pos: [112, 75, 44 - i] as [number, number, number],
      block: 'cobblestone',
      reason: 'floor_fill',
      dropBelow: i === 5 ? 1 : 0,
      hazardBelow: null,
      skill: 'tunnelToward',
    }));
    expect(evaluateConstructionWaste(tunnelFills, {}, start + 10_000).unnecessaryBridging).toBe(false);
    // Staircase blocks placed while climbing up in dig_stairs rest on solid ground (dropBelow=0) and are not bridges.
    const stairSteps: NavBlockEvent[] = [0, 1, 2, 3, 4].map((i) => ({
      ms: start + i * 1000,
      at: new Date(start + i * 1000).toISOString(),
      pos: [18, 52 + i, -98 - i] as [number, number, number],
      block: 'netherrack',
      reason: 'scaffolding',
      dropBelow: 0,
      hazardBelow: null,
      skill: 'dig_stairs',
    }));
    expect(evaluateConstructionWaste(stairSteps, {}, start + 10_000).unnecessaryBridging).toBe(false);
  });

  it('does not false-positive separate north and east bridges around a re-anchored cliff corner', () => {
    const start = Date.parse('2026-12-23T13:04:14.000Z');
    const blocks: NavBlockEvent[] = [
      // North breakout arm ending at (112, 79, 29)
      ...[38, 37, 36, 35, 34, 33, 32, 31, 30, 29].map((z, i) => ({
        ms: start + i * 1000,
        at: new Date(start + i * 1000).toISOString(),
        pos: [112, 79, z] as [number, number, number],
        block: 'cobblestone',
        reason: 'bridge',
        dropBelow: 24,
        hazardBelow: null,
        skill: 'tunnelToward',
      })),
      // East corridor arm 19m north and 131s later
      ...[115, 116, 117, 118, 119, 120].map((x, i) => ({
        ms: start + 141_000 + i * 1000,
        at: new Date(start + 141_000 + i * 1000).toISOString(),
        pos: [x, 79, 10] as [number, number, number],
        block: 'cobblestone',
        reason: 'bridge',
        dropBelow: 24,
        hazardBelow: null,
        skill: 'tunnelToward',
      })),
    ];
    const res = evaluateConstructionWaste(blocks, {}, start + 181_000);
    expect(res.multiDirBridge).toBe(false);
  });

  it('allows a clean sequential 90-degree L-corner bridge around a Nether cliff while still catching T/+ junctions', () => {
    const start = Date.parse('2026-12-23T18:55:00.000Z');
    const lCorner: NavBlockEvent[] = [
      // Sequential north arm ending at (164, 72, -1)
      ...[20, 18, 16, 14, 12, 10, 8, 6, 4, 2, 0].map((z, i) => ({
        ms: start + i * 1000,
        at: new Date(start + i * 1000).toISOString(),
        pos: [164, 72, z] as [number, number, number],
        block: 'cobblestone',
        reason: 'bridge',
        dropBelow: 24,
        hazardBelow: null,
        skill: 'tunnelToward',
      })),
      // Sequential east arm starting at (165, 72, -1) -> (180, 72, -1)
      ...[165, 167, 169, 171, 173, 175, 177, 179, 180].map((x, i) => ({
        ms: start + 15_000 + i * 1000,
        at: new Date(start + 15_000 + i * 1000).toISOString(),
        pos: [x, 72, -1] as [number, number, number],
        block: 'cobblestone',
        reason: 'bridge',
        dropBelow: 24,
        hazardBelow: null,
        skill: 'tunnelToward',
      })),
    ];
    expect(evaluateConstructionWaste(lCorner, {}, start + 30_000).multiDirBridge).toBe(false);
    // Real T-junction (3 directions E, W, N) must still trigger immediately.
    const tJunction: NavBlockEvent[] = [
      ...[1, 2, 3, 4].map((x, i) => ({ ms: start + i * 1000, at: new Date(start + i * 1000).toISOString(), pos: [x, 80, 0] as [number, number, number], block: 'cobblestone', reason: 'bridge', dropBelow: 10, hazardBelow: 'lava' as const })),
      ...[-1, -2, -3].map((x, i) => ({ ms: start + 5000 + i * 1000, at: new Date(start + 5000 + i * 1000).toISOString(), pos: [x, 80, 0] as [number, number, number], block: 'cobblestone', reason: 'bridge', dropBelow: 10, hazardBelow: 'lava' as const })),
      ...[-1, -2, -3].map((z, i) => ({ ms: start + 10_000 + i * 1000, at: new Date(start + 10_000 + i * 1000).toISOString(), pos: [0, 80, z] as [number, number, number], block: 'cobblestone', reason: 'bridge', dropBelow: 10, hazardBelow: 'lava' as const })),
    ];
    expect(evaluateConstructionWaste(tJunction, {}, start + 15_000).multiDirBridge).toBe(true);
  });

  it('allows a monotonic 12-block diagonal bridge advancing 7.6m across a chasm', () => {
    const start = Date.parse('2026-12-24T08:21:33.000Z');
    const pts: Array<[number, number, number]> = [
      [247, 79, -78], [248, 79, -78], [248, 79, -77], [249, 79, -77],
      [249, 79, -76], [250, 79, -76], [250, 79, -75], [251, 79, -75],
      [251, 79, -74], [252, 79, -75], [253, 79, -75], [254, 79, -75],
    ];
    const blocks: NavBlockEvent[] = pts.map((pos, i) => ({
      ms: start + i * 1000,
      at: new Date(start + i * 1000).toISOString(),
      pos,
      block: 'netherrack',
      reason: 'bridge',
      dropBelow: 24,
      hazardBelow: null,
      skill: 'tunnelToward',
    }));
    expect(evaluateConstructionWaste(blocks, {}, start + 23_000).wastedConstruction).toBe(false);
  });

  it('triggers live watchdog construction abort and preserves nav/tactic telemetry in dump', () => {
    const start = Date.parse('2026-12-21T08:00:00.000Z');
    const plus = makePlusBridge(start);
    const tlLines = [
      ...plus.map((b) => JSON.stringify({ at: b.at, kind: 'place_nav_block', pos: b.pos, block: b.block, reason: b.reason, dropBelow: b.dropBelow, hazardBelow: b.hazardBelow })),
      JSON.stringify({ at: new Date(start + 1000).toISOString(), kind: 'tactic_event', from: 'walk', to: 'breakout', reason: 'plateau', pos: [0, 80, 0] }),
    ].join('\n');

    const parsed = parseTimelineProgress(tlLines);
    expect(parsed.navBlocks.length).toBe(plus.length);
    expect(parsed.tacticEvents.length).toBe(1);

    const verdict = evaluateHeartbeat(
      {
        lastMoveMs: start + 20_000,
        lastMovePos: [0, 80, 0],
        lastProgressLogMs: start + 20_000,
        lastProgressLogLine: 'ok',
        startedAtMs: start,
        navBlocks: parsed.navBlocks,
        excluded: null,
      },
      start + 22_000,
    );
    expect(verdict.trigger).toBe('construction');
    const dump = buildWatchdogDump({
      triggerType: 'construction',
      reason: verdict.reason!,
      elapsedSinceMoveMs: verdict.elapsedSinceMoveMs,
      elapsedSinceLogMs: verdict.elapsedSinceLogMs,
      constructionWaste: verdict.constructionWaste,
      recentNavBlocks: parsed.navBlocks,
      recentTacticEvents: parsed.tacticEvents,
      bot: null,
      nowMs: start + 22_000,
      lastTimelineEvents: [],
      lastPlanLogLines: [],
    });
    expect(dump.triggerType).toBe('construction');
    expect(dump.recentNavBlocks?.length).toBe(plus.length);
    expect(dump.recentTacticEvents?.[0].to).toBe('breakout');
  });

  it('audits nav telemetry and renders a compact top-down ASCII mini-map in replay_summary.md', () => {
    const dir = makeTmpDir();
    const start = Date.parse('2026-12-21T08:00:00.000Z');
    const plus = makePlusBridge(start);
    fs.writeFileSync(path.join(dir, 'plan.log'), `${new Date(start).toISOString()} [version] commit=test123 dirty=false\n`);
    const tl = [
      JSON.stringify({ at: new Date(start).toISOString(), kind: 'snapshot', player: { name: 'dragonai', online: true, pos: [0, 80, 0], dimension: 'minecraft:the_nether', items: {}, equipment: {} } }),
      JSON.stringify({ at: new Date(start + 10_000).toISOString(), kind: 'snapshot', player: { name: 'dragonai', online: true, pos: [4, 80, 0], dimension: 'minecraft:the_nether', items: {}, equipment: {} } }),
      ...plus.map((b) => JSON.stringify({ at: b.at, kind: 'place_nav_block', pos: b.pos, block: b.block, reason: b.reason, dropBelow: b.dropBelow, hazardBelow: b.hazardBelow })),
    ];
    fs.writeFileSync(path.join(dir, 'timeline.ndjson'), tl.join('\n'));

    const report = auditRunDir(dir);
    expect(report.gateFailures.some((g) => g.rule === 'multi_dir_bridge')).toBe(true);
    const md = generateReplaySummary(dir, report);
    expect(md).toContain('## Flagged Episode Mini-Map');
    expect(md).toContain('#');
    expect(renderAsciiMiniMap([{ pos: [0, 64, 0] }, { pos: [5, 64, 0] }], [{ pos: [2, 64, 0] }])).toContain('#');
  });
});

describe('land-before-bridge rule and drop probe', () => {
  it('measures shallow drop, deep drop, lava, and water below accurately', () => {
    const shallow = measureDropBelow((_x, y) => (y === 62 ? { name: 'stone', boundingBox: 'block' } : { name: 'air', boundingBox: 'empty' }), { x: 0, y: 64, z: 0 });
    expect(shallow).toEqual({ dropBelow: 1, hazardBelow: null });

    const lava = measureDropBelow((_x, y) => (y === 55 ? { name: 'lava', boundingBox: 'empty' } : { name: 'air', boundingBox: 'empty' }), { x: 0, y: 64, z: 0 });
    expect(lava).toEqual({ dropBelow: 8, hazardBelow: 'lava' });

    const water = measureDropBelow((_x, y) => (y === 60 ? { name: 'water', boundingBox: 'empty' } : { name: 'air', boundingBox: 'empty' }), { x: 0, y: 64, z: 0 });
    expect(water).toEqual({ dropBelow: 3, hazardBelow: 'water' });

    const shallowLava = measureDropBelow((_x, y) => (y === 37 ? { name: 'lava', boundingBox: 'empty' } : y === 36 ? { name: 'netherrack', boundingBox: 'block' } : { name: 'air', boundingBox: 'empty' }), { x: -4, y: 37, z: 35 });
    expect(shallowLava).toEqual({ dropBelow: 0, hazardBelow: 'lava' });
    expect(shouldBridgeCell(shallowLava.dropBelow, shallowLava.hazardBelow, false)).toBe(true);
  });

  it('refuses bridging when a solid walkable alternative exists or drop is shallow non-hazard', () => {
    expect(shouldBridgeCell(15, 'lava', true)).toBe(false);
    expect(shouldBridgeCell(1, null, false)).toBe(false);
    expect(shouldBridgeCell(2, null, false)).toBe(false);
    expect(shouldBridgeCell(1, 'lava', false)).toBe(true);
    expect(shouldBridgeCell(8, null, false)).toBe(true);
  });
});
