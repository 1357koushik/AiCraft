import { describe, it, expect, vi, beforeEach, beforeAll } from 'vitest';
import { Vec3 } from 'vec3';
import { z } from 'zod';

// obtain's route test replaces the two skills that touch the world; everything else is the real code.
const calls: Array<{ skill: string; args: any }> = [];
let fake: any = null;
vi.mock('../../src/skills/hunt.js', async (orig) => {
  const real: any = await orig();
  return {
    ...real,
    huntSkill: {
      name: 'hunt',
      summary: 'stub',
      args: z.any(),
      check: () => ({ ok: true }),
      run: async (_ctx: any, args: any) => {
        calls.push({ skill: 'hunt', args });
        const dropOf: Record<string, string> = { cow: 'beef', pig: 'porkchop', sheep: 'mutton', chicken: 'chicken' };
        if (args.item) fake.give(args.item, args.count ?? 3);
        else if (args.animal) fake.give(dropOf[args.animal] ?? args.animal, args.count ?? 1);
        return { status: 'done', message: 'stub hunt', evidence: [] };
      },
    },
  };
});
vi.mock('../../src/skills/use_station.js', () => ({
  burnTicks: (n: string) => (/_(log|planks)$/.test(n) ? 300 : n === 'stick' ? 100 : 0),
  useStationSkill: {
    name: 'use_station',
    summary: 'stub',
    args: z.any(),
    check: () => ({ ok: true }),
    run: async (_ctx: any, args: any) => {
      calls.push({ skill: 'use_station', args });
      fake.take(args.input, args.count);
      fake.give(`cooked_${args.input}`, args.count);
      return { status: 'done', message: 'stub smelt', evidence: [] };
    },
  },
}));

import { armorScore, planArmorUpgrades } from '../../src/reflexes/armor.js';
import { HUNTABLE, animalsDropping, isHuntTarget, mobsDropping, pickTargets } from '../../src/skills/hunt.js';
import { obtainSkill } from '../../src/skills/obtain.js';
import { buildRegistry } from '../../src/skills/registry.js';
import { parseEquipment } from '../../src/oracle/probe.js';
import { parseDataGetReply } from '../../src/oracle/snbt.js';
import { evaluateExpectations, hasExpectations, validateExpectations } from '../../src/oracle/expect.js';

const animal = (id: number, name: string, x: number, z: number, extra: Record<string, unknown> = {}) => ({ id, name, type: 'animal', position: new Vec3(x, 0, z), ...extra });

describe('armor ranking', () => {
  it('ranks by material and slot, netherite over diamond over iron over chainmail over golden over leather', () => {
    const order = ['netherite', 'diamond', 'iron', 'chainmail', 'golden', 'leather'];
    for (const kind of ['helmet', 'chestplate', 'leggings', 'boots'] as const) {
      const scores = order.map((m) => armorScore(`${m}_${kind}`, kind)!);
      for (let i = 1; i < scores.length; i++) expect(scores[i - 1]).toBeGreaterThan(scores[i]);
    }
  });

  it('knows turtle helmets, and rejects pumpkins, elytra, skulls and the wrong slot', () => {
    expect(armorScore('turtle_helmet', 'helmet')).toBeGreaterThan(armorScore('leather_helmet', 'helmet')!);
    expect(armorScore('turtle_helmet', 'helmet')).toBeLessThan(armorScore('iron_helmet', 'helmet')! + 1);
    for (const n of ['carved_pumpkin', 'elytra', 'zombie_head', 'shield', 'iron_ingot']) expect(armorScore(n, 'helmet')).toBeNull();
    expect(armorScore('iron_boots', 'helmet')).toBeNull();
  });
});

