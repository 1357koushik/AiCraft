import { describe, expect, it } from 'vitest';
import { overDrop } from '../../src/skills/world.js';

/** A fake bot whose world is the given solid cells; everything else is air. */
function botWith(solid: Array<[number, number, number]>): any {
  const set = new Set(solid.map((c) => c.join(',')));
  return { blockAt: (p: any) => ({ name: set.has(`${p.x},${p.y},${p.z}`) ? 'netherrack' : 'air', boundingBox: set.has(`${p.x},${p.y},${p.z}`) ? 'block' : 'empty' }) };
}

describe('overDrop (no digging out a floor over a drop in the Nether)', () => {
  it('refuses a floor block over a deep hole', () => {
    expect(overDrop(botWith([[0, 96, 0]]), { x: 0, y: 96, z: 0 })).toBe(true);
  });
  it('allows a floor with one open block under it, then ground', () => {
    expect(overDrop(botWith([[0, 96, 0], [0, 94, 0]]), { x: 0, y: 96, z: 0 })).toBe(false);
  });
  it('allows a head-high block over the feet cell and a floor', () => {
    expect(overDrop(botWith([[0, 98, 0], [0, 96, 0]]), { x: 0, y: 98, z: 0 })).toBe(false);
  });
  it('allows a block resting on solid ground', () => {
    expect(overDrop(botWith([[0, 97, 0], [0, 96, 0]]), { x: 0, y: 97, z: 0 })).toBe(false);
  });
});
