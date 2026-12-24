import { describe, expect, it, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { auditRunDir, formatAuditMarkdown, writeAuditFiles } from '../../src/harness/audit.js';
import {
  buildWatchdogDump,
  detectIntentionalExclusion,
  evaluateHeartbeat,
  IncrementalLineReader,
  isProgressLogMessage,
  parsePlanLogProgress,
  parseTimelineProgress,
  startHeartbeatWatchdog,
} from '../../src/harness/heartbeat_watchdog.js';
import { body } from '../../src/reflexes/body.js';
import { formatCodeVersion } from '../../src/harness/version.js';
import { formatVerdictMarkdown, Verdict } from '../../src/oracle/session.js';
import { claimSlot, readLock, slotDir } from '../../src/harness/slots.js';

const tmpDirs: string[] = [];
function makeTmpDir(): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'aicraft-audit-test-'));
  tmpDirs.push(d);
  return d;
}

afterEach(() => {
  while (tmpDirs.length) {
    fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
  }
  while (body.skillStack.length) body.skillStack.pop();
  body.activeStep = null;
  body.recentTransitions.length = 0;
  for (const h of body.activeHolders) body.release(h);
});

const snap = (at: string, pos: [number, number, number], extra: Record<string, unknown> = {}) =>
  JSON.stringify({
    at,
    kind: 'snapshot',
    player: {
      name: 'dragonai',
      online: true,
      pos,
      dimension: 'minecraft:overworld',
      health: 20,
      food: 20,
      equipment: { mainhand: 'stone_pickaxe' },
      items: {},
      ...extra,
    },
  });

