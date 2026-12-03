import { describe, it, expect } from 'vitest';
import { Vec3 } from 'vec3';
import { dragonMeleeTarget } from '../../src/skills/fight_dragon.js';

describe('what a perched dragon is hit on', () => {
  it('alternates the head part (dragon id + 1, full damage) and the main body', () => {
    const dragon = { id: 40, name: 'ender_dragon', position: new Vec3(0, 65, 0) };
    expect(dragonMeleeTarget(dragon, 0)).toMatchObject({ id: 41, position: dragon.position });
    expect(dragonMeleeTarget(dragon, 1)).toBe(dragon);
    expect(dragonMeleeTarget(dragon, 2).id).toBe(41);
  });
});
