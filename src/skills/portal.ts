import { z } from 'zod';
import type { Bot } from 'mineflayer';
import { Vec3 } from 'vec3';
import { Precondition, SkillContext, SkillDefinition, SkillOutcome, runSkill } from './contract.js';
import { body } from '../reflexes/body.js';
import { equipItem } from './equip.js';
import { BlockAtFn, digStairsUp, equipFastest, leaveWater, skyAbove, tunnelToward } from './dig_stairs.js';
import { travel } from './go_to.js';
import { placeSkill } from './place.js';
import { bagCounts } from './store.js';
import { setAllowPortal, sleep } from './world.js';
import { activateBlockWithTimeout } from '../utils/bot_timeout.js';
import { shelterSkill } from './shelter.js';
import { trySleepThroughNight, stageRespawnBed } from './sleep.js';
import { getTrackedStations } from './station_tracker.js';
import { descendSkill } from './descend.js';
import { getPlaces, hasActivePlaces } from '../memory/places.js';
import { BRIDGE_BLOCKS, bridgeToward } from './void_bridge.js';
import { techniquePillarUp } from '../actions/techniques.js';

/**
 * portal: build and light a Nether portal (4x5 minimum-10 obsidian frame, verified by live `nether_portal`
 * blocks), enter a Nether portal, activate an End portal (filling empty `end_portal_frame` eyes), or enter
 * the End portal—always verifying the real world block state or dimension change.
 */

const Args = z.object({
  action: z.enum(['build_nether', 'enter_nether', 'activate_end', 'enter_end']),
  x: z.number().int().optional(),
  y: z.number().int().optional(),
  z: z.number().int().optional(),
});
type PortalArgs = z.infer<typeof Args>;

const SCAFFOLDS = ['cobblestone', 'cobbled_deepslate', 'dirt', 'netherrack', 'stone', 'oak_planks', 'spruce_planks', 'birch_planks', 'sand', 'gravel'];

function findScaffold(bot: Bot): string | null {
  const bag = bagCounts(bot);
  return SCAFFOLDS.find((n) => (bag[n] ?? 0) >= 3) ?? null;
}

/** True when standing outside the portal while idle so `enter_*` walks back in after a reflex push-off (seed 7). */
export function needsPortalReentry(inPortalNow: boolean, waitingOnReflex: boolean): boolean {
  return !inPortalNow && !waitingOnReflex;
}

/** Counts down portal wait time only while reflexes are not holding the body away (seed 42 fought creepers/zombies for 30 s). */
export function advancePortalBudget(activeBudgetMs: number, dtMs: number, reflexActive: boolean): number {
  return reflexActive ? activeBudgetMs : Math.max(0, activeBudgetMs - dtMs);
}

/** Minimum 10-obsidian 4x5 Nether portal frame (2x3 interior air) along X at base `(x, y, z)`. */
export function netherPortalFrame(base: { x: number; y: number; z: number }): Array<{ x: number; y: number; z: number; block: string }> {
  const { x, y, z } = base;
  return [
    // bottom row (2)
    { x: x + 1, y, z, block: 'obsidian' },
    { x: x + 2, y, z, block: 'obsidian' },
    // left pillar (3)
    { x, y: y + 1, z, block: 'obsidian' },
    { x, y: y + 2, z, block: 'obsidian' },
    { x, y: y + 3, z, block: 'obsidian' },
    // right pillar (3)
    { x: x + 3, y: y + 1, z, block: 'obsidian' },
    { x: x + 3, y: y + 2, z, block: 'obsidian' },
    { x: x + 3, y: y + 3, z, block: 'obsidian' },
    // top row (2)
    { x: x + 1, y: y + 4, z, block: 'obsidian' },
    { x: x + 2, y: y + 4, z, block: 'obsidian' },
  ];
}

function portalPlanWithSupports(base: { x: number; y: number; z: number }, obsidianCount: number, scaffold: string | null): Array<{ x: number; y: number; z: number; block: string }> {
  const { x, y, z } = base;
  const cornerBlock = obsidianCount >= 14 ? 'obsidian' : scaffold!;
  return [
    { x, y, z, block: cornerBlock },
    { x: x + 1, y, z, block: 'obsidian' },
    { x: x + 2, y, z, block: 'obsidian' },
    { x: x + 3, y, z, block: cornerBlock },
    { x, y: y + 1, z, block: 'obsidian' },
    { x, y: y + 2, z, block: 'obsidian' },
    { x, y: y + 3, z, block: 'obsidian' },
    { x: x + 3, y: y + 1, z, block: 'obsidian' },
    { x: x + 3, y: y + 2, z, block: 'obsidian' },
    { x: x + 3, y: y + 3, z, block: 'obsidian' },
    { x, y: y + 4, z, block: cornerBlock },
    { x: x + 1, y: y + 4, z, block: 'obsidian' },
    { x: x + 2, y: y + 4, z, block: 'obsidian' },
  ];
}

const AIRISH = /^(air|cave_air|void_air)$/;
const LIQUID = /^(water|lava|flowing_water|flowing_lava|bubble_column)$/;
const FALLING_BLOCK = /^(sand|red_sand|gravel|suspicious_sand|suspicious_gravel)$|concrete_powder$/;
const UNBREAKABLE = /^(bedrock|barrier|end_portal_frame|reinforced_deepslate|nether_portal|end_portal)$/;
/** The most blocks a portal site may need dug out. */
const MAX_SITE_DIG = 12;

/**
 * How many blocks must be dug for a portal (4 wide along X, 5 tall) at `base`, or null when the spot will not do:
 * no solid ground under its bottom row, a liquid in or beside it, sand or gravel that would fall into it, an
 * unbreakable block, or the bot standing inside it. Blocks already obsidian where the frame needs it are not counted.
 */
