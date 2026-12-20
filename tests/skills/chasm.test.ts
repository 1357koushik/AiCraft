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
});
