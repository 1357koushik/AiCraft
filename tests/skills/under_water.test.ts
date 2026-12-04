import { describe, it, expect } from 'vitest';
import { underWater } from '../../src/reflexes/guard.js';

describe('what the head cannot breathe in', () => {
  it('counts water plants and waterlogged blocks as water, and air as air', () => {
    expect(underWater({ name: 'water' })).toBe(true);
    expect(underWater({ name: 'kelp_plant' })).toBe(true);
    expect(underWater({ name: 'tall_seagrass' })).toBe(true);
    expect(underWater({ name: 'oak_stairs', getProperties: () => ({ waterlogged: true }) })).toBe(true);
    expect(underWater({ name: 'oak_stairs', getProperties: () => ({ waterlogged: false }) })).toBe(false);
    expect(underWater({ name: 'air' })).toBe(false);
    expect(underWater(null)).toBe(false);
  });
});
