import { Vec3 } from 'vec3';
import { body } from '../reflexes/body.js';
import { noFloorColumn, BlockAt } from '../reflexes/void_guard.js';
import { runSkill, SkillContext } from './contract.js';
import { placeSkill } from './place.js';
import { bagCounts } from './store.js';
import { nudgeFree, sleep } from './world.js';
import { equipFastest } from './dig_stairs.js';
import { measureDropBelow, recordNavBlockPlaced } from '../utils/nav_telemetry.js';

/** Pure land-before-bridge rule: never bridge a shallow non-hazard drop when a solid walkable alternative exists. */
export function shouldBridgeCell(
  dropBelow: number,
  hazardBelow: 'lava' | 'water' | 'magma' | null,
  solidWalkableAltExists: boolean,
): boolean {
  if (solidWalkableAltExists) return false;
  if (dropBelow <= 2 && !hazardBelow) return false;
  return true;
}

/**
 * Bridging across the End void toward any target (the arrival platform floats apart from the main island, so a walk
 * from it to the fountain must build its way across). Cardinal steps, one block at a time: place a block at foot
 * level in the next cell toward the target, sneak onto it, repeat, until the way ahead has a floor again.
 */

/**
 * Blocks to bridge and fill floors with, best first. The Nether's other ground too: in a soul sand valley seed 7 dug
 * no netherrack, held 14 soul sand and 2 soul soil, and its tunnel stopped at every gap for want of a block.
 */
export const BRIDGE_BLOCKS = ['cobblestone', 'end_stone', 'netherrack', 'dirt', 'cobbled_deepslate', 'stone', 'oak_planks', 'spruce_planks', 'blackstone', 'basalt', 'soul_soil', 'andesite', 'diorite', 'granite', 'tuff', 'sandstone', 'soul_sand'];
/** Columns looked at ahead when deciding whether the way crosses the void. */
const LOOK_AHEAD = 6;

const solid = (b: ReturnType<BlockAt>) => Boolean(b) && b!.boundingBox === 'block';

/** The next cell (one cardinal step, along the longer axis first) from `from` toward `to`. */
export function nextBridgeCell(from: { x: number; z: number }, to: { x: number; z: number }): { x: number; z: number } {
  const cx = Math.floor(from.x);
  const cz = Math.floor(from.z);
  const dx = Math.floor(to.x) - cx;
  const dz = Math.floor(to.z) - cz;
  if (dx === 0 && dz === 0) return { x: cx, z: cz };
  return Math.abs(dx) >= Math.abs(dz) ? { x: cx + Math.sign(dx), z: cz } : { x: cx, z: cz + Math.sign(dz) };
}

/** True when one of the next few cells toward `to` (stepping as the bridge would) has no floor under foot level. */
export function voidBetween(blockAt: BlockAt, from: { x: number; y: number; z: number }, to: { x: number; z: number }, look = LOOK_AHEAD): boolean {
  let at = { x: from.x, z: from.z };
  for (let i = 0; i < look; i++) {
    const next = nextBridgeCell(at, to);
    if (next.x === Math.floor(at.x) && next.z === Math.floor(at.z)) return false;
    // A wall at body level ahead is the island's cliff: walking (or climbing) takes over from there.
    if (solid(blockAt(next.x, Math.floor(from.y), next.z))) return false;
    if (noFloorColumn(blockAt, next.x + 0.5, from.y, next.z + 0.5)) return true;
    at = { x: next.x + 0.5, z: next.z + 0.5 };
  }
  return false;
}

export function pickBridgeBlock(counts: Record<string, number>): string | null {
  return BRIDGE_BLOCKS.find((n) => (counts[n] ?? 0) > 0) ?? null;
}

/**
 * Crosses toward `target` while the next step is not a plain walk (see endStep): bridges over the void at this height
 * and drops onto a landing at the target's level, at most `maxBlocks` blocks. Returns how many blocks were placed, how
 * many drops were taken, and why it stopped ('clear': the next step is a walk; otherwise a reason to report).
 */