export function portalSiteDig(blockAt: BlockAtFn, base: { x: number; y: number; z: number }, feet: { x: number; y: number; z: number }): number | null {
  const frame = new Set(netherPortalFrame(base).map((c) => `${c.x},${c.y},${c.z}`));
  let dig = 0;
  for (let i = 0; i < 4; i++) {
    const below = blockAt(base.x + i, base.y - 1, base.z);
    if (!below || below.boundingBox !== 'block' || LIQUID.test(below.name)) return null;
    const over = blockAt(base.x + i, base.y + 5, base.z);
    if (over && FALLING_BLOCK.test(over.name)) return null;
    for (let j = 0; j < 5; j++) {
      const x = base.x + i;
      const y = base.y + j;
      if (x === feet.x && base.z === feet.z && (y === feet.y || y === feet.y + 1)) return null;
      const c = blockAt(x, y, base.z);
      if (!c) return null;
      if (LIQUID.test(c.name) || UNBREAKABLE.test(c.name) || FALLING_BLOCK.test(c.name)) return null;
      for (const dz of [-1, 1]) {
        const side = blockAt(x, y, base.z + dz);
        if (side && LIQUID.test(side.name)) return null;
      }
      if (AIRISH.test(c.name)) continue;
      if (c.name === 'obsidian' && frame.has(`${x},${y},${base.z}`)) continue;
      dig++;
    }
  }
  return dig;
}

/**
 * A portal base within `radius` blocks of the bot's feet (and up to two blocks up or down) needing the least digging,
 * nearer spots breaking ties; null when none needs at most MAX_SITE_DIG. Built blindly two blocks east of the bot, a
 * frame on a hillside or underground hit the terrain on its first block.
 */
export function findPortalSite(blockAt: BlockAtFn, feet: { x: number; y: number; z: number }, radius = 6, maxDig = MAX_SITE_DIG): { base: { x: number; y: number; z: number }; dig: number } | null {
  let best: { base: { x: number; y: number; z: number }; dig: number; cost: number } | null = null;
  for (let dx = -radius - 3; dx <= radius; dx++)
    for (let dz = -radius; dz <= radius; dz++)
      for (const dy of [0, -1, 1, -2, 2]) {
        const base = { x: feet.x + dx, y: feet.y + dy, z: feet.z + dz };
        const dig = portalSiteDig(blockAt, base, feet);
        if (dig === null || dig > maxDig) continue;
        const cost = dig * 3 + Math.hypot(dx + 1.5, dz) + Math.abs(dy);
        if (!best || cost < best.cost) best = { base, dig, cost };
      }
  return best ? { base: best.base, dig: best.dig } : null;
}

/** Where the bot last came out of a portal, by dimension, to walk back to it. */
const cameOutAt = new Map<string, { x: number; y: number; z: number }>();
const dimOf = (bot: any): string => String(bot.game?.dimension ?? '');
const portalPlaceKey = (bot: any): string => `nether_portal:${dimOf(bot)}`;

function rememberPortal(bot: any, pos: { x: number; y: number; z: number }): void {
  const floored = { x: Math.floor(pos.x), y: Math.floor(pos.y), z: Math.floor(pos.z) };
  cameOutAt.set(dimOf(bot), floored);
  if (hasActivePlaces()) {
    const places = getPlaces();
    places.setNamed(portalPlaceKey(bot), floored);
    places.save();
  }
}

function rememberedPortal(bot: any): { x: number; y: number; z: number } | undefined {
  const inMem = cameOutAt.get(dimOf(bot));
  if (inMem) return inMem;
  if (!hasActivePlaces()) return undefined;
  const saved = getPlaces().getNamed(portalPlaceKey(bot));
  return saved ? { x: saved.x, y: saved.y, z: saved.z } : undefined;
}

/**
 * How far to look for the End portal frames. The client holds every block of its loaded chunks (view distance 10, 160
 * blocks), and the stronghold search ends at the first brick it sees, which can be a corridor far from the portal room.
 */
export const END_FRAME_LOOK = 160;

/**
 * Gets within reach of the End portal frame at `p`: a walk (the pathfinder digs through stronghold walls), then a
 * tunnel straight there for what the walk did not cover.
 */
async function reachPortalRoom(ctx: SkillContext, p: Vec3, evidence: string[]): Promise<void> {
  const bot = ctx.bot;
  const far = () => bot.entity.position.distanceTo(p.offset(0.5, 1, 0.5));
  if (far() <= 6) return;
  for (let tries = 0; tries < 3 && far() > 6 && !ctx.signal.aborted; tries++) {
    const t = await travel(ctx, p.x, p.y + 1, p.z, 3);
    evidence.push(`walked toward the portal frame at ${p.x} ${p.y} ${p.z}: ${t.ok ? 'arrived' : t.message} (${far().toFixed(0)} blocks left)`);
    if (t.ok || far() <= 6) return;
    const tun = await tunnelToward(ctx, { x: p.x, y: p.y + 1, z: p.z }, 3, 300);
    evidence.push(`tunnelled toward the portal frame: ${tun.stop} after ${tun.steps} steps`);
    if (tun.steps === 0 && !t.ok) return;
  }
}

/**
 * Lights a Nether portal frame near `at` again: tries flint and steel (or a fire charge) on the top of each obsidian
 * block near `at` with two open cells above it, nearest first, until portal blocks appear. Returns a line of evidence.
 */
