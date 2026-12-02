import path from 'node:path';
import { describe, it, expect } from 'vitest';
import { Vec3 } from 'vec3';
import { LEASH, guardPostPosition, guardSkill, interceptPoint, leashed, mayRushArcher, threatsNear } from '../../src/skills/guard.js';
import { nearestThreat } from '../../src/reflexes/guard.js';
import { useStationSkill } from '../../src/skills/use_station.js';
import { interactEntitySkill } from '../../src/skills/interact_entity.js';
import { validatePlan } from '../../src/skills/contract.js';
import { buildRegistry } from '../../src/skills/registry.js';
import { loadPlanFile } from '../../src/harness/plan_runner.js';

const mob = (id: number, name: string, x: number, z: number, extra: Record<string, unknown> = {}) => ({
  id,
  name,
  type: 'hostile',
  position: new Vec3(x, 121, z),
  ...extra,
});

const openBot = (x: number, z: number): any => ({
  entity: { position: new Vec3(x, 121, z) },
  blockAt: (p: Vec3) => ({
    name: p.y < 121 ? 'stone' : 'air',
    boundingBox: p.y < 121 ? 'block' : 'empty',
  }),
});

describe('Phase 9 guard owner-protection hardening', () => {
  // This replaces a test that asserted "archers first when nothing is within 4 blocks". That order sent the guard after
  // a far skeleton while a zombie walked past it to the owner (guard_night fell from 3 of 3 to 3 of 16 runs).
  describe('threat order by time to reach the owner (guard_night geometry)', () => {
    const owner = new Vec3(97.5, 121, 115.5);
    const bot = openBot(96.5, 112.5);
    const order = (list: any[]) => threatsNear(list, owner, 12, new Map(), 0, bot.entity, 8, bot).map((t) => t.entity.id);

    it('wave 2: the zombie before the skeleton 16 blocks out', () => {
      expect(order([mob(1, 'zombie', 112.5, 113.5), mob(2, 'skeleton', 113.5, 118.5)])[0]).toBe(1);
    });
    it('wave 3: whichever mob reaches the owner first', () => {
      // A spider at 14 blocks (0.3 blocks/tick) arrives before a zombie at 13 (0.23).
      expect(order([mob(1, 'zombie', 110.5, 115.5), mob(2, 'spider', 111.5, 115.5)])[0]).toBe(2);
      // A zombie at 6 blocks arrives before a spider at 14.
      expect(order([mob(1, 'zombie', 103.5, 115.5), mob(2, 'spider', 111.5, 115.5)])[0]).toBe(1);
    });
    it('a lone skeleton is still a target', () => {
      expect(order([mob(1, 'skeleton', 113.5, 118.5)])).toEqual([1]);
    });
    it('a skeleton that can see the owner from 8 blocks beats a zombie 14 blocks away', () => {
      expect(order([mob(1, 'zombie', 111.5, 115.5), mob(2, 'skeleton', 105.5, 115.5)])[0]).toBe(2);
    });
    it('a creeper 9 blocks from the owner beats a zombie 5 blocks from the owner', () => {
      expect(order([mob(1, 'zombie', 102.5, 115.5), mob(2, 'creeper', 106.5, 115.5)])[0]).toBe(2);
    });
    it('a zombie already at the owner beats everything', () => {
      expect(order([mob(1, 'zombie', 99, 115.5), mob(2, 'creeper', 106.5, 115.5), mob(3, 'skeleton', 105.5, 115.5)])[0]).toBe(1);
    });
  });

  describe('leash: the guard stays near the owner while several mobs come', () => {
    const owner = new Vec3(97.5, 121, 115.5);
    const bot = openBot(96.5, 112.5);
    const two = [mob(1, 'zombie', 111.5, 114.5), mob(2, 'zombie', 112.5, 117.5)];

    it('with two zombies far out it holds a point within the leash instead of chasing', () => {
      const threats = threatsNear(two, owner, 12, new Map(), 0, bot.entity, 8, bot);
      const t = threats[0];
      expect(leashed(t.fromSpot, threats.length)).toBe(true);
      const post = interceptPoint(owner, t.entity.position);
      expect(post.distanceTo(owner)).toBeLessThanOrEqual(LEASH);
      expect(post.distanceTo(owner)).toBeCloseTo(3, 5);
      // The point is on the owner's side of the line toward the mob.
      expect(post.x).toBeGreaterThan(owner.x);
    });

    it('a lone zombie, or one inside the leash, is still chased', () => {
      expect(leashed(14, 1)).toBe(false);
      expect(leashed(5, 2)).toBe(false);
    });

    it('does not sprint at an archer while a zombie is nearer the owner than the bot is', () => {
      const skel = mob(3, 'skeleton', 110.5, 115.5);
      const threats = [
        { entity: two[0], fromSpot: 4, isArcher: false },
        { entity: skel, fromSpot: 13, isArcher: true },
      ];
      expect(mayRushArcher(threats, skel, 6)).toBe(false);
      expect(mayRushArcher(threats, skel, 3)).toBe(true);
      expect(mayRushArcher([{ entity: skel, fromSpot: 13, isArcher: true }], skel, 6)).toBe(true);
    });
  });

  it('keeps an immediate melee threat within 4 blocks of owner or bot above distant archers', () => {
    const owner = new Vec3(97.5, 121, 115.5);
    const bot = openBot(100, 115.5);
    const nearOwner = threatsNear(
      [mob(1, 'zombie', 100.5, 115.5), mob(2, 'skeleton', 113.5, 115.5)],
      owner,
      12,
      new Map(),
      0,
      bot.entity,
      8,
      bot
    );
    expect(nearOwner.map((t) => t.entity.id)).toEqual([1, 2]);

    const nearBot = threatsNear(
      [mob(1, 'zombie', 103.5, 115.5), mob(2, 'skeleton', 113.5, 115.5)],
      owner,
      12,
      new Map(),
      0,
      bot.entity,
      8,
      bot
    );
    expect(nearBot.map((t) => t.entity.id)).toEqual([1, 2]);
  });

  it('positions forward ~2.5 blocks toward approaching threats when guarding without active melee', () => {
    const owner = new Vec3(97.5, 121, 115.5);
    const bot = openBot(95.5, 115.5);
    const approaching = [
      mob(1, 'zombie', 112.5, 115.5),
      mob(2, 'skeleton', 113.5, 115.5),
    ];
    const post = guardPostPosition(owner, approaching, bot.entity, 24, bot);
    expect(post).not.toBeNull();
    expect(post!.x).toBeCloseTo(100, 1);
    expect(post!.z).toBeCloseTo(115.5, 1);
  });

  it('prioritizes ranged shooters in reflex nearestThreat unless a melee mob is within immediate danger range', () => {
    const bot = openBot(100, 115.5);
    bot.entities = {
      1: mob(1, 'zombie', 103.8, 115.5), // 3.8 blocks away (not immediate <= 3.2)
      2: mob(2, 'skeleton', 104.2, 115.5), // 4.2 blocks away
    };
    expect(nearestThreat(bot, 8, true, undefined, true)?.id).toBe(2);

    bot.entities = {
      1: mob(1, 'zombie', 102.5, 115.5), // 2.5 blocks away (immediate <= 3.2)
      2: mob(2, 'skeleton', 104.2, 115.5),
    };
    expect(nearestThreat(bot, 8, true, undefined, true)?.id).toBe(1);
  });

  it('preserves guardSkill default radius === 12', () => {
    expect(guardSkill.args.parse({ player: 'OwnerPlayer', minutes: 1 }).radius).toBe(12);
  });
});

