import { Vec3 } from 'vec3';
import { runSkill, SkillContext } from './contract.js';
import { placeSkill } from './place.js';
import { bagCounts } from './store.js';
import { goTo, sleep } from './world.js';
import { body } from '../reflexes/body.js';
import { suspendLedgeStop } from '../reflexes/guard.js';
import { goals } from 'mineflayer-pathfinder';
import { pickBridgeBlock } from './void_bridge.js';
import { measureDropBelow, recordNavBlockPlaced } from '../utils/nav_telemetry.js';

/**
 * Digging a staircase up and out, toward a point. The pathfinder will not plan a way up through solid ground (the
 * search is too big: in the End the arrival platform sits sealed in end stone on seed 20261109, and after tunnelling
 * part of the way the dragon fight stalled 6 blocks under the surface). Each step clears the head room above the bot
 * and the two cells one up and one across, then climbs onto the step.
 */

export type Cell = { x: number; y: number; z: number };
export type BlockInfo = { name: string; boundingBox?: string } | null;
export type BlockAtFn = (x: number, y: number, z: number) => BlockInfo;

const LIQUID = /^(water|lava|flowing_water|flowing_lava|bubble_column)$/;
const LAVA = /^(lava|flowing_lava)$/;
const FALLING = /^(sand|red_sand|gravel|suspicious_sand|suspicious_gravel)$|concrete_powder$/;
const UNBREAKABLE = /^(bedrock|barrier|end_portal_frame|end_portal|nether_portal|end_gateway|obsidian|crying_obsidian|reinforced_deepslate)$/;
/** Open air this many blocks above the head counts as out. */
export const OPEN_ABOVE = 6;

const isSolid = (b: BlockInfo) => Boolean(b && b.boundingBox === 'block');

/** True when nothing solid stands in the OPEN_ABOVE blocks over the head (feet at `y`). */
export function openAbove(blockAt: BlockAtFn, at: Cell): boolean {
  for (let dy = 2; dy < 2 + OPEN_ABOVE; dy++) if (isSolid(blockAt(at.x, at.y + dy, at.z))) return false;
  return true;
}

/** The horizontal step toward `to`: one of the four directions, along the longer axis. */
export function stepToward(from: { x: number; z: number }, to: { x: number; z: number }): { dx: number; dz: number } {
  const ax = to.x - from.x;
  const az = to.z - from.z;
  if (Math.abs(ax) >= Math.abs(az)) return { dx: Math.sign(ax) || 1, dz: 0 };
  return { dx: 0, dz: Math.sign(az) };
}

/**
 * The cells to clear for one step up from feet `at` in direction (dx, dz): the head room over the bot, then the feet
 * and head cells of the step. Null with a reason when the step is unsafe: a liquid next to a cell to open, a falling
 * block above one, or a block that cannot be broken.
 */
export function stairStep(blockAt: BlockAtFn, at: Cell, d: { dx: number; dz: number }, allowWater = false): { clear: Cell[]; floor: Cell } | { unsafe: string } {
  const n = { x: at.x + d.dx, z: at.z + d.dz };
  const hazard = allowWater ? LAVA : LIQUID;
  const clear: Cell[] = [
    { x: at.x, y: at.y + 2, z: at.z },
    { x: n.x, y: at.y + 1, z: n.z },
    { x: n.x, y: at.y + 2, z: n.z },
    { x: n.x, y: at.y + 3, z: n.z },
  ];
  for (const c of clear) {
    const b = blockAt(c.x, c.y, c.z);
    if (b && UNBREAKABLE.test(b.name)) return { unsafe: `${b.name} at ${c.x} ${c.y} ${c.z}` };
    for (const [ox, oy, oz] of [[1, 0, 0], [-1, 0, 0], [0, 0, 1], [0, 0, -1], [0, 1, 0]]) {
      const nb = blockAt(c.x + ox, c.y + oy, c.z + oz);
      if (nb && hazard.test(nb.name)) return { unsafe: `${nb.name} next to ${c.x} ${c.y} ${c.z}` };
    }
    const above = blockAt(c.x, c.y + 1, c.z);
    if (above && FALLING.test(above.name) && isSolid(b)) return { unsafe: `${above.name} would fall from ${c.x} ${c.y + 1} ${c.z}` };
  }
  return { clear, floor: { x: n.x, y: at.y, z: n.z } };
}

/**
 * The first safe stair step from `at`: toward `d` first, then the two sides, then back. A single straight heading
 * stopped seed 7's climb from a cave at y 27, 38 and 54 on water or gravel beside one cell, and the bot went looking
 * for food through the caves instead, where a skeleton killed it.
 */
