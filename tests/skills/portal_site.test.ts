import { describe, it, expect } from 'vitest';
import { findPortalSite, portalSiteDig, needsPortalReentry, advancePortalBudget } from '../../src/skills/portal.js';

type B = { name: string; boundingBox?: string } | null;
const stone = { name: 'stone', boundingBox: 'block' };
const air = { name: 'air', boundingBox: 'empty' };

/** Flat ground: solid at y <= 63, air above, with optional overrides. */
function world(over: Record<string, B> = {}, ground = 63) {
  return (x: number, y: number, z: number): B => over[`${x},${y},${z}`] ?? (y <= ground ? stone : air);
}

describe('portal site', () => {
  const feet = { x: 0, y: 64, z: 0 };

  it('needs no digging on flat open ground and keeps the bot out of the frame', () => {
    const blockAt = world();
    expect(portalSiteDig(blockAt, { x: 2, y: 64, z: 0 }, feet)).toBe(0);
    // The bot's own column is not a site.
    expect(portalSiteDig(blockAt, { x: -1, y: 64, z: 0 }, feet)).toBeNull();
    const site = findPortalSite(blockAt, feet)!;
    expect(site.dig).toBe(0);
    expect(site.base.y).toBe(64);
  });

  it('rejects floating, wet and gravel-capped spots', () => {
    expect(portalSiteDig(world(), { x: 2, y: 66, z: 0 }, feet)).toBeNull(); // no floor
    expect(portalSiteDig(world({ '3,65,1': { name: 'water', boundingBox: 'empty' } }), { x: 2, y: 64, z: 0 }, feet)).toBeNull();
    expect(portalSiteDig(world({ '3,69,0': { name: 'gravel', boundingBox: 'block' } }), { x: 2, y: 64, z: 0 }, feet)).toBeNull();
  });

  it('underground, picks the spot with the least to dig', () => {
    // A cave 3 tall (y 64-66) with stone above: every site needs its top two rows dug (8 blocks).
    const cave = (x: number, y: number, z: number): B => (y >= 64 && y <= 66 ? air : stone);
    const site = findPortalSite(cave, feet)!;
    expect(site.dig).toBe(8);
    expect(site.base.y).toBe(64);
    // Solid rock everywhere: 20 blocks to dig, over the limit.
    expect(findPortalSite(() => stone, feet)).toBeNull();
    // With the whole frame allowed dug out, solid rock will do.
    expect(findPortalSite(() => stone, feet, 6, 20)?.dig).toBe(20);
  });

  it('does not count obsidian already where the frame needs it', () => {
    const blockAt = world({ '3,64,0': { name: 'obsidian', boundingBox: 'block' }, '2,64,0': { name: 'dirt', boundingBox: 'block' } });
    // Base (2,64,0): (3,64,0) is a frame cell (bottom row), (2,64,0) is a corner: one block to dig.
    expect(portalSiteDig(blockAt, { x: 2, y: 64, z: 0 }, feet)).toBe(1);
  });

  it('walks back into the portal if pushed out by a reflex while idle', () => {
    expect(needsPortalReentry(false, false)).toBe(true);
    expect(needsPortalReentry(true, false)).toBe(false);
    expect(needsPortalReentry(false, true)).toBe(false);
    expect(advancePortalBudget(25000, 1000, true)).toBe(25000);
    expect(advancePortalBudget(25000, 1000, false)).toBe(24000);
    expect(advancePortalBudget(500, 1000, false)).toBe(0);
  });
});
