import { describe, it, expect } from 'vitest';
import { Vec3 } from 'vec3';
import { isGuardTarget, threatsNear } from '../../src/skills/guard.js';
import { guardSkill } from '../../src/skills/guard.js';
import { buildRegistry } from '../../src/skills/registry.js';

const mob = (id: number, name: string, x: number, z: number, extra: Record<string, unknown> = {}) => ({ id, name, position: new Vec3(x, 0, z), ...extra });

describe('guard targets', () => {
  it('attacks hostile mobs only', () => {
    for (const n of ['zombie', 'skeleton', 'creeper', 'spider', 'husk']) expect(isGuardTarget(n)).toBe(true);
    for (const n of ['player', 'villager', 'iron_golem', 'wolf', 'enderman', 'piglin', 'zombified_piglin', 'bee', 'cow', 'cat', undefined]) expect(isGuardTarget(n as string | undefined)).toBe(false);
  });

  it('orders threats by distance from the protected spot, not from the bot', () => {
    const spot = new Vec3(0, 0, 0);
    const list = [mob(1, 'zombie', 10, 0), mob(2, 'skeleton', 4, 0), mob(3, 'zombie', 30, 0), mob(4, 'cow', 1, 0), mob(5, 'enderman', 2, 0)];
    const t = threatsNear(list, spot, 12, new Map(), 0);
    expect(t.map((x) => x.entity.id)).toEqual([2, 1]);
  });

  it('skips ignored, dead and invalid mobs and the bot itself', () => {
    const spot = new Vec3(0, 0, 0);
    const self = mob(9, 'zombie', 1, 0);
    const list = [mob(1, 'zombie', 3, 0), mob(2, 'zombie', 4, 0, { isValid: false }), mob(3, 'zombie', 5, 0), self];
    const t = threatsNear(list, spot, 12, new Map([[1, 1000]]), 500, self);
    expect(t.map((x) => x.entity.id)).toEqual([3]);
    expect(threatsNear(list, spot, 12, new Map([[1, 1000]]), 1500, self).map((x) => x.entity.id)).toEqual([1, 3]);
  });
});

describe('guard arguments', () => {
  it('is in the registry and takes optional player, place, radius and minutes', () => {
    expect(buildRegistry().has('guard')).toBe(true);
    expect(guardSkill.args.safeParse({}).success).toBe(true);
    expect(guardSkill.args.parse({ player: 'OwnerPlayer', minutes: 1 }).radius).toBe(12);
    expect(guardSkill.args.safeParse({ place: { x: 1, y: 2, z: 3 }, radius: 20 }).success).toBe(true);
    expect(guardSkill.args.safeParse({ radius: 1 }).success).toBe(false);
    expect(guardSkill.args.safeParse({ minutes: 0 }).success).toBe(false);
  });
});

describe('guard reach', () => {
  it('watches every hostile out to radius + bonus, and an incoming zombie outranks a far skeleton', async () => {
    const { threatsNear } = await import('../../src/skills/guard.js');
    const { Vec3 } = await import('vec3');
    const spot = new Vec3(0, 0, 0);
    const list = [
      { id: 1, name: 'skeleton', position: new Vec3(16, 0, 0) },
      { id: 2, name: 'zombie', position: new Vec3(16, 0, 0) },
    ];
    expect(threatsNear(list, spot, 12, new Map(), 0, undefined, 8).map((t) => t.entity.id)).toEqual([2, 1]);
    expect(threatsNear(list, spot, 12, new Map(), 0, undefined, 0)).toEqual([]);
  });
});

describe('guard gear', () => {
  it('refuses to guard without a weapon, and says to take or obtain one', () => {
    const bot = (items: string[]): any => ({
      pathfinder: {},
      inventory: { items: () => items.map((name, i) => ({ name, count: 1, slot: 9 + i })) },
      players: { OwnerPlayer: { entity: { position: new Vec3(0, 64, 0) } } },
      entity: { position: new Vec3(1, 64, 0) },
    });
    const ctx = (b: any) => ({ bot: b, signal: new AbortController().signal, log: () => undefined });
    const bare = guardSkill.check(ctx(bot(['bread'])) as any, guardSkill.args.parse({ player: 'OwnerPlayer' })) as any;
    expect(bare).toMatchObject({ ok: false, cause: 'missing_tool' });
    expect(bare.fix).toMatch(/take .*chest.*obtain stone_sword/);
    expect(guardSkill.check(ctx(bot(['stone_axe'])) as any, guardSkill.args.parse({ player: 'OwnerPlayer' }))).toEqual({ ok: true });
  });
});

