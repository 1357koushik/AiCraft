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

describe('a station cell the bot stands in', () => {
  it('counts a cell the bot box reaches into, standing on its edge, and not one clear of it', async () => {
    const { cellTouchesBody } = await import('../../src/actions/techniques.js');
    // On the edge between two cells, the box reaches into both.
    expect(cellTouchesBody({ x: -65.5, y: 57, z: -37 }, { x: -66, y: 57, z: -37 })).toBe(true);
    expect(cellTouchesBody({ x: -65.5, y: 57, z: -37 }, { x: -66, y: 57, z: -38 })).toBe(true);
    // In the middle of its cell, not into the next.
    expect(cellTouchesBody({ x: -65.5, y: 57, z: -37.5 }, { x: -66, y: 57, z: -37 })).toBe(false);
    expect(cellTouchesBody({ x: 0.5, y: 64, z: 0.5 }, { x: 1, y: 64, z: 0 })).toBe(false);
    expect(cellTouchesBody({ x: 0.5, y: 64, z: 0.5 }, { x: 0, y: 66, z: 0 })).toBe(false);
  });
});
