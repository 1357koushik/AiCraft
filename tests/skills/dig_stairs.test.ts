import { describe, it, expect } from 'vitest';
import { openAbove, skyAbove, stairStep, stepToward, turningStairStep } from '../../src/skills/dig_stairs.js';

type B = { name: string; boundingBox: string } | null;
const stone: B = { name: 'end_stone', boundingBox: 'block' };
const air: B = { name: 'air', boundingBox: 'empty' };
/** A world of solid end stone with the given cells set. */
const world = (cells: Record<string, B>) => (x: number, y: number, z: number): B => cells[`${x},${y},${z}`] ?? stone;
const pocket = { '0,0,0': air, '0,1,0': air };

describe('digging a staircase up and out', () => {
  it('steps along the longer axis toward the target', () => {
    expect(stepToward({ x: 36, z: 2 }, { x: 0, z: 0 })).toEqual({ dx: -1, dz: 0 });
    expect(stepToward({ x: 0, z: 0 }, { x: 3, z: -40 })).toEqual({ dx: 0, dz: -1 });
  });

  it('sees open air above only when nothing solid is over the head', () => {
    expect(openAbove(world(pocket), { x: 0, y: 0, z: 0 })).toBe(false);
    const sky: Record<string, B> = { ...pocket };
    for (let y = 2; y < 9; y++) sky[`0,${y},0`] = air;
    expect(openAbove(world(sky), { x: 0, y: 0, z: 0 })).toBe(true);
  });

  it('clears the head room and the step cells, and stands on the block below the step', () => {
    const step = stairStep(world(pocket), { x: 0, y: 0, z: 0 }, { dx: -1, dz: 0 });
    expect('clear' in step && step.clear).toEqual([
      { x: 0, y: 2, z: 0 },
      { x: -1, y: 1, z: 0 },
      { x: -1, y: 2, z: 0 },
      { x: -1, y: 3, z: 0 },
    ]);
    expect('floor' in step && step.floor).toEqual({ x: -1, y: 0, z: 0 });
  });

  it('refuses to open a cell beside lava or water, under gravel, or into obsidian', () => {
    expect(stairStep(world({ ...pocket, '-2,1,0': { name: 'lava', boundingBox: 'empty' } }), { x: 0, y: 0, z: 0 }, { dx: -1, dz: 0 })).toMatchObject({ unsafe: expect.stringMatching(/lava/) });
    expect(stairStep(world({ ...pocket, '-1,4,0': { name: 'gravel', boundingBox: 'block' } }), { x: 0, y: 0, z: 0 }, { dx: -1, dz: 0 })).toMatchObject({ unsafe: expect.stringMatching(/gravel/) });
    expect(stairStep(world({ ...pocket, '-1,2,0': { name: 'obsidian', boundingBox: 'block' } }), { x: 0, y: 0, z: 0 }, { dx: -1, dz: 0 })).toMatchObject({ unsafe: expect.stringMatching(/obsidian/) });
  });

  it('turns the staircase away from a step over a cave with nothing to place a floor against', () => {
    const open: Record<string, B> = { ...pocket };
    for (const k of ['-1,0,0', '-1,-1,0', '-2,0,0', '-1,0,1', '-1,0,-1']) open[k] = air;
    const step = turningStairStep(world(open), { x: 0, y: 0, z: 0 }, { dx: -1, dz: 0 });
    expect('floor' in step && step.floor).toEqual({ x: 0, y: 0, z: -1 });
  });

  it('turns the staircase when the way ahead is unsafe, and gives up only when every way is', () => {
    const turned = turningStairStep(world({ ...pocket, '-1,4,0': { name: 'gravel', boundingBox: 'block' } }), { x: 0, y: 0, z: 0 }, { dx: -1, dz: 0 });
    expect('floor' in turned && turned.floor).toEqual({ x: 0, y: 0, z: -1 });
    const wet = turningStairStep(world({ ...pocket, '0,3,0': { name: 'water', boundingBox: 'empty' } }), { x: 0, y: 0, z: 0 }, { dx: -1, dz: 0 });
    expect(wet).toMatchObject({ unsafe: expect.stringMatching(/every way up: water/) });
    const wetEscape = turningStairStep(world({ ...pocket, '0,3,0': { name: 'water', boundingBox: 'empty' } }), { x: 0, y: 0, z: 0 }, { dx: -1, dz: 0 }, true);
    expect('floor' in wetEscape && wetEscape.floor).toEqual({ x: -1, y: 0, z: 0 });
    expect(stairStep(world({ ...pocket, '-2,1,0': { name: 'lava', boundingBox: 'empty' } }), { x: 0, y: 0, z: 0 }, { dx: -1, dz: 0 }, true)).toMatchObject({ unsafe: expect.stringMatching(/lava/) });
  });
});

