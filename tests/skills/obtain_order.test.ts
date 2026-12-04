import { describe, it, expect } from 'vitest';
import { minedDeep } from '../../src/skills/obtain.js';

describe('obtain ingredient order', () => {
  it('knows which ingredients are dug deep', () => {
    expect(minedDeep('diamond')).toBe(true);
    expect(minedDeep('redstone')).toBe(true);
    expect(minedDeep('stick')).toBe(false);
    expect(minedDeep('cobblestone')).toBe(false);
  });
});

describe('obtain food', () => {
  it('cooks the meat of the nearest farm animal, beef when none is in sight', async () => {
    const { foodFor } = await import('../../src/skills/obtain.js');
    const { Vec3 } = await import('vec3');
    const bot: any = {
      entity: { position: new Vec3(0, 64, 0) },
      entities: { 1: { name: 'sheep', position: new Vec3(30, 64, 0) }, 2: { name: 'pig', position: new Vec3(8, 64, 0) }, 3: { name: 'zombie', position: new Vec3(2, 64, 0) } },
    };
    expect(foodFor(bot)).toBe('cooked_porkchop');
    expect(foodFor({ entity: bot.entity, entities: {} })).toBe('cooked_beef');
  });
});

describe('herds', () => {
  it('counts farm animals by kind within reach', async () => {
    const { herdsNear } = await import('../../src/skills/obtain.js');
    const { Vec3 } = await import('vec3');
    const bot: any = {
      entity: { position: new Vec3(0, 64, 0) },
      entities: { 1: { name: 'sheep', position: new Vec3(5, 64, 0) }, 2: { name: 'sheep', position: new Vec3(8, 64, 0) }, 3: { name: 'cow', position: new Vec3(100, 64, 0) }, 4: { name: 'zombie', position: new Vec3(2, 64, 0) } },
    };
    expect(herdsNear(bot, 64)).toEqual({ sheep: 2 });
  });
});

describe('pearls in the Nether', () => {
  it('walks to the far side of the warped forest along a turning heading, and not where the forest stops short', async () => {
    const { forestWalkTarget } = await import('../../src/skills/obtain.js');
    const { Vec3 } = await import('vec3');
    // Nylium from x -10 to 40 along z 0.
    const nylium = Array.from({ length: 51 }, (_, i) => new Vec3(i - 10, 60, 0));
    const bot: any = { registry: { blocksByName: { warped_nylium: { id: 7 } } }, entity: { position: new Vec3(0, 61, 0) }, findBlocks: () => nylium };
    expect(forestWalkTarget(bot, 0)).toEqual({ x: 40.5, z: 0.5 });
    // Heading 2.4 rad points mostly west, where the forest ends 10 blocks off: too short a walk.
    expect(forestWalkTarget(bot, 1)).toBeNull();
  });
});

describe('mushrooms', () => {
  it('picks wild mushrooms, not only the huge mushroom blocks', async () => {
    const { waysToGet } = await import('../../src/brain/requirements.js');
    expect(waysToGet('brown_mushroom')[0]).toMatchObject({ kind: 'mine', blocks: expect.arrayContaining(['brown_mushroom']) });
    expect(waysToGet('red_mushroom')[0]).toMatchObject({ kind: 'mine', blocks: ['red_mushroom', 'red_mushroom_block'] });
  });
});

describe('finding a biome in the loaded chunks', () => {
  it('picks the nearest loaded point of the biome, and none when it is not loaded', async () => {
    const { nearestBiomeXZ } = await import('../../src/skills/explore_for.js');
    const { Vec3 } = await import('vec3');
    // Warped forest east of x 100 or north of z -150.
    const bot: any = {
      entity: { position: new Vec3(0, 70, 0) },
      registry: { biomes: { 1: { name: 'crimson_forest' }, 59: { name: 'warped_forest' } } },
      world: { getBiome: (p: any) => (p.x >= 100 || p.z <= -150 ? 59 : 1) },
    };
    expect(nearestBiomeXZ(bot, 'warped_forest', 192)).toEqual({ x: 104.5, z: 0.5 });
    expect(nearestBiomeXZ(bot, 'warped_forest', 64)).toBeNull();
  });
});
