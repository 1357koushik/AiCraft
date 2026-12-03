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
