import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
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

  it('keeps a timeout guard around bot.placeBlock in place.ts', () => {
    const src = read('src/skills/place.ts');
    const idx = src.indexOf('bot.placeBlock(');
    expect(idx).toBeGreaterThan(-1);
    const window = src.slice(Math.max(0, idx - 250), idx + 300);
    expect(window).toMatch(/Promise\.race/);
    expect(window).toMatch(/setTimeout/);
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

  it('keeps a timeout guard around bot.mount in boat.ts', () => {
    const src = read('src/skills/boat.ts');
    const idx = src.indexOf('bot.mount(');
    expect(idx).toBeGreaterThan(-1);
    const window = src.slice(Math.max(0, idx - 200), idx + 250);
    expect(window).toMatch(/Promise\.race/);
    expect(window).toMatch(/setTimeout/);
  });

  it('uses real underwater digTime flags and adaptive timeout in the drowning reflex', () => {
    const src = read('src/reflexes/guard.ts');
    expect(src).toMatch(/digTime\([^,]+,\s*false,\s*true,\s*notOnGround/);
    expect(src).toMatch(/drowningDigTimeoutMs\(/);
  });

  it('checks the full foot footprint for magma_block so edge overlaps crouch off instead of eat-looping', () => {
    const src = read('src/reflexes/guard.ts');
    expect(src).toMatch(/export function isStandingOnMagma\(/);
    expect(src).toMatch(/!isStandingOnMagma\(bot\)\s*&&\s*shouldEat\(/);
  });

  it('crafts a stone or wooden axe before chopping multiple logs when lacking an axe', async () => {
    const { preferredAxeToCraft } = await import('../../src/skills/chop_tree.js');
    expect(preferredAxeToCraft({ cobblestone: 3, dark_oak_log: 2 }, 3, true)).toBe('stone_axe');
    expect(preferredAxeToCraft({ cobblestone: 5, oak_planks: 6 }, 2, false)).toBe('stone_axe');
    expect(preferredAxeToCraft({ oak_planks: 5 }, 4, true)).toBe('wooden_axe');
    expect(preferredAxeToCraft({ stone_axe: 1, cobblestone: 10, oak_log: 4 }, 6, true)).toBeNull();
    expect(preferredAxeToCraft({ cobblestone: 10, oak_log: 2 }, 1, true)).toBeNull();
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
    expect(shouldRecoverPlacedBed(false, 'white_bed', 'done')).toBe(true);
    expect(shouldRecoverPlacedBed(true, 'white_bed', 'done')).toBe(false);
    expect(shouldRecoverPlacedBed(false, null, 'done')).toBe(false);
    expect(shouldRecoverPlacedBed(false, 'white_bed', 'partial')).toBe(false);

    const sleepSrc = read('src/skills/sleep.ts');
    expect(sleepSrc).toMatch(/shouldRecoverPlacedBed\(/);
    expect(sleepSrc).toMatch(/pickUpDrops\(/);

    const craftSrc = read('src/skills/craft.ts');
    expect(craftSrc).toMatch(/placedTable\?\.name === 'crafting_table'/);
    expect(craftSrc).toMatch(/pickUpDrops\(/);
  });

  it('keeps timeout guards around every bot.placeBlock and bot.mount call in core skills', () => {
    const files = [
      'src/skills/place.ts',
      'src/skills/use_station.ts',
      'src/skills/shelter.ts',
      'src/skills/sleep.ts',
      'src/skills/boat.ts',
    ];
    const missing: string[] = [];
    for (const rel of files) {
      const src = read(rel);
      const re = /bot\.(placeBlock|mount)\(/g;
      let m: RegExpExecArray | null;
      while ((m = re.exec(src))) {
        const win = src.slice(Math.max(0, m.index - 260), m.index + 320);
        if (!/Promise\.race/.test(win) || !/setTimeout/.test(win)) {
          missing.push(`${rel}: ${m[0]}`);
        }
      }
    }
    expect(missing, `Blocking Mineflayer calls without timeout guard:\n${missing.join('\n')}`).toEqual([]);
  });
});
