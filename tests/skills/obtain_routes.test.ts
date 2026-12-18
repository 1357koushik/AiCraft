import { describe, it, expect, vi } from 'vitest';
import { z } from 'zod';
import { Vec3 } from 'vec3';

/**
 * obtain is driven against a fake world: every sub-skill it calls (chop, craft, mine) changes the fake inventory the
 * way the game would, using the real recipe data. What is checked is the route obtain plans, step by step.
 */
const world = vi.hoisted(() => ({ inv: new Map<string, number>(), calls: [] as string[], minedWith: [] as string[] }));

const fakeSkill = (name: string, run: (a: any) => void) => ({
  name,
  summary: name,
  args: z.any(),
  check: () => ({ ok: true as const }),
  run: async (_ctx: any, a: any) => {
    world.calls.push(`${name} ${a.item ?? a.block ?? a.log ?? ''} ${a.count ?? ''}`.trim());
    run(a);
    return { status: 'done' as const, message: 'ok', evidence: [] };
  },
});
const add = (k: string, n: number) => world.inv.set(k, (world.inv.get(k) ?? 0) + n);
const take = (names: string[], n: number) => {
  for (const k of names) {
    const m = Math.min(n, world.inv.get(k) ?? 0);
    if (m) world.inv.set(k, (world.inv.get(k) ?? 0) - m);
    n -= m;
  }
  if (n > 0) throw new Error(`fake craft: short ${n} of ${names[0]}`);
};

vi.mock('../../src/skills/chop_tree.js', () => ({ chopTreeSkill: fakeSkill('chop_tree', (a) => add(a.log ?? 'oak_log', a.count)) }));
vi.mock('../../src/skills/mine.js', () => ({
  mineSkill: fakeSkill('mine', (a) => {
    world.minedWith.push([...world.inv.keys()].filter((k) => k.endsWith('_pickaxe') && world.inv.get(k)! > 0).join(','));
    add(a.block === 'stone' ? 'cobblestone' : a.block, a.count);
  }),
}));
vi.mock('../../src/skills/craft.js', async () => {
  const { waysToGet } = await import('../../src/brain/requirements.js');
  return {
    craftSkill: fakeSkill('craft', (a) => {
      const way: any = waysToGet(a.item).find((w) => w.kind === 'craft');
      const times = Math.ceil(a.count / way.makes);
      for (const i of way.inputs) take(i.options ?? [i.item], i.count * times);
      add(a.item, way.makes * times);
    }),
  };
});

const { obtainSkill } = await import('../../src/skills/obtain.js');
const { runSkill } = await import('../../src/skills/contract.js');

function fakeBot(): any {
  const items = () => [...world.inv.entries()].filter(([, n]) => n > 0).map(([name, count], i) => ({ name, count, slot: 9 + i, type: i }));
  return {
    registry: { itemsByName: new Proxy({}, { get: (_t, k) => ({ name: k }) }) },
    inventory: {
      items,
      get slots() {
        const s: any[] = [];
        for (const it of items()) s[it.slot] = it;
        return s;
      },
    },
    entity: { position: new Vec3(0, 64, 0) },
    entities: {},
    // A forest and bare stone nearby; no crafting table placed.
    findBlock: ({ matching }: any) => {
      for (const name of ['oak_log', 'stone']) {
        const b = { name, position: new Vec3(5, 64, 5) };
        if (typeof matching === 'function' ? matching(b) : false) return b;
      }
      return null;
    },
  };
}

