import { describe, it, expect } from 'vitest';
import { Vec3 } from 'vec3';
import { findPitCell, findLavaSource } from '../../src/skills/obsidian.js';

const solid = (name = 'stone') => ({ name, boundingBox: 'block', metadata: 0 });
const air = { name: 'air', boundingBox: 'empty', metadata: 0 };

function botIn(world: (p: Vec3) => any, feet = new Vec3(0, 64, 0)) {
  return { entity: { position: feet.offset(0.5, 0, 0.5) }, blockAt: (p: Vec3) => world(p.floored()), registry: { blocksByName: { lava: { id: 9 } } }, findBlocks: () => [] } as any;
}

describe('casting obsidian', () => {
  it('picks a pit right beside the feet in solid, non-flammable ground with air above', () => {
    const ground = (p: Vec3) => (p.y <= 63 ? solid() : air);
    const pit = findPitCell(botIn(ground))!;
    expect(pit.y).toBe(63);
    expect(Math.abs(pit.x) + Math.abs(pit.z)).toBe(1);
  });

  it('finds a pit in a cave, where the empty space is cave_air', () => {
    const caveAir = { name: 'cave_air', boundingBox: 'empty', metadata: 0 };
    expect(findPitCell(botIn((p: Vec3) => (p.y <= 63 ? solid('deepslate') : caveAir)))).not.toBeNull();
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

describe('lava stand', () => {
  it('finds a stand on the shore of a lava lake, never in or level with the lava', async () => {
    const { lavaStand } = await import('../../src/skills/obsidian.js');
    const { Vec3 } = await import('vec3');
    // Lava fills x >= 0 at y -55; stone floor everywhere below; the shore (x < 0) is stone up to y -55, air above.
    const blockAt = (p: any) => {
      if (p.y <= -56) return { name: 'stone', boundingBox: 'block' };
      if (p.y === -55) return p.x >= 0 ? { name: 'lava', boundingBox: 'empty' } : { name: 'stone', boundingBox: 'block' };
      return { name: 'air', boundingBox: 'empty' };
    };
    const bot: any = { blockAt, entity: { position: new Vec3(-6, -54, 0) } };
    const stand = lavaStand(bot, new Vec3(0, -55, 0))!;
    expect(stand).not.toBeNull();
    expect(stand.x).toBeLessThan(0);
    expect(stand.y).toBe(-54);
  });
});

describe('lava stand in rock', () => {
  it('picks a stand to cut into the rock when the lava sits in a sealed pocket', async () => {
    const { lavaStand } = await import('../../src/skills/obsidian.js');
    const { Vec3 } = await import('vec3');
    // Lava at y -55 for x 0..3, air over it to y -53, deepslate everywhere else.
    const blockAt = (p: any) => {
      if (p.y === -55 && p.x >= 0 && p.x <= 3 && p.z === 0) return { name: 'lava', boundingBox: 'empty' };
      if (p.y >= -54 && p.y <= -53 && p.x >= 0 && p.x <= 3 && p.z === 0) return { name: 'air', boundingBox: 'empty' };
      return { name: 'deepslate', boundingBox: 'block' };
    };
    const bot: any = { blockAt, entity: { position: new Vec3(-8, -54, 0) } };
    const stand = lavaStand(bot, new Vec3(0, -55, 0))!;
    expect(stand).not.toBeNull();
    expect(blockAt(stand.offset(0, -1, 0)).name).toBe('deepslate');
  });
});

describe('lava to cast from', () => {
  it('passes over lava beside a mob spawner', async () => {
    const { findLavaSources } = await import('../../src/skills/obsidian.js');
    const lavaNear = new Vec3(5, 30, 0);
    const lavaFar = new Vec3(-30, 30, 0);
    const spawner = new Vec3(8, 30, 0);
    const bot: any = {
      entity: { position: new Vec3(0, 31, 0) },
      registry: { blocksByName: { lava: { id: 9 }, spawner: { id: 50 } } },
      blockAt: (p: Vec3) => ({ name: 'stone', boundingBox: 'block', metadata: 0 }),
      findBlocks: (o: any) => (o.matching === 50 ? [spawner] : [lavaNear, lavaFar]),
    };
    expect(findLavaSources(bot, 64).map((p: Vec3) => p.x)).toEqual([-30]);
  });
});