export function turningStairStep(blockAt: BlockAtFn, at: Cell, d: { dx: number; dz: number }, allowWater = false): { clear: Cell[]; floor: Cell } | { unsafe: string } {
  const order = [d, { dx: -d.dz, dz: d.dx }, { dx: d.dz, dz: -d.dx }, { dx: -d.dx, dz: -d.dz }];
  let first: { unsafe: string } | null = null;
  // Safe steps, best floor first: a solid one, then an open one a block can be placed against, then any. Seed 7's
  // climbs from y 1 all stopped on a step over a cave with nothing beside it to place against, in every direction tried.
  const safe: Array<{ clear: Cell[]; floor: Cell; rank: number }> = [];
  for (const h of order) {
    const p = stairStep(blockAt, at, h, allowWater);
    if ('unsafe' in p) {
      first ??= p;
      continue;
    }
    const f = p.floor;
    const cleared = new Set(p.clear.map((c) => `${c.x},${c.y},${c.z}`));
    const fillable = [[1, 0, 0], [-1, 0, 0], [0, 0, 1], [0, 0, -1], [0, -1, 0]].some(([ox, oy, oz]) => !cleared.has(`${f.x + ox},${f.y + oy},${f.z + oz}`) && isSolid(blockAt(f.x + ox, f.y + oy, f.z + oz)));
    safe.push({ ...p, rank: isSolid(blockAt(f.x, f.y, f.z)) ? 0 : fillable ? 1 : 2 });
  }
  if (safe.length) {
    const best = safe.reduce((a, b) => (b.rank < a.rank ? b : a));
    return { clear: best.clear, floor: best.floor };
  }
  return { unsafe: `every way up: ${first!.unsafe}` };
}

/** Holds whatever digs `block` fastest (a pickaxe for end stone), or keeps the hand. */
export async function equipFastest(bot: any, block: any): Promise<void> {
  let best: any = null;
  let bestTime = typeof block.digTime === 'function' ? block.digTime(null, false, false, false, [], {}) : Infinity;
  for (const item of bot.inventory.items()) {
    const t = block.digTime(item.type, false, false, false, [], {});
    if (t < bestTime) {
      best = item;
      bestTime = t;
    }
  }
  if (best && bot.heldItem?.type !== best.type) await bot.equip(best, 'hand').catch(() => undefined);
}

/** True when nothing solid stands over `at`'s head all the way up (open sky), as far as the loaded world shows. */
export function skyAbove(blockAt: BlockAtFn, at: Cell, top = 320): boolean {
  // Leaves are a canopy, not a roof: under seed 42's dark oak forest every walk for animals stopped "still under rock".
  for (let y = at.y + 2; y < top; y++) {
    const b = blockAt(at.x, y, at.z);
    if (isSolid(b) && !/_leaves$/.test((b as any)?.name ?? '')) return false;
  }
  return true;
}

/** True when all four cardinal sides hit solid non-leaf walls within 3 blocks at both +1 and +3 (inside a pit/shaft). */
export function walledPit(blockAt: BlockAtFn, at: Cell): boolean {
  const solidWall = (b: BlockInfo) => isSolid(b) && !/_leaves$/.test((b as any)?.name ?? '');
  return [[1, 0], [-1, 0], [0, 1], [0, -1]].every(([dx, dz]) => {
    let low = false;
    let high = false;
    for (let k = 1; k <= 3; k++) {
      if (solidWall(blockAt(at.x + dx * k, at.y + 1, at.z + dz * k))) low = true;
      if (solidWall(blockAt(at.x + dx * k, at.y + 3, at.z + dz * k))) high = true;
    }
    return low && high;
  });
}

/** True when nothing solid stands overhead and the bot is not boxed inside a deep pit or vertical mine shaft. */
export function atSurface(blockAt: BlockAtFn, at: Cell, top = 320): boolean {
  return skyAbove(blockAt, at, top) && !walledPit(blockAt, at);
}

/**
 * Digs a staircase up toward `toward` until open air is above the head (`sky`: open surface, not just a cave or deep
 * vertical shaft), at most `maxSteps` steps.
 */
/** True when `c` overlaps the bot's cantilevered foot hitbox (e.g. a 0.875-high soul sand edge). */
function isFootSupportCell(pos: { x: number; y: number; z: number }, c: Cell): boolean {
  return c.y === Math.floor(pos.y - 0.05) && pos.x + 0.32 >= c.x && pos.x - 0.32 <= c.x + 1 && pos.z + 0.32 >= c.z && pos.z - 0.32 <= c.z + 1;
}

