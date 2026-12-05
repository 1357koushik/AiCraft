import { describe, expect, it } from 'vitest';
import { Vec3 } from 'vec3';
import { crossesChasm } from '../../src/skills/explore_for.js';

/** Flat netherrack floor at y 63 except where x is in [hole0, hole1). */
function bot(hole0: number, hole1: number): any {
  return {
    entity: { position: new Vec3(0.5, 64, 0.5) },
    blockAt: (p: Vec3) => (p.y === 63 && !(p.x >= hole0 && p.x < hole1) ? { name: 'netherrack', boundingBox: 'block' } : { name: 'air', boundingBox: 'empty' }),
  };
}

describe('crossesChasm', () => {
  it('sees a wide hole on the way', () => {
    expect(crossesChasm(bot(20, 40), 80, 0)).toBe(true);
  });
  it('lets a narrow gap pass', () => {
    expect(crossesChasm(bot(20, 23), 80, 0)).toBe(false);
  });
  it('is false on flat ground', () => {
    expect(crossesChasm(bot(1000, 1001), 80, 0)).toBe(false);
  });
});
