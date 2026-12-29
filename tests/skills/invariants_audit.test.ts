import { describe, expect, it } from 'vitest';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const root = process.cwd();
const read = (rel: string) => readFileSync(join(root, rel), 'utf8');

describe('gameplay invariant audits', () => {
  it('equips the fastest tool before direct bot.dig() calls in core digging skills', () => {
    const files: Array<{ path: string; pattern: RegExp }> = [
      { path: 'src/skills/obsidian.ts', pattern: /bot\.dig\(/g },
      { path: 'src/skills/obtain.ts', pattern: /bot\.dig\(/g },
      { path: 'src/skills/portal.ts', pattern: /bot\.dig\(/g },
      { path: 'src/skills/void_bridge.ts', pattern: /bot\.dig\(/g },
      { path: 'src/skills/dig_stairs.ts', pattern: /bot\.dig\(/g },
      { path: 'src/skills/hunt.ts', pattern: /bot\.dig\(/g },
      { path: 'src/skills/chop_tree.ts', pattern: /bot\.dig\(/g },
      { path: 'src/skills/craft.ts', pattern: /bot\.dig\(/g },
      { path: 'src/skills/use_station.ts', pattern: /bot\.dig\(/g },
    ];
    const equipRe = /equipFastest|bot\.equip\(|holdPickaxe|bestTool|bestAxe/;
    const missing: string[] = [];
    for (const { path, pattern } of files) {
      const lines = read(path).split(/\r?\n/);
      for (let i = 0; i < lines.length; i++) {
        if (!pattern.test(lines[i])) continue;
        pattern.lastIndex = 0;
        const context = lines.slice(Math.max(0, i - 10), i).join('\n');
        if (!equipRe.test(context)) missing.push(`${path}:${i + 1}: ${lines[i].trim()}`);
      }
    }
    expect(missing, `Direct bot.dig() calls without nearby tool equip:\n${missing.join('\n')}`).toEqual([]);
  });

  it('keeps a timeout guard around placeBlock in place.ts via bot_timeout', () => {
    const src = read('src/skills/place.ts');
    expect(src).toMatch(/placeBlockWithTimeout\(/);
    expect(src).not.toMatch(/bot\.placeBlock\(/);
  });

  it('checks bed crafting through shared craftWithTableDeps and sleeping before walling up in shelter.ts', () => {
    const src = read('src/skills/shelter.ts');
    const sleepIdx = src.indexOf('trySleepThroughNight(');
    const wallIdx = src.indexOf('runShelter(');
    expect(sleepIdx).toBeGreaterThan(-1);
    expect(wallIdx).toBeGreaterThan(-1);
    expect(sleepIdx).toBeLessThan(wallIdx);
    expect(src).toMatch(/craftableBedColor\(/);
    expect(src).toMatch(/craftWithTableDeps\(/);
    expect(src).toMatch(/item:\s*`?\$\{color\}_bed`?|target:\s*`\$\{color\}_bed`/);
    expect(src).not.toMatch(/runSkill\(craftSkill,[\s\S]{0,120}\.catch\(\(\) => undefined\)/);
  });

  it('crafts a boat through shared craftWithTableDeps from held planks or logs without swallowing errors', async () => {
    const { boatPlankItem, craftableBoatName } = await import('../../src/skills/boat.js');
    expect(craftableBoatName({ oak_planks: 5 })).toBe('oak_boat');
    expect(craftableBoatName({ spruce_planks: 4 })).toBeNull();
    expect(craftableBoatName({ birch_log: 2 })).toBe('birch_boat');
    expect(craftableBoatName({ oak_log: 1 })).toBeNull();
    expect(craftableBoatName({ crimson_planks: 8 })).toBeNull();
    expect(craftableBoatName({ bamboo_planks: 5 })).toBe('bamboo_raft');
    expect(boatPlankItem('oak_boat')).toBe('oak_planks');
    expect(boatPlankItem('dark_oak_boat')).toBe('dark_oak_planks');
    expect(boatPlankItem('bamboo_raft')).toBe('bamboo_planks');

    const src = read('src/skills/boat.ts');
    expect(src).toMatch(/craftWithTableDeps\(/);
    expect(src).not.toMatch(/runSkill\(craftSkill,[\s\S]{0,120}\.catch\(\(\) => undefined\)/);
  });

  it('does not abort Nether plateau exploration on the first breakout iteration', () => {
    const src = read('src/skills/explore_for.ts');
    expect(src).toMatch(/shouldAbortNetherStall\(/);
    expect(src).not.toMatch(/plateauStalls\s*>=\s*4\b/);
  });

  it('cools down unreachable overhead drops across pickUpDrops calls and resets if they move', async () => {
    const { Vec3 } = await import('vec3');
    const { dropRetryKey, isDropTooFarAfterWalk } = await import('../../src/skills/collect_drops.js');
    expect(dropRetryKey({ id: 3464, pos: new Vec3(-12.2, 79.1, 30.8) })).toBe('3464@-13,79,30');
    expect(dropRetryKey({ id: 3464, pos: new Vec3(-12.2, 75.1, 30.8) })).toBe('3464@-13,75,30');
    expect(isDropTooFarAfterWalk(new Vec3(-12, 75, 30), new Vec3(-12, 79, 30))).toBe(true);
    expect(isDropTooFarAfterWalk(new Vec3(-12, 75, 30), new Vec3(-12, 76, 31))).toBe(false);

    const src = read('src/skills/collect_drops.ts');
    expect(src).toMatch(/unreachableByBot\s*=\s*new WeakMap/);
    expect(src).toMatch(/isDropTooFarAfterWalk\(/);
  });

  it('raises shield after placing cover against a close blaze', async () => {
    const { shouldRaiseShieldAfterCover } = await import('../../src/reflexes/guard.js');
    expect(shouldRaiseShieldAfterCover('blaze', 2, true)).toBe(true);
    expect(shouldRaiseShieldAfterCover('blaze', 6, true)).toBe(true);
    expect(shouldRaiseShieldAfterCover('blaze', 7, true)).toBe(false);
    expect(shouldRaiseShieldAfterCover('blaze', 2, false)).toBe(false);
    expect(shouldRaiseShieldAfterCover('skeleton', 3, true)).toBe(false);

    const src = read('src/reflexes/guard.ts');
    expect(src).toMatch(/shouldRaiseShieldAfterCover\(/);
  });

  it('tracks direct health drops so drowning triggers even when oxygenLevel is stale or entityHurt returns early', () => {
    const src = read('src/reflexes/guard.ts');
    expect(src).toMatch(/lastHpDropAt/);
    expect(src).toMatch(/Math\.max\(lastHurtAt,\s*lastHpDropAt\)/);
  });

  it('keeps a timeout guard around mount in boat.ts via bot_timeout', () => {
    const src = read('src/skills/boat.ts');
    expect(src).toMatch(/mountWithTimeout\(/);
    expect(src).not.toMatch(/bot\.mount\(/);
  });

  it('uses real underwater digTime flags and adaptive timeout in the drowning reflex', () => {
    const src = read('src/reflexes/guard.ts');
    expect(src).toMatch(/digTime\([^,]+,\s*false,\s*true,\s*notOnGround/);
    expect(src).toMatch(/drowningDigTimeoutMs\(/);
  });

  it('checks the full foot footprint for magma_block so edge overlaps crouch off instead of eat-looping', () => {
    const src = read('src/reflexes/guard.ts');
    expect(src).toMatch(/export function isStandingOnMagma\(/);
    expect(src).toMatch(/!isStandingOnMagma\(bot\)\s*&&\s*!threatOrRanged\s*&&\s*\(fsmStep\.next === 'eat' \|\| shouldEat\(/);
  });

  it('crafts a stone or wooden axe before chopping multiple logs when lacking an axe', async () => {
    const { preferredAxeToCraft, maxLogsBeforeAxeCraft } = await import('../../src/skills/chop_tree.js');
    expect(preferredAxeToCraft({ cobblestone: 3, dark_oak_log: 2 }, 3, true)).toBe('stone_axe');
    expect(preferredAxeToCraft({ cobblestone: 5, oak_planks: 6 }, 2, false)).toBe('stone_axe');
    expect(preferredAxeToCraft({ oak_planks: 5 }, 4, true)).toBe('wooden_axe');
    expect(preferredAxeToCraft({ stone_axe: 1, cobblestone: 10, oak_log: 4 }, 6, true)).toBeNull();
    expect(preferredAxeToCraft({ cobblestone: 10, oak_log: 2 }, 1, true)).toBeNull();
    expect(maxLogsBeforeAxeCraft({ cobblestone: 73 }, 3)).toBe(1);
    expect(maxLogsBeforeAxeCraft({ cobblestone: 73, stone_axe: 1 }, 3)).toBe(3);
    expect(maxLogsBeforeAxeCraft({ cobblestone: 1 }, 3)).toBe(3);
    const src = read('src/skills/chop_tree.ts');
    expect(src).toMatch(/preferredAxeToCraft\(/);
  });

  it('places blast-resistant cover against a charging ghast when trapped on a Nether rim', async () => {
    const { pickGhastCoverCell } = await import('../../src/reflexes/breath_guard.js');
    const blockAt = (x: number, y: number, z: number) =>
      y === 80 && x >= 117 && x <= 119 && z === 63 ? { name: 'netherrack', boundingBox: 'block' } : { name: 'air', boundingBox: 'empty' };
    expect(pickGhastCoverCell(blockAt, { x: 118, y: 81, z: 63 }, { x: 130, z: 63 })).toEqual({
      anchor: { x: 119, y: 80, z: 63 },
      target: { x: 119, y: 81, z: 63 },
    });
    const src = read('src/reflexes/breath_guard.ts');
    expect(src).toMatch(/pickGhastCoverCell\(/);
  });

  it('recovers a self-placed furnace once smelting completes and no sibling raw inputs remain', async () => {
    const { shouldRecoverPlacedFurnace } = await import('../../src/skills/use_station.js');
    expect(shouldRecoverPlacedFurnace('furnace', 'done', {}, 'beef')).toBe(true);
    expect(shouldRecoverPlacedFurnace('furnace', 'done', { porkchop: 3 }, 'beef')).toBe(false);
    expect(shouldRecoverPlacedFurnace('furnace', 'done', {}, 'raw_iron')).toBe(true);
    expect(shouldRecoverPlacedFurnace('furnace', 'done', { raw_gold: 2 }, 'raw_iron')).toBe(false);
    expect(shouldRecoverPlacedFurnace('furnace', 'partial', {}, 'beef')).toBe(false);
    expect(shouldRecoverPlacedFurnace('stonecutter', 'done', {}, 'cobblestone')).toBe(false);
  });

  it('behavior: craftWithTableDeps runs planks -> crafting_table -> planks -> target for beds and boats and logs failures', async () => {
    const { craftWithTableDeps } = await import('../../src/skills/craft_deps.js');
    const logs: string[] = [];
    const inv: Record<string, number> = { oak_log: 3, white_wool: 3 };
    let hasTable = false;
    const called: Array<{ item: string; count: number }> = [];
    const ctx: any = { bot: {}, signal: new AbortController().signal, log: (l: string) => logs.push(l) };

    const bedRes = await craftWithTableDeps(ctx, {
      label: 'shelter',
      target: 'white_bed',
      count: 1,
      plankItem: '#planks',
      minPlanks: 3,
      havePlanks: (c) => c.oak_planks ?? 0,
      haveTablePlanks: (c) => c.oak_planks ?? 0,
      hasTable: () => hasTable,
      getCounts: () => inv,
      execCraft: async (_c, args) => {
        called.push(args);
        if (args.item === '#planks') inv.oak_planks = (inv.oak_planks ?? 0) + args.count;
        if (args.item === 'crafting_table') {
          inv.oak_planks = (inv.oak_planks ?? 0) - 4;
          hasTable = true;
        }
        return { status: 'done', message: `crafted ${args.item}`, evidence: [] };
      },
    });
    expect(bedRes.ok).toBe(true);
    expect(called.map((c) => c.item)).toEqual(['#planks', 'crafting_table', '#planks', 'white_bed']);

    // Error propagation & logging contract: never swallow craft failures silently.
    const boatLogs: string[] = [];
    const boatRes = await craftWithTableDeps(
      { bot: {}, signal: new AbortController().signal, log: (l: string) => boatLogs.push(l) } as any,
      {
        label: 'boat',
        target: 'oak_boat',
        plankItem: 'oak_planks',
        minPlanks: 5,
        havePlanks: () => 0,
        hasTable: () => false,
        getCounts: () => ({ oak_log: 2 }),
        execCraft: async (_c, args) => {
          if (args.item === 'oak_boat') return { status: 'failed', cause: 'missing_item', message: 'missing oak_planks', evidence: [] };
          return { status: 'done', message: 'ok', evidence: [] };
        },
      },
    );
    expect(boatRes.ok).toBe(false);
    expect(boatLogs.some((l) => l.includes('[boat] oak_boat failed (failed): missing oak_planks'))).toBe(true);
  });

  it('behavior: placed crafting_table and bed follow the same track-and-recover lifecycle as furnaces', async () => {
    const { shouldRecoverPlacedBed } = await import('../../src/skills/sleep.js');
    const {
      recordPlacedStation,
      findReusableTrackedStation,
      shouldRecoverStation,
      forgetTrackedStation,
      getTrackedStations,
    } = await import('../../src/skills/station_tracker.js');
    const { Vec3 } = await import('vec3');

    expect(shouldRecoverPlacedBed(false, 'white_bed', 'done')).toBe(true);
    expect(shouldRecoverPlacedBed(true, 'white_bed', 'done')).toBe(false);
    expect(shouldRecoverPlacedBed(false, null, 'done')).toBe(false);
    expect(shouldRecoverPlacedBed(false, 'white_bed', 'partial')).toBe(false);

    expect(shouldRecoverStation('crafting_table', 'done', {})).toBe(true);
    expect(shouldRecoverStation('white_bed', 'done', {})).toBe(true);
    expect(shouldRecoverStation('furnace', 'done', { porkchop: 2 }, 'beef')).toBe(false);
    expect(shouldRecoverStation('furnace', 'done', {}, 'beef')).toBe(true);

    const fakeBot: any = {
      entity: { position: new Vec3(0, 64, 0) },
      blockAt: (p: any) => (p.x === 2 && p.y === 64 && p.z === 0 ? { name: 'crafting_table' } : null),
    };
    recordPlacedStation(fakeBot, 'crafting_table', { x: 2, y: 64, z: 0 });
    expect(findReusableTrackedStation(fakeBot, 'crafting_table', 16)?.pos).toEqual(new Vec3(2, 64, 0));
    forgetTrackedStation(fakeBot, { x: 2, y: 64, z: 0 });
    expect(getTrackedStations(fakeBot, 'crafting_table')).toEqual([]);

    const sleepSrc = read('src/skills/sleep.ts');
    expect(sleepSrc).toMatch(/shouldRecoverPlacedBed\(/);
    expect(sleepSrc).toMatch(/recoverTrackedStation\(/);

    const craftSrc = read('src/skills/craft.ts');
    expect(craftSrc).toMatch(/recordPlacedStation\(/);
    expect(craftSrc).toMatch(/recoverTrackedStation\(/);

    const stationSrc = read('src/skills/use_station.ts');
    expect(stationSrc).toMatch(/recordPlacedStation\(/);
    expect(stationSrc).toMatch(/findReusableTrackedStation\(/);
    expect(stationSrc).toMatch(/recoverTrackedStation\(/);
  });

  it('behavior: recoverTrackedStation walks to a nearby drop, verifies +1 inventory gain, flags misses, and preserves staging beds', async () => {
    const {
      recordPlacedStation,
      recoverTrackedStation,
      shouldRecoverStation,
    } = await import('../../src/skills/station_tracker.js');
    const { emitTimelineEvent, setTimelineSink } = await import('../../src/utils/timeline_sink.js');
    const { Vec3 } = await import('vec3');

    // Staging respawn bed must not be recovered automatically.
    expect(shouldRecoverStation('white_bed', 'done', {}, undefined, 'staging')).toBe(false);
    expect(shouldRecoverStation('white_bed', 'done', {}, undefined, 'travel')).toBe(true);

    const events: Record<string, unknown>[] = [];
    setTimelineSink((e) => events.push(e));
    try {
      // Scenario 1: bed drops 4 blocks away; walking to it yields +1 inventory delta -> recovered.
      let bedBroken = false;
      let bedCount = 0;
      let walkedToDrop = false;
      const logs1: string[] = [];
      const bot1: any = {
        entity: { position: new Vec3(0, 64, 0) },
        blockAt: (p: any) => (!bedBroken && p.x === 2 && p.y === 64 && p.z === 0 ? { name: 'white_bed', position: new Vec3(2, 64, 0) } : { name: 'air' }),
        dig: async () => { bedBroken = true; },
        inventory: { items: () => (bedCount > 0 ? [{ name: 'white_bed', count: bedCount }] : []) },
        entities: {
          drop1: {
            name: 'item',
            isValid: true,
            position: new Vec3(6, 64, 0),
            getDroppedItem: () => ({ name: 'white_bed', count: 1 }),
          },
        },
      };
      recordPlacedStation(bot1, 'white_bed', { x: 2, y: 64, z: 0 }, 'travel');
      const ok = await recoverTrackedStation(
        { bot: bot1, signal: new AbortController().signal, log: (l: string) => logs1.push(l) },
        { x: 2, y: 64, z: 0 },
        'white_bed',
        [],
        {
          pickupFn: async () => { /* simulate initial sweep missing the far drop */ },
          walkToDropFn: async () => { walkedToDrop = true; bedCount = 1; },
        },
      );
      expect(walkedToDrop).toBe(true);
      expect(ok).toBe(true);
      expect(logs1.some((l) => l.includes('[station] recovered white_bed'))).toBe(true);
      expect(events.some((e) => e.kind === 'station_recovered' && e.delta === 1)).toBe(true);

      // Scenario 2: drop cannot be collected (count stays 0) -> returns false & emits recovery_missed.
      let tableBroken = false;
      const logs2: string[] = [];
      const bot2: any = {
        entity: { position: new Vec3(0, 64, 0) },
        blockAt: (p: any) => (!tableBroken && p.x === 1 && p.y === 64 && p.z === 0 ? { name: 'crafting_table', position: new Vec3(1, 64, 0) } : { name: 'air' }),
        dig: async () => { tableBroken = true; },
        inventory: { items: () => [] },
        entities: {},
      };
      recordPlacedStation(bot2, 'crafting_table', { x: 1, y: 64, z: 0 }, 'travel');
      const missed = await recoverTrackedStation(
        { bot: bot2, signal: new AbortController().signal, log: (l: string) => logs2.push(l) },
        { x: 1, y: 64, z: 0 },
        'crafting_table',
        [],
        { pickupFn: async () => undefined },
      );
      expect(missed).toBe(false);
      expect(logs2.some((l) => l.includes('[station] recovery_missed crafting_table'))).toBe(true);
      expect(events.some((e) => e.kind === 'station_recovery_missed' && e.station === 'crafting_table')).toBe(true);
      void emitTimelineEvent;
    } finally {
      setTimelineSink(null);
    }
  });

  it('scans all src/skills and src/reflexes files for raw unguarded bot.placeBlock/mount/consume/activateBlock calls', async () => {
    const { BotTimeoutError, withTimeout } = await import('../../src/utils/bot_timeout.js');
    await expect(withTimeout('placeBlock', new Promise(() => undefined), 20, 'test')).rejects.toBeInstanceOf(BotTimeoutError);

    const scanDirs = ['src/skills', 'src/reflexes'];
    const rawMissing: string[] = [];
    for (const dir of scanDirs) {
      for (const name of readdirSync(join(root, dir))) {
        if (!name.endsWith('.ts')) continue;
        const rel = `${dir}/${name}`;
        const lines = read(rel).split(/\r?\n/);
        for (let i = 0; i < lines.length; i++) {
          const line = lines[i];
          if (/^\s*(\/\/|\*|\/\*)/.test(line)) continue;
          if (/typeof\s+bot\.(placeBlock|mount|consume|activateBlock)\b/.test(line)) continue;
          if (/\bbot\.(placeBlock|mount|consume|activateBlock)\s*\(/.test(line)) {
            rawMissing.push(`${rel}:${i + 1}: ${line.trim()}`);
          }
        }
      }
    }
    expect(rawMissing, `Raw unguarded Mineflayer calls found across src/skills & src/reflexes:\n${rawMissing.join('\n')}`).toEqual([]);
  });

  it('never allows eat or fight to preempt void, fall, ledge, fire, or breath reflexes', async () => {
    const { canPreemptReflex, ReflexStateMachine } = await import('../../src/reflexes/state_machine.js');
    for (const emergency of ['void', 'fall', 'ledge', 'fire', 'breath'] as const) {
      expect(canPreemptReflex(emergency, 'eat'), `eat must not preempt ${emergency}`).toBe(false);
      expect(canPreemptReflex(emergency, 'fight'), `fight must not preempt ${emergency}`).toBe(false);
      const fsm = new ReflexStateMachine();
      expect(fsm.tryAcquire(emergency)).toBe(true);
      expect(fsm.tryAcquire('eat')).toBe(false);
      expect(fsm.tryAcquire('fight')).toBe(false);
      expect(fsm.state).toBe(emergency);
    }
  });

  it('rejects empty pathfinder noPath/timeout results in goTo and allows mine.ts drop pickup digging', () => {
    const worldSrc = read('src/skills/world.ts');
    expect(worldSrc).toMatch(/lastEmptyStatus/);
    expect(worldSrc).toMatch(/!sawGoalReached\s*&&\s*lastEmptyStatus/);
    const mineSrc = read('src/skills/mine.ts');
    expect(mineSrc).toMatch(/pickUpDrops\([\s\S]{0,200}canDig:\s*true/);
  });

  it('guards chop_tree digging with digWithTimeout and retries station drop recovery with digging in the overworld', () => {
    const chopSrc = read('src/skills/chop_tree.ts');
    expect(chopSrc).toMatch(/digWithTimeout\(/);
    expect(chopSrc).not.toMatch(/\bbot\.dig\s*\(/);
    const stSrc = read('src/skills/station_tracker.ts');
    expect(stSrc).toMatch(/!first\.ok[\s\S]{0,180}goTo\(ctx,\s*dropGoal[\s\S]{0,120},\s*true\)/);
  });

  it('escapes underground and moves off the same spot before retrying chop_tree for planks', () => {
    const obtainSrc = read('src/skills/obtain.ts');
    expect(obtainSrc).toMatch(/dug stairs up toward the sky for planks/);
    expect(obtainSrc).toMatch(/posBeforeExplore/);
  });

  it('emits periodic progress heartbeats from digStairsUp so long climbs do not trigger false log_stall aborts', () => {
    const src = read('src/skills/dig_stairs.ts');
    expect(src).toMatch(/\[dig_stairs\] climbing step/);
  });
});