/**
 * Integer foot Y for tunneling/stair-stepping: full blocks sit at N.0, while 0.875-high soul sand
 * lands at N.875 (standing on top of block N, not inside it). Adding 0.16 maps N.875 -> N+1 so
 * tunnelToward clears headroom above the soul sand instead of hitting isFootSupportCell underfoot.
 */
export function footLevelY(posY: number): number {
  return Math.floor(posY + 0.16);
}

export async function digStairsUp(ctx: SkillContext, toward: { x: number; z: number }, maxSteps = 24, sky = false, allowWater = false, targetY?: number): Promise<{ steps: number; stop: 'open' | 'unsafe' | 'stuck' | 'limit' | 'aborted'; detail?: string }> {
  const bot = ctx.bot;
  const blockAt: BlockAtFn = (x, y, z) => bot.blockAt(new Vec3(x, y, z)) as any;
  const feet = (): Cell => ({ x: Math.floor(bot.entity.position.x), y: footLevelY(bot.entity.position.y), z: Math.floor(bot.entity.position.z) });
  let steps = 0;
  for (; steps < maxSteps; steps++) {
    if (ctx.signal.aborted) return { steps, stop: 'aborted' };
    const at = feet();
    if (targetY !== undefined ? at.y >= targetY : sky ? atSurface(blockAt, at) : openAbove(blockAt, at)) return { steps, stop: 'open' };
    const plan = turningStairStep(blockAt, at, stepToward(at, toward), allowWater);
    if ('unsafe' in plan) return { steps, stop: 'unsafe', detail: plan.unsafe };
    for (const c of plan.clear) {
      if (isFootSupportCell(bot.entity.position, c)) {
        return { steps, stop: 'unsafe', detail: `refusing to dig support block at ${c.x} ${c.y} ${c.z}` };
      }
      const b = bot.blockAt(new Vec3(c.x, c.y, c.z));
      if (!b || !isSolid(b as any)) continue;
      try {
        await equipFastest(bot, b);
        await bot.dig(b, true);
      } catch (err) {
        return { steps, stop: 'stuck', detail: `could not dig ${b.name} at ${c.x} ${c.y} ${c.z}: ${(err as Error).message}` };
      }
    }
    // The step itself must hold the bot: fill it when it is open (a cave below).
    const floorBlock = blockAt(plan.floor.x, plan.floor.y, plan.floor.z);
    if (!isSolid(floorBlock)) {
      const wetFloor = Boolean(allowWater && floorBlock && LIQUID.test(floorBlock.name) && !LAVA.test(floorBlock.name));
      const block = pickBridgeBlock(bagCounts(bot));
      if (!block) {
        if (!wetFloor) return { steps, stop: 'stuck', detail: 'the step is open and there is no block to fill it' };
      } else {
        const r = await runSkill(placeSkill, ctx, { item: block, x: plan.floor.x, y: plan.floor.y, z: plan.floor.z });
        if (r.status === 'done') {
          const probe = measureDropBelow(blockAt, plan.floor);
          recordNavBlockPlaced({
            pos: [plan.floor.x, plan.floor.y, plan.floor.z],
            block,
            reason: 'scaffolding',
            dropBelow: probe.dropBelow,
            hazardBelow: probe.hazardBelow,
            skill: 'dig_stairs',
          });
        }
        if (r.status !== 'done' && !wetFloor) return { steps, stop: 'stuck', detail: `could not fill the step: ${r.message}` };
      }
    }
    // Climb onto the step (a second jump when the first one bumped the edge).
    const dest = new Vec3(plan.floor.x + 0.5, plan.floor.y + 1, plan.floor.z + 0.5);
    for (let attempt = 0; attempt < 2 && feet().y < at.y + 1 && !ctx.signal.aborted; attempt++) {
      await bot.lookAt(dest.offset(0, 1.6, 0), true);
      bot.setControlState('forward', true);
      bot.setControlState('jump', true);
      const until = Date.now() + 1500;
      while (Date.now() < until && !ctx.signal.aborted) {
        const p = bot.entity.position;
        if (Math.floor(p.y + 0.01) >= dest.y && Math.hypot(p.x - dest.x, p.z - dest.z) < 0.4) break;
        await sleep(50);
      }
      bot.clearControlStates();
      await sleep(150);
    }
    const now = feet();
    if (now.y < at.y + 1) return { steps, stop: 'stuck', detail: `did not climb onto the step at ${plan.floor.x} ${plan.floor.y + 1} ${plan.floor.z}` };
    if ((steps + 1) % 5 === 0) {
      ctx.log?.(`[dig_stairs] climbing step ${steps + 1}/${maxSteps}, now at (${now.x}, ${now.y}, ${now.z})`);
    }
  }
  return { steps, stop: 'limit' };
}