describe('obtain routes', () => {
  it('stone_sword route from empty inventory', async () => {
    world.inv.clear();
    world.calls.length = 0;
    world.minedWith.length = 0;
    const ctx = { bot: fakeBot(), signal: new AbortController().signal, log: () => undefined };
    const r = await runSkill(obtainSkill, ctx as any, { item: 'stone_sword', count: 1 });
    if (process.env.SHOW_ROUTE) console.log(world.calls.join(' | '));
    expect(r.status).toBe('done');
    expect(world.inv.get('stone_sword')).toBe(1);

    const first = (prefix: string) => world.calls.findIndex((c) => c.startsWith(prefix));
    // Logs first, then planks, the table, sticks and a wooden pickaxe, then cobblestone, and the sword last.
    expect(first('chop_tree')).toBe(0);
    expect(first('craft oak_planks')).toBeGreaterThan(first('chop_tree'));
    expect(first('craft crafting_table')).toBeGreaterThan(first('craft oak_planks'));
    expect(first('craft stick')).toBeGreaterThan(first('craft oak_planks'));
    expect(first('craft wooden_pickaxe')).toBeGreaterThan(first('craft crafting_table'));
    expect(first('mine stone')).toBeGreaterThan(first('craft wooden_pickaxe'));
    expect(world.calls.at(-1)).toBe('craft stone_sword 1');
    // Stone is only ever mined with the pickaxe in hand.
    expect(world.minedWith.every((p) => p.includes('wooden_pickaxe'))).toBe(true);
    // Nothing done twice over: one table, one pickaxe.
    expect(world.calls.filter((c) => c.startsWith('craft crafting_table'))).toHaveLength(1);
    expect(world.calls.filter((c) => c.startsWith('craft wooden_pickaxe'))).toHaveLength(1);
  });

  it('rejects empty-path arrived hops that are still far from the fortress brick target', async () => {
    const { reachedFortressHop } = await import('../../src/skills/obtain.js');
    expect(reachedFortressHop(true, 30)).toBe(false);
    expect(reachedFortressHop(true, 3.2)).toBe(true);
    expect(reachedFortressHop(false, 2)).toBe(false);
  });

  it('rests to 18 after spawner shelter when shelter ended at 14.5 health', async () => {
    const { needsSpawnerRest } = await import('../../src/skills/obtain.js');
    expect(needsSpawnerRest('done', 14.5)).toBe(true);
    expect(needsSpawnerRest('done', 18)).toBe(false);
    expect(needsSpawnerRest('failed', 19)).toBe(true);
  });

  it('requires standing near the spawner floor level rather than 4 blocks up on the roof', async () => {
    const { atSpawnerFloor } = await import('../../src/skills/obtain.js');
    const sp = { x: -156, y: 76, z: -136 };
    expect(atSpawnerFloor({ x: -154, y: 80, z: -134 }, sp)).toBe(false);
    expect(atSpawnerFloor({ x: -154, y: 76, z: -134 }, sp)).toBe(true);
    expect(atSpawnerFloor({ x: -146, y: 76, z: -136 }, sp)).toBe(false);
  });

  it('detects when the bot is out of food to heal at the spawner', async () => {
    const { outOfFoodToHeal } = await import('../../src/skills/obtain.js');
    expect(outOfFoodToHeal(6, 17)).toBe(true);
    expect(outOfFoodToHeal(6, 18)).toBe(false);
    expect(outOfFoodToHeal(15, 17)).toBe(false);
  });

  it('skips hunting endermen after a motionless walk and tunnel attempt', async () => {
    const { movedEnoughForEndermen } = await import('../../src/skills/obtain.js');
    expect(movedEnoughForEndermen(0, 0)).toBe(false);
    expect(movedEnoughForEndermen(3, 2)).toBe(false);
    expect(movedEnoughForEndermen(4, 0)).toBe(true);
    expect(movedEnoughForEndermen(0, 4)).toBe(true);
  });

  it('finds a safe roof cell to drop onto the spawner floor and refuses lava below', async () => {
    const { findRoofDropCell } = await import('../../src/skills/obtain.js');
    const spawner = { x: -156, y: 76, z: -136 };
    const feet = { x: -156, y: 80, z: -136 };
    const solid = { name: 'nether_bricks', boundingBox: 'block' };
    const air = { name: 'air', boundingBox: 'empty' };
    const room = (x: number, y: number, z: number) => {
      if (x === spawner.x && y === spawner.y && z === spawner.z) return { name: 'spawner', boundingBox: 'block' };
      if (y === 79 || y === 75) return solid;
      return air;
    };
    const cell = findRoofDropCell(room as any, feet, spawner);
    expect(cell).toEqual({ x: -157, z: -136, landY: 75 });
    const lavaRoom = (x: number, y: number, z: number) => (y === 75 ? { name: 'lava', boundingBox: 'empty' } : room(x, y, z));
    expect(findRoofDropCell(lavaRoom as any, feet, spawner)).toBeNull();
  });

  it('picks a safe spawner cell 2-3 blocks away with side walls and roof facing the spawner', async () => {
    const { chooseSpawnerCell } = await import('../../src/skills/obtain.js');
    const spawner = { x: -101, y: 60, z: 58 };
    const feet = { x: -101, y: 60, z: 55 };
    const platform = (x: number, y: number, z: number) => {
      if (y === 59 && Math.abs(x - spawner.x) <= 4 && Math.abs(z - spawner.z) <= 4) return { name: 'nether_bricks', boundingBox: 'block' };
      return { name: 'air', boundingBox: 'empty' };
    };
    const slot = chooseSpawnerCell(platform as any, feet, spawner);
    expect(slot).not.toBeNull();
    expect(slot!.cell).toEqual({ x: -101, y: 60, z: 55 });
    expect(slot!.openDir).toEqual({ dx: 0, dz: 1 });
    expect(slot!.blocks.some((b) => b.x === -101 && b.y === 62 && b.z === 55)).toBe(true);
    // The opening facing the spawner is left unblocked.
    expect(slot!.blocks.some((b) => b.x === -101 && b.z === 56)).toBe(false);
    // Rejects doorways whose floor directly beneath is open (stairwell drop).
    const dropDoor = (x: number, y: number, z: number) => {
      if (y === 59 && x === -101 && z === 56) return { name: 'air', boundingBox: 'empty' };
      return platform(x, y, z);
    };
    const fallback = chooseSpawnerCell(dropDoor as any, feet, spawner);
    expect(fallback?.cell).not.toEqual({ x: -101, y: 60, z: 55 });
  });

  it('skips overworld mushroom foraging when already well fed with no mushrooms nearby', async () => {
    const { shouldSearchOverworldMushrooms } = await import('../../src/skills/obtain.js');
    expect(shouldSearchOverworldMushrooms(true, false, false, 12, false)).toBe(true);
    expect(shouldSearchOverworldMushrooms(false, true, true, 12, false)).toBe(true);
    expect(shouldSearchOverworldMushrooms(false, false, false, 10, true)).toBe(false);
    expect(shouldSearchOverworldMushrooms(false, false, true, 10, true)).toBe(true);
    expect(shouldSearchOverworldMushrooms(false, false, false, 2, true)).toBe(true);
  });

  it('treats bark and stripped wood variants as craft-only, not natural trees', async () => {
    const { isCraftOnlyWood } = await import('../../src/skills/obtain.js');
    expect(isCraftOnlyWood('oak_wood')).toBe(true);
    expect(isCraftOnlyWood('stripped_oak_log')).toBe(true);
    expect(isCraftOnlyWood('stripped_oak_wood')).toBe(true);
    expect(isCraftOnlyWood('warped_hyphae')).toBe(true);
    expect(isCraftOnlyWood('oak_log')).toBe(false);
    expect(isCraftOnlyWood('birch_log')).toBe(false);
  });

  it('widens fortress brick hop search to 128 blocks when no brick is within 64', async () => {
    const { pickFortressHop } = await import('../../src/skills/obtain.js');
    const far = new Vec3(-62, 72, -69);
    const bot: any = {
      entity: { position: new Vec3(-15, 96, -5) },
      findBlocks: ({ maxDistance }: any) => (maxDistance >= 128 ? [far] : []),
      blockAt: (p: Vec3) => (p.y > 72 ? { name: 'air', boundingBox: 'empty' } : { name: 'nether_bricks', boundingBox: 'block' }),
    };
    expect(pickFortressHop(bot, 112, [bot.entity.position.clone()])).toEqual(far);
  });

  it('picks a level corridor brick for spawner healing retreat instead of below-platform drops', async () => {
    const { pickSpawnerRetreat } = await import('../../src/skills/obtain.js');
    const sp = new Vec3(-25, 77, 11);
    const low = new Vec3(-23, 61, 11);
    const level = new Vec3(-25, 76, -7);
    const bot: any = {
      entity: { position: new Vec3(-25, 77, 13) },
      registry: { blocksByName: { nether_bricks: { id: 112 } } },
      findBlocks: () => [low, level],
      blockAt: () => ({ name: 'air', boundingBox: 'empty' }),
    };
    const retreat = pickSpawnerRetreat(bot, sp, []);
    expect(retreat?.pos).toEqual(level);
    expect(retreat?.standingY).toBe(77);
  });

  it('requires standing inside the spawner cell before sealing its doorway', async () => {
    const { isCenteredInSpawnerCell, isInsideSpawnerCell } = await import('../../src/skills/obtain.js');
    const cell = { x: -25, y: 77, z: 13 };
    expect(isInsideSpawnerCell({ x: -24.5, y: 77, z: 13.5 }, cell)).toBe(true);
    expect(isInsideSpawnerCell({ x: -23.0, y: 77.6, z: 10.5 }, cell)).toBe(false);
    expect(isCenteredInSpawnerCell({ x: -24.5, y: 77, z: 13.5 }, cell)).toBe(true);
    expect(isCenteredInSpawnerCell({ x: -24.1, y: 77, z: 13.5 }, cell)).toBe(false);
  });

  it('caps the second mushroom half to what is already held of the first', async () => {
    const { mushroomPairCap } = await import('../../src/skills/obtain.js');
    expect(mushroomPairCap(16, 0)).toBe(0);
    expect(mushroomPairCap(16, 3)).toBe(3);
    expect(mushroomPairCap(4, 10)).toBe(4);
  });

  it('waits for overworld dusk for string when no spider is visible, and always for ender_pearl', async () => {
    const { shouldWaitOverworldDusk } = await import('../../src/skills/obtain.js');
    expect(shouldWaitOverworldDusk('ender_pearl', 'minecraft:overworld', true)).toBe(true);
    expect(shouldWaitOverworldDusk('string', 'minecraft:overworld', false)).toBe(true);
    expect(shouldWaitOverworldDusk('string', 'minecraft:overworld', true)).toBe(false);
    expect(shouldWaitOverworldDusk('string', 'minecraft:the_nether', false)).toBe(false);
  });

  it('finds the nearest different-shelf Enderman floor Y above NETHER_SAFE_Y (both below and above the bot)', async () => {
    const { nearestEndermanFloorY } = await import('../../src/skills/obtain.js');
    const botPos = { x: 118, y: 65, z: -129 };
    const mobs = [
      { name: 'enderman', isValid: true, position: { x: 120, y: 35, z: -130 } }, // below NETHER_SAFE_Y (40)
      { name: 'enderman', isValid: true, position: { x: 122, y: 64, z: -129 } }, // same level
      { name: 'enderman', isValid: true, position: { x: 130, y: 49, z: -132 } }, // closest valid lower shelf
      { name: 'enderman', isValid: true, position: { x: 140, y: 55, z: -140 } }, // farther
    ];
    expect(nearestEndermanFloorY(mobs, botPos)).toBe(49);
    // Low bot at y=34 looking up at warped forest plateau (seed 20261109).
    const lowMobs = [
      { name: 'enderman', isValid: true, position: { x: 18, y: 46, z: -85 } },
      { name: 'enderman', isValid: true, position: { x: 30, y: 69, z: -90 } },
    ];
    expect(nearestEndermanFloorY(lowMobs, { x: 18, y: 34, z: -85 })).toBe(46);
  });

  it('pillars up when digStairsUp stalls at 0 steps under a higher warped shelf', async () => {
    const { pillarFallbackHeight } = await import('../../src/skills/obtain.js');
    expect(pillarFallbackHeight(42, 78, 0, true, true)).toBe(12);
    expect(pillarFallbackHeight(42, 49, 0, true, true)).toBe(7);
    expect(pillarFallbackHeight(42, 45, 0, true, true)).toBe(0);
    expect(pillarFallbackHeight(42, 78, 2, true, true)).toBe(0);
    expect(pillarFallbackHeight(42, 78, 0, false, true)).toBe(0);
    expect(pillarFallbackHeight(42, 78, 0, true, false)).toBe(0);
  });
});
