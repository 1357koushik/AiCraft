import { describe, it, expect } from 'vitest';
import { minedDeep } from '../../src/skills/obtain.js';

describe('obtain ingredient order', () => {
  it('knows which ingredients are dug deep', () => {
    expect(minedDeep('diamond')).toBe(true);
    expect(minedDeep('redstone')).toBe(true);
    expect(minedDeep('stick')).toBe(false);
    expect(minedDeep('cobblestone')).toBe(false);
  });
});
