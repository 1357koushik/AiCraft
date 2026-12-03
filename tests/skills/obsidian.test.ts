import { describe, it, expect } from 'vitest';
import { Vec3 } from 'vec3';
import { findPitCell, findLavaSource } from '../../src/skills/obsidian.js';

const solid = (name = 'stone') => ({ name, boundingBox: 'block', metadata: 0 });
const air = { name: 'air', boundingBox: 'empty', metadata: 0 };

function botIn(world: (p: Vec3) => any, feet = new Vec3(0, 64, 0)) {
  return { entity: { position: feet.offset(0.5, 0, 0.5) }, blockAt: (p: Vec3) => world(p.floored()), registry: { blocksByName: { lava: { id: 9 } } }, findBlocks: () => [] } as any;
}

describe('casting obsidian', () => {
  it('picks a pit two blocks out in solid, non-flammable ground with air above', () => {
    const ground = (p: Vec3) => (p.y <= 63 ? solid() : air);
    const pit = findPitCell(botIn(ground))!;
    expect(pit.y).toBe(63);
    expect(Math.abs(pit.x) + Math.abs(pit.z)).toBeGreaterThanOrEqual(2);
  });

  it('refuses ground that would let the lava run or burn', () => {
    expect(findPitCell(botIn((p: Vec3) => (p.y <= 63 ? solid('oak_planks') : air)))).toBeNull();
    // A ledge: the floor under every candidate is air.
    expect(findPitCell(botIn((p: Vec3) => (p.y === 63 ? solid() : air)))).toBeNull();
  });

  it('only takes lava the bot can stand beside on solid ground', () => {
    const lava = new Vec3(5, 63, 0);
    const bot = botIn((p: Vec3) => (p.equals(lava) ? { name: 'lava', boundingBox: 'empty', metadata: 0 } : p.y <= 63 ? solid() : air));
    bot.findBlocks = () => [lava];
    expect(findLavaSource(bot, 32)?.equals(lava)).toBe(true);
    bot.blockAt = (p: Vec3) => (p.y === 63 ? { name: 'lava', boundingBox: 'empty' } : air);
    expect(findLavaSource(bot, 32)).toBeNull();
  });
});
