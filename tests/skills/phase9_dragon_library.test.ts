import fs from 'fs';
import os from 'os';
import path from 'path';
import { describe, it, expect } from 'vitest';
import { Vec3 } from 'vec3';
import {
  billOfMaterials,
  clearBuildProgress,
  compileDesign,
  loadBuildProgress,
  saveBuildProgress,
} from '../../src/building/design.js';
import { DESIGN_LIBRARY, evaluateYield, getLibraryDesign, surveySite } from '../../src/building/library.js';
import { loadPlanFile } from '../../src/harness/plan_runner.js';
import { validatePlan } from '../../src/skills/contract.js';
import { buildRegistry } from '../../src/skills/registry.js';
import { buildSkill, resolveBuildId } from '../../src/skills/build.js';
import {
  bridgeDirectionToOrigin,
  crystalEngageMode,
  fightDragonSkill,
  isDragonPerched,
  needsVoidBridge,
  pickBridgeScaffold,
} from '../../src/skills/fight_dragon.js';

describe('Phase 9 fight_dragon void-bridge & crystal combat helpers', () => {
  it('computes bridge direction toward origin and detects End void spawn gaps', () => {
    const dir = bridgeDirectionToOrigin({ x: 100, z: 0 });
    expect(dir.x).toBeCloseTo(-1, 5);
    expect(dir.z).toBeCloseTo(0, 5);

    const endSpawnBot: any = {
      entity: { position: new Vec3(100.5, 49, 0.5) },
      blockAt: (p: Vec3) => {
        // 5x5 obsidian platform at x=98..102, y=48, z=-2..2; void everywhere else
        if (p.y === 48 && p.x >= 98 && p.x <= 102 && p.z >= -2 && p.z <= 2) {
          return { name: 'obsidian', boundingBox: 'block' };
        }
        return { name: 'void_air', boundingBox: 'empty' };
      },
    };
    expect(needsVoidBridge(endSpawnBot)).toBe(true);

    // On main End island near origin: no void bridge needed
    const islandBot: any = {
      entity: { position: new Vec3(12, 64, 0) },
      blockAt: () => ({ name: 'end_stone', boundingBox: 'block' }),
    };
    expect(needsVoidBridge(islandBot)).toBe(false);

    // Far from origin but over continuous solid end_stone: no void bridge needed
    const solidOuterBot: any = {
      entity: { position: new Vec3(75, 64, 0) },
      blockAt: (p: Vec3) => (p.y <= 63 ? { name: 'end_stone', boundingBox: 'block' } : { name: 'air', boundingBox: 'empty' }),
    };
    expect(needsVoidBridge(solidOuterBot)).toBe(false);
  });

  it('selects solid scaffold blocks and checks void-bridge readiness in the_end', () => {
    const emptySlots: any[] = [];
    const voidBotNoScaffold: any = {
      game: { dimension: 'minecraft:the_end' },
      entity: { position: new Vec3(100, 49, 0) },
      inventory: { items: () => [], slots: emptySlots },
      blockAt: (p: Vec3) =>
        p.y === 48 && p.x >= 98 && p.x <= 102 ? { name: 'obsidian', boundingBox: 'block' } : { name: 'air', boundingBox: 'empty' },
    };
    const ctx: any = { bot: voidBotNoScaffold, signal: new AbortController().signal, log: () => undefined };
    expect(pickBridgeScaffold(voidBotNoScaffold)).toBeNull();
    expect(fightDragonSkill.check(ctx, fightDragonSkill.args.parse({}))).toMatchObject({ ok: false, cause: 'missing_item' });

    const cobble = { name: 'cobblestone', count: 32, slot: 10 };
    voidBotNoScaffold.inventory = { items: () => [cobble], slots: Object.assign([], { 10: cobble }) };
    expect(pickBridgeScaffold(voidBotNoScaffold)).toBe('cobblestone');
    expect(fightDragonSkill.check(ctx, fightDragonSkill.args.parse({}))).toEqual({ ok: true });
  });

  it('chooses crystal engagement mode cleanly without dead zones and preserves perch detection', () => {
    // No melee on crystals: one broken within 6 blocks blows up on the bot.
    expect(crystalEngageMode(3.5, true)).toBe('retreat');
    expect(crystalEngageMode(5.9, true)).toBe('retreat');
    expect(crystalEngageMode(4.4, false)).toBe('need_bow');
    expect(crystalEngageMode(12, true)).toBe('bow');
    expect(crystalEngageMode(45, true)).toBe('bow');
    expect(crystalEngageMode(70, true)).toBe('approach');
    expect(crystalEngageMode(12, false)).toBe('need_bow');

    expect(isDragonPerched(new Vec3(0, 65, 2), 64)).toBe(true);
    expect(isDragonPerched(new Vec3(20, 75, 0), 64)).toBe(false);

    // crystalsOnly allows arena crystal combat in overworld while default check still requires the_end
    const overworldBot: any = {
      game: { dimension: 'minecraft:overworld' },
      entity: { position: new Vec3(96, 121, 100) },
      inventory: { items: () => [], slots: [] },
      blockAt: () => ({ name: 'stone', boundingBox: 'block' }),
    };
    const ctx: any = { bot: overworldBot, signal: new AbortController().signal, log: () => undefined };
    expect(fightDragonSkill.check(ctx, fightDragonSkill.args.parse({}))).toMatchObject({ ok: false, cause: 'unreachable' });
    expect(fightDragonSkill.check(ctx, fightDragonSkill.args.parse({ crystalsOnly: true }))).toEqual({ ok: true });
  });
});

