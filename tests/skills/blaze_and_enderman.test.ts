import { describe, expect, it } from 'vitest';
import { Vec3 } from 'vec3';
import { planBlazeBunkerWalls, shouldRebuildBlazeBunker } from '../../src/skills/blaze_spawner.js';
import { hasLavaNearPos, isSafePearlDrop, planEndermanRoof } from '../../src/skills/enderman_farm.js';

describe('blaze spawner corner bunker helpers', () => {
  it('plans a 2-high L-shaped shield wall between stand position and spawner', () => {
    const stand = new Vec3(0, 64, 0);
    const spawner = new Vec3(6, 65, 0);
    const walls = planBlazeBunkerWalls(spawner, stand);
    expect(walls).toHaveLength(4);
    expect(walls.map((p) => [p.x, p.y, p.z])).toEqual([
      [1, 64, 0],
      [1, 65, 0],
      [1, 64, 1],
      [1, 65, 1],
    ]);

    const empty = () => ({ name: 'air', boundingBox: 'empty' });
    expect(shouldRebuildBlazeBunker(empty, walls)).toBe(true);

    const partial = (p: Vec3) =>
      p.x === 1 && p.z === 0 && (p.y === 64 || p.y === 65)
        ? { name: 'cobblestone', boundingBox: 'block' }
        : { name: 'air', boundingBox: 'empty' };
    expect(shouldRebuildBlazeBunker(partial, walls)).toBe(false);
  });
});

describe('enderman 3x3 roof and lava-safe pearl pickup helpers', () => {
  it('plans a 9-block 3x3 ceiling at y+2 centered above the bot', () => {
    const roof = planEndermanRoof(new Vec3(10.2, 64.0, -5.7));
    expect(roof).toHaveLength(9);
    expect(roof[0]).toEqual(new Vec3(10, 66, -6));
    expect(roof.every((p) => p.y === 66)).toBe(true);
  });

  it('detects nearby lava and restricts pickup near lava strictly to ender_pearl', () => {
    const at = new Vec3(0, 64, 0);
    const withLava = (p: Vec3) =>
      p.x === 2 && p.y === 63 && p.z === 0
        ? { name: 'lava', boundingBox: 'empty' }
        : { name: 'netherrack', boundingBox: 'block' };
    const noLava = () => ({ name: 'warped_nylium', boundingBox: 'block' });

    expect(hasLavaNearPos(withLava, at, 3)).toBe(true);
    expect(hasLavaNearPos(noLava, at, 3)).toBe(false);

    expect(isSafePearlDrop('ender_pearl', true)).toBe(true);
    expect(isSafePearlDrop('warped_stem', true)).toBe(false);
    expect(isSafePearlDrop('netherrack', true)).toBe(false);
    expect(isSafePearlDrop('warped_stem', false)).toBe(true);
    expect(isSafePearlDrop(undefined, false)).toBe(false);
  });

  it('detects when arriving below warped_nylium and finds the nearest standable floor target', async () => {
    const { findNearestWarpedFloorTarget, needsClimbToWarpedFloor } = await import('../../src/skills/enderman_farm.js');
    expect(needsClimbToWarpedFloor(37, 51)).toBe(true);
    expect(needsClimbToWarpedFloor(50, 51)).toBe(false);
    expect(needsClimbToWarpedFloor(37, null)).toBe(false);

    const fakeBot = {
      entity: { position: new Vec3(17, 37, -86) },
      blockAt: () => ({ name: 'air' }),
      findBlock: ({ useExtraInfo }: any) => {
        const cand = { name: 'warped_nylium', position: new Vec3(16, 50, -87) };
        if (useExtraInfo && !useExtraInfo(cand)) return null;
        return cand;
      },
    };
    expect(findNearestWarpedFloorTarget(fakeBot, 32)).toEqual({ x: 16, y: 51, z: -87 });
  });

  it('refuses to run initial Enderman hunt on a sky bridge before reaching warped_nylium level', async () => {
    const fs = await import('node:fs');
    const src = fs.readFileSync('src/skills/obtain.ts', 'utf8');
    expect(src).toMatch(/findNearestWarpedFloorTarget\(bot, 64\)/);
    expect(src).toMatch(/item === 'ender_pearl' && inNether && !onWarpedLevel/);
  });

  it('keeps the bot on its current floor when same-level Endermen are already nearby', async () => {
    const { pickEndermanTargetFloorY } = await import('../../src/skills/obtain.js');
    const botPos = { x: 26, y: 55, z: -85 };
    const entities = [
      { name: 'enderman', isValid: true, position: new Vec3(36, 56, -88) },
      { name: 'enderman', isValid: true, position: new Vec3(40, 70, -90) },
    ];
    // Even though nyliumFloorY reports an upper shelf at y=70, stay at y=55!
    expect(pickEndermanTargetFloorY(entities, botPos, 70)).toBe(55);
    // When only high-shelf Endermen exist, target their elevation instead of empty ground.
    const highOnly = [{ name: 'enderman', isValid: true, position: new Vec3(36, 70, -88) }];
    expect(pickEndermanTargetFloorY(highOnly, botPos, 79)).toBe(70);
    // When zero Endermen exist nearby, fall back to nyliumFloorY.
    expect(pickEndermanTargetFloorY([], botPos, 60)).toBe(60);
    // Never climb up to Nether ceiling shelves (e.g. y=102) far above the current warped forest floor.
    const ceilingOnly = [{ name: 'enderman', isValid: true, position: new Vec3(36, 102, -88) }];
    expect(pickEndermanTargetFloorY(ceilingOnly, botPos, 102)).toBeNull();
  });

  it('routes open-space fortress bridges along the longer cardinal axis first to avoid E/N forks', async () => {
    const { fortressBridgeWaypoint } = await import('../../src/skills/obtain.js');
    // (255, 77, -141) -> (299, 59, -184): dx=+44, dz=-43 -> straight east at y=77 first!
    expect(fortressBridgeWaypoint({ x: 255, y: 77, z: -141 }, { x: 299, y: 59, z: -184 })).toEqual({
      x: 299,
      y: 77,
      z: -141,
      axis: { dx: 1, dz: 0 },
    });
    // When Z is longer, straight north first.
    expect(fortressBridgeWaypoint({ x: 255, y: 77, z: -141 }, { x: 270, y: 59, z: -195 })).toEqual({
      x: 255,
      y: 77,
      z: -195,
      axis: { dx: 0, dz: -1 },
    });
    // Once close on one axis, aim straight at the brick top (y+1).
    expect(fortressBridgeWaypoint({ x: 297, y: 77, z: -141 }, { x: 299, y: 59, z: -184 })).toEqual({
      x: 299,
      y: 60,
      z: -184,
      axis: { dx: 0, dz: -1 },
    });
  });

  it('scales bridge block reserve to cover open-space fortress crossings', async () => {
    const { fortressBridgeBlockTarget } = await import('../../src/skills/obtain.js');
    expect(fortressBridgeBlockTarget(10)).toBe(48);
    expect(fortressBridgeBlockTarget(64)).toBe(96);
    expect(fortressBridgeBlockTarget(120)).toBe(128);
  });
});
