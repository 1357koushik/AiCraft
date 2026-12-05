import { describe, it, expect } from 'vitest';
import { burnTicks, autoFuelOrder } from '../../src/skills/use_station.js';

describe('what burns in a furnace', () => {
  it('burns wooden fences and gates, not nether brick or nether wood ones', () => {
    expect(burnTicks('oak_fence')).toBe(300);
    expect(burnTicks('spruce_fence_gate')).toBe(300);
    expect(burnTicks('nether_brick_fence')).toBe(0);
    expect(burnTicks('crimson_fence')).toBe(0);
    expect(burnTicks('warped_stem')).toBe(0);
  });

  it('never picks blaze_rod as automatic furnace fuel even when coal is absent', () => {
    expect(burnTicks('blaze_rod')).toBe(2400);
    expect(autoFuelOrder({ blaze_rod: 8, dark_oak_log: 2, coal: 1 }, 1000)).toEqual(['coal', 'dark_oak_log']);
    expect(autoFuelOrder({ blaze_rod: 8 }, 1000)).toEqual([]);
  });
});
