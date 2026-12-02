import { describe, it, expect } from 'vitest';
import { Vec3 } from 'vec3';
import { DESIGN_LIBRARY, evaluateYield, getLibraryDesign, parseSchematicJson, surveySite } from '../../src/building/library.js';
import { BREED_ITEM, CROP_FOR_SEED, farmSkill, isMatureCrop } from '../../src/skills/farm.js';
import { sortStorageSkill, storageCategory } from '../../src/skills/sort_storage.js';

describe('design library, schematic import, site survey, and yield check', () => {
  it('provides all six required library designs with site conditions and yield ranges', () => {
    for (const id of ['crop_farm', 'auto_smelter', 'item_sorter', 'villager_breeder', 'trading_hall', 'mob_drop_tower']) {
      const d = getLibraryDesign(id);
      expect(d).not.toBeNull();
      expect(d!.buildAt({ x: 0, y: 64, z: 0 }).length).toBeGreaterThan(0);
      expect(d!.expectedYield.maxPerMinute).toBeGreaterThanOrEqual(d!.expectedYield.minPerMinute);
    }
  });

  it('imports schematic JSON relative to origin and omits air', () => {
    const blocks = parseSchematicJson(
      {
        blocks: [
          { dx: 0, dy: 0, dz: 0, block: 'minecraft:cobblestone' },
          { dx: 1, dy: 0, dz: 0, block: 'air' },
          { dx: 0, dy: 1, dz: 0, block: 'oak_planks' },
        ],
      },
      { x: 10, y: 64, z: 20 }
    );
    expect(blocks).toEqual([
      { x: 10, y: 64, z: 20, block: 'cobblestone' },
      { x: 10, y: 65, z: 20, block: 'oak_planks' },
    ]);
  });

  it('surveys flat clear sites as ok and flags lava or missing floor', () => {
    const flatBot: any = {
      blockAt: (p: Vec3) => ({ name: p.y < 64 ? 'stone' : 'air', boundingBox: p.y < 64 ? 'block' : 'empty' }),
    };
    const cropSite = DESIGN_LIBRARY.crop_farm.site;
    expect(surveySite(flatBot, cropSite, { x: 0, y: 64, z: 0 }).ok).toBe(true);

    const lavaBot: any = {
      blockAt: (p: Vec3) => ({ name: p.x === 1 && p.y === 64 ? 'lava' : p.y < 64 ? 'stone' : 'air', boundingBox: p.y < 64 ? 'block' : 'empty' }),
    };
    const res = surveySite(lavaBot, cropSite, { x: 0, y: 64, z: 0 });
    expect(res.ok).toBe(false);
    expect(res.hazards).toBeGreaterThan(0);
  });

  it('evaluates measured yield against library bounds', () => {
    const smelter = DESIGN_LIBRARY.auto_smelter;
    expect(evaluateYield(smelter, 0, 5, 60000).withinExpectedRange).toBe(true);
    expect(evaluateYield(smelter, 0, 0, 60000).withinExpectedRange).toBe(false);
  });
});

describe('farm and sort_storage skills', () => {
  it('recognizes mature vs immature crops and valid breeding items', () => {
    expect(isMatureCrop({ name: 'wheat', getProperties: () => ({ age: 7 }) })).toBe(true);
    expect(isMatureCrop({ name: 'wheat', getProperties: () => ({ age: 4 }) })).toBe(false);
    expect(isMatureCrop({ name: 'beetroots', getProperties: () => ({ age: 3 }) })).toBe(true);
    expect(CROP_FOR_SEED.wheat_seeds.block).toBe('wheat');
    expect(BREED_ITEM.cow).toContain('wheat');
  });

  it('checks farm preconditions for planting and breeding', () => {
    const slots: any[] = [];
    slots[10] = { name: 'wheat', count: 2, slot: 10 };
    const bot: any = {
      registry: { itemsByName: {}, blocksByName: {} },
      inventory: { items: () => [slots[10]], slots },
      entity: { position: new Vec3(0, 64, 0) },
    };
    const ctx: any = { bot, signal: new AbortController().signal, log: () => undefined };
    expect(farmSkill.check(ctx, farmSkill.args.parse({ action: 'breed', animal: 'cow' }))).toEqual({ ok: true });
    expect(farmSkill.check(ctx, farmSkill.args.parse({ action: 'plant', crop: 'wheat_seeds' }))).toMatchObject({ ok: false, cause: 'missing_item' });
  });

  it('categorizes storage items consistently and checks chest presence', () => {
    expect(storageCategory('iron_sword')).toBe('tools_combat');
    expect(storageCategory('raw_iron')).toBe('ores_metals');
    expect(storageCategory('cobblestone')).toBe('stone_building');
    expect(storageCategory('oak_log')).toBe('wood_plants');
    expect(storageCategory('cooked_beef')).toBe('food');

    const bot: any = {
      pathfinder: {},
      registry: { blocksByName: { chest: { id: 1 } } },
      entity: { position: new Vec3(0, 64, 0) },
      findBlocks: () => [],
    };
    expect(sortStorageSkill.check({ bot, signal: new AbortController().signal, log: () => undefined }, sortStorageSkill.args.parse({}))).toMatchObject({ ok: false, cause: 'missing_station' });
  });
});
