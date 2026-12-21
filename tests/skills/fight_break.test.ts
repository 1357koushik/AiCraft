import { describe, expect, it } from 'vitest';
import { Vec3 } from 'vec3';
import { drowningDigTimeoutMs, effectiveFightBreakHealth, fightBreakHealth, fightSwingIntervalMs, fleeHealthThreshold, fleeStallThreshold, isStandingOnMagma, isTouchingLava, pickHurtBlame, setCornered, shouldEatUnderPressure, shouldFleeUnarmed, shouldPillarHoglin, shouldPlaceLavaPillar, shouldShieldApproaching, shouldSkipBlockedBomb, shouldTriggerDrowning, findCeilingBlock, findOpenWaterSurface } from '../../src/reflexes/guard.js';

const mob = (id: number, name: string, x: number) => ({ id, name, position: new Vec3(x, 64, 0), isValid: true });
function botWith(mobs: any[]): any {
  const me = { id: 0, position: new Vec3(0, 64, 0) };
  const entities: Record<number, any> = { 0: me };
  for (const m of mobs) entities[m.id] = m;
  return { entity: me, entities };
}

describe('fightBreakHealth (when a fight lets the flee and pillar rules act)', () => {
  it('breaks at 12 against a hoglin', () => {
    const h = mob(1, 'hoglin', 2);
    expect(fightBreakHealth(botWith([h]), h as any)).toBe(12);
  });
  it('breaks at 12 fighting an enderman with a hoglin nearby', () => {
    const e = mob(1, 'enderman', 2);
    expect(fightBreakHealth(botWith([e, mob(2, 'hoglin', 5)]), e as any)).toBe(12);
  });
  it('breaks at 10 with two hostiles at arm\'s length', () => {
    const z = mob(1, 'zombie', 2);
    expect(fightBreakHealth(botWith([z, mob(2, 'skeleton', 3)]), z as any)).toBe(10);
  });
  it('leaves a lone zombie to the usual threshold', () => {
    const z = mob(1, 'zombie', 2);
    expect(fightBreakHealth(botWith([z, mob(2, 'hoglin', 20)]), z as any)).toBe(0);
  });
});

describe('fightBreakHealth with wither skeletons', () => {
  it('breaks at 12 against an unshielded wither skeleton, and fights on behind a shield', () => {
    const w = mob(1, 'wither_skeleton', 2);
    expect(fightBreakHealth(botWith([w]), w as any)).toBe(12);
    const shielded = botWith([w]);
    const slots: any[] = [];
    slots[45] = { name: 'shield', count: 1 };
    shielded.inventory = { slots, items: () => slots.filter(Boolean) };
    expect(fightBreakHealth(shielded, w as any)).toBe(0);
    expect(effectiveFightBreakHealth(shielded, w as any)).toBe(0);
    expect(fleeHealthThreshold(shielded, w as any)).toBe(0);
    // A second wither skeleton within 6 blocks makes even a shielded fight break to safety.
    const two = botWith([w, mob(2, 'wither_skeleton', 3)]);
    two.inventory = shielded.inventory;
    expect(effectiveFightBreakHealth(two, w as any)).toBe(10);
    expect(fleeHealthThreshold(two, w as any)).toBe(10);
    // Crowded by a wither skeleton plus another close hostile also triggers flee instead of freezing at 10 HP.
    const mixed = botWith([w, mob(3, 'skeleton', 2)]);
    mixed.inventory = shielded.inventory;
    expect(fleeHealthThreshold(mixed, w as any)).toBe(10);
  });
});

describe('fightBreakHealth when cornered', () => {
  it('fights on against a hoglin or wither skeleton when a flee could not get away', () => {
    const h = mob(1, 'hoglin', 2);
    const w = mob(2, 'wither_skeleton', 2);
    setCornered(10000);
    expect(fightBreakHealth(botWith([h]), h as any)).toBe(0);
    expect(effectiveFightBreakHealth(botWith([h]), h as any)).toBe(0);
    expect(fleeHealthThreshold(botWith([w]), w as any)).toBe(0);
    setCornered(-1);
    expect(fightBreakHealth(botWith([h]), h as any)).toBe(12);
    expect(fleeHealthThreshold(botWith([w]), w as any)).toBe(12);
  });
});

