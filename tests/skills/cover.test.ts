import { describe, it, expect } from 'vitest';
import { coverCells } from '../../src/reflexes/cover.js';

describe('cover from archers', () => {
  it('puts the two blocks on the side the arrows come from', () => {
    const feet = { x: 10, y: 20, z: 5 };
    expect(coverCells(feet, { x: 30, z: 8 })).toEqual([{ x: 11, y: 20, z: 5 }, { x: 11, y: 21, z: 5 }]);
    expect(coverCells(feet, { x: 9, z: -20 })).toEqual([{ x: 10, y: 20, z: 4 }, { x: 10, y: 21, z: 4 }]);
  });
});
