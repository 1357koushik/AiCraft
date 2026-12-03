import { describe, it, expect } from 'vitest';
import { Vec3 } from 'vec3';
import { clearLineToFluid, fluidAimPoint } from '../../src/skills/fluid_aim.js';

type B = { name: string; boundingBox?: string; metadata?: number } | null;
const stone = { name: 'stone', boundingBox: 'block' };
const air = { name: 'air', boundingBox: 'empty' };
const water = { name: 'water', boundingBox: 'empty', metadata: 0 };

describe('fluid aim', () => {
  it('aims at the open surface of a pool beside the bot', () => {
    // Ground at y 63, a source at (2, 63, 0), the bot standing at (0, 64, 0).
    const blockAt = (x: number, y: number, z: number): B => (x === 2 && y === 63 && z === 0 ? water : y <= 63 ? stone : air);
    const eye = new Vec3(0.5, 65.62, 0.5);
    const aim = fluidAimPoint(blockAt, eye, new Vec3(2, 63, 0), 'water')!;
    expect(aim).not.toBeNull();
    expect(aim.y).toBeCloseTo(63.88, 2);
  });

  it('finds a side of a source under a ledge when the top is covered', () => {
    // The source at (2, 64, 0) has stone over it at (2, 65, 0); the bot looks from (0, 64, 0) at eye level, open in between.
    const blockAt = (x: number, y: number, z: number): B => {
      if (x === 2 && y === 64 && z === 0) return water;
      if (x === 2 && y === 65 && z === 0) return stone;
      return y <= 63 ? stone : air;
    };
    const eye = new Vec3(0.5, 65.62, 0.5);
    expect(clearLineToFluid(blockAt, eye, new Vec3(2.5, 64.88, 0.5), 'water')).toBe(false);
    const aim = fluidAimPoint(blockAt, eye, new Vec3(2, 64, 0), 'water')!;
    expect(aim).not.toBeNull();
    // The near edge of it: the corner by the ledge's lip or the side facing the bot.
    expect(aim.x).toBeLessThan(2.5);
  });

  it('gives up when rock stands between the eye and the source', () => {
    const blockAt = (x: number, y: number, z: number): B => (x === 3 && y === 64 && z === 0 ? water : x === 2 ? stone : y <= 63 ? stone : air);
    expect(fluidAimPoint(blockAt, new Vec3(0.5, 65.62, 0.5), new Vec3(3, 64, 0), 'water')).toBeNull();
  });

  it('ignores flowing water, which a bucket cannot take', () => {
    const flowing = { name: 'water', boundingBox: 'empty', metadata: 3 };
    const blockAt = (x: number, y: number, z: number): B => (x === 2 && y === 63 && z === 0 ? flowing : y <= 63 ? stone : air);
    expect(fluidAimPoint(blockAt, new Vec3(0.5, 65.62, 0.5), new Vec3(2, 63, 0), 'water')).toBeNull();
  });
});