describe('fightBreakHealth with blazes', () => {
  it('breaks at 14 against a blaze', () => {
    const b = mob(1, 'blaze', 3);
    expect(fightBreakHealth(botWith([b]), b as any)).toBe(14);
  });
});

describe('effectiveFightBreakHealth and fleeHealthThreshold', () => {
  it('flees at 10 with two magma cubes close so fight and flee share the same break line', () => {
    const m1 = mob(1, 'magma_cube', 2);
    const m2 = mob(2, 'magma_cube', 3);
    const bot = botWith([m1, m2]);
    expect(effectiveFightBreakHealth(bot, m1 as any)).toBe(10);
    expect(fleeHealthThreshold(bot, m1 as any)).toBe(10);
  });

  it('never flees from a blaze even when fight breaks off at 14', () => {
    const b = mob(1, 'blaze', 3);
    const bot = botWith([b]);
    expect(effectiveFightBreakHealth(bot, b as any)).toBe(14);
    expect(fleeHealthThreshold(bot, b as any)).toBe(0);
  });

  it('raises the fight break line to 8 when carrying a golden apple', () => {
    const z = mob(1, 'zombie', 2);
    const bot = { ...botWith([z]), inventory: { items: () => [{ name: 'golden_apple', count: 1 }] } } as any;
    expect(effectiveFightBreakHealth(bot, z as any)).toBe(8);
  });

  it('cools down unarmed flee after a blocked retreat on a ledge', () => {
    const b = { health: 20 };
    expect(shouldFleeUnarmed(false, b, 1000, 0)).toBe(true);
    expect(shouldFleeUnarmed(false, b, 1000, 11000)).toBe(false);
    expect(shouldFleeUnarmed(true, b, 1000, 0)).toBe(false);
  });

  it('raises the shield while closing in on a wither skeleton', () => {
    expect(shouldShieldApproaching('wither_skeleton', 4, false)).toBe(true);
    expect(shouldShieldApproaching('wither_skeleton', 6, false)).toBe(false);
    expect(shouldShieldApproaching('zombie', 4, false)).toBe(false);
    expect(shouldShieldApproaching('zombie', 7, true)).toBe(true);
  });

  it('finds an unobstructed water surface column to swim out from under an overhang when drowning', () => {
    const at = (p: Vec3) => {
      if (p.x === 1 && p.y >= 63) return { name: 'air', boundingBox: 'empty' };
      if (p.x === 1 && p.y <= 62) return { name: 'water', boundingBox: 'empty' };
      if (p.x === 0 && p.y === 63) return { name: 'dirt', boundingBox: 'block' };
      return { name: 'water', boundingBox: 'empty' };
    };
    expect(findOpenWaterSurface(at, 0, 61, 0, 2)).toEqual({ x: 1, z: 0 });
    // Ignores open water separated by a solid wall so the drowning reflex digs overhead instead.
    const walled = (p: Vec3) => {
      if (p.x === 1 || p.x < 0 || p.z !== 0) return { name: 'dirt', boundingBox: 'block' };
      if (p.x === 2 && p.y >= 63) return { name: 'air', boundingBox: 'empty' };
      if (p.x === 0 && p.y === 63) return { name: 'dirt', boundingBox: 'block' };
      return { name: 'water', boundingBox: 'empty' };
    };
    expect(findOpenWaterSurface(walled, 0, 61, 0, 3)).toBeNull();
    // Catches an overhang block touching z=-19 from player pos z=-19.3001 (which ±0.3 misses).
    const lip = (pt: Vec3) =>
      Math.floor(pt.x) === 35 && Math.floor(pt.y) === 63 && Math.floor(pt.z) === -19
        ? { name: 'oak_leaves', boundingBox: 'block' }
        : { name: 'air', boundingBox: 'empty' };
    expect(findCeilingBlock(lip, new Vec3(35.5, 61.2, -19.3001))?.name).toBe('oak_leaves');
    // Ignores a column that only looks clear at fy+2..fy+3 when a cave ceiling blocks fy+5, preferring true open sky.
    const deepCave = (p: Vec3) => {
      if (p.x === 1 && p.y === 60) return { name: 'stone', boundingBox: 'block' };
      if (p.x === 2 && p.y >= 63) return { name: 'air', boundingBox: 'empty' };
      if (p.x === 0 && p.y === 57) return { name: 'stone', boundingBox: 'block' };
      return { name: 'water', boundingBox: 'empty' };
    };
    expect(findOpenWaterSurface(deepCave, 0, 55, 0, 4)).toEqual({ x: 1, z: 0 });
    // Allows drowning dig timeout to finish underwater+floating stone breaks instead of cancelling at 5s.
    expect(drowningDigTimeoutMs(7500, 20000)).toBe(9000);
    expect(drowningDigTimeoutMs(1500, 20000)).toBe(5000);
    expect(drowningDigTimeoutMs(18000, 20000)).toBe(12000);
    expect(drowningDigTimeoutMs(7500, 4000)).toBe(4000);
  });

  it('never flees on foot from an enderman even when two are close behind a shield', () => {
    const e1 = mob(1, 'enderman', 2);
    const e2 = mob(2, 'enderman', 3);
    const slots: any[] = [];
    slots[45] = { name: 'shield', count: 1 };
    const bot = { ...botWith([e1, e2]), inventory: { slots, items: () => slots.filter(Boolean) } } as any;
    expect(fightBreakHealth(bot, e1 as any)).toBe(0);
    expect(fleeHealthThreshold(bot, e1 as any)).toBe(0);
  });

  it('uses a shorter stall threshold against a lit creeper so knockback acts before its 1.5 s fuse detonates', () => {
    expect(fleeStallThreshold(true)).toEqual({ stallMs: 600, minBlocks: 0.8 });
    expect(fleeStallThreshold(false)).toEqual({ stallMs: 1500, minBlocks: 1.5 });
  });

  it('prefers hostiles over nearby neutral zombified_piglins when picking who hurt the bot, and shields against provoked piglins', () => {
    const zp = { ...mob(1, 'zombified_piglin', 1.5), type: 'hostile' };
    const bl = { ...mob(2, 'blaze', 4), type: 'hostile' };
    expect(pickHurtBlame(botWith([zp, bl]), () => true)?.name).toBe('blaze');
    // Distant hostile (8 blocks) or 3.5-block distance still suppresses blaming an innocent zombified_piglin.
    expect(pickHurtBlame(botWith([zp, { ...mob(3, 'blaze', 8), type: 'hostile' }]), () => false)).toBeNull();
    expect(pickHurtBlame(botWith([{ ...mob(4, 'zombified_piglin', 3.5), type: 'hostile' }]), () => false)).toBeNull();
    // Point-blank hit with no other hostile around still defends against an actually provoked zombified_piglin.
    expect(pickHurtBlame(botWith([zp]), () => false)?.name).toBe('zombified_piglin');
    expect(shouldShieldApproaching('zombified_piglin', 4, false)).toBe(true);
    expect(shouldPillarHoglin('hoglin', 10.3, 12, 25000, false, 0.46)).toBe(true);
    expect(shouldPillarHoglin('hoglin', 13.6, 12, 25000, true, 0)).toBe(true);
    expect(shouldPillarHoglin('hoglin', 10.3, 2, 25000, true, 0)).toBe(false);
    expect(shouldPillarHoglin('zombie', 10.3, 12, 25000, true, 0)).toBe(false);
  });

  it('ignores pack-neutral piglins on single stray hits near a blaze, but blames them on repeated point-blank hits unless gold-armored near hostiles', () => {
    const zp = { ...mob(1, 'piglin', 1.5), type: 'hostile' };
    const bl = { ...mob(2, 'blaze', 7), type: 'hostile' };
    expect(pickHurtBlame(botWith([zp, bl]), () => true, false)?.name).toBe('blaze');
    expect(pickHurtBlame(botWith([zp, bl]), () => true, true)?.name).toBe('piglin');
    const goldBot = botWith([zp, bl]);
    (goldBot as any).inventory = { slots: { 5: { name: 'golden_helmet' } } };
    expect(pickHurtBlame(goldBot, () => true, true)?.name).toBe('blaze');
  });

  it('skips non-fusing unreachable or distant blocked creepers during cooldown', () => {
    expect(shouldSkipBlockedBomb(false, 5, true, 1000, 9000)).toBe(true);
    expect(shouldSkipBlockedBomb(false, 2.5, false, 1000, 9000)).toBe(true);
    expect(shouldSkipBlockedBomb(true, 5, true, 1000, 9000)).toBe(false);
    expect(shouldSkipBlockedBomb(false, 2.5, true, 1000, 9000)).toBe(false);
    expect(shouldSkipBlockedBomb(false, 5, true, 9500, 9000)).toBe(false);
  });

  it('detects edge-clipped lava and isInLava even when center block at pos is dry', () => {
    const edgeBot: any = {
      entity: { position: new Vec3(10.47, 32.875, -54.95), isInLava: false },
      blockAt: (p: Vec3) => (Math.floor(p.z) === -56 && Math.floor(p.y) === 32 ? { name: 'lava', boundingBox: 'empty' } : { name: 'air', boundingBox: 'empty' }),
    };
    expect(isTouchingLava(edgeBot)).toBe(true);
    const flagBot: any = {
      entity: { position: new Vec3(0, 64, 0), isInLava: true },
      blockAt: () => ({ name: 'air', boundingBox: 'empty' }),
    };
    expect(isTouchingLava(flagBot)).toBe(true);
    const dryBot: any = {
      entity: { position: new Vec3(0.5, 64, 0.5), isInLava: false },
      blockAt: () => ({ name: 'air', boundingBox: 'empty' }),
    };
    expect(isTouchingLava(dryBot)).toBe(false);
    // Catches magma block overlapping the east edge of the bot's 0.6-wide footprint (stage5_20261109_45 died at 0.7, 39, 33.1).
    const magmaBot: any = {
      entity: { position: new Vec3(0.7, 39, 33.1) },
      blockAt: (p: Vec3) => (Math.floor(p.x) === 1 && Math.floor(p.y) === 38 && Math.floor(p.z) === 33 ? { name: 'magma_block' } : { name: 'netherrack' }),
    };
    expect(isStandingOnMagma(magmaBot)).toBe(true);
    expect(isStandingOnMagma({ ...magmaBot, entity: { position: new Vec3(0.5, 39, 33.1) } })).toBe(false);
  });

  it('places lava escape blocks immediately when no shore is at swim height', () => {
    expect(shouldPlaceLavaPillar(undefined, 31, 0)).toBe(true);
    expect(shouldPlaceLavaPillar(39, 31.6, 100)).toBe(true);
    expect(shouldPlaceLavaPillar(32, 31.6, 200)).toBe(false);
    expect(shouldPlaceLavaPillar(32, 31.6, 1500)).toBe(true);
  });

  it('triggers drowning escape if taking damage underwater even when oxygenLevel is stale or undefined', () => {
    expect(shouldTriggerDrowning(false, false, 0, true)).toBe(false);
    expect(shouldTriggerDrowning(true, true, 14, false)).toBe(true);
    expect(shouldTriggerDrowning(true, true, 20, true)).toBe(true);
    expect(shouldTriggerDrowning(true, true, undefined, true)).toBe(true);
    expect(shouldTriggerDrowning(true, true, 20, false)).toBe(false);
  });

  it('slows swing cadence against shielded endermen at low health to raise shield uptime', () => {
    expect(fightSwingIntervalMs('enderman', true, true, 10)).toBe(1350);
    expect(fightSwingIntervalMs('enderman', true, true, 20)).toBe(950);
    expect(fightSwingIntervalMs('enderman', false, true, 10)).toBe(650);
    expect(fightSwingIntervalMs('wither_skeleton', true, true, 10)).toBe(950);
    expect(fightSwingIntervalMs('zombie', true, false, 20)).toBe(650);
  });

  it('refuses emergency eating when an enderman is within close sprint/teleport reach', () => {
    expect(shouldEatUnderPressure(8, 14, 7, false, true)).toBe(false);
    expect(shouldEatUnderPressure(8, 14, 7, false, false)).toBe(true);
  });
});
