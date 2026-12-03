import { describe, it, expect } from 'vitest';
import { nearestLand } from '../../src/skills/triangulate.js';

type B = { name: string; boundingBox?: string } | null;
const stone = { name: 'stone', boundingBox: 'block' };
const sand = { name: 'sand', boundingBox: 'block' };
const water = { name: 'water', boundingBox: 'empty' };
const air = { name: 'air', boundingBox: 'empty' };

describe('nearestLand', () => {
  it('finds the beach nearest a bot at sea', () => {
    // Sea up to y 62 everywhere, with an island of sand at x >= 30 rising to y 64.
    const blockAt = (x: number, y: number, z: number): B => {
      if (x >= 30) return y <= 64 ? sand : air;
      return y <= 40 ? stone : y <= 62 ? water : air;
    };
    const land = nearestLand(blockAt, 0, 0)!;
    expect(land.x).toBeGreaterThanOrEqual(30);
    expect(land.x).toBeLessThan(36);
    expect(land.y).toBe(65);
  });

  it('returns null in open sea', () => {
    const blockAt = (_x: number, y: number): B => (y <= 40 ? stone : y <= 62 ? water : air);
    expect(nearestLand(blockAt, 0, 0, 24)).toBeNull();
  });
});