describe('armor upgrade plan', () => {
  const none = { head: undefined, torso: undefined, legs: undefined, feet: undefined };

  it('fills empty slots with the best piece held', () => {
    const plan = planArmorUpgrades(['iron_helmet', 'leather_helmet', 'iron_chestplate', 'iron_leggings', 'iron_boots', 'diamond_boots'], none);
    expect(plan).toEqual([
      { slot: 'head', item: 'iron_helmet' },
      { slot: 'torso', item: 'iron_chestplate' },
      { slot: 'legs', item: 'iron_leggings' },
      { slot: 'feet', item: 'diamond_boots' },
    ]);
  });

  it('replaces a worse piece, keeps an equal or better one', () => {
    const plan = planArmorUpgrades(['iron_boots', 'leather_helmet'], { head: 'iron_helmet', torso: undefined, legs: undefined, feet: 'leather_boots' });
    expect(plan).toEqual([{ slot: 'feet', item: 'iron_boots', replaces: 'leather_boots' }]);
  });

  it('never takes off an elytra, never wears a carved pumpkin, never replaces a worn pumpkin or skull', () => {
    expect(planArmorUpgrades(['iron_chestplate', 'carved_pumpkin'], { ...none, torso: 'elytra' })).toEqual([]);
    expect(planArmorUpgrades(['carved_pumpkin'], none)).toEqual([]);
    expect(planArmorUpgrades(['iron_helmet'], { ...none, head: 'carved_pumpkin' })).toEqual([]);
    expect(planArmorUpgrades(['iron_helmet'], { ...none, head: 'creeper_head' })).toEqual([]);
  });
});

describe('hunt targets', () => {
  it('lists only farm animals', () => {
    expect([...HUNTABLE]).toEqual(['cow', 'mooshroom', 'pig', 'sheep', 'chicken', 'rabbit', 'goat']);
    for (const n of ['cow', 'pig', 'sheep', 'chicken', 'rabbit', 'mooshroom']) expect(isHuntTarget(animal(1, n, 1, 1))).toBe(true);
    for (const n of ['player', 'villager', 'iron_golem', 'wolf', 'cat', 'parrot', 'horse', 'donkey', 'llama', 'zombie', 'axolotl']) expect(isHuntTarget(animal(1, n, 1, 1))).toBe(false);
  });

  it('skips goats unless named in the species list, players, babies, name-tagged and dead ones', () => {
    expect(isHuntTarget(animal(1, 'goat', 1, 1))).toBe(false);
    expect(isHuntTarget(animal(1, 'goat', 1, 1), ['goat'])).toBe(true);
    expect(isHuntTarget({ ...animal(1, 'cow', 1, 1), type: 'player', username: 'Cow' })).toBe(false);
    const meta = (i: number, v: unknown) => {
      const m: any[] = [];
      m[i] = v;
      return m;
    };
    expect(isHuntTarget(animal(1, 'cow', 1, 1, { metadata: meta(16, true) }))).toBe(false); // calf
    expect(isHuntTarget(animal(1, 'cow', 1, 1, { metadata: meta(16, false) }))).toBe(true);
    expect(isHuntTarget(animal(1, 'cow', 1, 1, { metadata: meta(2, { text: 'Bessie' }) }))).toBe(false); // name tag
    expect(isHuntTarget(animal(1, 'cow', 1, 1, { metadata: meta(2, { value: { text: 'Bessie' } }) }))).toBe(false);
    expect(isHuntTarget(animal(1, 'cow', 1, 1, { isValid: false }))).toBe(false);
  });

  it('maps drops to animals from the game data', () => {
    expect(animalsDropping('beef')).toEqual(['cow', 'mooshroom']);
    expect(animalsDropping('porkchop')).toEqual(['pig']);
    expect(animalsDropping('mutton')).toEqual(['sheep']);
    expect(animalsDropping('feather')).toEqual(['chicken']);
    expect(animalsDropping('bone')).toEqual([]);
  });

  it('picks the nearest target and spares the last two of a kind', () => {
    const me = new Vec3(0, 0, 0);
    const herd = [animal(1, 'cow', 10, 0), animal(2, 'cow', 5, 0), animal(3, 'cow', 20, 0), animal(4, 'cow', 7, 0), animal(5, 'pig', 2, 0), animal(6, 'villager', 1, 0)];
    const c = pickTargets(herd, ['cow'], me, me, 2, new Map(), 0, new Set());
    expect(c.targets.map((e) => e.id)).toEqual([2, 4, 1, 3]);
    expect(c.alive).toEqual({ cow: 4 });
    // After two are dead, only the spare two remain and nothing may be killed.
    const after = pickTargets(herd, ['cow'], me, me, 2, new Map(), 0, new Set([2, 4]));
    expect(after.targets).toEqual([]);
    expect(after.spared).toBe(2);
    expect(pickTargets(herd, ['cow'], me, me, 0, new Map(), 0, new Set([2, 4])).targets.map((e) => e.id)).toEqual([1, 3]);
  });

  it('ignores animals out of search range and ones put on the ignore list', () => {
    const me = new Vec3(0, 0, 0);
    const herd = [animal(1, 'cow', 60, 0), animal(2, 'cow', 4, 0), animal(3, 'cow', 5, 0), animal(4, 'cow', 6, 0)];
    expect(pickTargets(herd, ['cow'], me, me, 1, new Map(), 0, new Set()).targets.map((e) => e.id)).toEqual([2, 3, 4]);
    expect(pickTargets(herd, ['cow'], me, me, 1, new Map([[2, 100]]), 0, new Set()).targets.map((e) => e.id)).toEqual([3, 4]);
    // Respects custom radius around the hunt spot so spawner hunts do not chase blazes down corridors.
    expect(pickTargets([animal(1, 'blaze', 12, 0), animal(2, 'blaze', 25, 0)], ['blaze'], me, me, 0, new Map(), 0, new Set(), undefined, 16).targets.map((e) => e.id)).toEqual([1]);
  });
});

