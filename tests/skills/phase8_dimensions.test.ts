import { describe, it, expect } from 'vitest';
import { Vec3 } from 'vec3';
import { z } from 'zod';
import { netherPortalFrame, portalSkill } from '../../src/skills/portal.js';
import { barterSkill } from '../../src/skills/barter.js';
import { intersectRays, locateStrongholdSkill } from '../../src/skills/triangulate.js';
import { fightDragonSkill, isDragonPerched } from '../../src/skills/fight_dragon.js';
import { resolveTarget } from '../../src/skills/explore_for.js';
import { parseDecision } from '../../src/brain/decision.js';
import { isDone } from '../../src/brain/loop.js';
import { buildRegistry } from '../../src/skills/registry.js';

describe('Phase 8 portals and Nether bartering', () => {
  it('builds a minimum 10-obsidian 4x5 Nether portal frame', () => {
    const frame = netherPortalFrame({ x: 100, y: 121, z: 100 });
    expect(frame).toHaveLength(10);
    expect(frame.every((b) => b.block === 'obsidian')).toBe(true);
  });

  it('checks obsidian and igniter before building a Nether portal, and gold + piglin for barter', () => {
    const slots: any[] = [];
    slots[10] = { name: 'obsidian', count: 10, slot: 10 };
    const bot: any = {
      registry: { blocksByName: {} },
      inventory: { items: () => [slots[10]], slots },
      entity: { position: new Vec3(0, 64, 0) },
      entities: {},
    };
    const ctx: any = { bot, signal: new AbortController().signal, log: () => undefined };
    expect(portalSkill.check(ctx, portalSkill.args.parse({ action: 'build_nether' }))).toMatchObject({ ok: false, cause: 'missing_item' });
    expect(barterSkill.check(ctx, barterSkill.args.parse({ count: 1 }))).toMatchObject({ ok: false, cause: 'missing_item' });
  });
});

describe('Phase 8 triangulation, structures, and End dragon', () => {
  it('triangulates a stronghold intersection from two world-space eye rays', () => {
    const hit = intersectRays({ x: 0, z: 0, dx: 10, dz: 10 }, { x: 100, z: 0, dx: 0, dz: 10 });
    expect(hit).toEqual({ x: 100, z: 100 });
    expect(intersectRays({ x: 0, z: 0, dx: 1, dz: 0 }, { x: 0, z: 10, dx: 1, dz: 0 })).toBeNull();
  });

  it('checks ender_eye count for triangulation and End dimension for dragon fight', () => {
    const bot: any = {
      game: { dimension: 'minecraft:overworld' },
      inventory: { items: () => [], slots: [] },
    };
    const ctx: any = { bot, signal: new AbortController().signal, log: () => undefined };
    expect(locateStrongholdSkill.check(ctx, locateStrongholdSkill.args.parse({}))).toMatchObject({ ok: false, cause: 'missing_item' });
    expect(fightDragonSkill.check(ctx, fightDragonSkill.args.parse({}))).toMatchObject({ ok: false, cause: 'unreachable' });
    expect(isDragonPerched(new Vec3(1, 66, 2), 64)).toBe(true);
    expect(isDragonPerched(new Vec3(30, 85, 0), 64)).toBe(false);
  });

  it('resolves nether_fortress, bastion, and stronghold explore targets', () => {
    const blocks = ['nether_bricks', 'nether_brick_fence', 'polished_blackstone_bricks', 'gilded_blackstone', 'end_portal_frame', 'mossy_stone_bricks'];
    expect(resolveTarget(blocks, 'nether_fortress')?.names).toContain('nether_bricks');
    expect(resolveTarget(blocks, 'bastion')?.names).toContain('polished_blackstone_bricks');
    expect(resolveTarget(blocks, 'stronghold')?.names).toContain('end_portal_frame');
  });

  it('supports done_when.dimension in decision parsing and isDone', () => {
    const reg = buildRegistry([{ name: 'portal', summary: 'portal', args: z.any(), check: () => ({ ok: true }), run: async () => ({ status: 'done', message: '', evidence: [] }) }]);
    const parsed = parseDecision(JSON.stringify({ steps: [{ skill: 'portal', args: {} }], done_when: { dimension: 'the_nether' } }), reg, new Set());
    expect(parsed.ok).toBe(true);
    if (parsed.ok) {
      const bot: any = { game: { dimension: 'minecraft:the_nether' }, entity: { position: new Vec3(0, 64, 0) } };
      expect(isDone(bot, parsed.decision.done_when)).toBe(true);
    }
  });
});