describe('skyAbove', () => {
  it('needs open sky, not a cave roof far above', async () => {
    const { skyAbove } = await import('../../src/skills/dig_stairs.js');
    const cave = (_x: number, y: number) => (y === 40 ? { name: 'stone', boundingBox: 'block' } : { name: 'air', boundingBox: 'empty' });
    expect(skyAbove(cave, { x: 0, y: 10, z: 0 })).toBe(false);
    expect(skyAbove(cave, { x: 0, y: 41, z: 0 })).toBe(true);
  });
});

describe('tunnel steps', () => {
  it('clears two cells level, three going down, and refuses lava beside or water above', async () => {
    const { tunnelStep, tunnelHeadings } = await import('../../src/skills/dig_stairs.js');
    const rock = () => ({ name: 'stone', boundingBox: 'block' });
    const level = tunnelStep(rock, { x: 0, y: 20, z: 0 }, { dx: 1, dz: 0 }, 0) as any;
    expect(level.clear).toEqual([{ x: 1, y: 20, z: 0 }, { x: 1, y: 21, z: 0 }]);
    expect(level.floor).toEqual({ x: 1, y: 19, z: 0 });
    const down = tunnelStep(rock, { x: 0, y: 20, z: 0 }, { dx: 1, dz: 0 }, -1) as any;
    expect(down.clear).toHaveLength(3);
    expect(down.floor).toEqual({ x: 1, y: 18, z: 0 });
    // Water beside the cut is fine (it wets the floor); water over it or lava beside it is not.
    const wetSide = (x: number, y: number) => (x === 2 && y === 21 ? { name: 'water', boundingBox: 'empty' } : rock());
    expect('unsafe' in tunnelStep(wetSide, { x: 0, y: 20, z: 0 }, { dx: 1, dz: 0 }, 0)).toBe(false);
    const wetAbove = (x: number, y: number) => (x === 1 && y === 22 ? { name: 'water', boundingBox: 'empty' } : rock());
    expect('unsafe' in tunnelStep(wetAbove, { x: 0, y: 20, z: 0 }, { dx: 1, dz: 0 }, 0)).toBe(true);
    const lavaSide = (x: number, y: number) => (x === 2 && y === 20 ? { name: 'lava', boundingBox: 'empty' } : rock());
    expect('unsafe' in tunnelStep(lavaSide, { x: 0, y: 20, z: 0 }, { dx: 1, dz: 0 }, 0)).toBe(true);
    // Headings: the longer axis first.
    expect(tunnelHeadings({ x: 0, z: 0 }, 100.5, 10.5)[0]).toEqual({ dx: 1, dz: 0 });
    expect(tunnelHeadings({ x: 0, z: 0 }, 10.5, -100.5)[0]).toEqual({ dx: 0, dz: -1 });
  });
});

describe('dry stands', () => {
  it('finds the nearest dry place away from a pool', async () => {
    const { dryStands } = await import('../../src/skills/dig_stairs.js');
    // Floor at y 9, open above; a pool fills x 0..3 at y 10.
    const blockAt = (x: number, y: number) =>
      y <= 9 ? { name: 'stone', boundingBox: 'block' } : y === 10 && x >= 0 && x <= 3 ? { name: 'water', boundingBox: 'empty' } : { name: 'air', boundingBox: 'empty' };
    const stands = dryStands(blockAt, { x: 1, y: 10, z: 0 }, 6);
    expect(stands.length).toBeGreaterThan(0);
    const first = stands[0];
    // Not in the pool nor next to it.
    expect(first.x < -1 || first.x > 4).toBe(true);
    // Custom maxDy locates a dry ledge 5 blocks overhead when lower headroom is flooded.
    const floodedCave = (x: number, y: number) =>
      y >= 15 && x >= 3 ? (y === 15 ? { name: 'stone', boundingBox: 'block' } : { name: 'air', boundingBox: 'empty' }) : { name: 'water', boundingBox: 'empty' };
    expect(dryStands(floodedCave, { x: 0, y: 10, z: 0 }, 6)).toHaveLength(0);
    expect(dryStands(floodedCave, { x: 0, y: 10, z: 0 }, 6, -2, 8).length).toBeGreaterThan(0);
  });
});

