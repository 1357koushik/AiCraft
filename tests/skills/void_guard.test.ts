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

describe('bridging over the void toward a target', () => {
  // The arrival platform: 5x5 obsidian at y 48 around x 100; the island's edge at x <= 80; void in between.
  const end: BlockAt = (x, y, z) =>
    (y === 48 && x >= 98 && x <= 102 && z >= -2 && z <= 2) || (x <= 80 && y <= 60 && y >= 40) ? { name: 'end_stone', boundingBox: 'block' } : { name: 'air', boundingBox: 'empty' };

  it('steps one cardinal cell at a time, along the longer way first', async () => {
    const { nextBridgeCell } = await import('../../src/skills/void_bridge.js');
    expect(nextBridgeCell({ x: 100.5, z: 0.5 }, { x: 0, z: 0 })).toEqual({ x: 99, z: 0 });
    expect(nextBridgeCell({ x: 100.5, z: 0.5 }, { x: 100, z: 40 })).toEqual({ x: 100, z: 1 });
    expect(nextBridgeCell({ x: 3.5, z: 3.5 }, { x: 3.2, z: 3.9 })).toEqual({ x: 3, z: 3 });
  });

  it('sees the void between the platform and the island, and not on the island', async () => {
    const { voidBetween, pickBridgeBlock } = await import('../../src/skills/void_bridge.js');
    // From the platform's west edge toward the fountain: x 97 and on has no floor.
    expect(voidBetween(end, { x: 98.5, y: 49, z: 0.5 }, { x: 0, z: 0 })).toBe(true);
    // In the middle of the platform the next few cells still have floor... until the edge, within 6 cells.
    expect(voidBetween(end, { x: 101.5, y: 49, z: 0.5 }, { x: 0, z: 0 })).toBe(true);
    // Walking on the island toward the fountain: floor all the way.
    expect(voidBetween(end, { x: 60.5, y: 61, z: 0.5 }, { x: 0, z: 0 })).toBe(false);
    expect(pickBridgeBlock({ end_stone: 0, cobblestone: 12 })).toBe('cobblestone');
    expect(pickBridgeBlock({ bread: 3 })).toBeNull();
  });
});

describe('stepping down a ledge toward a lower target', () => {
  // The island's cliff top at y 59 for x <= 72; the arrival platform 10 blocks lower (floor at y 48) from x 73 on.
  const cliff: BlockAt = (x, y) => (x <= 72 && y <= 59 && y >= 40) || (x >= 73 && y === 48) ? { name: 'end_stone', boundingBox: 'block' } : { name: 'air', boundingBox: 'empty' };

  it('finds the ledge and how far the drop is', async () => {
    const { ledgeToward } = await import('../../src/skills/void_bridge.js');
    expect(ledgeToward(cliff, { x: 72.5, y: 60, z: 0.5 }, { x: 100, y: 49, z: 0 })).toEqual({ drop: 11, cell: { x: 73, z: 0 } });
    // The target is not lower: no reason to drop.
    expect(ledgeToward(cliff, { x: 72.5, y: 60, z: 0.5 }, { x: 100, y: 60, z: 0 })).toBeNull();
    // Still on the cliff top with floor ahead: no ledge yet.
    expect(ledgeToward(cliff, { x: 60.5, y: 60, z: 0.5 }, { x: 100, y: 49, z: 0 })).toBeNull();
    // Over the void (nothing within 12): not a ledge to step off.
    const voidAhead: BlockAt = (x, y) => (x <= 72 && y <= 59 ? { name: 'end_stone', boundingBox: 'block' } : { name: 'air', boundingBox: 'empty' });
    expect(ledgeToward(voidAhead, { x: 72.5, y: 60, z: 0.5 }, { x: 100, y: 49, z: 0 })).toBeNull();
  });

  it('drops only when the fall leaves health to spare', async () => {
    const { dropSurvivable } = await import('../../src/skills/void_bridge.js');
    expect(dropSurvivable(11, 20)).toBe(true); // 8 damage, 12 left
    expect(dropSurvivable(11, 12)).toBe(false); // would end at 4
    expect(dropSurvivable(3, 7)).toBe(true); // a 3-block drop does no damage
  });
});