describe('auditRunDir', () => {
  it('passes the efficiency gate on a clean run and parses version header', () => {
    const dir = makeTmpDir();
    fs.writeFileSync(
      path.join(dir, 'plan.log'),
      [
        '2026-12-21T06:00:00.000Z [version] commit=abc1234 dirty=false',
        '2026-12-21T06:00:01.000Z [plan] step 1/2: obtain {"item":"stone_pickaxe","count":1}',
        '2026-12-21T06:00:10.000Z [obtain] 1 crafting_table: craft {"item":"crafting_table","count":1}',
        '2026-12-21T06:00:25.000Z [plan] step 1 -> done: Crafted stone_pickaxe.',
        '2026-12-21T06:00:26.000Z [plan] step 2/2: obtain {"item":"furnace","count":1}',
        '2026-12-21T06:00:35.000Z [obtain] 1 furnace: craft {"item":"furnace","count":1}',
        '2026-12-21T06:00:40.000Z [plan] step 2 -> done: Crafted furnace.',
      ].join('\n'),
    );
    fs.writeFileSync(
      path.join(dir, 'timeline.ndjson'),
      [
        snap('2026-12-21T06:00:01.000Z', [0, 64, 0], { items: { oak_log: 2 } }),
        snap('2026-12-21T06:00:20.000Z', [5, 64, 0], { items: { oak_log: 2, stone_pickaxe: 1 } }),
        snap('2026-12-21T06:00:40.000Z', [8, 64, 2], { items: { furnace: 1, stone_pickaxe: 1 } }),
      ].join('\n'),
    );

    const report = auditRunDir(dir);
    expect(report.commit).toBe('abc1234');
    expect(report.dirty).toBe(false);
    expect(report.efficiencyPassed).toBe(true);
    expect(report.gateFailures).toEqual([]);
    expect(report.findings).toEqual([]);

    const out = writeAuditFiles(dir, report);
    expect(fs.existsSync(out.jsonPath)).toBe(true);
    expect(fs.existsSync(out.mdPath)).toBe(true);
    expect(formatAuditMarkdown(report)).toContain('Efficiency gate: **PASS**');
  });

  it('flags all hard efficiency gate failures when invariants trip', () => {
    const dir = makeTmpDir();
    const planLines = [
      '2026-12-21T06:00:00.000Z [version] commit=def5678 dirty=true',
      '2026-12-21T06:00:01.000Z [obtain] 1 crafting_table: craft {"item":"crafting_table","count":1}',
      '2026-12-21T06:00:05.000Z [obtain] 1 crafting_table: craft {"item":"crafting_table","count":1}',
      '2026-12-21T06:00:06.000Z [obtain] 1 furnace: craft {"item":"furnace","count":1}',
      '2026-12-21T06:00:09.000Z [obtain] 1 furnace: craft {"item":"furnace","count":1}',
      '2026-12-21T06:00:10.000Z [obtain] 1 white_bed: craft {"item":"white_bed","count":1}',
      '2026-12-21T06:00:12.000Z [obtain] 1 white_bed: craft {"item":"white_bed","count":1}',
      ...Array.from({ length: 10 }, (_, i) => `2026-12-21T06:00:${String(15 + i).padStart(2, '0')}.000Z [explore_for] no_path`),
      '2026-12-21T06:04:00.000Z [plan] resumed after silent gap',
    ];
    fs.writeFileSync(path.join(dir, 'plan.log'), planLines.join('\n'));
    fs.writeFileSync(
      path.join(dir, 'timeline.ndjson'),
      [
        snap('2026-12-21T06:00:00.000Z', [10, 64, 10], { items: { cobblestone: 5, oak_log: 0 } }),
        snap('2026-12-21T06:00:10.000Z', [10.1, 64, 10], { items: { cobblestone: 5, oak_log: 2 } }),
        snap('2026-12-21T06:02:15.000Z', [10.2, 64, 10.1], { items: { cobblestone: 5, oak_log: 2 } }),
      ].join('\n'),
    );

    const report = auditRunDir(dir);
    expect(report.efficiencyPassed).toBe(false);
    const rules = report.gateFailures.map((g) => g.rule);
    expect(rules).toContain('stationary_gt_120s');
    expect(rules).toContain('repeated_table_craft');
    expect(rules).toContain('repeated_furnace_craft');
    expect(rules).toContain('repeated_bed_craft');
    expect(rules).toContain('bare_hand_log_with_cobble');
    expect(rules).toContain('excessive_no_path');
    expect(report.metrics.logGaps.length).toBe(1);
  });

  it('detects new blind spots: boat-less swims, wrong tools, step blowups, micro-smelting, unrecovered stations, and exploration loops', () => {
    const dir = makeTmpDir();
    fs.writeFileSync(
      path.join(dir, 'plan.log'),
      [
        '2026-12-21T06:00:00.000Z [plan] step 1/2: obtain {"item":"food","count":8}',
        '2026-12-21T06:00:10.000Z [obtain] use_station {"station":"furnace","input":"beef","count":1}',
        '2026-12-21T06:00:12.000Z [use_station] placed furnace at (1, 64, 1): furnace',
        '2026-12-21T06:00:20.000Z [obtain] use_station {"station":"furnace","input":"porkchop","count":2}',
        '2026-12-21T06:00:22.000Z [use_station] placed crafting_table at (2, 64, 1): crafting_table',
        '2026-12-21T06:05:00.000Z [plan] step 1 -> done: Got food.',
        '2026-12-21T06:05:01.000Z [plan] step 2/2: explore_for {"target":"fortress"}',
        '2026-12-21T06:06:00.000Z [plan] step 2 -> failed (not_found_nearby): looped',
      ].join('\n'),
    );

    const tl = [
      // Long boat-less water swim (>90s) while holding logs
      snap('2026-12-21T06:00:00.000Z', [0, 62, 0], { air: 240, items: { oak_log: 3, stone_pickaxe: 1 }, equipment: { mainhand: 'wooden_sword' } }),
      snap('2026-12-21T06:01:40.000Z', [10, 62, 0], { air: 210, items: { oak_log: 3, stone_pickaxe: 1, cobblestone: 6 }, equipment: { mainhand: 'wooden_sword' } }),
      // Exploration loop: walks 40+40+40m back to near start
      snap('2026-12-21T06:05:01.000Z', [0, 64, 0], { dimension: 'minecraft:the_nether' }),
      snap('2026-12-21T06:05:20.000Z', [40, 64, 0], { dimension: 'minecraft:the_nether' }),
      snap('2026-12-21T06:05:40.000Z', [0, 64, 40], { dimension: 'minecraft:the_nether' }),
      snap('2026-12-21T06:06:00.000Z', [5, 64, 5], { dimension: 'minecraft:the_nether' }),
    ];
    fs.writeFileSync(path.join(dir, 'timeline.ndjson'), tl.join('\n'));

    const report = auditRunDir(dir);
    expect(report.metrics.maxWaterSwimMs).toBeGreaterThan(90_000);
    expect(report.metrics.maxWaterSwimHadBoatOrWood).toBe(true);
    expect(report.metrics.wrongToolOverworld).toBe(6);
    expect(report.metrics.stepBlowups.length).toBe(1);
    expect(report.metrics.microSmeltCycles).toBe(2);
    expect(report.metrics.unrecoveredStations).toBe(2);
    expect(report.metrics.exploreMetrics.length).toBe(1);
    expect(report.metrics.exploreMetrics[0].efficiency).toBeLessThan(0.25);

    const joined = report.findings.join('\n');
    expect(joined).toContain('Long boat-less water swim');
    expect(joined).toContain('Wrong tool used in Overworld');
    expect(joined).toContain('Step time blowup');
    expect(joined).toContain('Micro-smelting waste');
    expect(joined).toContain('Unrecovered placed utility station');
    expect(joined).toContain('Low exploration progress');
  });
});