let realHunt: any;
beforeAll(async () => {
  realHunt = ((await vi.importActual('../../src/skills/hunt.js')) as any).huntSkill;
});

describe('hunt arguments and precondition', () => {
  const fakeBot = (entities: any[]) => ({ pathfinder: {}, registry: { itemsByName: { beef: {}, bone: {} }, entitiesByName: {} }, entity: { position: new Vec3(0, 0, 0) }, entities: Object.fromEntries(entities.map((e) => [e.id, e])) }) as any;
  const ctx = (bot: any) => ({ bot, signal: new AbortController().signal, log: () => undefined });

  it('is registered, needs an animal or an item, defaults spare to 2', () => {
    expect(buildRegistry().has('hunt')).toBe(true);
    expect(realHunt.args.safeParse({}).success).toBe(false);
    expect(realHunt.args.safeParse({ count: 2 }).success).toBe(false);
    expect(realHunt.args.parse({ item: 'beef', count: 3 }).spare).toBe(2);
    expect(realHunt.args.parse({ animal: 'cows' }).animal).toBe('cow');
  });

  it('refuses animals and items it must not hunt', async () => {
    const bot = fakeBot([]);
    expect((await realHunt.check(ctx(bot), realHunt.args.parse({ animal: 'villager' }))) as any).toMatchObject({ ok: false, cause: 'invalid_args' });
    expect((await realHunt.check(ctx(bot), realHunt.args.parse({ animal: 'wolf' }))) as any).toMatchObject({ ok: false, cause: 'invalid_args' });
    expect((await realHunt.check(ctx(bot), realHunt.args.parse({ item: 'diamond' }))) as any).toMatchObject({ ok: false, cause: 'invalid_args' });
  });

  it('finds the mob for a drop no farm animal gives: endermen for pearls, blazes for rods, farm animals first otherwise', () => {
    expect(mobsDropping('ender_pearl')).toEqual(['enderman']);
    expect(mobsDropping('blaze_rod')).toEqual(['blaze']);
    expect(mobsDropping('bone')).toContain('skeleton');
    expect(mobsDropping('beef')).toEqual(animalsDropping('beef'));
    expect(mobsDropping('diamond')).toEqual([]);
  });

  it('says not_found_nearby with a fix when there are none, and blocked when only the spare ones are around', async () => {
    const none = (await realHunt.check(ctx(fakeBot([])), realHunt.args.parse({ item: 'beef', count: 1 }))) as any;
    expect(none).toMatchObject({ ok: false, cause: 'not_found_nearby' });
    expect(none.fix).toMatch(/walk to where/);
    const two = (await realHunt.check(ctx(fakeBot([animal(1, 'cow', 3, 0), animal(2, 'cow', 4, 0)])), realHunt.args.parse({ item: 'beef', count: 1 }))) as any;
    expect(two).toMatchObject({ ok: false, cause: 'blocked' });
    expect(two.fix).toMatch(/spare/);
    const three = await realHunt.check(ctx(fakeBot([animal(1, 'cow', 3, 0), animal(2, 'cow', 4, 0), animal(3, 'cow', 5, 0)])), realHunt.args.parse({ item: 'beef', count: 1 }));
    expect(three).toEqual({ ok: true });
  });
});

