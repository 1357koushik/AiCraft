import { describe, it, expect, vi, afterEach } from 'vitest';
import { Vec3 } from 'vec3';
import { z } from 'zod';
import { netherPortalFrame, portalSkill } from '../../src/skills/portal.js';
import { barterSkill } from '../../src/skills/barter.js';
import { chooseBaseline, estimateErrorRadius, eyeBudget, eyeDropped, fitEyeRay, intersectRays, locateStrongholdSkill, nextLeg, EYE_TIMING } from '../../src/skills/triangulate.js';
import { exploreForSkill, strongholdSign } from '../../src/skills/explore_for.js';
import { getPlaces, PlacesMemory, setActivePlaces } from '../../src/memory/places.js';
import { fightDragonSkill, isDragonPerched } from '../../src/skills/fight_dragon.js';
import { resolveTarget } from '../../src/skills/explore_for.js';
import { parseDecision } from '../../src/brain/decision.js';
import { isDone } from '../../src/brain/loop.js';
import { buildRegistry } from '../../src/skills/registry.js';

// locate_stronghold's walking, digging, picking up and equipping are stood in for: the fake bot moves where it is
// told, and nothing is found underground. explore_for keeps its own code for the tests that use it.
const fakeWorld = vi.hoisted(() => ({ dug: 0 }));
vi.mock('../../src/skills/explore_for.js', async (orig) => {
  const real: any = await orig();
  return {
    ...real,
    walkXZ: async (ctx: any, _walk: any, x: number, z: number) => {
      ctx.bot.entity.position = ctx.bot.entity.position.clone().set(x, ctx.bot.entity.position.y, z);
      return 'arrived';
    },
    digForStronghold: async () => {
      fakeWorld.dug++;
      return null;
    },
  };
});
vi.mock('../../src/skills/collect_drops.js', async (orig) => ({ ...((await orig()) as any), pickUpDrops: async () => ({ pickedUp: 1, left: [], stoppedBy: 'none_left' }) }));
vi.mock('../../src/skills/equip.js', async (orig) => ({ ...((await orig()) as any), equipItem: async () => null }));

afterEach(() => setActivePlaces(null));
EYE_TIMING.settleMs = 0; // the fake eyes drop where they end; nothing to wait for

/** A deterministic wobble in [-1, 1]. */
const wobble = (i: number) => Math.sin(i * 12.9898) * 0.999;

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