describe('Phase 9 multi-section BuildProgress resume & DESIGN_LIBRARY survey/yield', () => {
  it('resolves build IDs for design, explicit id, and library builds and supports chunked resume', () => {
    expect(resolveBuildId({ design: { id: 'smelter_v1', origin: { x: 0, y: 64, z: 0 }, layers: [] } })).toBe('smelter_v1');
    expect(resolveBuildId({ library: 'auto_smelter', x: 100, y: 121, z: 100 })).toBe('lib_auto_smelter_100_121_100');
    expect(resolveBuildId({ id: 'custom_chunk', library: 'auto_smelter', x: 1, y: 2, z: 3 })).toBe('custom_chunk');

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aicraft-p9-build-'));
    try {
      saveBuildProgress({ id: 'sec_a', total: 6, completed: ['0,64,0', '1,64,0', '2,64,0'], updatedAt: 10 }, tmpDir);
      const loaded = loadBuildProgress('sec_a', tmpDir);
      expect(loaded?.total).toBe(6);
      expect(loaded?.completed).toHaveLength(3);
      clearBuildProgress('sec_a', tmpDir);
      expect(loadBuildProgress('sec_a', tmpDir)).toBeNull();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }

    // Verify buildSkill.check uses BuildProgress to avoid re-demanding already-completed blocks
    const uniqueId = `phase9_resume_test_${Date.now()}`;
    try {
      saveBuildProgress({ id: uniqueId, total: 4, completed: ['0,64,0', '1,64,0'], updatedAt: Date.now() });
      const planks = { name: 'oak_planks', count: 2, slot: 10 };
      const bot: any = {
        registry: { itemsByName: { oak_planks: { id: 1 } }, blocksByName: { oak_planks: { id: 1 } } },
        inventory: { items: () => [planks], slots: Object.assign([], { 10: planks }) },
        blockAt: () => ({ name: 'air', boundingBox: 'empty' }),
        entities: {},
      };
      const args = buildSkill.args.parse({
        design: {
          id: uniqueId,
          origin: { x: 0, y: 64, z: 0 },
          layers: [{ kind: 'box', from: [0, 0, 0], to: [3, 0, 0], block: 'oak_planks', hollow: false }],
        },
      });
      expect(buildSkill.check({ bot, signal: new AbortController().signal, log: () => undefined }, args)).toEqual({ ok: true });
    } finally {
      clearBuildProgress(uniqueId);
    }
  });

  it('supports automatic_smelter alias, surveys auto_smelter 5-high volume, and evaluates yield', () => {
    const smelter = getLibraryDesign('automatic_smelter');
    expect(smelter?.id).toBe('auto_smelter');
    expect(smelter?.site.footprint.dy).toBe(5);
    expect(DESIGN_LIBRARY.auto_smelter.buildAt({ x: 10, y: 64, z: 10 })).toHaveLength(5);

    const clearBot: any = {
      blockAt: (p: Vec3) => ({ name: p.y < 64 ? 'stone' : 'air', boundingBox: p.y < 64 ? 'block' : 'empty' }),
    };
    expect(surveySite(clearBot, smelter!.site, { x: 10, y: 64, z: 10 }).ok).toBe(true);

    const lavaAtTopBot: any = {
      blockAt: (p: Vec3) =>
        p.x === 10 && p.y === 68 && p.z === 10
          ? { name: 'lava', boundingBox: 'empty' }
          : { name: p.y < 64 ? 'stone' : 'air', boundingBox: p.y < 64 ? 'block' : 'empty' },
    };
    const badSurvey = surveySite(lavaAtTopBot, smelter!.site, { x: 10, y: 64, z: 10 });
    expect(badSurvey.ok).toBe(false);
    expect(badSurvey.hazards).toBe(1);

    expect(evaluateYield(smelter!, 0, 5, 60000).withinExpectedRange).toBe(true);
    expect(evaluateYield(smelter!, 0, 20, 60000).withinExpectedRange).toBe(false);
  });
});