describe('obtain goes through hunt for mob-only food', () => {
  beforeEach(() => {
    calls.length = 0;
    const slots: any[] = new Array(46).fill(null);
    const bot: any = {
      registry: { itemsByName: new Proxy({}, { get: () => ({}) }) },
      entity: { position: new Vec3(0, 0, 0), clone: () => 0 },
      inventory: {
        slots,
        selectedItem: null,
        items: () => slots.filter(Boolean),
      },
      currentWindow: null,
      findBlock: () => ({ position: new Vec3(1, 0, 1) }),
    };
    const add = (name: string, n: number) => {
      const have = slots.find((s, i) => s && s.name === name && i > 8);
      if (have) have.count += n;
      else {
        const i = slots.findIndex((s, idx) => idx > 8 && !s);
        slots[i] = { name, count: n, slot: i };
      }
    };
    fake = {
      bot,
      give: add,
      take: (name: string, n: number) => {
        const s = slots.find((x, i) => x && x.name === name && i > 8);
        s.count -= n;
        if (s.count <= 0) slots[s.slot] = null;
      },
    };
    add('coal', 2);
  });

  it('hunts the raw meat, then smelts it: cooked_beef end to end', async () => {
    const ctx = { bot: fake.bot, signal: new AbortController().signal, log: () => undefined };
    const out = await obtainSkill.run(ctx, obtainSkill.args.parse({ item: 'cooked_beef', count: 3 }));
    expect(out.status).toBe('done');
    expect(calls.map((c) => c.skill)).toEqual(['hunt', 'use_station']);
    expect(calls[0].args).toEqual({ item: 'beef', count: 3 });
    expect(calls[1].args).toMatchObject({ station: 'furnace', input: 'beef', count: 3 });
  });

  it('can be asked for raw beef alone', async () => {
    const ctx = { bot: fake.bot, signal: new AbortController().signal, log: () => undefined };
    const out = await obtainSkill.run(ctx, obtainSkill.args.parse({ item: 'beef', count: 2 }));
    expect(out.status).toBe('done');
    expect(calls.map((c) => c.skill)).toEqual(['hunt']);
  });

  it('goes through hunt for drops that only mobs give: ender pearls and blaze rods', async () => {
    const ctx = { bot: fake.bot, signal: new AbortController().signal, log: () => undefined };
    const out = await obtainSkill.run(ctx, obtainSkill.args.parse({ item: 'ender_pearl', count: 2 }));
    expect(out.status).toBe('done');
    expect(calls).toEqual([{ skill: 'hunt', args: { item: 'ender_pearl', count: 2 } }]);
    calls.length = 0;
    const rods = await obtainSkill.run(ctx, obtainSkill.args.parse({ item: 'blaze_rod', count: 1 }));
    expect(rods.status).toBe('done');
    expect(calls.map((c) => c.skill)).toEqual(['hunt']);
  });

  it('batches animal hunts before cooking in obtain food instead of cooking species-by-species', async () => {
    fake.bot.game = { dimension: 'minecraft:overworld' };
    fake.bot.blockAt = () => ({ name: 'air', boundingBox: 'empty' });
    fake.bot.entities = {
      a1: { name: 'cow', position: new Vec3(5, 0, 0) },
      a2: { name: 'cow', position: new Vec3(6, 0, 0) },
      b1: { name: 'pig', position: new Vec3(-5, 0, 0) },
      b2: { name: 'pig', position: new Vec3(-6, 0, 0) },
      b3: { name: 'pig', position: new Vec3(-7, 0, 0) },
    };
    const ctx = { bot: fake.bot, signal: new AbortController().signal, log: () => undefined };
    const out = await obtainSkill.run(ctx, obtainSkill.args.parse({ item: 'food', count: 5 }));
    expect(out.status).toBe('done');
    // Both animal hunts finish before use_station runs (no hunt -> cook -> hunt -> cook).
    const firstCook = calls.findIndex((c) => c.skill === 'use_station');
    expect(firstCook).toBeGreaterThanOrEqual(2);
    expect(calls.slice(0, firstCook).every((c) => c.skill === 'hunt')).toBe(true);
    expect(calls.slice(firstCook).every((c) => c.skill === 'use_station')).toBe(true);
  });

  it('prefers dry-land targets over closer animals swimming in water', () => {
    const swimmer = animal(1, 'pig', 5, 0);
    const dry = animal(2, 'pig', 20, 0);
    const bot: any = { blockAt: (p: Vec3) => ({ name: p.x <= 8 ? 'water' : 'air' }) };
    const picked = pickTargets([swimmer, dry], ['pig'], new Vec3(0, 0, 0), new Vec3(0, 0, 0), 0, new Map(), 0, new Set(), bot);
    expect(picked.targets.map((t) => t.id)).toEqual([2, 1]);
  });

  it('drops swimming passive food targets before drowning loops can repeat', async () => {
    const { shouldSkipSwimmingFoodTarget } = await import('../../src/skills/hunt.js');
    expect(shouldSkipSwimmingFoodTarget('pig', true, 14, 500)).toBe(true);
    expect(shouldSkipSwimmingFoodTarget('pig', true, 20, 5000)).toBe(true);
    expect(shouldSkipSwimmingFoodTarget('pig', true, 20, 1000)).toBe(false);
    expect(shouldSkipSwimmingFoodTarget('pig', false, 10, 10000)).toBe(false);
    expect(shouldSkipSwimmingFoodTarget('drowned', true, 10, 10000)).toBe(false);
  });

  it('prefers same-level Endermen and abandons distant stalled pulls early', async () => {
    const { shouldAbandonDistantEnderman } = await import('../../src/skills/hunt.js');
    const me = new Vec3(0, 50, 0);
    const highClose = animal(1, 'enderman', 8, 0);
    highClose.position = new Vec3(8, 70, 0);
    const sameLevel = animal(2, 'enderman', 14, 0);
    sameLevel.position = new Vec3(14, 50, 0);
    expect(pickTargets([highClose, sameLevel], ['enderman'], me, me, 0, new Map(), 0, new Set()).targets.map((t) => t.id)).toEqual([2, 1]);
    expect(shouldAbandonDistantEnderman('enderman', 37.5, 9000)).toBe(true);
    expect(shouldAbandonDistantEnderman('enderman', 10, 9000)).toBe(false);
    expect(shouldAbandonDistantEnderman('enderman', 37.5, 5000)).toBe(false);
  });

  it('rejects solid cave walls and enclosed tunnels as reusable Enderman canopies', async () => {
    const { isEndermanCanopyValid } = await import('../../src/skills/hunt.js');
    const c = new Vec3(10, 55, -100);
    const makeBot = (solidFn: (x: number, y: number, z: number) => boolean) => ({
      blockAt: (p: Vec3) => ({ name: solidFn(p.x, p.y, p.z) ? 'netherrack' : 'air', boundingBox: solidFn(p.x, p.y, p.z) ? 'block' : 'empty' }),
    });
    // Real open 3x3 canopy: floor at y=54, roof at y=57, open feet+head on all 4 sides.
    const openCanopy = makeBot((x, y, z) => (y === 54 && x === 10 && z === -100) || (y === 57 && Math.abs(x - 10) <= 1 && Math.abs(z + 100) <= 1));
    expect(isEndermanCanopyValid(openCanopy, c)).toBe(true);
    // Solid cave/tunnel wall: rock fills center or 2+ sides -> must NOT match!
    const solidCenter = makeBot((x, y, z) => y === 54 || y === 57 || (x === 10 && z === -100 && y === 55));
    expect(isEndermanCanopyValid(solidCenter, c)).toBe(false);
    const narrowTunnel = makeBot((x, y, z) => y === 54 || y === 57 || (x !== 10 && Math.abs(y - 55.5) < 1));
    expect(isEndermanCanopyValid(narrowTunnel, c)).toBe(false);
  });
});