describe('heartbeat watchdog', () => {
  it('triggers on stationary > 120s and log stall > 180s using UTC timestamps', () => {
    const start = Date.parse('2026-12-21T06:00:00.000Z');
    const stationary = evaluateHeartbeat(
      { lastMoveMs: start, lastMovePos: [0, 64, 0], lastProgressLogMs: start + 100_000, lastProgressLogLine: 'ok', startedAtMs: start, excluded: null },
      start + 125_000,
    );
    expect(stationary.trigger).toBe('stationary');

    const logStall = evaluateHeartbeat(
      { lastMoveMs: start + 150_000, lastMovePos: [10, 64, 0], lastProgressLogMs: start, lastProgressLogLine: 'old', startedAtMs: start, excluded: null },
      start + 185_000,
    );
    expect(logStall.trigger).toBe('log_stall');

    const healthy = evaluateHeartbeat(
      { lastMoveMs: start + 100_000, lastMovePos: [10, 64, 0], lastProgressLogMs: start + 100_000, lastProgressLogLine: 'ok', startedAtMs: start, excluded: null },
      start + 125_000,
    );
    expect(healthy.trigger).toBeNull();
  });

  it('excludes intentional sleep and active furnace smelting', () => {
    const start = Date.parse('2026-12-21T06:00:00.000Z');
    const sleeping = evaluateHeartbeat(
      { lastMoveMs: start, lastMovePos: [0, 64, 0], lastProgressLogMs: start, lastProgressLogLine: 'sleep', startedAtMs: start, excluded: 'sleep' },
      start + 300_000,
    );
    expect(sleeping.trigger).toBeNull();
    expect(sleeping.excluded).toBe('sleep');

    expect(
      detectIntentionalExclusion({ isSleeping: true, skillStack: ['shelter'], activeStep: null, lastLogLines: [] }),
    ).toBe('sleep');
    expect(
      detectIntentionalExclusion({
        isSleeping: false,
        skillStack: ['obtain', 'use_station'],
        activeStep: { index: 1, total: 1, skill: 'use_station', args: { station: 'furnace' }, startedAt: '', startedAtMs: start },
        lastLogLines: [],
      }),
    ).toBe('smelting');
    expect(
      detectIntentionalExclusion({
        isSleeping: false,
        activeStation: 'furnace',
        skillStack: ['obtain', 'use_station'],
        activeStep: { index: 4, total: 12, skill: 'obtain', args: { item: 'food' }, startedAt: '', startedAtMs: start },
        lastLogLines: Array.from({ length: 20 }, () => '[micro-checkpoint] spam'),
      }),
    ).toBe('smelting');
    expect(
      detectIntentionalExclusion({
        isSleeping: false,
        skillStack: ['explore_for'],
        activeStep: { index: 1, total: 1, skill: 'explore_for', args: { target: 'fortress' }, startedAt: '', startedAtMs: start },
        lastLogLines: [],
      }),
    ).toBeNull();
  });

  it('ignores reflex takeover/release noise when parsing plan.log progress', () => {
    expect(isProgressLogMessage('[reflex] fight: took over')).toBe(false);
    expect(isProgressLogMessage('[reflex] fight: released')).toBe(false);
    expect(isProgressLogMessage('[reflex] fight: blaze killed or gone')).toBe(true);
    const parsed = parsePlanLogProgress(
      [
        '2026-12-21T06:00:00.000Z [plan] step 1/1: explore_for {"target":"fortress"}',
        '2026-12-21T06:02:00.000Z [reflex] fight: took over',
        '2026-12-21T06:02:05.000Z [reflex] fight: released',
      ].join('\n'),
    );
    expect(parsed.lastProgressLogMs).toBe(Date.parse('2026-12-21T06:00:00.000Z'));
    expect(parsed.tail.length).toBe(3);
  });

  it('builds a compact watchdog_dump.json with skill stack, reflex transitions, bot state, and last 40 events', () => {
    body.skillStack.push('obtain', 'use_station');
    body.activeStep = { index: 2, total: 5, skill: 'obtain', args: { item: 'iron_pickaxe' }, startedAt: '2026-12-21T06:00:00.000Z', startedAtMs: Date.parse('2026-12-21T06:00:00.000Z') };
    body.takeover('lava');
    body.release('lava');
    body.takeover('fight');

    const tlEvents = Array.from({ length: 45 }, (_, i) => snap(`2026-12-21T06:00:${String(i).padStart(2, '0')}.000Z`, [0, 64, 0])).join('\n');
    const tl = parseTimelineProgress(tlEvents, 0.5, 40);
    expect(tl.tail.length).toBe(40);

    const logLines = Array.from({ length: 45 }, (_, i) => `2026-12-21T06:00:${String(i).padStart(2, '0')}.000Z [obtain] line ${i}`);
    const dump = buildWatchdogDump({
      triggerType: 'stationary',
      reason: 'moved < 0.5 blocks for 130s',
      elapsedSinceMoveMs: 130_000,
      elapsedSinceLogMs: 5_000,
      nowMs: Date.parse('2026-12-21T06:02:10.000Z'),
      bot: {
        entity: { position: { x: 1.234, y: 64.0, z: -5.678 } },
        health: 15,
        food: 18,
        oxygenLevel: 19,
        game: { dimension: 'minecraft:overworld' },
        heldItem: { name: 'iron_sword' },
        inventory: { items: () => [{ name: 'iron_sword', count: 1 }, { name: 'cobblestone', count: 32 }] },
      } as any,
      lastTimelineEvents: tl.tail,
      lastPlanLogLines: logLines.slice(-40),
    });

    expect(dump.activeStep?.skill).toBe('obtain');
    expect(dump.activeStep?.elapsedSec).toBe(130);
    expect(dump.activeSkillStack).toEqual(['obtain', 'use_station']);
    expect(dump.reflex.bodyOwner).toBe('fight');
    expect(dump.reflex.recentTransitions.length).toBeGreaterThanOrEqual(3);
    expect(dump.bot.pos).toEqual([1.23, 64, -5.68]);
    expect(dump.bot.heldItem).toBe('iron_sword');
    expect(dump.bot.inventorySummary.cobblestone).toBe(32);
    expect(dump.lastTimelineEvents.length).toBe(40);
    expect(dump.lastPlanLogLines.length).toBe(40);
  });

  it('writes watchdog_dump.json and invokes onTrigger when startHeartbeatWatchdog detects a stall', async () => {
    const dir = makeTmpDir();
    const tlPath = path.join(dir, 'timeline.ndjson');
    const logPath = path.join(dir, 'plan.log');
    const oldTs = new Date(Date.now() - 200_000).toISOString();
    fs.writeFileSync(tlPath, snap(oldTs, [0, 64, 0]) + '\n');
    fs.writeFileSync(logPath, `${oldTs} [plan] step 1/1: explore_for {"target":"fortress"}\n`);

    const triggered = await new Promise<{ dumpPath: string; triggerType: string }>((resolve) => {
      const stop = startHeartbeatWatchdog({
        runDir: dir,
        logFilePath: logPath,
        timelinePath: tlPath,
        getBot: () => null,
        config: { pollIntervalMs: 25, stationaryLimitMs: 120_000, logStallLimitMs: 180_000 },
        onTrigger: (dump, dumpPath) => {
          stop();
          resolve({ dumpPath, triggerType: dump.triggerType });
        },
      });
    });

    expect(triggered.triggerType).toBe('stationary');
    expect(fs.existsSync(triggered.dumpPath)).toBe(true);
    const written = JSON.parse(fs.readFileSync(triggered.dumpPath, 'utf8'));
    expect(written.triggerType).toBe('stationary');
  });
});

