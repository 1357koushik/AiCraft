import { describe, expect, it, afterEach } from 'vitest';
import { readFileSync } from 'node:fs';
import {
  canPreemptReflex,
  ReflexSignals,
  ReflexStateMachine,
  selectReflexState,
} from '../../src/reflexes/state_machine.js';
import { ExploreMetricsTracker } from '../../src/skills/explore_metrics.js';
import { setTimelineSink } from '../../src/utils/timeline_sink.js';
import { isCraftOnlyWood, woodOf } from '../../src/skills/obtain_deps.js';
import { mushroomPairCap, shouldSearchOverworldMushrooms } from '../../src/skills/obtain_food.js';
import { BotTimeoutError, withTimeout } from '../../src/utils/bot_timeout.js';

afterEach(() => {
  setTimelineSink(null);
});

const baseSignals = (over: Partial<ReflexSignals> = {}): ReflexSignals => ({
  inLava: false,
  underwater: false,
  oxygenLevel: 20,
  hurtRecentlyUnderwater: false,
  explosiveEmergency: false,
  health: 20,
  food: 20,
  threatNear: false,
  fleeEnterHealth: 12,
  cornered: false,
  shieldNeeded: false,
  canEat: true,
  ...over,
});

describe('reflex priority state machine with hysteresis', () => {
  it('orders survival emergencies strictly above combat and eating', () => {
    expect(selectReflexState('idle', baseSignals({ inLava: true, underwater: true, explosiveEmergency: true, threatNear: true }))).toBe('lava');
    expect(selectReflexState('idle', baseSignals({ underwater: true, oxygenLevel: 12, explosiveEmergency: true }))).toBe('drowning');
    expect(selectReflexState('idle', baseSignals({ explosiveEmergency: true, threatNear: true }))).toBe('explosive');
  });

  it('uses hysteresis bands so flee/fight, drowning, and eating do not oscillate', () => {
    // Drowning enters below 15, stays until oxygen recovers to 18.
    expect(selectReflexState('idle', baseSignals({ underwater: true, oxygenLevel: 15 }))).toBe('idle');
    expect(selectReflexState('idle', baseSignals({ underwater: true, oxygenLevel: 14 }))).toBe('drowning');
    expect(selectReflexState('drowning', baseSignals({ underwater: true, oxygenLevel: 16 }))).toBe('drowning');
    expect(selectReflexState('drowning', baseSignals({ underwater: true, oxygenLevel: 18 }))).toBe('idle');

    // Flee enters at <= 12 HP, stays in flee at 13 HP (+2 HP margin), exits back to fight at 14 HP.
    expect(selectReflexState('fight', baseSignals({ threatNear: true, health: 12 }))).toBe('flee');
    expect(selectReflexState('flee', baseSignals({ threatNear: true, health: 13 }))).toBe('flee');
    expect(selectReflexState('flee', baseSignals({ threatNear: true, health: 14 }))).toBe('fight');

    // Eat enters at <= 14 food, stays until 19 food.
    expect(selectReflexState('idle', baseSignals({ food: 15 }))).toBe('idle');
    expect(selectReflexState('idle', baseSignals({ food: 14 }))).toBe('eat');
    expect(selectReflexState('eat', baseSignals({ food: 17 }))).toBe('eat');
    expect(selectReflexState('eat', baseSignals({ food: 19 }))).toBe('idle');
  });

  it('enforces strict single-owner priority leasing', () => {
    const fsm = new ReflexStateMachine();
    expect(fsm.tryAcquire('fight')).toBe(true);
    expect(fsm.tryAcquire('eat')).toBe(false); // lower priority refused
    expect(fsm.tryAcquire('lava')).toBe(true); // higher priority preempts
    expect(canPreemptReflex('lava', 'fight')).toBe(false);
    fsm.release('lava');
    expect(fsm.state).toBe('idle');
  });

  it('wires ReflexStateMachine.step live in guard.ts and routes emergency guards through preemption and runAsReflex', () => {
    const guardSrc = readFileSync('src/reflexes/guard.ts', 'utf8');
    expect(guardSrc).toMatch(/fsm\.step\(/);
    expect(guardSrc).toMatch(/canPreemptReflex\(body\.reason,/);
    expect(guardSrc).toMatch(/fsmStep\.next === 'drowning'/);
    expect(guardSrc).toMatch(/fsmStep\.next === 'flee'/);
    expect(guardSrc).toMatch(/fsmStep\.next === 'eat'/);

    for (const file of ['src/reflexes/breath_guard.ts', 'src/reflexes/fall_guard.ts', 'src/reflexes/void_guard.ts']) {
      const src = readFileSync(file, 'utf8');
      expect(src, `${file} must check canPreemptReflex`).toMatch(/canPreemptReflex\(body\.reason,/);
      expect(src, `${file} must wrap actions in body.runAsReflex`).toMatch(/body\.runAsReflex\(/);
    }

    expect(canPreemptReflex('void', 'fall')).toBe(false);
    expect(canPreemptReflex('fall', 'breath')).toBe(false);
    expect(canPreemptReflex('fire', 'lava')).toBe(true);
    expect(canPreemptReflex('eat', 'void')).toBe(true);
  });
});

describe('explore_for structured metrics sink', () => {
  it('computes reach delta per minute, chasm rejections, skipped legs, and breakout outcomes and emits to timeline sink', () => {
    const emitted: Record<string, unknown>[] = [];
    setTimelineSink((entry) => emitted.push(entry));

    const tracker = new ExploreMetricsTracker('nether_fortress', 'minecraft:the_nether', 1000);
    tracker.recordChasmSkip();
    tracker.recordLeg(true);
    tracker.recordLeg(false);
    tracker.recordBreakout(false);
    tracker.recordBreakout(true);

    const snap = tracker.snapshot(240, 120, 'found', 121_000);
    expect(snap.elapsedSec).toBe(120);
    expect(snap.reachDeltaPerMin).toBe(60);
    expect(snap.chasmRejections).toBe(1);
    expect(snap.skippedLegs).toBe(1);
    expect(snap.breakoutAttempts).toBe(2);
    expect(snap.breakoutGains).toBe(1);
    expect(snap.okLegs).toBe(1);
    expect(snap.failedLegs).toBe(1);

    tracker.emit(240, 120, 'found');
    expect(emitted.length).toBe(1);
    expect(emitted[0].kind).toBe('explore_metrics');
    expect(emitted[0].chasmRejections).toBe(1);
    expect(emitted[0].outcome).toBe('found');
  });
});

describe('extracted obtain modules and centralized bot_timeout', () => {
  it('preserves extracted obtain_deps and obtain_food helper contracts', () => {
    expect(woodOf('stripped_birch_wood')).toBe('birch');
    expect(isCraftOnlyWood('oak_wood')).toBe(true);
    expect(isCraftOnlyWood('oak_log')).toBe(false);
    expect(shouldSearchOverworldMushrooms(false, false, false, 4, true)).toBe(true);
    expect(shouldSearchOverworldMushrooms(false, false, false, 8, true)).toBe(false);
    expect(mushroomPairCap(5, 2)).toBe(2);
  });

  it('rejects hanging operations with structured BotTimeoutError', async () => {
    let caught: unknown;
    try {
      await withTimeout('mount', new Promise(() => undefined), 15, 'oak_boat');
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(BotTimeoutError);
    expect((caught as BotTimeoutError).op).toBe('mount');
    expect((caught as BotTimeoutError).timeoutMs).toBe(15);
    expect((caught as BotTimeoutError).message).toContain('oak_boat');
  });

  it('crafts a reusable stone_axe upfront even on 1-log chops when stone, table, and wood are ready', async () => {
    const { shouldCraftStoneAxeUpfront } = await import('../../src/skills/chop_tree.js');
    expect(shouldCraftStoneAxeUpfront({ cobblestone: 20, crafting_table: 1, oak_planks: 2 }, false)).toBe(true);
    expect(shouldCraftStoneAxeUpfront({ cobblestone: 20, oak_log: 1 }, true)).toBe(true);
    expect(shouldCraftStoneAxeUpfront({ cobblestone: 20, stick: 2 }, true)).toBe(true);
    expect(shouldCraftStoneAxeUpfront({ stone_axe: 1, cobblestone: 20, oak_planks: 4 }, true)).toBe(false);
    expect(shouldCraftStoneAxeUpfront({ cobblestone: 2, oak_planks: 4 }, true)).toBe(false);
    expect(shouldCraftStoneAxeUpfront({ cobblestone: 20, oak_planks: 4 }, false)).toBe(false);
  });

  it('cools down failed rim targets in breath_guard and throttles ledge stop logs', () => {
    const breathSrc = readFileSync('src/reflexes/breath_guard.ts', 'utf8');
    expect(breathSrc).toMatch(/recentRimCells\.set\(`\$\{c\.x\},\$\{c\.y\},\$\{c\.z\}`/);
    expect(breathSrc).toMatch(/lastRimLogAt/);
    const guardSrc = readFileSync('src/reflexes/guard.ts', 'utf8');
    expect(guardSrc).toMatch(/now - lastLedgeLog > 10000/);
    expect(guardSrc).toMatch(/!candidates\.length \|\| hitCount >= 2/);
    expect(guardSrc).toMatch(/lastMagmaLogAt/);
    expect(guardSrc).toMatch(/Date\.now\(\) - drySince >= 400/);
    const exploreSrc = readFileSync('src/skills/explore_for.ts', 'utf8');
    expect(exploreSrc).toMatch(/\[explore_for\] plateau breakout seg/);
  });
});