async function relightFrame(ctx: SkillContext, at: { x: number; y: number; z: number }): Promise<string> {
  const bot = ctx.bot;
  const bag = bagCounts(bot);
  const igniter = (bag.flint_and_steel ?? 0) > 0 ? 'flint_and_steel' : (bag.fire_charge ?? 0) > 0 ? 'fire_charge' : null;
  if (!igniter) return 'the portal is gone and there is nothing to light its frame with';
  const obsId = (bot.registry as any).blocksByName?.obsidian?.id;
  if (obsId === undefined) return 'the portal is gone';
  const centre = new Vec3(at.x, at.y, at.z);
  const open = (p: Vec3) => /^(air|cave_air|fire)$/.test(bot.blockAt(p)?.name ?? '');
  const floors = ((bot.findBlocks({ matching: obsId, maxDistance: 8, count: 40, point: centre } as any) as Vec3[]) ?? [])
    .filter((p) => open(p.offset(0, 1, 0)) && open(p.offset(0, 2, 0)))
    .sort((a, b) => a.distanceTo(centre) - b.distanceTo(centre))
    .slice(0, 6);
  if (!floors.length) return 'the portal is gone and no obsidian frame is left near where the bot came out';
  for (const f of floors) {
    if (ctx.signal.aborted) break;
    if (bot.entity.position.distanceTo(f.offset(0.5, 1, 0.5)) > 4) await travel(ctx, f.x, f.y + 1, f.z, 3, 15000);
    if (await equipItem(bot, igniter, 'hand')) break;
    const b = bot.blockAt(f);
    if (!b) continue;
    await bot.lookAt(f.offset(0.5, 1, 0.5), true);
    await activateBlockWithTimeout(bot, b).catch(() => undefined);
    await sleep(400);
    if (findBlockNamed(bot, 'nether_portal', 8)) return `the portal was gone: lit its frame again on the obsidian at ${f.x} ${f.y} ${f.z}`;
  }
  return `the portal was gone and lighting the obsidian near ${at.x} ${at.y} ${at.z} did not bring it back (${floors.length} spot(s) tried)`;
}

function findBlockNamed(bot: Bot, name: string, maxDistance = 32): any | null {
  const id = (bot.registry as any).blocksByName?.[name]?.id;
  if (id === undefined) return null;
  return bot.findBlock({ matching: id, maxDistance }) ?? null;
}

function evaluate(bot: Bot, args: PortalArgs): Precondition {
  const bag = bagCounts(bot);
  if (args.action === 'build_nether') {
    if ((bag.obsidian ?? 0) < 10) return { ok: false, cause: 'missing_item', message: `Need 10 obsidian to build a Nether portal (have ${bag.obsidian ?? 0}).`, fix: 'obtain obsidian' };
    if ((bag.obsidian ?? 0) < 14 && !findScaffold(bot)) {
      return { ok: false, cause: 'missing_item', message: 'Need 4 extra obsidian or 3 scaffold blocks (cobblestone/dirt) for portal corners.', fix: 'obtain 3 cobblestone' };
    }
    if ((bag.flint_and_steel ?? 0) < 1 && (bag.fire_charge ?? 0) < 1) {
      return { ok: false, cause: 'missing_item', message: 'Need flint_and_steel or fire_charge to light the portal.', fix: 'craft flint_and_steel' };
    }
    return { ok: true };
  }
  if (args.action === 'enter_nether') {
    if (!findBlockNamed(bot, 'nether_portal', 128) && !rememberedPortal(bot)) {
      return { ok: false, cause: 'not_found_nearby', message: 'No lit nether_portal within 128 blocks.', fix: 'build_nether first or walk closer' };
    }
    return { ok: true };
  }
  if (args.action === 'activate_end') {
    if (!findBlockNamed(bot, 'end_portal_frame', END_FRAME_LOOK)) {
      return { ok: false, cause: 'not_found_nearby', message: `No end_portal_frame within ${END_FRAME_LOOK} blocks.`, fix: 'explore_for {target: "stronghold"} first' };
    }
    return { ok: true };
  }
  if (!findBlockNamed(bot, 'end_portal', 32)) {
    return { ok: false, cause: 'not_found_nearby', message: 'No lit end_portal within 32 blocks.', fix: 'activate_end first' };
  }
  return { ok: true };
}