/**
 * The cells to clear for one tunnel step from feet `at` in direction (dx, dz), level (dy 0), down (-1) or up (+1), and
 * the floor cell the bot ends on top of; unsafe as for stairStep (a liquid beside a cell to open, sand or gravel over
 * one, an unbreakable block).
 */
export function tunnelStep(blockAt: BlockAtFn, at: Cell, d: { dx: number; dz: number }, dy: -1 | 0 | 1): { clear: Cell[]; floor: Cell } | { unsafe: string } {
  if (dy === 1) return stairStep(blockAt, at, d);
  const n = { x: at.x + d.dx, z: at.z + d.dz };
  const clear: Cell[] = dy === 0
    ? [{ x: n.x, y: at.y, z: n.z }, { x: n.x, y: at.y + 1, z: n.z }]
    : [{ x: n.x, y: at.y + 1, z: n.z }, { x: n.x, y: at.y, z: n.z }, { x: n.x, y: at.y - 1, z: n.z }];
  for (const c of clear) {
    const b = blockAt(c.x, c.y, c.z);
    if (b && UNBREAKABLE.test(b.name)) return { unsafe: `${b.name} at ${c.x} ${c.y} ${c.z}` };
    if (b && LAVA.test(b.name)) return { unsafe: `${b.name} at ${c.x} ${c.y} ${c.z}` };
    // Lava anywhere beside a cell to open is refused; water only from above (it would pour in and flood the tunnel).
    // Water beside or below just wets the floor: refusing it left stage 3 on seed 7 sealed in a flooded pocket, unable to
    // take a single step.
    for (const [ox, oy, oz] of [[1, 0, 0], [-1, 0, 0], [0, 0, 1], [0, 0, -1], [0, 1, 0], [0, -1, 0]]) {
      const nb = blockAt(c.x + ox, c.y + oy, c.z + oz);
      if (nb && (LAVA.test(nb.name) || (oy === 1 && LIQUID.test(nb.name)))) return { unsafe: `${nb.name} next to ${c.x} ${c.y} ${c.z}` };
    }
    const above = blockAt(c.x, c.y + 1, c.z);
    if (above && FALLING.test(above.name) && isSolid(b)) return { unsafe: `${above.name} would fall from ${c.x} ${c.y + 1} ${c.z}` };
  }
  // Nor onto magma, which burns while stood on: seed 20261109's tunnel to its fortress stopped on one at y 42 and the
  // bot burned to death there in seventeen seconds.
  const floor = { x: n.x, y: at.y + dy - 1, z: n.z };
  const fb = blockAt(floor.x, floor.y, floor.z);
  if (fb && fb.name === 'magma_block') return { unsafe: `magma_block underfoot at ${floor.x} ${floor.y} ${floor.z}` };
  return { clear, floor };
}

/** The headings to try for a tunnel step toward (tx, tz) from `at`: the longer axis first, then the other, then sideways. */
export function tunnelHeadings(at: { x: number; z: number }, tx: number, tz: number): Array<{ dx: number; dz: number }> {
  const ddx = tx - (at.x + 0.5);
  const ddz = tz - (at.z + 0.5);
  const sx = Math.sign(ddx) || 1;
  const sz = Math.sign(ddz) || 1;
  const along = Math.abs(ddx) >= Math.abs(ddz);
  const first = along ? { dx: sx, dz: 0 } : { dx: 0, dz: sz };
  const second = along ? { dx: 0, dz: sz } : { dx: sx, dz: 0 };
  const side = along ? { dx: 0, dz: -sz } : { dx: -sx, dz: 0 };
  return [first, second, side];
}

/**
 * Digs a two-high tunnel toward `target`, block by block, without the pathfinder (its dig paths over hundreds of blocks
 * took too long to plan: seed 20261109's stronghold lies 600 blocks of rock from the last shore, under the sea). Goes
 * down or up a block at a time toward the target's height, turns aside from liquids, fills gaps in the floor. Stops
 * within `range` blocks (flat) of the target or after `maxSteps`.
 */
/** True when a candidate tunnel heading moves into any forbidden direction (e.g. backwards along a bridge/breakout). */
export function isHeadingForbidden(
  h: { dx: number; dz: number },
  forbid?: { dx: number; dz: number } | ReadonlyArray<{ dx: number; dz: number }>,
): boolean {
  if (!forbid) return false;
  const list = Array.isArray(forbid) ? forbid : [forbid];
  return list.some((d) => h.dx * d.dx + h.dz * d.dz > 0);
}