describe('equipment expectation', () => {
  // The shape 1.21.5+ prints for `data get entity <player> equipment`.
  const reply = 'dragonai has the following entity data: {head: {id: "minecraft:iron_helmet", count: 1}, chest: {id: "minecraft:iron_chestplate", count: 1, components: {"minecraft:damage": 3}}, legs: {id: "minecraft:iron_leggings", count: 1}, offhand: {id: "minecraft:shield", count: 1}}';

  it('parses the equipment compound into slot -> item id and leaves empty slots out', () => {
    expect(parseEquipment(parseDataGetReply(reply))).toEqual({ head: 'iron_helmet', chest: 'iron_chestplate', legs: 'iron_leggings', offhand: 'shield' });
    expect(parseEquipment(null)).toEqual({});
  });

  it('judges each slot, and "none" means empty', () => {
    const equipment = parseEquipment(parseDataGetReply(reply));
    const ev = { items: {}, advancements: new Set<string>(), statDeltas: {}, deaths: 0, equipment };
    const ok = evaluateExpectations({ equipment: { head: 'iron_helmet', chest: 'minecraft:iron_chestplate', feet: 'none', offhand: 'shield' } }, ev, { stats: 's', advancements: 'a' });
    expect(ok.every((c) => c.ok)).toBe(true);
    expect(ok).toHaveLength(4);
    const bad = evaluateExpectations({ equipment: { feet: 'iron_boots', head: 'diamond_helmet' } }, ev, { stats: 's', advancements: 'a' });
    expect(bad.map((c) => [c.check, c.actual, c.ok])).toEqual([
      ['equipment feet', 'none', false],
      ['equipment head', 'iron_helmet', false],
    ]);
    const unknown = evaluateExpectations({ equipment: { head: 'iron_helmet' } }, { ...ev, equipment: undefined }, { stats: 's', advancements: 'a' });
    expect(unknown[0]).toMatchObject({ actual: 'unknown', ok: false });
  });

  it('counts as an expectation and rejects unknown slots', () => {
    expect(hasExpectations({ equipment: { head: 'iron_helmet' } })).toBe(true);
    expect(() => validateExpectations({ equipment: { head: 'iron_helmet' } })).not.toThrow();
    expect(() => validateExpectations({ equipment: { hat: 'iron_helmet' } as any })).toThrow(/slot/);
  });
});