export const portalSkill: SkillDefinition<PortalArgs> = {
  name: 'portal',
  summary:
    'portal {action: "build_nether"|"enter_nether"|"activate_end"|"enter_end", x?, y?, z?}: build and light a Nether portal (10 obsidian + flint_and_steel), enter a Nether portal, fill End portal frames with ender_eye, or step into an End portal, verifying world blocks and dimension change.',
  args: Args,
  check(ctx, args) {
    return evaluate(ctx.bot, args);
  },
  async run(ctx, args): Promise<SkillOutcome> {
    const bot = ctx.bot;
    const pre = evaluate(bot, args);
    if (!pre.ok) return { status: 'failed', cause: pre.cause, message: pre.message, fix: pre.fix, evidence: [] };
    const evidence: string[] = [];

    if (args.action === 'build_nether') {
      const blockAt: BlockAtFn = (x, y, z) => bot.blockAt(new Vec3(x, y, z)) as any;
      // Up to open sky first in the overworld: seed 7 came to the build at y 3 in solid rock, where every site needed the
      // whole frame dug out, and a portal that deep links to a Nether spot by the lava sea.
      const feetNow = () => ({ x: Math.floor(bot.entity.position.x), y: Math.floor(bot.entity.position.y + 0.01), z: Math.floor(bot.entity.position.z) });
      if (args.x === undefined && String(bot.game?.dimension ?? '').includes('overworld') && !skyAbove(blockAt, feetNow())) {
        for (const [dx, dz] of [[1, 0], [0, 1], [-1, 0], [0, -1]]) {
          if (skyAbove(blockAt, feetNow()) || ctx.signal.aborted) break;
          const up = await digStairsUp(ctx, { x: bot.entity.position.x + dx * 64, z: bot.entity.position.z + dz * 64 }, 200, true);
          evidence.push(`dug stairs up to the sky for the portal: ${up.stop} after ${up.steps} steps, now at y ${feetNow().y}${up.detail ? ` (${up.detail})` : ''}`);
        }
      }
      const me = bot.entity.position.floored();
      let base = { x: args.x ?? me.x + 2, y: args.y ?? me.y, z: args.z ?? me.z };
      if (args.x === undefined || args.y === undefined || args.z === undefined) {
        // Still under rock: a site dug out whole (20 blocks) will do.
        let site = findPortalSite(blockAt, me) ?? findPortalSite(blockAt, me, 6, 20);
        if (!site) {
          // Over open ocean/water with no dry shore nearby: build a 4-block support ledge at surface height first.
          const scaf = findScaffold(bot);
          if (scaf) {
            const fallbackBase = { x: me.x + 2, y: me.y, z: me.z };
            for (let i = 0; i < 4; i++) {
              if (ctx.signal.aborted) break;
              const sup = bot.blockAt(new Vec3(fallbackBase.x + i, fallbackBase.y - 1, fallbackBase.z));
              if (sup && sup.boundingBox === 'block') continue;
              await runSkill(placeSkill, ctx, { item: scaf, x: fallbackBase.x + i, y: fallbackBase.y - 1, z: fallbackBase.z }).catch(() => undefined);
            }
            site = findPortalSite(blockAt, me) ?? findPortalSite(blockAt, me, 6, 20);
            if (!site) {
              base = fallbackBase;
              evidence.push(`no dry portal site within 6 blocks; built support ledge at ${base.x} ${base.y - 1} ${base.z} using ${scaf}`);
            }
          }
          if (!site && !evidence.some((e) => e.startsWith('no dry portal site'))) {
            return { status: 'failed', cause: 'blocked', message: 'No spot within 6 blocks for a portal: no solid floor, or liquid or falling blocks in the way.', fix: 'move to flatter, drier ground and try again', evidence };
          }
        }
        if (site) {
          base = site.base;
          evidence.push(`portal site at ${base.x} ${base.y} ${base.z} (${site.dig} block(s) to dig)`);
        }
      }
      // Clear the frame's 4x5 area, top down, keeping obsidian already where the frame needs it.
      const frameCells = new Set(netherPortalFrame(base).map((c) => `${c.x},${c.y},${c.z}`));
      for (let j = 4; j >= 0; j--)
        for (let i = 0; i < 4; i++) {
          if (ctx.signal.aborted) return { status: 'interrupted', cause: 'interrupted', message: 'Portal build cancelled.', evidence };
          const cell = new Vec3(base.x + i, base.y + j, base.z);
          const b = bot.blockAt(cell);
          if (!b || AIRISH.test(b.name) || (b.name === 'obsidian' && frameCells.has(`${cell.x},${cell.y},${cell.z}`))) continue;
          if (bot.entity.position.offset(0, 1.62, 0).distanceTo(cell.offset(0.5, 0.5, 0.5)) > 4.3) await travel(ctx, cell.x, base.y, cell.z - 1, 3);
          try {
            await equipFastest(bot, b);
            await bot.dig(b, true);
          } catch (err) {
            return { status: 'failed', cause: 'blocked', message: `Could not clear ${b.name} at ${cell.x} ${cell.y} ${cell.z} for the portal: ${(err as Error).message}`, evidence };
          }
        }
      const frame = portalPlanWithSupports(base, bagCounts(bot).obsidian ?? 0, findScaffold(bot));
      for (const b of frame) {
        if (bot.blockAt(new Vec3(b.x, b.y, b.z))?.name === b.block) continue;
        const r = await runSkill(placeSkill, ctx, { item: b.block, x: b.x, y: b.y, z: b.z });
        if (r.status !== 'done') {
          return { status: 'failed', cause: r.cause ?? 'blocked', message: `Could not place portal ${b.block} at ${b.x} ${b.y} ${b.z}: ${r.message}`, evidence };
        }
      }
      const igniter = (bagCounts(bot).flint_and_steel ?? 0) > 0 ? 'flint_and_steel' : 'fire_charge';
      const err = await equipItem(bot, igniter, 'hand');
      if (err) return { status: 'failed', cause: 'missing_item', message: err, evidence };
      // Clear any stray blocks inside the 2x3 portal interior before igniting.
      for (const ix of [base.x + 1, base.x + 2]) {
        for (const iy of [base.y + 1, base.y + 2, base.y + 3]) {
          const cell = bot.blockAt(new Vec3(ix, iy, base.z));
          if (cell && cell.boundingBox === 'block' && !/nether_portal|obsidian|bedrock/.test(cell.name)) {
            await equipFastest(bot, cell);
            await bot.dig(cell, true).catch(() => undefined);
          }
        }
      }
      const isLit = () =>
        bot.blockAt(new Vec3(base.x + 1, base.y + 1, base.z))?.name === 'nether_portal' ||
        bot.blockAt(new Vec3(base.x + 2, base.y + 1, base.z))?.name === 'nether_portal';
      let lit = isLit();
      for (const ix of [base.x + 1, base.x + 2]) {
        if (lit) break;
        const floorObs = bot.blockAt(new Vec3(ix, base.y, base.z));
        if (!floorObs) continue;
        if (bot.entity.position.distanceTo(floorObs.position.offset(0.5, 1, 0.5)) > 4) {
          await travel(ctx, floorObs.position.x, floorObs.position.y + 1, floorObs.position.z, 2);
        }
        await bot.lookAt(floorObs.position.offset(0.5, 1, 0.5), true);
        await activateBlockWithTimeout(bot, floorObs, undefined, new Vec3(0, 1, 0)).catch(() => undefined);
        for (let w = 0; w < 4 && !lit; w++) {
          await sleep(200);
          lit = isLit();
        }
      }
      if (!lit && !bot.blockAt(new Vec3(base.x + 1, base.y, base.z))) {
        return { status: 'failed', cause: 'blocked', message: 'Portal base obsidian missing.', evidence };
      }
      evidence.push(`portal interior at ${base.x + 1} ${base.y + 1} ${base.z}: ${bot.blockAt(new Vec3(base.x + 1, base.y + 1, base.z))?.name}`);
      if (lit) return { status: 'done', message: `Built and lit Nether portal at ${base.x} ${base.y} ${base.z}.`, evidence };
      return { status: 'failed', cause: 'blocked', message: 'Placed obsidian frame, but lighting did not produce nether_portal blocks (check interior obstructions).', evidence };
    }

    if (args.action === 'activate_end') {
      const id = (bot.registry as any).blocksByName?.end_portal_frame?.id;
      const nearest = findBlockNamed(bot, 'end_portal_frame', END_FRAME_LOOK);
      if (nearest) await reachPortalRoom(ctx, nearest.position, evidence);
      if (ctx.signal.aborted) return { status: 'interrupted', cause: 'interrupted', message: 'portal was cancelled on the way to the portal room.', evidence };
      const frames: Vec3[] = bot.findBlocks({ matching: id, maxDistance: 32, count: 24 });
      let filled = 0;
      for (const p of frames) {
        if (ctx.signal.aborted) break;
        const b = bot.blockAt(p);
        if (!b || b.getProperties?.()?.eye === true) continue;
        if ((bagCounts(bot).ender_eye ?? 0) < 1) {
          return { status: filled > 0 ? 'partial' : 'failed', cause: 'missing_item', message: `Ran out of ender_eye after filling ${filled} frame(s).`, evidence };
        }
        await travel(ctx, p.x, p.y + 1, p.z, 2.5);
        if (await equipItem(bot, 'ender_eye', 'hand')) break;
        await activateBlockWithTimeout(bot, b).catch(() => undefined);
        await sleep(200);
        if (bot.blockAt(p)?.getProperties?.()?.eye === true) filled++;
      }
      const portalBlock = findBlockNamed(bot, 'end_portal', 32);
      evidence.push(`filled ${filled} frame(s); end_portal=${Boolean(portalBlock)}`);
      if (portalBlock) return { status: 'done', message: `Activated End portal (filled ${filled} frame(s)).`, evidence };
      return { status: filled > 0 ? 'partial' : 'failed', cause: 'blocked', message: `Filled ${filled} frame(s), but the End portal is not lit yet.`, evidence };
    }

    // enter_nether or enter_end
    const blockName = args.action === 'enter_nether' ? 'nether_portal' : 'end_portal';
    const startDim = String(bot.game?.dimension ?? '');
    // Back to the portal the bot came out of in this dimension (or any lit portal in loaded chunks up to 128 m)
    // when none is within close scan range (cross-stage checkpoints do not carry process-local cameOutAt state).
    const farPortal = blockName === 'nether_portal' ? findBlockNamed(bot, blockName, 128) : null;
    const back =
      blockName === 'nether_portal'
        ? rememberedPortal(bot) ??
          (farPortal ? { x: farPortal.position.x, y: farPortal.position.y, z: farPortal.position.z } : undefined)
        : undefined;
    if (farPortal) rememberPortal(bot, farPortal.position);
    // Up to the sky first in the overworld when under rock: seed 42's gold mining ended at y 23, 130 blocks from its
    // portal, and every walk and tunnel back stuck at once.
    if (blockName === 'nether_portal' && back && !findBlockNamed(bot, blockName, 24) && String(bot.game?.dimension ?? '').includes('overworld')) {
      const bAt: BlockAtFn = (x, y, z) => bot.blockAt(new Vec3(x, y, z)) as any;
      const feet = () => ({ x: Math.floor(bot.entity.position.x), y: Math.floor(bot.entity.position.y + 0.01), z: Math.floor(bot.entity.position.z) });
      for (const [dx, dz] of [[back.x - bot.entity.position.x, back.z - bot.entity.position.z], [1, 0], [0, 1], [-1, 0], [0, -1]]) {
        if (skyAbove(bAt, feet()) || ctx.signal.aborted) break;
        const up = await digStairsUp(ctx, { x: bot.entity.position.x + Math.sign(dx) * 64, z: bot.entity.position.z + Math.sign(dz) * 64 }, 200, true);
        evidence.push(`dug stairs up before walking back to the portal: ${up.stop} after ${up.steps} steps, now at y ${feet().y}${up.detail ? ` (${up.detail})` : ''}`);
      }
    }
    const inWater = () => Boolean((bot.entity as any).isInWater) || /water/.test(bot.blockAt(bot.entity.position)?.name ?? '');
    const swimToward = async (dest: { x: number; y: number; z: number }, ms = 10000): Promise<boolean> => {
      const origin = bot.entity.position.clone();
      const until = Date.now() + ms;
      for (const turn of [0, Math.PI / 4, -Math.PI / 4]) {
        if (Date.now() >= until || ctx.signal.aborted || !inWater()) break;
        const p0 = bot.entity.position;
        const base = Math.atan2(-(dest.x - p0.x), -(dest.z - p0.z));
        await bot.look(base + turn, 0, true);
        bot.setControlState('forward', true);
        bot.setControlState('sprint', true);
        bot.setControlState('jump', true);
        const segUntil = Math.min(until, Date.now() + 3000);
        while (Date.now() < segUntil && !ctx.signal.aborted) {
          await sleep(200);
          if (bot.entity.position.distanceTo(new Vec3(dest.x, dest.y, dest.z)) <= 24) break;
          if (!inWater() && bot.entity.position.distanceTo(origin) >= 3) break;
        }
        bot.clearControlStates();
        if (bot.entity.position.distanceTo(origin) >= 3) return true;
      }
      bot.clearControlStates();
      return bot.entity.position.distanceTo(origin) >= 2;
    };
    const shelterOverworldNight = async (dist: number) => {
      if (!/overworld/.test(dimOf(bot)) || dist <= 32 || ctx.signal.aborted) return;
      const tod = ((bot as any).time?.timeOfDay ?? 0) % 24000;
      if (tod < 13000 || tod > 23000) return;
      if (await trySleepThroughNight(ctx, evidence)) return;
      const sh = await runSkill(shelterSkill, ctx, { until: 'morning' });
      evidence.push(`sheltered until morning before portal return walk (${Math.round(dist)}m off, time ${tod}): ${sh.status}`);
    };
    // Up to six swims/walks back: seed 42's shield trip and seed 7's lakeside portal needed water traversal to get back in view.
    for (let tries = 0; tries < 6 && blockName === 'nether_portal' && back && !findBlockNamed(bot, blockName, 24) && !ctx.signal.aborted; tries++) {
      if (inWater()) {
        await leaveWater(ctx, 20);
        if (inWater()) await swimToward(back, 9000);
      }
      const dist0 = bot.entity.position.distanceTo(new Vec3(back.x, back.y, back.z));
      const inOverworld = /overworld/.test(dimOf(bot));
      if (inOverworld && !inWater() && dist0 > 48) {
        const feet = { x: Math.floor(bot.entity.position.x), y: Math.floor(bot.entity.position.y + 0.01), z: Math.floor(bot.entity.position.z) };
        const blockAt: BlockAtFn = (x, y, z) => bot.blockAt(new Vec3(x, y, z)) as any;
        if (!skyAbove(blockAt, feet)) {
          await digStairsUp(ctx, back);
        }
      }
      const surfaceY = (sx: number, sz: number, fallbackY: number): number => {
        for (let y = Math.min(240, Math.floor(fallbackY) + 24); y >= 48; y--) {
          const b = bot.blockAt(new Vec3(sx, y, sz));
          if (b && b.boundingBox === 'block') return y + 1;
        }
        return Math.floor(fallbackY);
      };
      await shelterOverworldNight(bot.entity.position.distanceTo(new Vec3(back.x, back.y, back.z)));
      const beforeTry = bot.entity.position.clone();
      let r = dist0 > 400 ? ({ ok: false, message: 'far' } as any) : await travel(ctx, back.x, back.y, back.z, 3, 25000, true);
      const afterDist = bot.entity.position.distanceTo(new Vec3(back.x, back.y, back.z));
      ctx.log(`[portal] return try ${tries + 1}: ${r.ok ? 'arrived' : r.message}; ${afterDist.toFixed(0)}m off`);
      evidence.push(`walked back toward the portal it came out of at ${back.x} ${back.y} ${back.z}: ${r.ok ? 'arrived' : r.message}; ${afterDist.toFixed(0)} blocks off`);
      if (!r.ok && inWater() && bot.entity.position.distanceTo(beforeTry) < 2 && !ctx.signal.aborted) {
        await swimToward(back, 10000);
      }
      // Too far to plan in one go: legs of ~24 blocks (with ±45/90 deg detours on obstacles), using overworld surface height.
      const maxLegs = Math.max(12, Math.min(36, Math.ceil(afterDist / 20) + 2));
      for (let leg = 0; !r.ok && leg < maxLegs && !ctx.signal.aborted; leg++) {
        const me = bot.entity.position;
        const dist = me.distanceTo(new Vec3(back.x, back.y, back.z));
        if (dist <= 24) break;
        await shelterOverworldNight(dist);
        const dx = back.x - me.x;
        const dz = back.z - me.z;
        const baseAngle = Math.atan2(dz, dx);
        const stepLen = Math.min(24, dist);
        let l: any = { ok: false, message: 'no detour' };
        for (const offset of [0, Math.PI / 4, -Math.PI / 4, Math.PI / 2, -Math.PI / 2]) {
          if (ctx.signal.aborted) break;
          const ang = baseAngle + offset;
          const tx = Math.floor(me.x + Math.cos(ang) * stepLen);
          const tz = Math.floor(me.z + Math.sin(ang) * stepLen);
          const f = stepLen / dist;
          const ty = inOverworld && dist > 48 ? surfaceY(tx, tz, me.y) : Math.floor(me.y + (back.y - me.y) * f);
          l = await travel(ctx, tx, ty, tz, 4, 20000, true);
          const left = bot.entity.position.distanceTo(new Vec3(back.x, back.y, back.z));
          if (leg === 0 || !l.ok) evidence.push(`walked a leg toward the portal to ${tx} ${ty} ${tz}: ${l.ok ? 'arrived' : l.message}; ${left.toFixed(0)} blocks off`);
          if (l.ok || left <= dist - 4) break;
          if (inWater()) await swimToward(back, 8000);
        }
        const leftNow = bot.entity.position.distanceTo(new Vec3(back.x, back.y, back.z));
        if (!l.ok && leftNow > dist - 4) break;
        if (leftNow <= 24) r = await travel(ctx, back.x, back.y, back.z, 3, 25000, true);
      }
      // A walk that cannot climb to it (seed 42's stage 5 ended its food trip 15 blocks straight under the portal):
      // tunnel up to it.
      if (!r.ok && !inWater() && bot.entity.position.distanceTo(new Vec3(back.x, back.y, back.z)) > 4 && !ctx.signal.aborted) {
        const distLeft = bot.entity.position.distanceTo(new Vec3(back.x, back.y, back.z));
        const t = await tunnelToward(ctx, { x: back.x, y: back.y, z: back.z }, 2, Math.max(120, Math.ceil(distLeft * 3)));
        evidence.push(`tunnelled toward the portal: ${t.stop} after ${t.steps} steps; ${bot.entity.position.distanceTo(new Vec3(back.x, back.y, back.z)).toFixed(0)} blocks off${t.detail ? ` (${t.detail})` : ''}`);
        const stillLeft = bot.entity.position.distanceTo(new Vec3(back.x, back.y, back.z));
        const hasBlocks = BRIDGE_BLOCKS.some((n) => (bagCounts(bot)[n] ?? 0) > 0);
        if (stillLeft > 2 && hasBlocks && !ctx.signal.aborted) {
          const br = await bridgeToward(ctx, back, Math.min(80, Math.ceil(stillLeft) + 8), true);
          evidence.push(`bridged toward the portal: placed ${br.placed} (${br.stop}); ${bot.entity.position.distanceTo(new Vec3(back.x, back.y, back.z)).toFixed(0)} blocks off`);
        }
      }
    }
    // Back where it came out and the portal is gone: a creeper blew up beside seed 20261109's portal while it hunted
    // cows, and an explosion breaks the portal blocks but not the obsidian. Light the frame again.
    if (blockName === 'nether_portal' && back && bot.entity.position.distanceTo(new Vec3(back.x, back.y, back.z)) <= 8 && !findBlockNamed(bot, blockName, 48) && !ctx.signal.aborted) {
      evidence.push(await relightFrame(ctx, back));
    }
    // A bottom portal block, which the bot can stand in: walking to the nearest one, an upper block, left seed 7 beside
    // its portal and not in it, and the dimension never changed.
    const portalId = (bot.registry as any).blocksByName?.[blockName]?.id;
    let cells = portalId === undefined ? [] : ((bot.findBlocks({ matching: portalId, maxDistance: 48, count: 64 }) as Vec3[]) ?? []);
    if (cells.length === 0 && blockName === 'nether_portal' && portalId !== undefined) {
      cells = (bot.findBlocks({ matching: portalId, maxDistance: 128, count: 16 }) as Vec3[]) ?? [];
    }
    const bottom = cells.filter((c) => bot.blockAt(c.offset(0, -1, 0))?.name !== blockName).sort((a, b) => a.distanceTo(bot.entity.position) - b.distanceTo(bot.entity.position))[0];
    const portal = bottom ? bot.blockAt(bottom) : findBlockNamed(bot, blockName, blockName === 'nether_portal' ? 128 : 48);
    if (!portal) return { status: 'failed', cause: 'not_found_nearby', message: `No ${blockName} within 128 blocks.`, evidence };
    const targetDim = args.action === 'enter_end' ? 'the_end' : startDim.includes('the_nether') ? 'overworld' : 'the_nether';
    // Stage a respawn bed safely near the Overworld portal before entering the Nether (keeps bed as staging anchor).
    if (targetDim === 'the_nether' && startDim.includes('overworld') && !ctx.signal.aborted) {
      const hasStagedBed = getTrackedStations(bot, 'bed').some((s) => s.purpose === 'staging' && s.pos.distanceTo(portal.position) <= 32);
      const carriesBed = bot.inventory.items().some((i) => /_bed$/.test(i.name));
      if (!hasStagedBed && carriesBed) {
        await stageRespawnBed(ctx, evidence, 'pre_nether').catch(() => undefined);
      }
    }
    // Standing in the portal already (the bot came out of it): the game will not send it through again until it has
    // left the portal, so step out first and come back in. Seed 7's stage 4 stood in its arrival portal for 15 s.
    const inPortal = () => [bot.entity.position, bot.entity.position.offset(0, 1, 0)].some((p) => bot.blockAt(p)?.name === blockName);
    if (inPortal()) {
      for (const [dx, dz] of [[0, 2], [0, -2], [2, 0], [-2, 0]]) {
        await travel(ctx, portal.position.x + dx, bot.entity.position.y, portal.position.z + dz, 0.6, 4000);
        if (!inPortal()) break;
      }
      await sleep(1000);
      evidence.push(`stepped out of the portal first (${inPortal() ? 'still in it' : 'out'})`);
    }
    const stepIntoPortal = async (reentryAttempt = 0) => {
      await travel(ctx, portal.position.x, portal.position.y, portal.position.z, 0.5);
      // When the portal sits far below a cliff or ridge (e.g. y=81 under y=96 on seed 7), dig down to its floor first.
      if (!inPortal() && !body.reflexActive && !ctx.signal.aborted && bot.entity.position.y > portal.position.y + 3) {
        if (Math.hypot(bot.entity.position.x - (portal.position.x + 0.5), bot.entity.position.z - (portal.position.z + 0.5)) < 1.5) {
          for (const [ox, oz] of [[2, 0], [-2, 0], [0, 2], [0, -2]]) {
            const stepped = await travel(ctx, portal.position.x + ox, bot.entity.position.y, portal.position.z + oz, 0.8, 3500);
            if (stepped.ok) break;
          }
        }
        await runSkill(descendSkill, ctx, { y: Math.floor(portal.position.y), useBest: true });
        // If descend failed (e.g. out of pickaxes on netherrack or at a sheer cliff lip), staircase down 12m into solid
        // rock along one cardinal direction before turning back toward the portal at its level.
        for (const [dx, dz] of [[12, 0], [-12, 0], [0, 12], [0, -12]]) {
          if (inPortal() || body.reflexActive || ctx.signal.aborted || bot.entity.position.y <= portal.position.y + 3) break;
          await tunnelToward(ctx, { x: portal.position.x + dx, y: Math.floor(portal.position.y), z: portal.position.z + dz }, 2, 32);
        }
      }
      if (!inPortal() && !body.reflexActive && !ctx.signal.aborted && bot.entity.position.y < portal.position.y - 3) {
        for (const to of [{ x: portal.position.x, z: portal.position.z }, { x: bot.entity.position.x + 64, z: bot.entity.position.z }, { x: bot.entity.position.x - 64, z: bot.entity.position.z }]) {
          if (bot.entity.position.y >= portal.position.y - 3 || ctx.signal.aborted) break;
          await digStairsUp(ctx, to, 160, true);
        }
      }
      if (!inPortal() && !body.reflexActive && !ctx.signal.aborted && bot.entity.position.distanceTo(portal.position) > 1.5) {
        await travel(ctx, portal.position.x, portal.position.y, portal.position.z, 0.5, 10000, !String(bot.game?.dimension ?? '').includes('nether'));
      }
      if (!inPortal() && !body.reflexActive && !ctx.signal.aborted && bot.entity.position.distanceTo(portal.position) > 1.5) {
        const steps = Math.max(48, Math.ceil(bot.entity.position.distanceTo(portal.position) * 2));
        await tunnelToward(ctx, { x: portal.position.x, y: portal.position.y, z: portal.position.z }, 1, steps);
        if (!inPortal() && !body.reflexActive && !ctx.signal.aborted && bot.entity.position.distanceTo(portal.position) > 2 && Math.abs(bot.entity.position.y - portal.position.y) <= 4) {
          // If stepping down on the first step hit a ravine/ledge, clear horizontally at current height before dropping in.
          await tunnelToward(ctx, { x: portal.position.x, y: Math.floor(bot.entity.position.y), z: portal.position.z }, 2, steps);
        }
      }
      const portalDist = bot.entity.position.distanceTo(portal.position);
      const horizPortalDist = Math.hypot(bot.entity.position.x - portal.position.x, bot.entity.position.z - portal.position.z);
      const highAbovePortal = Math.floor(bot.entity.position.y) > Math.floor(portal.position.y) + 4 && horizPortalDist < 8;
      if (!inPortal() && !body.reflexActive && !ctx.signal.aborted && portalDist > 2 && !highAbovePortal) {
        if (BRIDGE_BLOCKS.some((n) => (bagCounts(bot)[n] ?? 0) > 0)) {
          await bridgeToward(ctx, { x: Math.floor(portal.position.x), y: Math.floor(portal.position.y), z: Math.floor(portal.position.z) }, 32, true);
        }
      }
      // If a fortress wall/fence, ledge oscillation, or pillar blocked the direct approach, let the pathfinder dig
      // around within short portal range, or sidestep laterally and bridge again from a clearer angle.
      if (!inPortal() && !body.reflexActive && !ctx.signal.aborted && bot.entity.position.distanceTo(portal.position) > 2) {
        const digWalk = await travel(ctx, portal.position.x, portal.position.y, portal.position.z, 0.5, 12000, true);
        if (!digWalk.ok && !inPortal() && !body.reflexActive && !ctx.signal.aborted && bot.entity.position.distanceTo(portal.position) > 2) {
          const toP = portal.position.minus(bot.entity.position);
          const len = Math.hypot(toP.x, toP.z) || 1;
          const lx = (-toP.z / len) * 5;
          const lz = (toP.x / len) * 5;
          for (const side of [1, -1]) {
            if (inPortal() || body.reflexActive || ctx.signal.aborted) break;
            const s = await travel(ctx, bot.entity.position.x + lx * side, bot.entity.position.y, bot.entity.position.z + lz * side, 1.2, 6000, true);
            if (s.ok) {
              if (BRIDGE_BLOCKS.some((n) => (bagCounts(bot)[n] ?? 0) > 0)) {
                await bridgeToward(ctx, { x: Math.floor(portal.position.x), y: Math.floor(portal.position.y), z: Math.floor(portal.position.z) }, 32, true);
              }
              break;
            }
          }
        }
        const postDist = bot.entity.position.distanceTo(portal.position);
        const postHoriz = Math.hypot(bot.entity.position.x - portal.position.x, bot.entity.position.z - portal.position.z);
        const stillHighAbove = Math.floor(bot.entity.position.y) > Math.floor(portal.position.y) + 4 && postHoriz < 8;
        if (
          reentryAttempt >= 1 &&
          !inPortal() &&
          !body.reflexActive &&
          !ctx.signal.aborted &&
          !stillHighAbove &&
          postDist > 2 &&
          postDist <= 40 &&
          (bot.health ?? 20) >= 12 &&
          BRIDGE_BLOCKS.some((n) => (bagCounts(bot)[n] ?? 0) > 0)
        ) {
          // Magma/ledge lips at floor height block horizontal pathing; rise 2 blocks and bridge across to the frame.
          const up = await techniquePillarUp(bot, 2);
          if (up.status === 'success' && !inPortal() && !body.reflexActive && !ctx.signal.aborted) {
            await bridgeToward(ctx, { x: Math.floor(portal.position.x), y: Math.floor(portal.position.y), z: Math.floor(portal.position.z) }, 44, true);
          }
        }
      }
      // Into the portal cell itself: "arrived" within half a block left seed 42 standing just off the portal's plane for
      // 15 s, and the dimension never changed. Walk to the middle of the cell by hand when the walk stops short.
      if (!inPortal() && !body.reflexActive && bot.entity.position.distanceTo(portal.position) <= 4) {
        const mid = portal.position.offset(0.5, 0, 0.5);
        await bot.lookAt(mid.offset(0, 1.6, 0), true);
        bot.setControlState('forward', true);
        const until = Date.now() + 2000;
        while (Date.now() < until && !inPortal() && !body.reflexActive && !ctx.signal.aborted) {
          // Jump over the 1-block obsidian frame base when the portal cell sits at y + 1 (seed 7 stuck at z=641.3).
          const needStepUp = Math.floor(portal.position.y) > Math.floor(bot.entity.position.y);
          bot.setControlState('jump', Boolean((bot.entity as any).isCollidedHorizontally || needStepUp));
          await sleep(50);
        }
        bot.clearControlStates();
      }
    };
    setAllowPortal(true);
    try {
      await stepIntoPortal();
      evidence.push(`walked into the portal (${inPortal() ? 'in it' : 'still outside'})`);
      let activeBudgetMs = 25000;
      let hardDeadline = Date.now() + 150000;
      let lastTick = Date.now();
      let reentryAttempt = 0;
      while (activeBudgetMs > 0 && Date.now() < hardDeadline && !ctx.signal.aborted && String(bot.game?.dimension ?? '') === startDim) {
        const now = Date.now();
        activeBudgetMs = advancePortalBudget(activeBudgetMs, now - lastTick, body.reflexActive);
        lastTick = now;
        if (!body.reflexActive) {
          if (blockName === 'nether_portal' && back && !findBlockNamed(bot, blockName, 48)) {
            evidence.push(await relightFrame(ctx, back));
          }
          if (needsPortalReentry(inPortal(), body.reflexActive)) {
            const beforeDist = bot.entity.position.distanceTo(portal.position);
            await stepIntoPortal(++reentryAttempt);
            const afterDist = bot.entity.position.distanceTo(portal.position);
            // Do not bill slow descend/tunnel travel against the stand-in budget, and reward real progress toward the frame.
            lastTick = Date.now();
            if (afterDist <= beforeDist - 2) {
              hardDeadline = Math.max(hardDeadline, Date.now() + 60000);
            }
            if (inPortal()) {
              if (activeBudgetMs < 6000) activeBudgetMs = 6000;
              hardDeadline = Math.max(hardDeadline, Date.now() + 7000);
            }
          }
        }
        await sleep(250);
      }
    } finally {
      setAllowPortal(false);
    }
    const endDim = String(bot.game?.dimension ?? '');
    evidence.push(`dimension ${startDim} -> ${endDim}`);
    if (endDim && endDim !== startDim) {
      rememberPortal(bot, bot.entity.position);
      return { status: 'done', message: `Entered ${blockName}: now in ${endDim}.`, evidence };
    }
    return { status: 'failed', cause: 'no_progress', message: `Stood at ${blockName}, but dimension stayed ${startDim ?? 'unknown'} (wanted ${targetDim}).`, evidence };
  },
};