/** True when a tunneling bot has zero pickaxes and holds enough materials to craft a backup stone pickaxe on the spot. */
export function shouldCraftBackupPickaxe(inv: Record<string, number>, hasTableNear = false): boolean {
  if (Object.entries(inv).some(([k, v]) => k.endsWith('_pickaxe') && v > 0)) return false;
  const stone = (inv.cobblestone ?? 0) + (inv.cobbled_deepslate ?? 0) + (inv.blackstone ?? 0);
  if (stone < 3) return false;
  const hasTable = hasTableNear || (inv.crafting_table ?? 0) >= 1;
  if (!hasTable) return false;
  const sticks = inv.stick ?? 0;
  const planks = Object.entries(inv).reduce((a, [k, v]) => a + (k.endsWith('_planks') ? v : 0), 0);
  const logs = Object.entries(inv).reduce((a, [k, v]) => a + ((k.endsWith('_log') || k.endsWith('_stem')) ? v : 0), 0);
  return sticks >= 2 || planks + logs * 4 >= 2;
}

export async function tunnelToward(
  ctx: SkillContext,
  target: Cell,
  range = 2,
  maxSteps = 800,
  maxOpenBridge = 3,
  forbidDir?: { dx: number; dz: number } | ReadonlyArray<{ dx: number; dz: number }>,
): Promise<{ steps: number; stop: 'arrived' | 'unsafe' | 'stuck' | 'limit' | 'aborted'; detail?: string }> {
  const bot = ctx.bot;
  const blockAt: BlockAtFn = (x, y, z) => bot.blockAt(new Vec3(x, y, z)) as any;
  const feet = (): Cell => ({ x: Math.floor(bot.entity.position.x), y: footLevelY(bot.entity.position.y), z: Math.floor(bot.entity.position.z) });
  let prev: Cell | null = null;
  const nether = String((bot as any).game?.dimension ?? '').includes('nether');
  let lastUnsafe = '';
  let leftWater = false;
  const blocked = new Set<string>();
  let lastStuck = '';
  let openBridgeRun = 0;
  let lastProgressLogAt = Date.now();
  let backupPickTried = false;
  for (let steps = 0; steps < maxSteps; steps++) {
    if (ctx.signal.aborted) return { steps, stop: 'aborted' };
    // A reflex (eating, a fight in the tunnel) clears the controls: wait for it, or the step times out under it (a seed
    // 20261109 tunnel stopped 322 blocks in with the next cell dug and the floor sound).
    if (body.reflexActive) await body.waitForRelease(ctx.signal);
    const at = feet();
    if (steps > 0 && (steps % 10 === 0 || Date.now() - lastProgressLogAt >= 45_000)) {
      lastProgressLogAt = Date.now();
      ctx.log(`[tunnel] progress ${steps}/${maxSteps} at (${at.x},${at.y},${at.z})`);
    }
    if (!backupPickTried) {
      const invNow = bagCounts(bot);
      const tableNear = Boolean(typeof (bot as any).findBlock === 'function' && (bot as any).findBlock({ matching: (b: any) => b?.name === 'crafting_table', maxDistance: 8 }));
      if (shouldCraftBackupPickaxe(invNow, tableNear)) {
        backupPickTried = true;
        try {
          const { craftSkill } = await import('./craft.js');
          if ((invNow.stick ?? 0) < 2) {
            await runSkill(craftSkill, ctx, { item: 'stick', count: 4 }).catch(() => undefined);
          }
          const pr = await runSkill(craftSkill, ctx, { item: 'stone_pickaxe', count: 1 });
          if (pr.status === 'done') {
            ctx.log('[tunnel] crafted backup stone_pickaxe after pickaxe broke');
            backupPickTried = false;
          }
        } catch {
          // keep tunneling without blocking
        }
      }
    }
    if (Math.hypot(target.x + 0.5 - (at.x + 0.5), target.z + 0.5 - (at.z + 0.5)) <= range && Math.abs(target.y - at.y) <= 2) return { steps, stop: 'arrived' };
    const wantDy: -1 | 0 | 1 = at.y > target.y ? -1 : at.y < target.y ? 1 : 0;
    let plan: { clear: Cell[]; floor: Cell } | null = null;
    let used: { dx: number; dz: number } = { dx: 0, dz: 0 };
    // Prefer solid-floor land steps before any gap-filling/bridge step so tunnels never build unnecessary bridges when walkable land exists.
    let bestSolid: { p: { clear: Cell[]; floor: Cell }; h: { dx: number; dz: number } } | null = null;
    let bestGap: { p: { clear: Cell[]; floor: Cell }; h: { dx: number; dz: number } } | null = null;
    for (const h of tunnelHeadings(at, target.x + 0.5, target.z + 0.5)) {
      if (isHeadingForbidden(h, forbidDir)) continue;
      if (prev && at.x + h.dx === prev.x && at.z + h.dz === prev.z) continue;
      if (blocked.has(`${at.x + h.dx},${at.z + h.dz}`)) continue;
      for (const dy of wantDy === 0 ? (nether && at.y > 40 ? [0, -1] : [0]) : [wantDy, 0]) {
        const p = tunnelStep(blockAt, at, h, dy as -1 | 0 | 1);
        if ('unsafe' in p) {
          lastUnsafe = p.unsafe;
          continue;
        }
        const isGap = !isSolid(blockAt(p.floor.x, p.floor.y, p.floor.z));
        // A gap in the floor with nothing to fill it: another way, not a stop (a seed 20261109 tunnel ended at step 0).
        if (isGap && !pickBridgeBlock(bagCounts(bot))) {
          lastUnsafe = `a gap in the floor at ${p.floor.x} ${p.floor.y} ${p.floor.z} and no block to fill it`;
          continue;
        }
        // A gap with nothing beside or under it to place against cannot be filled: another way (a level step, whose gap
        // sits beside the floor the bot stands on). Seed 7's tunnels tried a step down over open air, failed the
        // placement and gave up at their first step, and the search walked the cliff tops instead.
        if (isGap && !floorSupport(blockAt, p.floor)) {
          lastUnsafe = `a gap in the floor at ${p.floor.x} ${p.floor.y} ${p.floor.z} with nothing to place against`;
          continue;
        }
        if (tooFarOverChasm(nether, isGap, deepGap(blockAt, p.floor), !isSolid(blockAt(p.floor.x, p.floor.y + 3, p.floor.z)), openBridgeRun, maxOpenBridge)) {
          lastUnsafe = `open chasm ahead at ${p.floor.x} ${p.floor.y} ${p.floor.z}`;
          continue;
        }
        if (!isGap && !bestSolid) {
          bestSolid = { p, h };
          break;
        }
        if (isGap && !bestGap) {
          bestGap = { p, h };
        }
      }
      if (bestSolid) break;
    }
    const chosen = bestSolid ?? bestGap;
    if (chosen) {
      plan = chosen.p;
      used = chosen.h;
    }
    if (!plan && !leftWater && /water|lava/.test(lastUnsafe)) {
      leftWater = true;
      if (await leaveWater(ctx)) {
        steps--;
        continue;
      }
    }
    if (!plan) return { steps, stop: blocked.size ? 'stuck' : 'unsafe', detail: blocked.size ? `${lastStuck}; no other way round` : lastUnsafe };
    for (const c of plan.clear) {
      if (isFootSupportCell(bot.entity.position, c)) {
        return { steps, stop: 'unsafe', detail: `refusing to dig support block at ${c.x} ${c.y} ${c.z}` };
      }
      const b = bot.blockAt(new Vec3(c.x, c.y, c.z));
      if (!b || !isSolid(b as any)) continue;
      try {
        await equipFastest(bot, b);
        await bot.dig(b, true);
      } catch (err) {
        return { steps, stop: 'stuck', detail: `could not dig ${b.name} at ${c.x} ${c.y} ${c.z}: ${(err as Error).message}` };
      }
    }
    const bridgedOpen = nether && !isSolid(blockAt(plan.floor.x, plan.floor.y, plan.floor.z)) && deepGap(blockAt, plan.floor) && !isSolid(blockAt(plan.floor.x, plan.floor.y + 3, plan.floor.z));
    if (!isSolid(blockAt(plan.floor.x, plan.floor.y, plan.floor.z))) {
      const block = pickBridgeBlock(bagCounts(bot));
      if (!block) return { steps, stop: 'stuck', detail: 'a gap in the floor and no block to fill it' };
      const r = await runSkill(placeSkill, ctx, { item: block, x: plan.floor.x, y: plan.floor.y, z: plan.floor.z });
      if (r.status === 'done') {
        const probe = measureDropBelow(blockAt, plan.floor);
        recordNavBlockPlaced({
          pos: [plan.floor.x, plan.floor.y, plan.floor.z],
          block,
          reason: bridgedOpen ? 'bridge' : 'floor_fill',
          dropBelow: probe.dropBelow,
          hazardBelow: probe.hazardBelow,
          skill: 'tunnelToward',
        });
      }
      if (r.status !== 'done') return { steps, stop: 'stuck', detail: `could not fill the floor: ${r.message}` };
    }
    const dest = new Vec3(plan.floor.x + 0.5, plan.floor.y + 1, plan.floor.z + 0.5);
    const up = plan.floor.y + 1 > at.y;
    for (let attempt = 0; attempt < 6; attempt++) {
      if (body.reflexActive) {
        await body.waitForRelease(ctx.signal);
        attempt--;
        if (ctx.signal.aborted) break;
        continue;
      }
      // Gravel or sand may have dropped into the cut since it was dug (157 blocks in, a seed 20261109 tunnel stalled so).
      if (attempt >= 2) {
        for (const c of plan.clear) {
          const b = bot.blockAt(new Vec3(c.x, c.y, c.z));
          if (!b || !isSolid(b as any)) continue;
          try {
            await equipFastest(bot, b);
            await bot.dig(b, true);
          } catch {
            // tried below
          }
        }
      }
      const nearDrop = nether && (deepGap(blockAt, plan.floor) || deepGap(blockAt, { x: at.x, y: at.y - 1, z: at.z }));
      await bot.lookAt(dest.offset(0, 1.6, 0), true);
      suspendLedgeStop(nether ? 3500 : 1700);
      try {
        // Crouched in the Nether: a crouching player does not walk off an edge (the client's physics clips the move).
        if (nether) bot.setControlState('sneak', true);
        bot.setControlState('forward', true);
        if (shouldJumpDuringTunnelStep(up, nether, nearDrop, attempt)) bot.setControlState('jump', true);
        const until = Date.now() + (nether ? 3000 : 1500);
        while (Date.now() < until && !ctx.signal.aborted) {
          const p = bot.entity.position;
          if (Math.hypot(p.x - dest.x, p.z - dest.z) < 0.35 && Math.abs(Math.floor(p.y + 0.01) - dest.y) === 0) break;
          // Never past the middle of the cell along the heading: the ledge stop stands aside for these steps, and seed 7's
          // tunnel went a block past a cell at a rim's edge and into the lava sea.
          if ((p.x - dest.x) * used.dx + (p.z - dest.z) * used.dz > 0.05) break;
          // Stop immediately if pushed or drifted sideways off the planned bridge centerline in the Nether.
          if (nether && tunnelLateralDriftExceeded(p.x, p.z, dest.x, dest.z, used.dx, used.dz)) break;
          await sleep(25);
        }
      } finally {
        bot.clearControlStates();
        suspendLedgeStop(0);
      }
      await sleep(100);
      const f = feet();
      if (f.x === plan.floor.x && f.z === plan.floor.z) break;
    }
    const f = feet();
    if (f.x !== plan.floor.x || f.z !== plan.floor.z) {
      // Something keeps the bot out of that cell (lava running in, a mob, a block it cannot see): go round it. Two
      // sea-floor tunnels on seed 20261109 ended 257 and 322 blocks in at one such cell.
      blocked.add(`${plan.floor.x},${plan.floor.z}`);
      lastStuck = `did not step into ${plan.floor.x} ${plan.floor.y + 1} ${plan.floor.z} (at ${f.x} ${f.y} ${f.z}, heading ${used.dx} ${used.dz})`;
      if (blocked.size > 8) return { steps, stop: 'stuck', detail: lastStuck };
      continue;
    }
    prev = at;
    openBridgeRun = bridgedOpen ? openBridgeRun + 1 : 0;
  }
  return { steps: maxSteps, stop: 'limit' };
}