describe('hunt with nothing spared', () => {
  it('takes an animal 32 to 48 blocks off when spare is 0', async () => {
    const { pickTargets } = await import('../../src/skills/hunt.js');
    const { Vec3 } = await import('vec3');
    const me = new Vec3(0, 64, 0);
    const sheep = [{ id: 1, name: 'sheep', type: 'animal', position: new Vec3(40, 64, 0), isValid: true }];
    expect(pickTargets(sheep, ['sheep'], me, me, 0, new Map(), 0, new Set()).targets.length).toBe(1);
    expect(pickTargets(sheep, ['sheep'], me, me, 1, new Map(), 0, new Set()).targets.length).toBe(0);
  });

  it('stops a mob-drop hunt after consecutive unreachable give-ups without a kill', async () => {
    const { shouldStopUnreachableHunt, shouldStopUnreachableDrops } = await import('../../src/skills/hunt.js');
    expect(shouldStopUnreachableHunt(3, true)).toBe(false);
    expect(shouldStopUnreachableHunt(4, true)).toBe(true);
    expect(shouldStopUnreachableHunt(4, false)).toBe(false);
    expect(shouldStopUnreachableDrops(2, true)).toBe(false);
    expect(shouldStopUnreachableDrops(3, true)).toBe(true);
    expect(shouldStopUnreachableDrops(3, false)).toBe(false);
  });

  it('gaze-pulls an isolated unreachable enderman in line of sight up to 48 blocks and keeps focus on pulled targets', async () => {
    const { shouldGazePullEnderman, endermanEyePoint, pickTargets } = await import('../../src/skills/hunt.js');
    const { Vec3 } = await import('vec3');
    const me = new Vec3(0, 60, 0);
    const far = { id: 1, name: 'enderman', position: new Vec3(36, 56, 0), height: 2.9, isValid: true };
    const close = { id: 2, name: 'enderman', position: new Vec3(2.5, 60, 0), height: 2.9, isValid: true };
    expect(shouldGazePullEnderman(far, me, true, false)).toBe(true);
    expect(shouldGazePullEnderman(far, me, false, false)).toBe(false);
    expect(shouldGazePullEnderman(far, me, true, true)).toBe(false);
    expect(shouldGazePullEnderman(close, me, true, false)).toBe(false);
    // Pulled target ranks ahead of a closer unpulled enderman.
    const unpulled = { id: 3, name: 'enderman', position: new Vec3(10, 60, 0), height: 2.9, isValid: true };
    expect(pickTargets([unpulled, far], ['enderman'], me, me, 0, new Map(), 0, new Set(), undefined, 48, new Set([1])).targets[0].id).toBe(1);
    // Dead-level enderman eye (me.y + 1.62 === enderman.y + 2.552 when dy ~ -0.932) is nudged off pitch 0.
    const level = { position: new Vec3(10, 60 + 1.62 - 2.9 * 0.88, 0), height: 2.9 };
    expect(Math.abs(endermanEyePoint(level, me).y - (me.y + 1.62))).toBeGreaterThanOrEqual(0.02);
  });
});

describe('gold for piglins', () => {
  it('wears a golden helmet over iron in the Nether only', async () => {
    const { planArmorUpgrades } = await import('../../src/reflexes/armor.js');
    const worn = { head: 'iron_helmet', torso: 'iron_chestplate', legs: undefined, feet: undefined } as any;
    expect(planArmorUpgrades(['golden_helmet'], worn, true)).toEqual([{ slot: 'head', item: 'golden_helmet', replaces: 'iron_helmet' }]);
    expect(planArmorUpgrades(['golden_helmet'], worn, false)).toEqual([]);
    // Back in the overworld, iron again.
    expect(planArmorUpgrades(['iron_helmet'], { ...worn, head: 'golden_helmet' }, false)).toEqual([{ slot: 'head', item: 'iron_helmet', replaces: 'golden_helmet' }]);
  });
});
