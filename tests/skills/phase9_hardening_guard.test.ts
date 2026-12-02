import path from 'node:path';
import { describe, it, expect } from 'vitest';
import { Vec3 } from 'vec3';
import { guardPostPosition, guardSkill, threatsNear } from '../../src/skills/guard.js';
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
  it('prioritizes ranged shooters over slower melee mobs when neither is within 4 blocks', () => {
    const owner = new Vec3(97.5, 121, 115.5);
    const bot = openBot(99.5, 115.5);
    const list = [
      mob(1, 'zombie', 107.5, 115.5), // 10 blocks from owner
      mob(2, 'skeleton', 113.5, 118.5), // 16.3 blocks from owner (within creeperBonus)
      mob(3, 'pillager', 111.5, 114.5), // 14 blocks from owner
    ];
    const ordered = threatsNear(list, owner, 12, new Map(), 0, bot.entity, 8, bot);
    expect(ordered.map((t) => t.entity.id)).toEqual([3, 2, 1]);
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
