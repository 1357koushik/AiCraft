import { describe, it, expect } from 'vitest';
import { Vec3 } from 'vec3';
import { dragonMeleeTarget } from '../../src/skills/fight_dragon.js';

describe('what a perched dragon is hit on', () => {
  it('alternates the head part (dragon id + 1, full damage) and the main body', () => {
    const dragon = { id: 40, name: 'ender_dragon', position: new Vec3(0, 65, 0) };
    expect(dragonMeleeTarget(dragon, 0)).toMatchObject({ id: 41, position: dragon.position });
    expect(dragonMeleeTarget(dragon, 1)).toBe(dragon);
    expect(dragonMeleeTarget(dragon, 2).id).toBe(41);
  });
});

describe('where to strike a perched dragon from', () => {
  it('stands 5 blocks from its centre on the bot side', async () => {
    const { perchApproach } = await import('../../src/skills/fight_dragon.js');
    expect(perchApproach({ x: 0, y: 64, z: 0 }, { x: 20, z: 0 })).toEqual({ x: 4.5, z: 0 });
    const p = perchApproach({ x: 0, y: 64, z: 0 }, { x: 0, z: -9 });
    expect(p.x).toBeCloseTo(0);
    expect(p.z).toBeCloseTo(-4.5);
  });
});

describe('sides to strike a perched dragon from', () => {
  it('puts the first spots beside its body axis, the nearer side first, and the ends last', async () => {
    const { perchSides } = await import('../../src/skills/fight_dragon.js');
    // yaw 0: the body axis runs along z; beside it is along x.
    const s = perchSides({ x: 0, z: 0 }, 0, { x: 9, z: 1 });
    expect(s[0].x).toBeCloseTo(4.5);
    expect(s[0].z).toBeCloseTo(0);
    expect(s[1].x).toBeCloseTo(-4.5);
    expect(Math.abs(s[2].z)).toBeCloseTo(4.5);
    expect(Math.abs(s[3].z)).toBeCloseTo(4.5);
  });
});

describe('the perched dragon head', () => {
  it('puts the head 6.5 blocks out along the mineflayer yaw, and the strike spots beside it', async () => {
    const { dragonHeadAt, headSpots, dragonMeleeTarget } = await import('../../src/skills/fight_dragon.js');
    const h = dragonHeadAt({ x: 0, y: 64, z: 0 }, 0);
    expect(h.x).toBeCloseTo(0);
    expect(h.z).toBeCloseTo(6.5);
    const spots = headSpots({ x: 0, y: 64, z: 0 }, 0, { x: 5, z: 6 });
    expect(spots[0].x).toBeCloseTo(2.5);
    expect(spots[0].z).toBeCloseTo(6.5);
    expect(spots[1].x).toBeCloseTo(-2.5);
    const t = dragonMeleeTarget({ id: 9, position: new Vec3(0, 64, 0) }, 0, h);
    expect(t.id).toBe(10);
    expect(t.position.z).toBeCloseTo(6.5);
  });
});

describe('caged end crystal helpers', () => {
  it('orders iron bars nearest-first, picks a clear tower base, and gates assault until open crystals are gone', async () => {
    const { findCrystalCageBars, pickPillarBaseForTower, shouldAssaultCagedCrystal } = await import('../../src/skills/fight_dragon.js');
    const c = new Vec3(40, 80, 0);
    const barSet = new Set(['39,80,0', '41,80,0', '40,81,0']);
    const blockAt = (p: Vec3) => {
      const k = `${p.x},${p.y},${p.z}`;
      if (barSet.has(k)) return { name: 'iron_bars', boundingBox: 'block' };
      if (p.y === 63) return { name: 'end_stone', boundingBox: 'block' };
      return { name: 'air', boundingBox: 'empty' };
    };
    const bars = findCrystalCageBars(blockAt, c, new Vec3(35, 80, 0));
    expect(bars.length).toBe(3);
    expect(bars[0].x).toBe(39);

    const base = pickPillarBaseForTower(blockAt, c, new Vec3(30, 64, 0));
    expect(base).not.toBeNull();
    expect(base!.y).toBe(64);
    expect(Math.hypot(base!.x - 40, base!.z)).toBeGreaterThanOrEqual(3);

    expect(shouldAssaultCagedCrystal(true, true, 64, true)).toBe(false);
    expect(shouldAssaultCagedCrystal(false, false, 64, true)).toBe(false);
    expect(shouldAssaultCagedCrystal(false, true, 12, true)).toBe(false);
    expect(shouldAssaultCagedCrystal(false, true, 64, false)).toBe(false);
    expect(shouldAssaultCagedCrystal(false, true, 64, true)).toBe(true);
  });
});
