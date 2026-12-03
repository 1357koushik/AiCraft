import { describe, it, expect } from 'vitest';
import { Vec3 } from 'vec3';
import { boatFits, heldBoatName, isBoatItem, nearestShore, overWater, shouldUseBoat, waterStretchAhead } from '../../src/skills/boat.js';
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

  it('finds the nearest land from open water, preferring the heading', () => {
    // Sea everywhere at y 62 (the boat floats at y 62.5); a beach at x >= 20 and another at x <= -12.
    const land = (x: number) => x >= 20 || x <= -12;
    const bot: any = {
      entity: { position: new Vec3(0.5, 62.5, 0.5) },
      blockAt: (p: Vec3) => ({
        name: land(p.x) && p.y <= 62 ? 'sand' : p.y <= 62 ? 'water' : 'air',
        boundingBox: land(p.x) && p.y <= 62 ? 'block' : 'empty',
      }),
    };
    expect(overWater(bot)).toBe(true);
    // Heading +x: the beach ahead (20 blocks) beats the one behind (13 blocks, but a half turn costs 16).
    const ahead = nearestShore(bot, 1, 0)!;
    expect(Math.floor(ahead.x)).toBe(20);
    // Heading -x: the near beach behind it is now ahead.
    expect(Math.floor(nearestShore(bot, -1, 0)!.x)).toBe(-12);
    // Nothing within reach.
    expect(nearestShore(bot, 1, 0, 8)).toBeNull();
    // Standing on the beach: not over water.
    bot.entity.position = new Vec3(25.5, 63, 0.5);
    expect(overWater(bot)).toBe(false);
  });
});

describe('boat driving', () => {
  it('lets the hull go only where it floats clear of land', () => {
    // Water at y 62 for x < 10, a sand bank from x 10 on rising to y 63.
    const blockAt = (x: number, y: number): any =>
      x >= 10 ? (y <= 63 ? { name: 'sand', boundingBox: 'block' } : { name: 'air', boundingBox: 'empty' }) : y <= 62 ? { name: 'water', boundingBox: 'empty' } : { name: 'air', boundingBox: 'empty' };
    expect(boatFits(blockAt, 5.5, 62.4, 0.5)).toBe(true);
    // The hull's corner (0.7 out) reaches the bank at x 10.
    expect(boatFits(blockAt, 9.5, 62.4, 0.5)).toBe(false);
    expect(boatFits(blockAt, 8.9, 62.4, 0.5)).toBe(true);
    // Kelp under the surface is water to a boat.
    const kelpy = (x: number, y: number): any => (x < 10 && (y === 61 || y === 62) ? { name: y === 62 ? 'kelp' : 'kelp_plant', boundingBox: 'empty' } : blockAt(x, y));
    expect(boatFits(kelpy, 5.5, 62.4, 0.5)).toBe(true);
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