describe('open sky', () => {
  it('sees the sky through a canopy of leaves, not through rock', () => {
    const sky = (over: Record<number, B>) => (x: number, y: number, z: number): B => over[y] ?? air;
    expect(skyAbove(sky({ 70: { name: 'dark_oak_leaves', boundingBox: 'block' } }), { x: 0, y: 64, z: 0 }, 100)).toBe(true);
    expect(skyAbove(sky({ 70: stone }), { x: 0, y: 64, z: 0 }, 100)).toBe(false);
  });

  it('distinguishes a walled vertical mine shaft from the open surface', async () => {
    const { atSurface } = await import('../../src/skills/dig_stairs.js');
    const shaft = (x: number, y: number, z: number): B => (x === 0 && z === 0 ? air : y <= 64 ? stone : air);
    expect(skyAbove(shaft, { x: 0, y: 27, z: 0 })).toBe(true);
    expect(atSurface(shaft, { x: 0, y: 27, z: 0 })).toBe(false);
    expect(atSurface(shaft, { x: 0, y: 65, z: 0 })).toBe(true);
    const shallowPit = (x: number, y: number, z: number) =>
      x === 0 && z === 0 ? { name: 'air', boundingBox: 'empty' } : y <= 63 ? { name: 'dirt', boundingBox: 'block' } : { name: 'air', boundingBox: 'empty' };
    expect(atSurface(shallowPit, { x: 0, y: 60, z: 0 })).toBe(false);
  });
});

describe('tunnel steps onto magma', () => {
  it('refuses a step whose floor is a magma block', async () => {
    const { tunnelStep } = await import('../../src/skills/dig_stairs.js');
    const rock = (x: number, y: number) => (x === 1 && y === 19 ? { name: 'magma_block', boundingBox: 'block' } : { name: 'netherrack', boundingBox: 'block' });
    expect('unsafe' in tunnelStep(rock, { x: 0, y: 20, z: 0 }, { dx: 1, dz: 0 }, 0)).toBe(true);
    expect('unsafe' in tunnelStep(rock, { x: 0, y: 20, z: 0 }, { dx: 0, dz: 1 }, 0)).toBe(false);
  });
});

describe('floorSupport', () => {
  it('needs something solid under or beside a gap to place against', async () => {
    const { floorSupport } = await import('../../src/skills/dig_stairs.js');
    const air = () => ({ name: 'air', boundingBox: 'empty' });
    expect(floorSupport(air, { x: 0, y: 0, z: 0 })).toBe(false);
    const ledge = (x: number, y: number, z: number) => (x === -1 && y === 0 && z === 0 ? { name: 'netherrack', boundingBox: 'block' } : air());
    expect(floorSupport(ledge, { x: 0, y: 0, z: 0 })).toBe(true);
  });
});

describe('deepGap', () => {
  it('is true with no ground within 4 under the gap', async () => {
    const { deepGap } = await import('../../src/skills/dig_stairs.js');
    const air = () => ({ name: 'air', boundingBox: 'empty' });
    expect(deepGap(air, { x: 0, y: 90, z: 0 })).toBe(true);
    const shallow = (x: number, y: number) => (y === 87 ? { name: 'netherrack', boundingBox: 'block' } : air());
    expect(deepGap(shallow, { x: 0, y: 90, z: 0 })).toBe(false);
  });

  it('caps exposed Nether skybridges over deep drops after 3 consecutive bridged blocks', async () => {
    const { tooFarOverChasm } = await import('../../src/skills/dig_stairs.js');
    expect(tooFarOverChasm(true, true, true, true, 2)).toBe(false);
    expect(tooFarOverChasm(true, true, true, true, 3)).toBe(true);
    // Covered tunnels, shallow valleys, or non-Nether passages are allowed.
    expect(tooFarOverChasm(true, true, true, false, 10)).toBe(false);
    expect(tooFarOverChasm(true, true, false, true, 10)).toBe(false);
    expect(tooFarOverChasm(false, true, true, true, 10)).toBe(false);
  });
});

describe('place replaceable Nether plants', () => {
  it('treats crimson_roots, warped_roots, and nether_sprouts as replaceable when placing blocks', async () => {
    const { isOccupied } = await import('../../src/skills/place.js');
    expect(isOccupied({ name: 'crimson_roots' })).toBe(false);
    expect(isOccupied({ name: 'warped_roots' })).toBe(false);
    expect(isOccupied({ name: 'nether_sprouts' })).toBe(false);
    expect(isOccupied({ name: 'netherrack' })).toBe(true);
  });
});
