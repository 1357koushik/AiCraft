import { describe, it, expect } from 'vitest';
import { burnTicks } from '../../src/skills/use_station.js';

describe('what burns in a furnace', () => {
  it('burns wooden fences and gates, not nether brick or nether wood ones', () => {
    expect(burnTicks('oak_fence')).toBe(300);
    expect(burnTicks('spruce_fence_gate')).toBe(300);
    expect(burnTicks('nether_brick_fence')).toBe(0);
    expect(burnTicks('crimson_fence')).toBe(0);
    expect(burnTicks('warped_stem')).toBe(0);
  });
});