describe('locate_stronghold helpers', () => {
  it('fitEyeRay on noisy samples within 2 degrees', () => {
    const heading = (37 * Math.PI) / 180;
    const samples = Array.from({ length: 30 }, (_, i) => ({
      x: 10 + Math.cos(heading) * i * 0.45 + wobble(i) * 0.3,
      y: 70 + i * 0.25,
      z: -4 + Math.sin(heading) * i * 0.45 + wobble(i + 99) * 0.3,
    }));
    const ray = fitEyeRay(samples)!;
    const got = (Math.atan2(ray.dz, ray.dx) * 180) / Math.PI;
    expect(Math.abs(got - 37)).toBeLessThan(2);
    expect(fitEyeRay(samples.slice(0, 2))).toBeNull();
    expect(fitEyeRay(samples.map((p) => ({ ...p, x: 10, z: -4 })))).toBeNull();
  });

  it('error radius shrinks with baseline', () => {
    const target = { x: 1500, z: 400 };
    const rayFrom = (x: number, z: number) => ({ x, z, dx: target.x - x, dz: target.z - z });
    const narrow = estimateErrorRadius(rayFrom(0, 0), rayFrom(0, 40));
    const wide = estimateErrorRadius(rayFrom(0, 0), rayFrom(0, 200));
    expect(wide).toBeLessThan(narrow / 3);
    expect(estimateErrorRadius({ x: 0, z: 0, dx: 1, dz: 0 }, { x: 0, z: 10, dx: 1, dz: 0 })).toBe(Infinity);
    expect([chooseBaseline(36), chooseBaseline(200), chooseBaseline(900)]).toEqual([150, 200, 250]);
  });

  it('eyeBudget maths', () => {
    expect(eyeBudget(12, 0)).toBe(12);
    expect(eyeBudget(10, 5)).toBe(11); // 5 throws lose one eye on average
    expect(eyeBudget(10, 6)).toBe(12); // 1.2 rounds up
    expect(eyeBudget(-1, -1)).toBe(0);
  });

  it('walks in legs of at most 200 blocks and spots an eye that drops straight down', () => {
    expect(nextLeg({ x: 0, z: 0 }, { x: 600, z: 0 })).toEqual({ x: 200, z: 0 });
    expect(nextLeg({ x: 0, z: 0 }, { x: 30, z: 40 })).toEqual({ x: 30, z: 40 });
    const rising = Array.from({ length: 10 }, (_, i) => ({ x: i, y: 70 + i * 0.3, z: 0 }));
    const sinking = Array.from({ length: 10 }, (_, i) => ({ x: i < 5 ? i : 5 + (i - 5) * 0.1, y: i < 5 ? 75 : 75 - (i - 4) * 1.2, z: 0 }));
    expect(eyeDropped(rising)).toBe(false);
    expect(eyeDropped(sinking)).toBe(true);
  });

  it('a portal frame proves a stronghold; a few bricks do not', () => {
    expect(strongholdSign([{ name: 'stone_bricks' }, { name: 'end_portal_frame' }])?.name).toBe('end_portal_frame');
    expect(strongholdSign(Array.from({ length: 3 }, () => ({ name: 'mossy_stone_bricks' })))).toBeNull();
    expect(strongholdSign(Array.from({ length: 6 }, () => ({ name: 'stone_bricks' })))?.name).toBe('stone_bricks');
  });

  it('returns partial, not done, with no stronghold block seen', async () => {
    setActivePlaces(new PlacesMemory());
    const stronghold = { x: 600, z: 300 };
    const legs: number[] = [];
    const bot: any = {
      entity: { position: new Vec3(0, 70, 0) },
      entities: {} as Record<string, any>,
      inventory: { items: () => [{ name: 'ender_eye', count: 10, slot: 36 }], slots: Object.assign([], { 36: { name: 'ender_eye', count: 10, slot: 36 } }) },
      registry: { blocksByName: {}, itemsByName: {} },
      activateItem() {
        // An eye flies from the bot toward the stronghold for half a second, then drops as an item.
        const from = this.entity.position.clone();
        const d = Math.hypot(stronghold.x - from.x, stronghold.z - from.z);
        const born = Date.now();
        const eye: any = { name: 'eye_of_ender', isValid: true };
        Object.defineProperty(eye, 'position', {
          get: () => {
            const t = (Date.now() - born) / 1000;
            if (t > 0.5) eye.isValid = false;
            return new Vec3(from.x + ((stronghold.x - from.x) / d) * t * 10, from.y + 1 + t, from.z + ((stronghold.z - from.z) / d) * t * 10);
          },
        });
        this.entities[`eye${Object.keys(this.entities).length}`] = eye;
      },
    };
    let last = bot.entity.position.clone();
    Object.defineProperty(bot.entity, 'position', {
      get: () => last,
      set: (p: Vec3) => {
        legs.push(Math.hypot(p.x - last.x, p.z - last.z));
        last = p;
      },
    });
    const ctx: any = { bot, signal: new AbortController().signal, log: () => undefined };
    fakeWorld.dug = 0;
    const r = await locateStrongholdSkill.run(ctx, locateStrongholdSkill.args.parse({ maxLegs: 6 }));
    expect(r.status).toBe('partial');
    expect(r.cause).toBe('not_found_nearby');
    expect(fakeWorld.dug).toBe(1);
    const est = getPlaces().getNamed('stronghold_estimate')!;
    // Real-time eye flights: under a loaded machine (live servers running) a late sample drifts the estimate a little.
    expect(Math.hypot(est.x - stronghold.x, est.z - stronghold.z)).toBeLessThan(25);
    expect(getPlaces().getNamed('stronghold')).toBeNull();
    // The sideways walk is 200 blocks; no walk toward the estimate is longer.
    expect(legs[0]).toBeCloseTo(200, 0);
    expect(Math.max(...legs)).toBeLessThanOrEqual(200.5);
    expect(r.evidence.filter((e) => /^throw \d+ /.test(e)).length).toBeGreaterThanOrEqual(3);
  }, 30000);

  it('explore_for stronghold uses a remembered estimate', async () => {
    const places = new PlacesMemory();
    setActivePlaces(places);
    places.setNamed('stronghold_estimate', { x: 640, y: 70, z: -320 });
    const frame = new Vec3(642, 22, -318);
    const bot: any = {
      entity: { position: new Vec3(640.5, 70, -319.5) },
      entities: {},
      game: { minY: -64, height: 384, dimension: 'overworld' },
      world: { getColumn: () => null },
      registry: { blocksByName: { end_portal_frame: { id: 1, name: 'end_portal_frame', minStateId: 1, maxStateId: 1 }, stone_bricks: { id: 2, name: 'stone_bricks', minStateId: 2, maxStateId: 2 } } },
      findBlocks: () => [frame],
      blockAt: (p: Vec3) => (p.equals(frame) ? { name: 'end_portal_frame', position: frame } : { name: 'stone', position: p }),
    };
    const ctx: any = { bot, signal: new AbortController().signal, log: () => undefined };
    const r = await exploreForSkill.run(ctx, exploreForSkill.args.parse({ target: 'stronghold' }));
    expect(r.status).toBe('done');
    expect(r.message).toMatch(/dug down at the remembered estimate/);
    expect(r.message).toContain('642 22 -318');
  }, 15000); // real-time eye flights: about 4.5 s, too near the 5 s default under a full run
});