/**
 * Jumping in Minecraft bypasses crouch edge-clipping. In the Nether, never jump on a non-upward step
 * over or beside a deep drop (seed 7 micro_fortress_check jumped off z=31 at attempt >= 3 into a 45-block pit).
 */
export function shouldJumpDuringTunnelStep(up: boolean, nether: boolean, nearDrop: boolean, attempt: number): boolean {
  if (up) return true;
  if (nether && nearDrop) return false;
  return attempt >= 3;
}

/** True when the bot drifted too far laterally from a Nether tunnel/bridge centerline to step safely. */
export function tunnelLateralDriftExceeded(
  px: number,
  pz: number,
  destX: number,
  destZ: number,
  ux: number,
  uz: number,
  maxDrift = 0.65,
): boolean {
  return Math.abs((px - destX) * uz - (pz - destZ) * ux) > maxDrift;
}

/**
 * True when continuing a Nether tunnel would extend an exposed skybridge over a deep drop past `maxBridges`
 * consecutive air-bridged steps (seed 7 skybridged 6+ dirt blocks over y=26 lava under ghast fire).
 */
export function tooFarOverChasm(nether: boolean, gap: boolean, deep: boolean, roofOpen: boolean, consecutiveBridges: number, maxBridges = 3): boolean {
  return nether && gap && deep && roofOpen && consecutiveBridges >= maxBridges;
}

