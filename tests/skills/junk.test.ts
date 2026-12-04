import { describe, it, expect } from 'vitest';
import { junkToDrop } from '../../src/skills/junk.js';

describe('junk', () => {
  it('drops low-value blocks down to the kept amounts, never gravel, flint or what is being fetched', () => {
    const counts = { cobblestone: 150, cobbled_deepslate: 200, andesite: 40, dirt: 20, gravel: 30, flint: 2, diamond: 3 };
    expect(junkToDrop(counts)).toEqual({ cobblestone: 86, cobbled_deepslate: 168, andesite: 40, dirt: 4 });
    expect(junkToDrop(counts, ['cobbled_deepslate'])).toEqual({ cobblestone: 86, andesite: 40, dirt: 4 });
  });
});
