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

describe('one wood under several names', () => {
  it('reads the wood a log-like item is of', async () => {
    const { woodOf } = await import('../../src/skills/obtain.js');
    expect(woodOf('stripped_birch_wood')).toBe('birch');
    expect(woodOf('birch_log')).toBe('birch');
    expect(woodOf('crimson_stem')).toBe('crimson');
    expect(woodOf('dark_oak_log')).toBe('dark_oak');
  });
});