describe('revision tracking', () => {
  it('formats code version and includes it in verdict.md', () => {
    expect(formatCodeVersion({ commit: 'bdcd9bf', dirty: false })).toBe('commit=bdcd9bf dirty=false');
    const verdict: Verdict = {
      status: 'PASS',
      reason: 'ok',
      commit: 'bdcd9bf',
      dirty: false,
      checks: [],
      assists: [],
      deaths: 0,
      deathMessages: [],
      discrepancies: [],
      startedAt: '2026-12-21T06:00:00.000Z',
      endedAt: '2026-12-21T06:01:00.000Z',
      durationSec: 60,
      finalSnapshot: null,
    };
    const md = formatVerdictMarkdown('plan test', 'run_1', verdict);
    expect(md).toContain('Code: `bdcd9bf` (dirty: no)');
  });

  it('persists commit and dirty status on harness slot locks', async () => {
    const root = makeTmpDir();
    const claim = await claimSlot(
      { root, maxSlots: 2, minFreeMb: 1024, serverMb: 1024, staleMs: 60_000 },
      { waitMs: 1000, cmd: 'test', commit: 'bdcd9bf', dirty: false },
      { freeMb: () => 8192, alive: () => false, sleep: async () => undefined },
    );
    const lock = readLock(path.join(slotDir(root, claim.slot), '.harness.lock'));
    expect(lock?.commit).toBe('bdcd9bf');
    expect(lock?.dirty).toBe(false);
    claim.release();
  });

  it('reads only newly appended complete lines incrementally and resets cleanly on truncation', () => {
    const dir = makeTmpDir();
    const fp = path.join(dir, 'timeline.ndjson');
    const reader = new IncrementalLineReader();

    fs.writeFileSync(fp, 'line1\nlin');
    expect(reader.readNewLines(fp)).toEqual({ lines: ['line1'], reset: false });
    expect(reader.readNewLines(fp)).toEqual({ lines: [], reset: false });

    fs.appendFileSync(fp, 'e2\nline3\n');
    expect(reader.readNewLines(fp)).toEqual({ lines: ['line2', 'line3'], reset: false });

    // Truncation / file replacement resets offset cleanly.
    fs.writeFileSync(fp, 'fresh\n');
    expect(reader.readNewLines(fp)).toEqual({ lines: ['fresh'], reset: true });
  });

  it('removes legacy techniques.ts imports from guard.ts and breath_guard.ts in favor of pillar.ts', async () => {
    const { pickPillarItem } = await import('../../src/skills/pillar.js');
    const guardSrc = fs.readFileSync('src/reflexes/guard.ts', 'utf8');
    const breathSrc = fs.readFileSync('src/reflexes/breath_guard.ts', 'utf8');
    expect(guardSrc).not.toMatch(/actions\/techniques/);
    expect(breathSrc).not.toMatch(/actions\/techniques/);
    expect(guardSrc).toMatch(/skills\/pillar\.js/);
    expect(breathSrc).toMatch(/skills\/pillar\.js/);
    const fakeBot: any = { inventory: { items: () => [{ name: 'stick', count: 4 }, { name: 'cobblestone', count: 8 }] } };
    expect(pickPillarItem(fakeBot)?.name).toBe('cobblestone');
  });

  it('flags reflex_thrash and drown_repeat bursts automatically in auditRunDir', () => {
    const dir = makeTmpDir();
    const base = Date.parse('2026-12-21T12:00:00.000Z');
    const lines: string[] = [];
    for (let i = 0; i < 7; i++) {
      const ts = new Date(base + i * 5000).toISOString();
      lines.push(`${ts} [reflex] lava: magma underfoot: crouching off it to -1 39 32`);
    }
    for (let i = 0; i < 4; i++) {
      const ts = new Date(base + i * 10000).toISOString();
      lines.push(`${ts} [reflex] drowning: took over`);
      lines.push(`${ts} [reflex] drowning: released`);
    }
    fs.writeFileSync(path.join(dir, 'plan.log'), lines.join('\n') + '\n');
    const report = auditRunDir(dir);
    expect(report.metrics.reflexThrashCount).toBe(7);
    expect(report.metrics.drownBurstMax).toBe(4);
    expect(report.gateFailures.some((f) => f.rule === 'reflex_thrash')).toBe(true);
    expect(report.gateFailures.some((f) => f.rule === 'drown_repeat')).toBe(true);
  });

  it('excludes active furnace smelting windows from offline stationary_gt_120s detection', () => {
    const dir = makeTmpDir();
    const base = Date.parse('2026-12-21T12:28:57.000Z');
    const logLines = [
      `${new Date(base).toISOString()} [obtain]   13 cooked_beef: use_station {"station":"furnace","input":"beef","count":13}`,
      `${new Date(base + 140_000).toISOString()} [obtain]   3 cooked_porkchop: use_station {"station":"furnace","input":"porkchop","count":3}`,
      `${new Date(base + 190_000).toISOString()} [plan] step 4 -> done: Obtained 16 meals.`,
    ];
    fs.writeFileSync(path.join(dir, 'plan.log'), logLines.join('\n') + '\n');
    const tlLines: string[] = [];
    for (let s = 0; s <= 190; s += 10) {
      tlLines.push(snap(new Date(base + s * 1000).toISOString(), [-23.5, 75.4, 220.7]));
    }
    fs.writeFileSync(path.join(dir, 'timeline.ndjson'), tlLines.join('\n') + '\n');
    const smeltingReport = auditRunDir(dir);
    expect(smeltingReport.gateFailures.some((f) => f.rule === 'stationary_gt_120s')).toBe(false);

    // Without smelting, the same stationary window must still trip stationary_gt_120s.
    const idleDir = makeTmpDir();
    fs.writeFileSync(path.join(idleDir, 'plan.log'), `${new Date(base).toISOString()} [plan] step 1/1: explore_for {"target":"fortress"}\n`);
    fs.writeFileSync(path.join(idleDir, 'timeline.ndjson'), tlLines.join('\n') + '\n');
    const idleReport = auditRunDir(idleDir);
    expect(idleReport.gateFailures.some((f) => f.rule === 'stationary_gt_120s')).toBe(true);
  });

  it('flags long sealed shelter until-morning waits as night wait waste', () => {
    const dir = makeTmpDir();
    const base = Date.parse('2026-12-23T12:26:08.000Z');
    fs.writeFileSync(
      path.join(dir, 'plan.log'),
      [
        `${new Date(base).toISOString()} [plan] step 7/17: shelter {"until":"morning"}`,
        `${new Date(base + 383_000).toISOString()} [plan] step 7 -> done: Sealed in, waited until morning.`,
      ].join('\n') + '\n',
    );
    const report = auditRunDir(dir);
    expect(report.metrics.nightWaitCount).toBe(1);
    expect(report.metrics.nightWaitMs).toBe(383_000);
    expect(report.findings.some((f) => /Night wait waste/i.test(f))).toBe(true);
    expect(report.gateFailures.some((f) => f.rule === 'stationary_gt_120s')).toBe(false);
  });

  it('flags fatal falls occurring within 30s of a ledge stop or high-drop bridge', () => {
    const dir = makeTmpDir();
    const base = Date.parse('2026-12-23T12:57:07.000Z');
    fs.writeFileSync(
      path.join(dir, 'plan.log'),
      [
        `${new Date(base).toISOString()} [reflex] ledge: stopped at a drop ahead at (112, 80, 29)`,
        `${new Date(base + 11_000).toISOString()} [death] respawned at 213.5 67 533.5; cause: dragonai fell from a high place`,
      ].join('\n') + '\n',
    );
    const report = auditRunDir(dir);
    expect(report.metrics.postLedgeFalls).toBe(1);
    expect(report.gateFailures.some((f) => f.rule === 'post_ledge_fall')).toBe(true);
  });

  it('flags low hunt yield when an ender_pearl or blaze_rod obtain step runs >= 8m for <= 2 items', () => {
    const dir = makeTmpDir();
    const base = Date.parse('2026-12-23T12:54:32.000Z');
    fs.writeFileSync(
      path.join(dir, 'plan.log'),
      [
        `${new Date(base).toISOString()} [plan] step 1/1: obtain {"item":"ender_pearl","count":14}`,
        `${new Date(base + 600_000).toISOString()} [plan] step 1 -> partial (interrupted): got 1 of 14`,
      ].join('\n') + '\n',
    );
    fs.writeFileSync(
      path.join(dir, 'timeline.ndjson'),
      [
        JSON.stringify({ at: new Date(base + 1000).toISOString(), kind: 'snapshot', player: { name: 'dragonai', online: true, pos: [20, 55, -85], dimension: 'minecraft:the_nether', items: {}, equipment: {} } }),
        JSON.stringify({ at: new Date(base + 590_000).toISOString(), kind: 'snapshot', player: { name: 'dragonai', online: true, pos: [24, 55, -86], dimension: 'minecraft:the_nether', items: { ender_pearl: 1 }, equipment: {} } }),
      ].join('\n') + '\n',
    );
    const report = auditRunDir(dir);
    expect(report.metrics.lowHuntYields).toHaveLength(1);
    expect(report.findings.some((f) => /Low hunt yield/i.test(f))).toBe(true);
  });

  it('flags premature explore_for exits far below maxDistance before the time cap', () => {
    const dir = makeTmpDir();
    const base = Date.parse('2026-12-23T13:08:19.000Z');
    fs.writeFileSync(
      path.join(dir, 'plan.log'),
      [
        `${new Date(base).toISOString()} [plan] step 1/2: explore_for {"target":"fortress","maxDistance":1024}`,
        `${new Date(base + 661_000).toISOString()} [plan] step 1 -> failed (not_found_nearby): No nether_fortress found: searched in a spiral, up to about 260 blocks from the start (limit 1024), walking 158 blocks.`,
      ].join('\n') + '\n',
    );
    const report = auditRunDir(dir);
    expect(report.findings.some((f) => /Premature exploration exit/i.test(f))).toBe(true);
  });

  it('does not flag reflex_thrash when ledge stops advance across distinct 10m bridge segments', () => {
    const dir = makeTmpDir();
    const base = Date.parse('2026-12-23T14:16:00.000Z');
    const lines = [300, 311, 322, 336, 347, 360].map(
      (x, i) => `${new Date(base + i * 8000).toISOString()} [reflex] ledge: stopped at a drop ahead at (${x}, 89, -28)`,
    );
    fs.writeFileSync(path.join(dir, 'plan.log'), lines.join('\n') + '\n');
    const report = auditRunDir(dir);
    expect(report.gateFailures.some((f) => f.rule === 'reflex_thrash')).toBe(false);
  });

  it('does not flag reflex_thrash when breath rim step-aways advance across distinct 10m cells', () => {
    const dir = makeTmpDir();
    const base = Date.parse('2026-12-23T14:20:40.000Z');
    const lines = [36, 24, 12, 0, -12, -24].map(
      (z, i) => `${new Date(base + i * 8000).toISOString()} [reflex] breath: beside a drop with a mob about: stepping away to -22 58 ${z}`,
    );
    fs.writeFileSync(path.join(dir, 'plan.log'), lines.join('\n') + '\n');
    const report = auditRunDir(dir);
    expect(report.gateFailures.some((f) => f.rule === 'reflex_thrash')).toBe(false);
  });

  it('excludes nested shelter waiting_for_morning windows from both watchdog and offline stationary audit', async () => {
    const { detectIntentionalExclusion } = await import('../../src/harness/heartbeat_watchdog.js');
    expect(
      detectIntentionalExclusion({
        skillStack: ['obtain', 'shelter'],
        activeStep: { index: 8, total: 17, skill: 'obtain', args: { item: 'food', count: 8 }, startedAt: '2026-12-23T15:05:00Z', startedAtMs: 0 },
        lastLogLines: [
          '2026-12-23T15:07:20Z [shelter] sealed in at 340,63,695 after 1 block(s)',
          '2026-12-23T15:07:20Z [shelter] waiting_for_morning (time of day 14240)',
        ],
      }),
    ).toBe('sleep');
    expect(
      detectIntentionalExclusion({
        skillStack: ['obtain', 'shelter'],
        activeStep: { index: 8, total: 17, skill: 'obtain', args: { item: 'food', count: 8 }, startedAt: '2026-12-23T15:05:00Z', startedAtMs: 0 },
        lastLogLines: [
          '2026-12-23T15:07:20Z [shelter] waiting_for_morning (time of day 14240)',
          '2026-12-23T15:14:00Z [shelter] wait_done (morning; time of day 0)',
        ],
      }),
    ).toBeNull();

    const dir = makeTmpDir();
    const base = Date.parse('2026-12-23T15:07:20.000Z');
    fs.writeFileSync(
      path.join(dir, 'plan.log'),
      [
        `${new Date(base - 10_000).toISOString()} [plan] step 8/17: obtain {"item":"food","count":8}`,
        `${new Date(base).toISOString()} [shelter] waiting_for_morning (time of day 14240)`,
        `${new Date(base + 180_000).toISOString()} [shelter] wait_done (morning; time of day 0)`,
      ].join('\n') + '\n',
    );
    const tlLines: string[] = [];
    for (let s = 0; s <= 180; s += 10) {
      tlLines.push(snap(new Date(base + s * 1000).toISOString(), [340.3, 63.0, 695.3]));
    }
    fs.writeFileSync(path.join(dir, 'timeline.ndjson'), tlLines.join('\n') + '\n');
    const report = auditRunDir(dir);
    expect(report.gateFailures.some((f) => f.rule === 'stationary_gt_120s')).toBe(false);
  });

  it('flags reflex_cycle_thrash when one reflex takes over >= 8x within 15s', async () => {
    const { shouldApplyEatBackoff } = await import('../../src/reflexes/guard.js');
    expect(shouldApplyEatBackoff(250, 14, 14)).toBe(true);
    expect(shouldApplyEatBackoff(1600, 14, 14)).toBe(false);
    expect(shouldApplyEatBackoff(400, 14, 20)).toBe(false);

    const dir = makeTmpDir();
    const base = Date.parse('2026-12-24T07:59:35.000Z');
    const lines: string[] = [];
    for (let i = 0; i < 10; i++) {
      lines.push(`${new Date(base + i * 500).toISOString()} [reflex] eat: took over`);
      lines.push(`${new Date(base + i * 500 + 300).toISOString()} [reflex] eat: released`);
    }
    fs.writeFileSync(path.join(dir, 'plan.log'), lines.join('\n') + '\n');
    const report = auditRunDir(dir);
    expect(report.metrics.reflexCycleThrashCount).toBe(10);
    expect(report.gateFailures.some((f) => f.rule === 'reflex_cycle_thrash')).toBe(true);
  });
});