/** True when nothing solid lies within 4 blocks under the gap `c`. */
export function deepGap(blockAt: BlockAtFn, c: Cell): boolean {
  for (let dy = 1; dy <= 4; dy++) if (isSolid(blockAt(c.x, c.y - dy, c.z))) return false;
  return true;
}

/** True when a block placed at `c` would have something solid under it or beside it to go against. */
export function floorSupport(blockAt: BlockAtFn, c: Cell): boolean {
  return [[0, -1, 0], [1, 0, 0], [-1, 0, 0], [0, 0, 1], [0, 0, -1]].some(([ox, oy, oz]) => isSolid(blockAt(c.x + ox, c.y + oy, c.z + oz)));
}

/** True when a liquid touches the cell or any of its six neighbours. */
function wetAt(blockAt: BlockAtFn, c: Cell): boolean {
  for (const [ox, oy, oz] of [[0, 0, 0], [1, 0, 0], [-1, 0, 0], [0, 0, 1], [0, 0, -1], [0, 1, 0], [0, -1, 0]]) {
    const b = blockAt(c.x + ox, c.y + oy, c.z + oz);
    if (b && LIQUID.test(b.name)) return true;
  }
  return false;
}

/**
 * Dry places to stand within `radius` of `feet`, nearest first: solid floor, two open cells, no liquid beside either.
 * Every digger refuses to cut next to water; stage 3 on seed 7 began in the cave pool stage 2 filled its bucket from, and
 * its tunnel, stairs and branch-mining all stopped at their first step.
 */
