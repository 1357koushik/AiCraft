import { Vec3 } from 'vec3';
import { body } from '../reflexes/body.js';
import { noFloorColumn, BlockAt } from '../reflexes/void_guard.js';
import { runSkill, SkillContext } from './contract.js';
import { placeSkill } from './place.js';
import { bagCounts } from './store.js';
import { sleep } from './world.js';

/**
 * Bridging across the End void toward any target (the arrival platform floats apart from the main island, so a walk
 * from it to the fountain must build its way across). Cardinal steps, one block at a time: place a block at foot
 * level in the next cell toward the target, sneak onto it, repeat, until the way ahead has a floor again.
 */

export const BRIDGE_BLOCKS = ['cobblestone', 'end_stone', 'netherrack', 'dirt', 'cobbled_deepslate', 'stone', 'oak_planks', 'spruce_planks'];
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
 * Bridges toward `target` while the way ahead crosses the void, at most `maxBlocks` blocks. Returns how many blocks
 * were placed and why it stopped ('clear': the way ahead has a floor; otherwise a reason to report).
 */
export async function bridgeToward(ctx: SkillContext, target: { x: number; z: number }, maxBlocks = 160): Promise<{ placed: number; stop: 'clear' | 'no_blocks' | 'blocked' | 'limit' | 'aborted' }> {
  const bot = ctx.bot;
  const blockAt: BlockAt = (x, y, z) => bot.blockAt(new Vec3(x, y, z)) as any;
  let placed = 0;
  body.bridging = true;
  try {
    while (!ctx.signal.aborted) {
      const pos = bot.entity.position;
      if (!voidBetween(blockAt, pos, target)) return { placed, stop: 'clear' };
      if (placed >= maxBlocks) return { placed, stop: 'limit' };
      const item = pickBridgeBlock(bagCounts(bot));
      if (!item) return { placed, stop: 'no_blocks' };
      const floorY = Math.floor(pos.y) - 1;
      const next = nextBridgeCell(pos, target);
      if (!solid(blockAt(next.x, floorY, next.z))) {
        const r = await runSkill(placeSkill, ctx, { item, x: next.x, y: floorY, z: next.z });
        if (!solid(blockAt(next.x, floorY, next.z))) {
          ctx.log(`[bridge] could not place ${item} at ${next.x} ${floorY} ${next.z}: ${r.message}`);
          return { placed, stop: 'blocked' };
        }
        placed++;
      }
      // Sneak onto the new block (sneaking does not walk off its far edge).
      const dest = new Vec3(next.x + 0.5, floorY + 1, next.z + 0.5);
      await bot.lookAt(dest.offset(0, 1.6, 0), true);
      bot.setControlState('sneak', true);
      bot.setControlState('forward', true);
      const until = Date.now() + 1500;
      while (Date.now() < until && !ctx.signal.aborted && Math.hypot(bot.entity.position.x - dest.x, bot.entity.position.z - dest.z) > 0.4) await sleep(50);
      bot.setControlState('forward', false);
      await sleep(50);
    }
    return { placed, stop: 'aborted' };
  } finally {
    bot.clearControlStates();
    body.bridging = false;
  }
}

/** Highest drop the bot may take on purpose (fall damage is the drop minus 3), and the health it must keep after. */
export const MAX_DROP = 12;
const KEEP_HEALTH = 6;

/**
 * A ledge toward `to` that the bot may step off: the first cell ahead (as the bridge steps) whose floor lies more than 3
 * blocks down but at most MAX_DROP, with nothing at body level in the way. Returns the drop in blocks and the cell, or
 * null. Used when the target is lower than the bot and the pathfinder will not drop that far (it stops at 4), as on a
 * cliff above the End's arrival platform.
 */
export function ledgeToward(blockAt: BlockAt, from: { x: number; y: number; z: number }, to: { x: number; y: number; z: number }): { drop: number; cell: { x: number; z: number } } | null {
  if (to.y > from.y - 3) return null;
  const next = nextBridgeCell(from, to);
  const fy = Math.floor(from.y);
  if (solid(blockAt(next.x, fy, next.z)) || solid(blockAt(next.x, fy + 1, next.z))) return null;
  for (let d = 1; d <= MAX_DROP + 1; d++) {
    if (solid(blockAt(next.x, fy - d, next.z))) return d - 1 > 3 && d - 1 <= MAX_DROP ? { drop: d - 1, cell: next } : null;
  }
  return null;
}

/** Whether a drop of `drop` blocks leaves the bot at KEEP_HEALTH or more. */
export function dropSurvivable(drop: number, health: number): boolean {
  return health - Math.max(0, drop - 3) >= KEEP_HEALTH;
}