describe('Phase 7 hardening & plan schemas', () => {
  it('requires 2 items in inventory when input === input2 for anvil/grindstone check', () => {
    const slots: any[] = [];
    slots[10] = { name: 'iron_sword', count: 1, slot: 10 };
    const bot: any = {
      registry: { itemsByName: { iron_sword: { id: 1 } } },
      inventory: { items: () => [slots[10]], slots },
      findBlock: () => ({ name: 'anvil', position: new Vec3(0, 64, 0) }),
    };
    const ctx: any = { bot, signal: new AbortController().signal, log: () => undefined };
    const args = useStationSkill.args.parse({ station: 'anvil', input: 'iron_sword', input2: 'iron_sword' });
    expect(useStationSkill.check(ctx, args)).toMatchObject({ ok: false, cause: 'missing_item' });

    slots[11] = { name: 'iron_sword', count: 1, slot: 11 };
    bot.inventory.items = () => [slots[10], slots[11]];
    expect(useStationSkill.check(ctx, args)).toEqual({ ok: true });
  });

  it('ignores non-tameable mobs when interact_entity tame has no entity arg', () => {
    const bot: any = {
      registry: { itemsByName: {}, blocksByName: {} },
      inventory: { items: () => [{ name: 'bone', count: 4, slot: 10 }], slots: [] },
      entity: { position: new Vec3(0, 64, 0) },
      entities: {
        1: { id: 1, name: 'cow', position: new Vec3(2, 64, 0), isValid: true },
      },
    };
    const ctx: any = { bot, signal: new AbortController().signal, log: () => undefined };
    expect(interactEntitySkill.check(ctx, interactEntitySkill.args.parse({ action: 'tame' }))).toMatchObject({
      ok: false,
      cause: 'not_found_nearby',
    });
  });

  it('validates scenarios/plans/phase7_stations_full.json and scenarios/plans/phase7_animals_trade.json against skill schemas', () => {
    const registry = buildRegistry();
    for (const file of ['scenarios/plans/phase7_stations_full.json', 'scenarios/plans/phase7_animals_trade.json']) {
      const spec = loadPlanFile(path.resolve(file));
      const check = validatePlan(spec.plan, registry);
      expect(check.ok, `${file}: ${check.ok ? '' : check.errors.join('; ')}`).toBe(true);
    }
  });
});
