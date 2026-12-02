import fs from 'fs';
import os from 'os';
import path from 'path';
import { describe, it, expect } from 'vitest';
import { Vec3 } from 'vec3';
import { z } from 'zod';
import {
  billOfMaterials,
  clearBuildProgress,
  compileDesign,
  golemBlueprint,
  loadBuildProgress,
  missingMaterials,
  saveBuildProgress,
} from '../../src/building/design.js';
import { parseDecision } from '../../src/brain/decision.js';
import { isDone } from '../../src/brain/loop.js';
import { evaluateExpectations, validateExpectations } from '../../src/oracle/expect.js';
import { buildRegistry } from '../../src/skills/registry.js';
import { clearSkill, isProtectedBlock } from '../../src/skills/clear.js';
import { buildSkill } from '../../src/skills/build.js';

describe('Phase 6 done_when and oracle extensions (region, entity_count)', () => {
  it('parses region and entity_count in done_when and evaluates them in isDone', () => {
    const reg = buildRegistry([
      { name: 'clear', summary: 'clear', args: z.any(), check: () => ({ ok: true }), run: async () => ({ status: 'done', message: '', evidence: [] }) },
    ]);
    const parsed = parseDecision(
      JSON.stringify({
        steps: [{ skill: 'clear', args: {} }],
        done_when: {
          region: { from: [0, 64, 0], to: [2, 64, 2], block: 'air', mode: 'all' },
          entity_count: { type: 'snow_golem', x: 5, y: 64, z: 5, radius: 12, count: '>=1' },
        },
      }),
      reg,
      new Set()
    );
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;

    const bot: any = {
      entity: { position: new Vec3(0, 64, 0) },
      blockAt: () => ({ name: 'air' }),
      entities: { 1: { name: 'snow_golem', position: new Vec3(6, 64, 5), isValid: true } },
    };
    expect(isDone(bot, parsed.decision.done_when)).toBe(true);
    bot.entities = {};
    expect(isDone(bot, parsed.decision.done_when)).toBe(false);
  });

  it('validates and evaluates entity expectations in the oracle', () => {
    const expectSpec = { entities: [{ type: 'iron_golem', x: 100, y: 121, z: 100, radius: 16, count: '>=3' }] };
    expect(() => validateExpectations(expectSpec)).not.toThrow();
    const okRes = evaluateExpectations(
      expectSpec,
      { items: {}, advancements: new Set(), statDeltas: {}, deaths: 0, world: { blocks: [], regions: [], containers: [], entities: [3] } },
      { stats: 's', advancements: 'a' }
    );
    expect(okRes[0].ok).toBe(true);
    const badRes = evaluateExpectations(
      expectSpec,
      { items: {}, advancements: new Set(), statDeltas: {}, deaths: 0, world: { blocks: [], regions: [], containers: [], entities: [2] } },
      { stats: 's', advancements: 'a' }
    );
    expect(badRes[0].ok).toBe(false);
  });
});

describe('layered design language, BOM, golems, and resumable progress', () => {
  it('compiles shapes, supports air carving, and computes bill of materials', () => {
    const blocks = compileDesign({
      origin: { x: 10, y: 64, z: 10 },
      layers: [
        { kind: 'box', from: [0, 0, 0], to: [4, 3, 4], block: 'oak_planks', hollow: true },
        { kind: 'box', from: [2, 1, 0], to: [2, 2, 0], block: 'air', hollow: false }, // doorway carve
      ],
    });
    expect(blocks.some((b) => b.x === 12 && b.y === 65 && b.z === 10)).toBe(false);
    const bom = billOfMaterials(blocks);
    expect(bom.oak_planks).toBe(blocks.length);
    expect(missingMaterials(bom, { oak_planks: 10 })).toEqual({ oak_planks: blocks.length - 10 });
  });

  it('compiles a >2,000-block tapered tower design cleanly', () => {
    const tower = compileDesign({
      id: 'eiffel_test',
      origin: { x: 0, y: 64, z: 0 },
      layers: [
        { kind: 'cone', center: [0, 0, 0], baseRadius: 11, topRadius: 2, height: 60, block: 'iron_block', hollow: true },
        { kind: 'ring', center: [0, 20, 0], radius: 8, block: 'gold_block' },
      ],
    });
    expect(tower.length).toBeGreaterThanOrEqual(2000);
    expect(tower[0].y).toBe(64);
    expect(tower[tower.length - 1].y).toBe(123);
  });

  it('orders golem blocks with body first and carved_pumpkin last', () => {
    const sg = golemBlueprint('snow_golem', { x: 1, y: 64, z: 2 });
    expect(sg.map((b) => b.block)).toEqual(['snow_block', 'snow_block', 'carved_pumpkin']);
    const ig = golemBlueprint('iron_golem', { x: 1, y: 64, z: 2 });
    expect(ig.map((b) => b.block)).toEqual(['iron_block', 'iron_block', 'iron_block', 'iron_block', 'carved_pumpkin']);
  });

  it('persists and clears section build progress on disk', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aicraft-build-'));
    try {
      saveBuildProgress({ id: 'tower1', total: 2500, completed: ['0,64,0', '1,64,0'], updatedAt: 1 }, dir);
      expect(loadBuildProgress('tower1', dir)?.completed).toEqual(['0,64,0', '1,64,0']);
      clearBuildProgress('tower1', dir);
      expect(loadBuildProgress('tower1', dir)).toBeNull();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('clear and build skills', () => {
  it('protects chests, beds, and workstations by default in clear', () => {
    expect(isProtectedBlock('chest', [], true)).toBe(true);
    expect(isProtectedBlock('red_bed', [], true)).toBe(true);
    expect(isProtectedBlock('stone', ['stone'], true)).toBe(true);
    expect(isProtectedBlock('dirt', [], true)).toBe(false);
    expect(isProtectedBlock('chest', [], false)).toBe(false);
  });

  it('rejects oversized clear regions cleanly', () => {
    const bot: any = { pathfinder: {}, blockAt: () => ({ name: 'stone' }), registry: { blocksByName: {} }, inventory: { items: () => [] } };
    const pre = clearSkill.check({ bot, signal: new AbortController().signal, log: () => undefined }, clearSkill.args.parse({ from: { x: 0, y: 60, z: 0 }, to: { x: 30, y: 70, z: 30 } }));
    expect(pre).toMatchObject({ ok: false, cause: 'invalid_args' });
  });

  it('checks missing materials before starting build', () => {
    const slots: any[] = [];
    slots[10] = { name: 'iron_block', count: 2, slot: 10 };
    const bot: any = {
      registry: { itemsByName: { iron_block: { id: 1 }, carved_pumpkin: { id: 2 } }, blocksByName: { iron_block: { id: 1 }, carved_pumpkin: { id: 2 } } },
      inventory: { items: () => [slots[10]], slots },
      blockAt: () => ({ name: 'air' }),
      entities: {},
    };
    const pre = buildSkill.check({ bot, signal: new AbortController().signal, log: () => undefined }, buildSkill.args.parse({ pattern: 'iron_golem', x: 0, y: 64, z: 0, count: 1 }));
    expect(pre).toMatchObject({ ok: false, cause: 'missing_item' });
    if (!pre.ok) expect(pre.message).toMatch(/2 iron_block.*1 carved_pumpkin/);
  });
});