export async function bridgeToward(ctx: SkillContext, target: { x: number; y: number; z: number }, maxBlocks = 160, walkLine = false): Promise<{ placed: number; drops: number; stop: 'clear' | 'no_blocks' | 'blocked' | 'limit' | 'aborted' }> {
  const bot = ctx.bot;
  const blockAt: BlockAt = (x, y, z) => bot.blockAt(new Vec3(x, y, z)) as any;
  let placed = 0;
  let drops = 0;
  let nudged = 0;
  let walkSteps = 0;
  const maxWalkSteps = Math.max(48, maxBlocks * 2);
  let bestDist = Math.hypot(bot.entity.position.x - target.x, bot.entity.position.z - target.z);
  let lastProgressAt = Date.now();
  let lastPlaced = 0;
  body.bridging = true;
  try {
    while (!ctx.signal.aborted) {
      if (body.reflexActive) {
        await sleep(100);
        continue;
      }
      const pos = bot.entity.position;
      const curDist = Math.hypot(pos.x - target.x, pos.z - target.z);
      if (curDist < bestDist - 1.5 || placed > lastPlaced) {
        bestDist = Math.min(bestDist, curDist);
        lastPlaced = placed;
        lastProgressAt = Date.now();
      } else if (Date.now() - lastProgressAt > 15000) {
        ctx.log(`[bridge] no progress toward ${target.x} ${target.z} for 15 s at ${pos.floored()}; stopping`);
        return { placed, drops, stop: 'blocked' };
      }
      const step = endStep(blockAt, pos, target, bot.health);
      if (step.kind === 'walk') {
        if (++walkSteps > maxWalkSteps) return { placed, drops, stop: 'limit' };
        // A gap a few cells on: the pathfinder will not plan across it, so walk the cells up to it here.
        // walkLine: the pathfinder already gave up, so walk the straight line to the gap however far it is.
        const ahead = crossingAhead(blockAt, pos, target, bot.health);
        if (ahead.kind === 'blocked' || (ahead.kind === 'walk' && !walkLine)) return { placed, drops, stop: 'clear' };
        const cell = nextBridgeCell(pos, target);
        if (cell.x === Math.floor(pos.x) && cell.z === Math.floor(pos.z)) return { placed, drops, stop: 'clear' };
        const up = solid(blockAt(cell.x, Math.floor(pos.y), cell.z));
        // Sneaking will not step down, so only sneak onto a level cell.
        const level = solid(blockAt(cell.x, Math.floor(pos.y) - 1, cell.z));
        const dest = new Vec3(cell.x + 0.5, pos.y, cell.z + 0.5);
        await bot.lookAt(dest.offset(0, 1.6, 0), true);
        bot.setControlState('sneak', !up && level);
        bot.setControlState('jump', up);
        bot.setControlState('forward', true);
        const until = Date.now() + 1500;
        while (Date.now() < until && !ctx.signal.aborted && Math.hypot(bot.entity.position.x - dest.x, bot.entity.position.z - dest.z) > 0.4) await sleep(50);
        bot.clearControlStates();
        await sleep(50);
        if (Math.floor(bot.entity.position.x) !== cell.x || Math.floor(bot.entity.position.z) !== cell.z) {
          // Caught on a block corner (the step itself is clear): hop off it once and try the cell again.
          if (nudged >= 2) return { placed, drops, stop: 'blocked' };
          nudged++;
          await nudgeFree(bot);
        } else nudged = 0;
        continue;
      }
      if (step.kind === 'drop') {
        // Step off toward the landing and wait to come down.
        const startY = pos.y;
        await bot.lookAt(new Vec3(step.cell.x + 0.5, pos.y + 1.6, step.cell.z + 0.5), true);
        bot.setControlState('sneak', false);
        bot.setControlState('forward', true);
        const until = Date.now() + 2500;
        while (Date.now() < until && !ctx.signal.aborted && bot.entity.position.y > startY - 1) await sleep(50);
        bot.setControlState('forward', false);
        for (let i = 0; i < 60 && !(bot.entity as any).onGround && !ctx.signal.aborted; i++) await sleep(50);
        if (bot.entity.position.y >= startY - 0.5) {
          ctx.log(`[bridge] drop toward ${step.cell.x} ${step.cell.z} stayed at y ${Math.floor(bot.entity.position.y)}; blocked`);
          return { placed, drops, stop: 'blocked' };
        }
        ctx.log(`[bridge] dropped ${step.drop} blocks toward the target, now at y ${Math.floor(bot.entity.position.y)}`);
        drops++;
        continue;
      }
      if (placed >= maxBlocks) return { placed, drops, stop: 'limit' };
      let item = pickBridgeBlock(bagCounts(bot));
      if (!item) return { placed, drops, stop: 'no_blocks' };
      const floorY = Math.floor(pos.y) - 1;
      const next = bridgeTargetCell(blockAt, pos, step.cell);
      if (!solid(blockAt(next.x, floorY, next.z))) {
        const existing = bot.blockAt(new Vec3(next.x, floorY, next.z));
        const preProbe = measureDropBelow(blockAt, { x: next.x, y: floorY, z: next.z });
        const replacingMagma = existing?.name === 'magma_block';
        const needsFill = replacingMagma || shouldBridgeCell(preProbe.dropBelow, preProbe.hazardBelow, false);
        if (!needsFill) {
          ctx.log(`[bridge] skipping shallow non-hazard fill at ${next.x} ${floorY} ${next.z} (drop=${preProbe.dropBelow})`);
          // Fall through to step onto `next` instead of looping without advancing.
        } else {
          if (existing && !/^(air|cave_air|void_air|lava|flowing_lava|water|flowing_water)$/.test(existing.name)) {
            await equipFastest(bot, existing);
            await bot.dig(existing, true).catch(() => undefined);
          }
          let r = await runSkill(placeSkill, ctx, { item, x: next.x, y: floorY, z: next.z });
          if (!solid(blockAt(next.x, floorY, next.z)) && !ctx.signal.aborted) {
            // A reflex (e.g. cover/shelter) may have consumed the last block of `item`; re-pick another held block once.
            const alt = pickBridgeBlock(bagCounts(bot));
            if (alt && alt !== item) {
              item = alt;
              r = await runSkill(placeSkill, ctx, { item, x: next.x, y: floorY, z: next.z });
            }
          }
          if (!solid(blockAt(next.x, floorY, next.z))) {
            ctx.log(`[bridge] could not place ${item} at ${next.x} ${floorY} ${next.z}: ${r.message}`);
            return { placed, drops, stop: 'blocked' };
          }
          placed++;
          recordNavBlockPlaced({
            pos: [next.x, floorY, next.z],
            block: item,
            reason: 'bridge',
            dropBelow: preProbe.dropBelow,
            hazardBelow: replacingMagma ? 'magma' : preProbe.hazardBelow,
            skill: 'void_bridge',
          });
        }
      }
      // Sneak onto a level solid block (sneaking refuses to step down into a skipped shallow dip).
      const dest = new Vec3(next.x + 0.5, floorY + 1, next.z + 0.5);
      await bot.lookAt(dest.offset(0, 1.6, 0), true);
      bot.setControlState('sneak', solid(blockAt(next.x, floorY, next.z)));
      bot.setControlState('forward', true);
      const until = Date.now() + 1500;
      while (Date.now() < until && !ctx.signal.aborted && Math.hypot(bot.entity.position.x - dest.x, bot.entity.position.z - dest.z) > 0.4) await sleep(50);
      bot.setControlState('forward', false);
      await sleep(50);
    }
    return { placed, drops, stop: 'aborted' };
  } finally {
    bot.clearControlStates();
    if (bot.entity?.onGround && (bot.entity as any).velocity) {
      (bot.entity as any).velocity.x = 0;
      (bot.entity as any).velocity.z = 0;
    }
    body.bridging = false;
  }
}

