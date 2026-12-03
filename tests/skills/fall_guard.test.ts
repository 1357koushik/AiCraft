import { describe, it, expect } from 'vitest';
import { fallDamage, shouldClutch } from '../../src/reflexes/fall_guard.js';

describe('water bucket clutch', () => {
  it('counts a block of damage per block fallen past the third', () => {
    expect(fallDamage(3)).toBe(0);
    expect(fallDamage(10)).toBe(7);
  });
  it('clutches every long fall, and a shorter one only when it would leave the bot at 4 health or less', () => {
    expect(shouldClutch(50, 20)).toBe(true);
    expect(shouldClutch(12, 20)).toBe(true);
    expect(shouldClutch(8, 20)).toBe(false);
    expect(shouldClutch(8, 8)).toBe(true);
    expect(shouldClutch(4, 2)).toBe(false);
  });
});