describe('guard against a creeper', () => {
  it('waits about 3.5 blocks out and hits as it walks into reach, never letting it inside its fuse range', async () => {
    const { creeperMove, CREEPER_STRIKE_AT, CREEPER_HOLD_AT } = await import('../../src/skills/guard.js');
    expect(CREEPER_HOLD_AT).toBeGreaterThan(3);
    expect(CREEPER_STRIKE_AT).toBeGreaterThan(CREEPER_HOLD_AT);
    expect(creeperMove(8, true)).toBe('approach');
    expect(creeperMove(3.6, true)).toBe('strike');
    expect(creeperMove(3.6, false)).toBe('hold');
    // Inside 3 blocks with the sword not ready: back off before the fuse starts.
    expect(creeperMove(2.7, false)).toBe('step_back');
    expect(creeperMove(2.7, true)).toBe('strike');
  });
});

describe('guard names where to get a weapon', () => {
  it('points at the nearest container, or one remembered to hold a sword', async () => {
    const { weaponSourceHint } = await import('../../src/skills/guard.js');
    const { PlacesMemory, setActivePlaces } = await import('../../src/memory/places.js');
    setActivePlaces(new PlacesMemory());
    const bot: any = {
      entity: { position: new Vec3(96.5, 121, 112.5) },
      registry: { blocksByName: { chest: { id: 7, name: 'chest' }, stone: { id: 1, name: 'stone' } } },
      findBlocks: () => [new Vec3(92, 121, 110)],
    };
    expect(weaponSourceHint(bot)).toBe('there is a container at 92 121 110, 5 blocks away: inspect_container it, then guard again (guard takes the weapon and armor itself from a chest it has seen inside)');
    const places = new PlacesMemory();
    places.noteContainer({ x: 80, y: 64, z: 80 }, 'barrel', { bread: 4, iron_sword: 1 });
    setActivePlaces(places);
    bot.entity.position = new Vec3(82, 64, 82);
    expect(weaponSourceHint(bot)).toBe('the barrel at 80 64 80 held iron_sword (take {x, y, z, items})');
    setActivePlaces(null);
  });
});

describe('guard fetches its own kit', () => {
  const none = { weapon: false, head: false, chest: false, legs: false, feet: false, offhand: false };
  it('takes the best weapon, a piece for each empty armor slot and a shield', async () => {
    const { pickKit } = await import('../../src/skills/guard.js');
    const chest = { iron_sword: 1, stone_axe: 1, iron_helmet: 1, leather_helmet: 1, iron_chestplate: 1, iron_leggings: 1, iron_boots: 1, shield: 1, bread: 5 };
    expect(pickKit(none, chest)).toEqual({ iron_sword: 1, iron_helmet: 1, iron_chestplate: 1, iron_leggings: 1, iron_boots: 1, shield: 1 });
    // What is already worn or held is left in the chest.
    expect(pickKit({ ...none, weapon: true, head: true, offhand: true }, chest)).toEqual({ iron_chestplate: 1, iron_leggings: 1, iron_boots: 1 });
    expect(pickKit({ ...none, weapon: true }, { bread: 3 })).toEqual({});
  });

  it('starts without a weapon when a known chest holds one, and finds it', async () => {
    const { guardSkill, kitSource } = await import('../../src/skills/guard.js');
    const { PlacesMemory, setActivePlaces } = await import('../../src/memory/places.js');
    const places = new PlacesMemory();
    places.noteContainer({ x: 92, y: 121, z: 110 }, 'chest', { iron_sword: 1, iron_boots: 1 });
    setActivePlaces(places);
    const bot: any = {
      pathfinder: {},
      inventory: { items: () => [], slots: [] },
      players: { OwnerPlayer: { entity: { position: new Vec3(97.5, 121, 115.5) } } },
      entity: { position: new Vec3(96.5, 121, 112.5) },
    };
    expect(kitSource(bot)).toEqual({ x: 92, y: 121, z: 110, block: 'chest', items: { iron_sword: 1, iron_boots: 1 } });
    expect(guardSkill.check({ bot, signal: new AbortController().signal, log: () => undefined } as any, guardSkill.args.parse({ player: 'OwnerPlayer' }))).toEqual({ ok: true });
    setActivePlaces(null);
  });
});
