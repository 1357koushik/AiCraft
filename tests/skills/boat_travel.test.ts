import { describe, it, expect } from 'vitest';
import { Vec3 } from 'vec3';
import { heldBoatName, isBoatItem, shouldUseBoat, waterStretchAhead } from '../../src/skills/boat.js';
import { exploreForSkill, searchWaypoints } from '../../src/skills/explore_for.js';

describe('boat crossing helpers', () => {
  it('recognizes all wooden boat and bamboo raft items', () => {
    expect(isBoatItem('oak_boat')).toBe(true);
    expect(isBoatItem('spruce_chest_boat')).toBe(true);
    expect(isBoatItem('bamboo_raft')).toBe(true);
    expect(isBoatItem('bamboo_chest_raft')).toBe(true);
    expect(isBoatItem('oak_log')).toBe(false);
    expect(heldBoatName([{ name: 'cobblestone' }, { name: 'birch_boat' }])).toBe('birch_boat');
    expect(heldBoatName([{ name: 'cobblestone' }])).toBeNull();
  });

  it('uses a boat only when wide water lies ahead and a boat is held', () => {
    expect(shouldUseBoat(6, true, 30)).toBe(true);
    expect(shouldUseBoat(3, true, 30)).toBe(false); // narrow stream: just wade/walk
    expect(shouldUseBoat(8, false, 30)).toBe(false); // no boat held
    expect(shouldUseBoat(8, true, 6)).toBe(false); // almost arrived
  });

  it('counts contiguous water blocks ahead along the heading', () => {
    const bot: any = {
      entity: { position: new Vec3(0.5, 63, 0.5) },
      blockAt: (p: Vec3) => ({ name: p.x >= 2 && p.x <= 8 && p.y === 62 ? 'water' : 'grass_block' }),
    };
    expect(waterStretchAhead(bot, 20, 0, 12)).toBe(7);
    expect(waterStretchAhead(bot, -20, 0, 12)).toBe(0);
  });
});

describe('explore_for long-distance and village support', () => {
  it('accepts maxDistance up to 2048 and builds directional waypoints past 1000 blocks', () => {
    const parsed = exploreForSkill.args.parse({ target: 'village', maxDistance: 1536, direction: 'east' });
    expect(parsed.maxDistance).toBe(1536);
    const pts = searchWaypoints(1536, 'east');
    expect(pts[pts.length - 1].dx).toBe(1536);
  });
});