/** Highest drop the bot may take on purpose (fall damage is the drop minus 3), and the health it must keep after. */
export const MAX_DROP = 12;
const KEEP_HEALTH = 6;
/** The pathfinder walks down at most this far by itself. */
const WALKABLE_DROP = 3;

/** Whether a drop of `drop` blocks leaves the bot at KEEP_HEALTH or more. */
export function dropSurvivable(drop: number, health: number): boolean {
  return health - Math.max(0, drop - 3) >= KEEP_HEALTH;
}

export type EndStep = { kind: 'walk' } | { kind: 'bridge'; cell: { x: number; z: number } } | { kind: 'drop'; cell: { x: number; z: number }; drop: number };

/**
 * One step of crossing the End toward `to`, decided from the next cell (as the bridge steps):
 *  - walk: the next cell has a floor within 3 blocks, or a wall to climb: the pathfinder's job;
 *  - drop: the floor is further down but at most MAX_DROP, the landing is at the target's height or above, and the
 *    fall leaves health to spare: step off;
 *  - bridge: anything else (the void, or a long drop to the wrong level): build across at this height.
 * phase8_end_walk seed 42 needs all three on the way back: the island's cliff stands 10 blocks above the arrival
 * platform, which lies 25 blocks further out over the void. Bridge across level, then drop onto the platform.
 */
