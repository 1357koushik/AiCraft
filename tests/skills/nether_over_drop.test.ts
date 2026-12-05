import { describe, expect, it } from 'vitest';
import { besideDrop, overDrop } from '../../src/skills/world.js';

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

describe('besideDrop (path cost beside a Nether cliff rim)', () => {
  const floor = (cells: Array<[number, number]>, y: number) => cells.map(([x, z]) => [x, y, z] as [number, number, number]);
  const around: Array<[number, number]> = [[0, 0], [1, 0], [-1, 0], [0, 1], [0, -1]];
  it('is false on a flat floor', () => {
    expect(besideDrop(botWith(floor(around, 63)), { x: 0, y: 64, z: 0 })).toBe(false);
  });
  it('is true with a deep hole beside the cell', () => {
    expect(besideDrop(botWith(floor(around.filter(([x]) => x !== 1), 63)), { x: 0, y: 64, z: 0 })).toBe(true);
  });
  it('is false beside a 3-block step down', () => {
    expect(besideDrop(botWith([...floor(around.filter(([x]) => x !== 1), 63), [1, 60, 0]]), { x: 0, y: 64, z: 0 })).toBe(false);
  });
  it('is false beside a wall', () => {
    expect(besideDrop(botWith([...floor(around.filter(([x]) => x !== 1), 63), [1, 64, 0]]), { x: 0, y: 64, z: 0 })).toBe(false);
  });
});
