import { describe, it, expect } from 'vitest';
import { escapeHeading, hazardAt } from '../../src/reflexes/breath_guard.js';

const solid = { name: 'end_stone', boundingBox: 'block' };
const air = { name: 'air', boundingBox: 'empty' };

describe('dragon breath guard', () => {
  it('finds the cloud the bot stands in, and a dragon fireball close by, not ones farther off', () => {
    const me = { x: 0, y: 64, z: 0 };
    expect(hazardAt(me, [{ kind: 'cloud', pos: { x: 2, y: 64, z: 0 }, radius: 3 }])?.kind).toBe('cloud');
    expect(hazardAt(me, [{ kind: 'cloud', pos: { x: 6, y: 64, z: 0 }, radius: 3 }])).toBeNull();
    expect(hazardAt(me, [{ kind: 'cloud', pos: { x: 1, y: 70, z: 0 }, radius: 3 }])).toBeNull();
    expect(hazardAt(me, [{ kind: 'fireball', pos: { x: 3, y: 67, z: 0 }, radius: 0 }])?.kind).toBe('fireball');
    expect(hazardAt(me, [{ kind: 'fireball', pos: { x: 20, y: 80, z: 0 }, radius: 0 }])).toBeNull();
  });

  it('steps straight away from the hazard on solid ground, and turns aside rather than walk into the void', () => {
    const away = escapeHeading((() => solid) as any, { x: 0, y: 64, z: 0 }, { x: 2, z: 0 })!;
    expect(away.x).toBeCloseTo(-1);
    expect(away.z).toBeCloseTo(0);
    const turned = escapeHeading(((x: number) => (x < 0 ? air : solid)) as any, { x: 0.5, y: 64, z: 0.5 }, { x: 2.5, z: 0.5 })!;
    expect(turned.x).toBeGreaterThanOrEqual(-0.01);
    expect(escapeHeading((() => air) as any, { x: 0, y: 64, z: 0 }, { x: 2, z: 0 })).toBeNull();
  });
});
