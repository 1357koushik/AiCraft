import { describe, it, expect } from 'vitest';
import { escapeHeading, fireExit, hazardAt, pickSaferRimCell, safeFireballSidestep, shouldStepOffRimNow } from '../../src/reflexes/breath_guard.js';

const solid = { name: 'end_stone', boundingBox: 'block' };
const air = { name: 'air', boundingBox: 'empty' };

describe('dragon breath guard', () => {
  it('skips rim step-off while deliberately bridging over lava or void', () => {
    expect(shouldStepOffRimNow(true, 5000, true, null, 20, 'obtain', false)).toBe(true);
    expect(shouldStepOffRimNow(true, 5000, true, null, 20, 'obtain', true)).toBe(false);
  });

  it('finds the cloud the bot stands in, and a dragon fireball close by, not ones farther off', () => {
    const me = { x: 0, y: 64, z: 0 };
    expect(hazardAt(me, [{ kind: 'cloud', pos: { x: 2, y: 64, z: 0 }, radius: 3 }])?.kind).toBe('cloud');
    expect(hazardAt(me, [{ kind: 'cloud', pos: { x: 6, y: 64, z: 0 }, radius: 3 }])).toBeNull();
    expect(hazardAt(me, [{ kind: 'cloud', pos: { x: 1, y: 70, z: 0 }, radius: 3 }])).toBeNull();
    expect(hazardAt(me, [{ kind: 'fireball', pos: { x: 3, y: 67, z: 0 }, radius: 0 }])?.kind).toBe('fireball');
    expect(hazardAt(me, [{ kind: 'fireball', pos: { x: 20, y: 80, z: 0 }, radius: 0 }])).toBeNull();
  });

  it('steps straight away from the hazard on solid ground, and turns aside rather than walk into the void', () => {
    const away = escapeHeading(((_x: number, y: number) => (y < 64 ? solid : air)) as any, { x: 0, y: 64, z: 0 }, { x: 2, z: 0 })!;
    expect(away.x).toBeCloseTo(-1);
    expect(away.z).toBeCloseTo(0);
    const turned = escapeHeading(((x: number, y: number) => (x < 0 || y >= 64 ? air : solid)) as any, { x: 0.5, y: 64, z: 0.5 }, { x: 2.5, z: 0.5 })!;
    expect(turned.x).toBeGreaterThanOrEqual(-0.01);
    expect(escapeHeading((() => air) as any, { x: 0, y: 64, z: 0 }, { x: 2, z: 0 })).toBeNull();
  });
});

describe('fire guard', () => {
  it('steps to a neighbouring cell with no fire and a floor, and does nothing out of fire', () => {
    const fireAt = (x: number, y: number, z: number) =>
      y === 63 ? solid : x === 0 && z === 0 && y === 64 ? { name: 'fire', boundingBox: 'empty' } : air;
    const out = fireExit(fireAt as any, { x: 0.5, y: 64, z: 0.5 })!;
    expect(Math.abs(out.x) + Math.abs(out.z)).toBeCloseTo(1);
    expect(fireExit(((x: number, y: number) => (y === 63 ? solid : air)) as any, { x: 0.5, y: 64, z: 0.5 })).toBeNull();
  });
});

describe('breath guard escape into walls', () => {
  it('turns aside from a wall straight behind the bot', () => {
    // Floor at y 63 everywhere; a wall at x = -1 (feet and head) to the west.
    const world = (x: number, y: number) => (y === 63 ? solid : x === -1 && (y === 64 || y === 65) ? solid : air);
    const out = escapeHeading(world as any, { x: 0.5, y: 64, z: 0.5 }, { x: 2.5, z: 0.5 })!;
    expect(out.x).toBeGreaterThan(-0.5);
  });
});

describe('breath guard steps', () => {
  it('takes a one-block step up out of a dip, but not a two-block wall', () => {
    // Floor at 63; to the west (x < 0) the ground is one block higher (a step), with room above.
    const step = (x: number, y: number) => (y <= 63 || (x < 0 && y === 64) ? solid : air);
    const out = escapeHeading(step as any, { x: 0.5, y: 64, z: 0.5 }, { x: 2.5, z: 0.5 })!;
    expect(out.x).toBeCloseTo(-1);
    const wall = (x: number, y: number) => (y <= 63 || (x < 0 && y <= 65) ? solid : air);
    const turned = escapeHeading(wall as any, { x: 0.5, y: 64, z: 0.5 }, { x: 2.5, z: 0.5 })!;
    expect(turned.x).toBeGreaterThan(-0.5);
  });
});

describe('low-flying dragon', () => {
  it('flags a flying dragon close by at about the bot height, but not a perched one or a high one', async () => {
    const { swoopingDragon } = await import('../../src/reflexes/breath_guard.js');
    const { Vec3 } = await import('vec3');
    const bot = (dragon: [number, number, number]) => ({ entity: { position: new Vec3(-14, 61, -14) }, entities: { 1: { name: 'ender_dragon', position: new Vec3(...dragon) } } }) as any;
    expect(swoopingDragon(bot([-14, 63, -17]))).not.toBeNull();
    expect(swoopingDragon(bot([0, 65, 0]))).toBeNull(); // perched at the centre
    expect(swoopingDragon(bot([-14, 90, -17]))).toBeNull(); // high overhead
    expect(swoopingDragon(bot([30, 63, 30]))).toBeNull(); // far
  });
});

