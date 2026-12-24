import { describe, expect, it } from 'vitest';
import { Vec3 } from 'vec3';
import { crossesChasm, legMadeProgress, netherTunnelY, resolveTarget, shouldAbortNetherStall, shouldBreakNetherPlateau, shouldSkipChasmLeg } from '../../src/skills/explore_for.js';

/** Flat netherrack floor at y 63 except where x is in [hole0, hole1). */
function bot(hole0: number, hole1: number): any {
  return {
    entity: { position: new Vec3(0.5, 64, 0.5) },
    blockAt: (p: Vec3) => (p.y === 63 && !(p.x >= hole0 && p.x < hole1) ? { name: 'netherrack', boundingBox: 'block' } : { name: 'air', boundingBox: 'empty' }),
  };
}

describe('crossesChasm', () => {
  it('lets a deep valley with a floor pass', () => {
    const valley: any = {
      entity: { position: new Vec3(0.5, 90, 0.5) },
      blockAt: (p: Vec3) => {
        const floorY = p.x >= 20 && p.x < 40 ? 50 : 89;
        return p.y === floorY ? { name: 'netherrack', boundingBox: 'block' } : { name: 'air', boundingBox: 'empty' };
      },
    };
    expect(crossesChasm(valley, 80, 0)).toBe(false);
  });
  it('sees a wide hole on the way', () => {
    expect(crossesChasm(bot(20, 40), 80, 0)).toBe(true);
  });
  it('lets a narrow gap pass', () => {
    expect(crossesChasm(bot(20, 23), 80, 0)).toBe(false);
  });
  it('is false on flat ground and ignores gaps beyond the 56-block hop horizon', () => {
    expect(crossesChasm(bot(1000, 1001), 80, 0)).toBe(false);
    expect(crossesChasm(bot(65, 85), 120, 0)).toBe(false);
  });
  it('stops skipping legs once 4 in a row cross a chasm and keeps Nether tunnels in y 42..96', () => {
    expect(shouldSkipChasmLeg(true, true, 0)).toBe(true);
    expect(shouldSkipChasmLeg(true, true, 3)).toBe(true);
    expect(shouldSkipChasmLeg(true, true, 4)).toBe(false);
    expect(netherTunnelY(105)).toBe(96);
    expect(netherTunnelY(79)).toBe(79);
    expect(netherTunnelY(47)).toBe(47);
    expect(netherTunnelY(35)).toBe(42);
  });

  it('credits legs that advance >= 12 blocks to new ground without looping on recent endpoints', () => {
    expect(legMadeProgress(40, { x: 61, z: 16 }, [{ x: 32, z: 76 }])).toBe(true);
    expect(legMadeProgress(40, { x: 35, z: 78 }, [{ x: 32, z: 76 }])).toBe(false);
    expect(legMadeProgress(5, { x: 61, z: 16 }, [])).toBe(false);
  });

  it('triggers Nether plateau breakout once 4+ legs stall within 75% of maxDist', () => {
    expect(shouldBreakNetherPlateau(true, 4, 4, 95, 1024)).toBe(true);
    expect(shouldBreakNetherPlateau(true, 6, 4, 210, 1024)).toBe(true);
    expect(shouldBreakNetherPlateau(true, 3, 4, 95, 1024)).toBe(false);
    expect(shouldBreakNetherPlateau(true, 6, 4, 800, 1024)).toBe(false);
    expect(shouldBreakNetherPlateau(false, 6, 4, 95, 1024)).toBe(false);
    // Must not abort on the very iteration the first breakout runs (stage4_7_81 stopped at 66m).
    expect(shouldAbortNetherStall(true, 4, 1)).toBe(false);
    expect(shouldAbortNetherStall(true, 12, 3)).toBe(false);
    expect(shouldAbortNetherStall(true, 12, 4)).toBe(true);
    expect(shouldAbortNetherStall(true, 16, 0)).toBe(true);
    expect(shouldAbortNetherStall(false, 16, 4)).toBe(false);
  });

  it('resolves far_spot without block filters for open-distance relocation walks', () => {
    expect(resolveTarget(['stone'], 'far_spot')).toEqual({ label: 'far_spot', names: [] });
  });

  it('picks a solid cardinal Nether axis and generates straight 64m corridor waypoints', async () => {
    const { NETHER_REGION_SIZE, NETHER_SCAN_STEP, netherCorridorWaypoints, pickBestNetherCardinalAxis } = await import('../../src/skills/explore_for.js');
    expect(NETHER_REGION_SIZE).toBe(432);
    expect(NETHER_SCAN_STEP).toBe(64);
    const blockAt = (p: Vec3) => {
      // Lava to north/south/west, solid netherrack floor to the east (+x).
      if (p.x > 4 && Math.abs(p.z) <= 2 && p.y === 63) return { name: 'netherrack', boundingBox: 'block' };
      if (p.y === 63) return { name: 'lava', boundingBox: 'empty' };
      return { name: 'air', boundingBox: 'empty' };
    };
    const axis = pickBestNetherCardinalAxis(blockAt, { x: 0, y: 64, z: 0 });
    expect(axis).toBe('east');
    const pts = netherCorridorWaypoints(256, axis);
    expect(pts).toEqual([
      { dx: 64, dz: 0 },
      { dx: 128, dz: 0 },
      { dx: 192, dz: 0 },
      { dx: 256, dz: 0 },
    ]);
  });

  it('keeps breakoutIdx locked on a winning cardinal direction and only rotates on stall', async () => {
    const { nextBreakoutIdx } = await import('../../src/skills/explore_for.js');
    expect(nextBreakoutIdx(0, true, 4)).toBe(0); // east won -> keep heading east
    expect(nextBreakoutIdx(0, false, 4)).toBe(1); // east stalled -> rotate to south
    expect(nextBreakoutIdx(3, false, 4)).toBe(0); // wrap around cleanly
  });

  it('disables +-60 degree sidesteps on locked straight Nether fortress corridors', async () => {
    const { exploreSidesteps } = await import('../../src/skills/explore_for.js');
    expect(exploreSidesteps(true, 'nether_fortress', false)).toEqual([]);
    expect(exploreSidesteps(true, 'nether_fortress', true)).toEqual([]);
    expect(exploreSidesteps(true, 'warped_nylium', false)).toEqual([60, -60]);
    expect(exploreSidesteps(true, 'warped_nylium', true)).toEqual([]);
    expect(exploreSidesteps(false, 'village', false)).toEqual([60, -60, 120, -120]);
  });

  it('never includes the opposite direction when breaking out of a locked cardinal corridor', async () => {
    const { breakoutAngles } = await import('../../src/skills/explore_for.js');
    const eastBreak = breakoutAngles(0, 'east');
    expect(eastBreak).toHaveLength(3);
    expect(eastBreak.some((a) => Math.cos(a) < -0.5)).toBe(false); // never west!
    const northBreak = breakoutAngles(0, 'north');
    expect(northBreak).toHaveLength(3);
    expect(northBreak.some((a) => Math.sin(a) > 0.5)).toBe(false); // never south!
    // Never reverse straight back along the previous breakout direction (prevents north -> south spatial loops).
    const afterNorth = breakoutAngles(0, 'east', -Math.PI / 2);
    expect(afterNorth.some((a) => Math.sin(a) > 0.5)).toBe(false); // never south!
    expect(afterNorth.some((a) => Math.cos(a) < -0.5)).toBe(false); // never west!
    expect(breakoutAngles(0, null)).toHaveLength(4);
  });

  it('re-anchors a locked Nether corridor perpendicular lane after a plateau breakout', async () => {
    const { reanchorCorridor, corridorWaypointXZ } = await import('../../src/skills/explore_for.js');
    const start = { x: 45, z: 88 };
    const shifted = reanchorCorridor(start, { x: 112, z: 1 }, 'east');
    expect(shifted).toEqual({ x: 45, z: 1 });
    expect(corridorWaypointXZ(start, shifted, 'east', 128)).toEqual({ x: 173, z: 1 });
    // Small drift does not re-anchor the lane.
    expect(reanchorCorridor(start, { x: 112, z: 82 }, 'east')).toEqual(start);
  });

  it('never jumps on a non-upward Nether tunnel step near a drop and detects lateral drift', async () => {
    const { shouldJumpDuringTunnelStep, tunnelLateralDriftExceeded } = await import('../../src/skills/dig_stairs.js');
    expect(shouldJumpDuringTunnelStep(false, true, true, 4)).toBe(false);
    expect(shouldJumpDuringTunnelStep(false, true, false, 4)).toBe(true);
    expect(shouldJumpDuringTunnelStep(true, true, true, 0)).toBe(true);
    expect(tunnelLateralDriftExceeded(113.28, 32.43, 113.5, 30.5, 1, 0)).toBe(true);
    expect(tunnelLateralDriftExceeded(113.1, 30.6, 113.5, 30.5, 1, 0)).toBe(false);
  });

  it('gives locked Nether corridors enough loop iterations to tolerate chasm skips and short stops', async () => {
    const { maxExploreIterations } = await import('../../src/skills/explore_for.js');
    expect(maxExploreIterations(16, true)).toBe(64);
    expect(maxExploreIterations(16, false)).toBe(16);
  });

  it('forbids stepping backwards along a locked corridor bridge during tunnelToward breakouts', async () => {
    const { isHeadingForbidden } = await import('../../src/skills/dig_stairs.js');
    const forbidWest = { dx: -1, dz: 0 };
    expect(isHeadingForbidden({ dx: -1, dz: 0 }, forbidWest)).toBe(true);
    expect(isHeadingForbidden({ dx: 0, dz: -1 }, forbidWest)).toBe(false);
    expect(isHeadingForbidden({ dx: 1, dz: 0 }, forbidWest)).toBe(false);
    expect(isHeadingForbidden({ dx: -1, dz: 0 }, undefined)).toBe(false);
    // Forbid both corridor reverse (west) and active breakout reverse (south) to block 180-degree U-turns.
    const forbidBoth = [{ dx: -1, dz: 0 }, { dx: 0, dz: 1 }];
    expect(isHeadingForbidden({ dx: 0, dz: 1 }, forbidBoth)).toBe(true);
    expect(isHeadingForbidden({ dx: -1, dz: 0 }, forbidBoth)).toBe(true);
    expect(isHeadingForbidden({ dx: 1, dz: 0 }, forbidBoth)).toBe(false);
    expect(isHeadingForbidden({ dx: 0, dz: -1 }, forbidBoth)).toBe(false);
  });

  it('crafts a backup stone_pickaxe during tunneling when all pickaxes break and materials exist', async () => {
    const { shouldCraftBackupPickaxe } = await import('../../src/skills/dig_stairs.js');
    expect(shouldCraftBackupPickaxe({ cobblestone: 10, crafting_table: 1, oak_planks: 2 })).toBe(true);
    expect(shouldCraftBackupPickaxe({ cobblestone: 10, stick: 2 }, true)).toBe(true);
    expect(shouldCraftBackupPickaxe({ diamond_pickaxe: 1, cobblestone: 10, crafting_table: 1, stick: 2 })).toBe(false);
    expect(shouldCraftBackupPickaxe({ cobblestone: 10, crafting_table: 1, oak_planks: 1 })).toBe(false);
    expect(shouldCraftBackupPickaxe({ cobblestone: 2, crafting_table: 1, stick: 2 })).toBe(false);
  });

  it('triggers a bounded vertical breakout when all horizontal Nether breakout directions stall', async () => {
    const { shouldTryVerticalBreakout, verticalBreakoutTargetY } = await import('../../src/skills/explore_for.js');
    expect(shouldTryVerticalBreakout(true, 0)).toBe(true);
    expect(shouldTryVerticalBreakout(true, 3.9)).toBe(true);
    expect(shouldTryVerticalBreakout(true, 4)).toBe(false);
    expect(shouldTryVerticalBreakout(false, 0)).toBe(false);

    expect(verticalBreakoutTargetY(70)).toEqual({ up: 78, down: 62 });
    expect(verticalBreakoutTargetY(100)).toEqual({ up: null, down: 92 });
    expect(verticalBreakoutTargetY(40)).toEqual({ up: 48, down: null });
  });

  it('forbids reversing back down the previous breakout bridge during corridor tunnel legs', async () => {
    const { buildTunnelForbidDirs } = await import('../../src/skills/explore_for.js');
    // East corridor after a north (-pi/2) breakout: forbid west and south so tunnelToward cannot T-junction back down.
    expect(buildTunnelForbidDirs('east', null, -Math.PI / 2)).toEqual([
      { dx: -1, dz: 0 },
      { dx: 0, dz: 1 },
    ]);
    // Deduplicates matching directions.
    expect(buildTunnelForbidDirs('east', 0, 0)).toEqual([{ dx: -1, dz: 0 }]);
    expect(buildTunnelForbidDirs(null, null, null)).toEqual([]);
  });

  it('maps soul sand standing height (N.875) to block layer N+1 so tunnels clear above it', async () => {
    const { footLevelY } = await import('../../src/skills/dig_stairs.js');
    expect(footLevelY(78.0)).toBe(78);
    expect(footLevelY(78.06)).toBe(78);
    expect(footLevelY(78.5)).toBe(78);
    expect(footLevelY(78.875)).toBe(79);
    expect(footLevelY(79.0)).toBe(79);
  });
});
