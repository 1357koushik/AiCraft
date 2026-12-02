import { describe, it, expect } from 'vitest';
import { canMakeTable } from '../../src/skills/craft.js';

describe('a new crafting table from what is held', () => {
  it('needs 4 planks of any wood, or one log, stem or wood block to make them', () => {
    expect(canMakeTable([{ name: 'oak_planks', count: 2 }, { name: 'birch_planks', count: 2 }])).toBe(true);
    expect(canMakeTable([{ name: 'dark_oak_log', count: 1 }])).toBe(true);
    expect(canMakeTable([{ name: 'crimson_stem', count: 1 }])).toBe(true);
    expect(canMakeTable([{ name: 'oak_planks', count: 3 }, { name: 'stick', count: 8 }, { name: 'diamond', count: 24 }])).toBe(false);
    expect(canMakeTable([])).toBe(false);
  });
});