describe('fireball sidestep cliff & lava guard', () => {
  it('rejects a sidestep off a high Nether cliff even when solid lakebed sits within 64 blocks below', () => {
    // Standing at y=76; z<=2 is flat netherrack floor at y=75, z>=3 drops straight to lava (y=31) over netherrack (y=28).
    const netherCliff = (_x: number, y: number, z: number) => {
      if (z <= 2) return y <= 75 ? solid : air;
      if (y <= 28) return solid;
      if (y <= 31) return { name: 'lava', boundingBox: 'empty' };
      return air;
    };
    expect(safeFireballSidestep(netherCliff as any, { x: 0.5, y: 76, z: 0.5 }, 0, 1)).toBe(false);
    expect(safeFireballSidestep(netherCliff as any, { x: 0.5, y: 76, z: 0.5 }, 0, -1)).toBe(true);
  });

  it('rejects a shallow 2-block step into lava', () => {
    const shallowLava = (_x: number, y: number, z: number) => {
      if (z <= 2) return y <= 33 ? solid : air;
      if (y <= 30) return solid;
      if (y <= 32) return { name: 'lava', boundingBox: 'empty' };
      return air;
    };
    expect(safeFireballSidestep(shallowLava as any, { x: 0.5, y: 34, z: 0.5 }, 0, 1)).toBe(false);
  });

  it('throttles rim step-offs after cooldown and yields when hurt or sheltering', () => {
    expect(shouldStepOffRimNow(true, 3000, true, null, 20, 'obtain')).toBe(true);
    expect(shouldStepOffRimNow(true, 1000, true, null, 20, 'obtain')).toBe(false);
    expect(shouldStepOffRimNow(true, 3000, true, null, 10, 'obtain')).toBe(false);
    expect(shouldStepOffRimNow(true, 3000, true, null, 20, 'shelter')).toBe(false);
  });

  it('rejects diagonal rim escapes whose corner shoulders drop into a crater or void', () => {
    const feet = { x: 0, y: 73, z: 0 };
    const world = (x: number, y: number, z: number) => {
      if (y === 72 && x >= 0 && x <= 3 && z >= -2 && z <= 0) return solid;
      if (y === 72 && x === -1 && z === 1) return solid;
      return air;
    };
    expect(pickSaferRimCell(world as any, feet)).toEqual({ x: 1, y: 73, z: -1 });
    // Isolated diagonal corner with open air on both shoulders must be rejected completely.
    const isolatedDiagonal = (x: number, y: number, z: number) => {
      if (y === 72 && x === 0 && z === 0) return solid;
      if (y === 72 && Math.abs(x + 1) <= 1 && Math.abs(z - 1) <= 1 && !(x === 0 && z === 0) && !(x === -1 && z === 0) && !(x === 0 && z === 1)) return solid;
      return air;
    };
    expect(pickSaferRimCell(isolatedDiagonal as any, feet)).toBeNull();
  });

  it('retreats and places cover when repeatedly bombarded by a ghast at the same spot', async () => {
    const { shouldRetreatFromGhastBombardment } = await import('../../src/reflexes/breath_guard.js');
    expect(shouldRetreatFromGhastBombardment(1, true)).toBe(false);
    expect(shouldRetreatFromGhastBombardment(2, true)).toBe(true);
    expect(shouldRetreatFromGhastBombardment(3, false)).toBe(false);
  });

  it('cools down reached rim target cells unconditionally to avoid bridge-tip ping-pong', async () => {
    const fs = await import('node:fs');
    const src = fs.readFileSync('src/reflexes/breath_guard.ts', 'utf8');
    expect(src).toMatch(/Cool down `c` unconditionally[\s\S]*?recentRimCells\.set\(`\$\{c\.x\},\$\{c\.y\},\$\{c\.z\}`, Date\.now\(\) \+ 20000\);/);
  });

  it('stacks ghast rim cover two blocks tall to block eye-height fireballs', async () => {
    const fs = await import('node:fs');
    const src = fs.readFileSync('src/reflexes/breath_guard.ts', 'utf8');
    expect(src).toMatch(/Stack a second block at eye height[\s\S]*?cover\.target\.y \+ 1/);
    expect(src).not.toMatch(/BLAST_BLOCKS = \[[^\]]*'netherrack'/);
  });

  it('refuses to sprint-sidestep ghast fireballs when standing on a narrow bridge or rim', async () => {
    const { shouldSidestepFireball } = await import('../../src/reflexes/breath_guard.js');
    expect(shouldSidestepFireball(true, true)).toBe(false);
    expect(shouldSidestepFireball(false, false)).toBe(false);
    expect(shouldSidestepFireball(true, false)).toBe(false);
    expect(shouldSidestepFireball(false, true)).toBe(true);
  });
});