describe('Phase 9 live plan schema validation', () => {
  it('validates phase6_library_smelter.json plan, expectations, and exact BOM', () => {
    const spec = loadPlanFile(path.resolve('scenarios/plans/phase6_library_smelter.json'));
    const check = validatePlan(spec.plan, buildRegistry());
    expect(check.ok ? 'ok' : check.errors.join('; ')).toBe('ok');
    expect(spec.expect.regions?.length).toBeGreaterThanOrEqual(2);
    expect(spec.expect.blocks?.length).toBeGreaterThanOrEqual(3);

    const buildStep = (spec.plan as any).steps[0];
    const blocks = compileDesign(buildStep.args.design);
    const bom = billOfMaterials(blocks);
    expect(bom).toEqual({
      stone_bricks: 16,
      oak_planks: 22,
      chest: 1,
      furnace: 1,
      hopper: 1,
    });
  });

  it('validates phase8_dragon_crystals.json plan and oracle expectations', () => {
    const spec = loadPlanFile(path.resolve('scenarios/plans/phase8_dragon_crystals.json'));
    const check = validatePlan(spec.plan, buildRegistry());
    expect(check.ok ? 'ok' : check.errors.join('; ')).toBe('ok');
    expect(spec.expect.entities).toHaveLength(1);
    expect(spec.expect.equipment).toMatchObject({
      head: 'diamond_helmet',
      chest: 'diamond_chestplate',
      legs: 'diamond_leggings',
      feet: 'diamond_boots',
    });
    expect(spec.expect.maxDeaths).toBe(0);
  });
});

describe('fight_dragon honesty', () => {
  it('counts the fight won only when the exit portal stands in the fountain', async () => {
    const { portalAtFountain } = await import('../../src/skills/fight_dragon.js');
    expect(portalAtFountain([])).toBe(false);
    // A portal somewhere else (the arena edge, a gateway) is not the win.
    expect(portalAtFountain([{ x: 40, z: 3 }])).toBe(false);
    expect(portalAtFountain([{ x: 1, z: -2 }, { x: 40, z: 3 }])).toBe(true);
  });

  it('measures the fountain top and uses it for the perch check', async () => {
    const { fountainTopY, isDragonPerched } = await import('../../src/skills/fight_dragon.js');
    const top = fountainTopY((p: Vec3) => (p.y <= 67 ? { name: 'bedrock' } : { name: 'air' }));
    expect(top).toBe(67);
    expect(fountainTopY(() => null)).toBeNull();
    // On a fountain at 67, a dragon at 74 is perched; with the old assumed 64 it would not count.
    expect(isDragonPerched(new Vec3(1, 74, 1), top!)).toBe(true);
    expect(isDragonPerched(new Vec3(1, 74, 1), 64)).toBe(false);
  });

  it('clears open crystals before caged ones, nearest first, and spots a cage by its iron bars', async () => {
    const { crystalCaged, crystalPlan } = await import('../../src/skills/fight_dragon.js');
    const bars = new Set(['40,90,0']);
    const blockAt = (p: Vec3) => ({ name: bars.has(`${p.x},${p.y},${p.z}`) ? 'iron_bars' : 'air' });
    const caged = { id: 'caged', position: new Vec3(39.5, 90.2, 0.5) };
    const near = { id: 'near', position: new Vec3(10.5, 80, 0.5) };
    const far = { id: 'far', position: new Vec3(-30.5, 85, 0.5) };
    expect(crystalCaged(blockAt, caged.position)).toBe(true);
    expect(crystalCaged(blockAt, near.position)).toBe(false);
    const order = crystalPlan([caged, far, near], new Vec3(0, 64, 0), (c) => crystalCaged(blockAt, c.position));
    expect(order.map((c) => c.id)).toEqual(['near', 'far', 'caged']);
  });
});