export function bridgeTargetCell(blockAt: BlockAt, from: { x: number; y: number; z: number }, next: { x: number; z: number }): { x: number; z: number } {
  const fx = Math.floor(from.x);
  const fy = Math.floor(from.y);
  const fz = Math.floor(from.z);
  if (!solid(blockAt(fx, fy - 1, fz)) && noFloorColumn(blockAt, fx + 0.5, fy, fz + 0.5)) {
    return { x: fx, z: fz };
  }
  return next;
}

export function endStep(blockAt: BlockAt, from: { x: number; y: number; z: number }, to: { x: number; y: number; z: number }, health: number): EndStep {
  const next = nextBridgeCell(from, to);
  if (next.x === Math.floor(from.x) && next.z === Math.floor(from.z)) return { kind: 'walk' };
  const fy = Math.floor(from.y);
  if (solid(blockAt(next.x, fy, next.z)) || solid(blockAt(next.x, fy + 1, next.z))) return { kind: 'walk' };
  let drop: number | null = null;
  for (let d = 1; d <= VOID_SCAN; d++) {
    const b = blockAt(next.x, fy - d, next.z);
    if (b && /lava/.test(b.name ?? '')) return { kind: 'bridge', cell: next };
    if (solid(b)) {
      drop = d - 1;
      break;
    }
  }
  if (drop !== null && drop <= WALKABLE_DROP) return { kind: 'walk' };
  if (drop !== null && drop <= MAX_DROP && fy - drop >= Math.floor(to.y) - 1 && dropSurvivable(drop, health)) return { kind: 'drop', cell: next, drop };
  return { kind: 'bridge', cell: next };
}

/** How far down a column is searched for a floor. */
const VOID_SCAN = 64;

/** Cells looked along the line toward the target for a gap the pathfinder will not plan across. */
const CROSSING_LOOK = 8;

/**
 * The first crossing step that is not a walk within CROSSING_LOOK cells toward `to`, walking the line as the bot would
 * (down up to 3, up 1 with a jump). 'blocked' when a wall of 2 or more stands in the way (the pathfinder's to go
 * around), 'walk' when the line is plain walking. phase8_end_walk seed 42 stalled one cell short of such a gap: the
 * next cell was walkable, so a one-cell look said "walk" while the pathfinder could not plan across the gap beyond.
 */
export function crossingAhead(blockAt: BlockAt, from: { x: number; y: number; z: number }, to: { x: number; y: number; z: number }, health: number, look = CROSSING_LOOK): EndStep | { kind: 'blocked' } {
  let at = { x: from.x, y: Math.floor(from.y), z: from.z };
  for (let i = 0; i < look; i++) {
    const step = endStep(blockAt, at, to, health);
    if (step.kind !== 'walk') return step;
    const next = nextBridgeCell(at, to);
    if (next.x === Math.floor(at.x) && next.z === Math.floor(at.z)) return { kind: 'walk' };
    let y = at.y;
    if (solid(blockAt(next.x, y, next.z))) {
      if (solid(blockAt(next.x, y + 1, next.z)) || solid(blockAt(next.x, y + 2, next.z))) return { kind: 'blocked' };
      y += 1;
    } else {
      let d = 0;
      while (d < 3 && !solid(blockAt(next.x, y - 1 - d, next.z))) d++;
      y -= d;
    }
    at = { x: next.x + 0.5, y, z: next.z + 0.5 };
  }
  return { kind: 'walk' };
}
