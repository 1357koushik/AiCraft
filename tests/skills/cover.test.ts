import { describe, it, expect } from 'vitest';
import { Vec3 } from 'vec3';
import { ARCHERS, coverCells, hasCoverSupport } from '../../src/reflexes/cover.js';

describe('cover from archers', () => {
  it('includes blazes alongside bow/crossbow mobs so hurt bots shield or build cover instead of burning', () => {
    expect(ARCHERS.has('blaze')).toBe(true);
    expect(ARCHERS.has('skeleton')).toBe(true);
  });
  it('puts the two blocks on the side the arrows come from', () => {
    const feet = { x: 10, y: 20, z: 5 };
    expect(coverCells(feet, { x: 30, z: 8 })).toEqual([{ x: 11, y: 20, z: 5 }, { x: 11, y: 21, z: 5 }]);
    expect(coverCells(feet, { x: 9, z: -20 })).toEqual([{ x: 10, y: 20, z: 4 }, { x: 10, y: 21, z: 4 }]);
  });

  it('detects when cover cells have solid ground support vs hanging over a cliff edge', () => {
    const feet = { x: 22, y: 97, z: 104 };
    const air = { name: 'air', boundingBox: 'empty' };
    const stone = { name: 'netherrack', boundingBox: 'block' };
    const flat = (p: Vec3) => (p.y <= 96 ? stone : air);
    expect(hasCoverSupport(flat, feet, { x: 22, z: 90 })).toBe(true);
    // Drop on the side the skeleton shoots from (z=103 has no floor below y=97).
    const cliff = (p: Vec3) => (p.z <= 103 ? air : p.y <= 96 ? stone : air);
    expect(hasCoverSupport(cliff, feet, { x: 22, z: 90 })).toBe(false);
  });
});