export function dryStands(blockAt: BlockAtFn, feet: Cell, radius = 8, minDy = -2, maxDy = 3): Cell[] {
  const out: Array<Cell & { d: number }> = [];
  for (let dx = -radius; dx <= radius; dx++)
    for (let dz = -radius; dz <= radius; dz++)
      for (let dy = minDy; dy <= maxDy; dy++) {
        const c = { x: feet.x + dx, y: feet.y + dy, z: feet.z + dz };
        const floor = blockAt(c.x, c.y - 1, c.z);
        const a = blockAt(c.x, c.y, c.z);
        const h = blockAt(c.x, c.y + 1, c.z);
        if (!isSolid(floor) || isSolid(a) || isSolid(h) || !a || !h) continue;
        if (LIQUID.test(floor!.name) || wetAt(blockAt, c) || wetAt(blockAt, { ...c, y: c.y + 1 })) continue;
        out.push({ ...c, d: Math.hypot(dx, dz) + Math.abs(dy) });
      }
  return out.sort((p, q) => p.d - q.d).map(({ x, y, z }) => ({ x, y, z }));
}

/** Moves the bot off liquid-touching ground to the nearest dry stand (digging or climbing out if submerged); true when dry. */
export async function leaveWater(ctx: SkillContext, radius = 14): Promise<boolean> {
  const bot = ctx.bot;
  const blockAt: BlockAtFn = (x, y, z) => bot.blockAt(new Vec3(x, y, z)) as any;
  const feet = (): Cell => ({ x: Math.floor(bot.entity.position.x), y: Math.floor(bot.entity.position.y + 0.01), z: Math.floor(bot.entity.position.z) });
  const dry = () => !wetAt(blockAt, feet()) && !wetAt(blockAt, { ...feet(), y: feet().y + 1 });
  if (dry()) return true;
  const tryStands = async (stands: Cell[]): Promise<boolean> => {
    for (const c of stands.slice(0, 5)) {
      if (ctx.signal.aborted) return false;
      const target = new Vec3(c.x + 0.5, c.y, c.z + 0.5);
      // Swimming allowed: from inside water a walk that avoids it has no way out (seed 20261109 floated on an underground
      // lake and every walk out said "no path").
      await goTo(ctx, new goals.GoalBlock(c.x, c.y, c.z), () => bot.entity.position.distanceTo(target), 10000, true, undefined, true);
      if (dry()) return true;
    }
    return false;
  };
  if (await tryStands(dryStands(blockAt, feet(), radius))) return true;
  // Flooded cave pocket: also check higher dry ledges (dy up to +8) and, if still roofed under rock, dig stairs out.
  if (!ctx.signal.aborted && await tryStands(dryStands(blockAt, feet(), radius, -2, 8))) return true;
  for (const [dx, dz] of [[24, 0], [0, 24]]) {
    if (ctx.signal.aborted || dry() || skyAbove(blockAt, feet())) break;
    const f = feet();
    await digStairsUp(ctx, { x: f.x + dx, z: f.z + dz }, 24, true, true);
  }
  return dry();
}
