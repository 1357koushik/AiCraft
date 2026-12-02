import { describe, it, expect } from 'vitest';
import { bridgePlacement, noFloorColumn, voidGuardAction, voidGuardActive, BlockAt } from '../../src/reflexes/void_guard.js';

/**
 * A strip of End island: end stone fills x <= 2 at y 48 and below (the bot walks on y 49); x >= 3 is the void, with
 * nothing below at all.
 */
const island: BlockAt = (x, y) => (x <= 2 && y <= 48 && y >= 40 ? { name: 'end_stone', boundingBox: 'block' } : { name: 'air', boundingBox: 'empty' });
const END = 'minecraft:the_end';

describe('void guard', () => {
  it('noFloorColumn', () => {
    expect(noFloorColumn(island, 1.5, 49, 0.5)).toBe(false);
    expect(noFloorColumn(island, 3.5, 49, 0.5)).toBe(true);
    // A floor more than 64 blocks down does not count.
    const deep: BlockAt = (_x, y) => (y === -20 ? { name: 'stone', boundingBox: 'block' } : { name: 'air', boundingBox: 'empty' });
    expect(noFloorColumn(deep, 0, 49, 0)).toBe(true);
    expect(noFloorColumn(deep, 0, 30, 0)).toBe(false);
    // Unknown (unloaded) is treated as no floor.
    expect(noFloorColumn(() => null, 0, 49, 0)).toBe(true);
  });

  it('is on in the End and deep in the Overworld only', () => {
    expect(voidGuardActive(END, 60)).toBe(true);
    expect(voidGuardActive('minecraft:overworld', -10)).toBe(true);
    expect(voidGuardActive('minecraft:overworld', 64)).toBe(false);
    expect(voidGuardActive('minecraft:the_nether', 10)).toBe(false);
  });

  it('move into a void column is refused', () => {
    // Walking east at sprint speed, half a block from the edge: stop.
    expect(voidGuardAction({ blockAt: island, pos: { x: 2.5, y: 49, z: 0.5 }, vel: { x: 0.28, z: 0 }, onGround: true, dimension: END })).toEqual({ kind: 'stop' });
    // Walking along the edge, or back toward the island: carry on.
    expect(voidGuardAction({ blockAt: island, pos: { x: 2.5, y: 49, z: 0.5 }, vel: { x: 0, z: 0.28 }, onGround: true, dimension: END })).toEqual({ kind: 'none' });
    expect(voidGuardAction({ blockAt: island, pos: { x: 2.5, y: 49, z: 0.5 }, vel: { x: -0.28, z: 0 }, onGround: true, dimension: END })).toEqual({ kind: 'none' });
    // The same move on the Overworld surface is nobody's business.
    expect(voidGuardAction({ blockAt: island, pos: { x: 2.5, y: 49, z: 0.5 }, vel: { x: 0.28, z: 0 }, onGround: true, dimension: 'minecraft:overworld' })).toEqual({ kind: 'none' });
  });

  it('knockback toward void triggers a block place', () => {
    // Knocked just past the edge, in the air over x 3: place a block at 3 48 0 against the end stone at 2 48 0.
    const a = voidGuardAction({ blockAt: island, pos: { x: 3.2, y: 49.4, z: 0.5 }, vel: { x: 0.4, z: 0 }, onGround: false, dimension: END });
    expect(a).toEqual({ kind: 'place', placement: { ref: { x: 2, y: 48, z: 0 }, face: { x: 1, y: 0, z: 0 }, cell: { x: 3, y: 48, z: 0 } } });
    // Thrown two blocks out, nothing to click on: nothing a block can do.
    expect(voidGuardAction({ blockAt: island, pos: { x: 4.5, y: 49.4, z: 0.5 }, vel: { x: 0.4, z: 0 }, onGround: false, dimension: END })).toEqual({ kind: 'falling' });
    // A jump over the island is not an emergency.
    expect(voidGuardAction({ blockAt: island, pos: { x: 1.5, y: 49.8, z: 0.5 }, vel: { x: 0.2, z: 0 }, onGround: false, dimension: END })).toEqual({ kind: 'none' });
    expect(bridgePlacement(island, { x: 1.5, y: 49, z: 0.5 })).toBeNull();
  });
});
