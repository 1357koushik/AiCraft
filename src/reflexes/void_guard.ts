import type { Bot } from 'mineflayer';
import { Vec3 } from 'vec3';
import { body } from './body.js';
import { placeBlockWithTimeout } from '../utils/bot_timeout.js';
import { canPreemptReflex } from './state_machine.js';

/**
 * The void guard: in the End (and below y 0 in the Overworld) a step or a knockback off an edge is a fall into the
 * void, which no other reflex can undo. This is a survival emergency (AGENTS.md: safety before tasks), so it runs on
 * every physics tick, ahead of whatever skill holds the body:
 *  - on the ground, moving toward a column with no floor within 64 blocks: stop and sneak (sneaking does not walk off
 *    an edge), so no skill or control state carries the bot over;
 *  - in the air over such a column, still next to the edge it left: place a block under the feet against the edge
 *    block, from the hotbar if it can.
 * The decisions are pure (voidGuardAction) and unit tested; the installer only reads the world and acts.
 */

export type BlockAt = (x: number, y: number, z: number) => { name: string; boundingBox?: string } | null | undefined;

/** How far down a floor still counts. */
export const VOID_DEPTH = 64;
/** Blocks the bot may put under itself to stop a fall, best first. */
export const BRIDGE_BLOCKS = ['cobblestone', 'end_stone', 'dirt', 'cobbled_deepslate', 'stone', 'netherrack', 'oak_planks', 'spruce_planks', 'birch_planks', 'obsidian'];

const solid = (b: ReturnType<BlockAt>) => Boolean(b) && b!.boundingBox === 'block';

/**
 * True when the column at x, z has nothing solid from just below `y` down VOID_DEPTH blocks. An unloaded block counts
 * as no floor: near the void, not knowing is treated as the worst case.
 */
export function noFloorColumn(blockAt: BlockAt, x: number, y: number, z: number, depth = VOID_DEPTH): boolean {
  const fx = Math.floor(x);
  const fz = Math.floor(z);
  for (let dy = 1; dy <= depth; dy++) {
    const b = blockAt(fx, Math.floor(y) - dy, fz);
    if (solid(b)) return false;
  }
  return true;
}

/** Where the void guard is on: the End anywhere, the Overworld below y 0 (deep caves can open onto the void). */
export function voidGuardActive(dimension: string | undefined, y: number): boolean {
  const d = String(dimension ?? '');
  if (d.includes('the_end')) return true;
  if (d.includes('overworld')) return y < 0;
  return false;
}

export interface Placement {
  /** The solid block to click on. */
  ref: { x: number; y: number; z: number };
  /** The face of `ref` to place against (points from `ref` into the cell to fill). */
  face: { x: number; y: number; z: number };
  /** The cell that gets the block: the one under the bot's feet. */
  cell: { x: number; y: number; z: number };
}

/** A block to click on to fill the cell under the feet at `pos`: a solid side neighbour of that cell, or null. */
export function bridgePlacement(blockAt: BlockAt, pos: { x: number; y: number; z: number }): Placement | null {
  const cell = { x: Math.floor(pos.x), y: Math.floor(pos.y) - 1, z: Math.floor(pos.z) };
  if (solid(blockAt(cell.x, cell.y, cell.z))) return null;
  for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
    const ref = { x: cell.x + dx, y: cell.y, z: cell.z + dz };
    if (solid(blockAt(ref.x, ref.y, ref.z))) return { ref, face: { x: 0 - dx || 0, y: 0, z: 0 - dz || 0 }, cell };
  }
  return null;
}

export type VoidAction = { kind: 'none' } | { kind: 'stop' } | { kind: 'place'; placement: Placement } | { kind: 'falling' };

/** Ticks of motion looked ahead: a knockback moves the bot about a block in this time. */
const LOOKAHEAD_TICKS = 4;

/**
 * What to do this tick. `vel` is in blocks per tick. On the ground: 'stop' when the motion (or the forward step it is
 * taking) leads over a no-floor column. In the air over a no-floor column: 'place' when a block can go under the feet,
 * else 'falling' (nothing reachable; a skill-level recovery is all that is left).
 */
export function voidGuardAction(o: { blockAt: BlockAt; pos: { x: number; y: number; z: number }; vel: { x: number; z: number }; onGround: boolean; dimension?: string }): VoidAction {
  const { blockAt, pos, vel } = o;
  if (!voidGuardActive(o.dimension, pos.y)) return { kind: 'none' };
  if (!o.onGround) {
    if (!noFloorColumn(blockAt, pos.x, pos.y, pos.z)) return { kind: 'none' };
    const placement = bridgePlacement(blockAt, pos);
    return placement ? { kind: 'place', placement } : { kind: 'falling' };
  }
  const speed = Math.hypot(vel.x, vel.z);
  if (speed < 0.02) return { kind: 'none' };
  const reach = Math.max(0.6, speed * LOOKAHEAD_TICKS);
  const ahead = { x: pos.x + (vel.x / speed) * reach, z: pos.z + (vel.z / speed) * reach };
  if (Math.floor(ahead.x) === Math.floor(pos.x) && Math.floor(ahead.z) === Math.floor(pos.z)) return { kind: 'none' };
  return noFloorColumn(blockAt, ahead.x, pos.y, ahead.z) ? { kind: 'stop' } : { kind: 'none' };
}

/**
 * Installs the void guard. Returns a function that removes it. Acts only where voidGuardActive says so; elsewhere it
 * costs one dimension check per tick.
 */
export function installVoidGuard(bot: Bot, onEvent: (e: { reflex: string; detail: string }) => void = () => undefined): () => void {
  let placing = false;
  let stopped = false;
  const blockAt: BlockAt = (x, y, z) => bot.blockAt(new Vec3(x, y, z)) as any;

  const place = async (p: Placement) => {
    if (!canPreemptReflex(body.reason, 'void')) return;
    placing = true;
    body.takeover('void');
    onEvent({ reflex: 'void', detail: `knocked over the void: placing a block at ${p.cell.x} ${p.cell.y} ${p.cell.z}` });
    try {
      await body.runAsReflex(async () => {
        const item = bot.inventory.items().find((i) => BRIDGE_BLOCKS.includes(i.name));
        if (!item) {
          onEvent({ reflex: 'void', detail: 'no block to place' });
          return;
        }
        bot.setControlState('sneak', true);
        bot.setControlState('forward', false);
        bot.setControlState('sprint', false);
        if (bot.heldItem?.name !== item.name) await bot.equip(item, 'hand');
        const ref = bot.blockAt(new Vec3(p.ref.x, p.ref.y, p.ref.z));
        if (ref) await placeBlockWithTimeout(bot, ref, new Vec3(p.face.x, p.face.y, p.face.z), 2000).catch(() => undefined);
        const filled = bot.blockAt(new Vec3(p.cell.x, p.cell.y, p.cell.z));
        onEvent({ reflex: 'void', detail: filled && (filled as any).boundingBox === 'block' ? 'block placed under the feet' : 'the block did not go in' });
      });
    } catch (err) {
      onEvent({ reflex: 'void', detail: `error: ${(err as Error).message}` });
    } finally {
      bot.setControlState('sneak', false);
      body.release('void');
      placing = false;
    }
  };

  const onTick = () => {
    if (placing || !bot.entity) return;
    const e: any = bot.entity;
    const action = voidGuardAction({ blockAt, pos: e.position, vel: e.velocity ?? { x: 0, z: 0 }, onGround: e.onGround === true, dimension: (bot as any).game?.dimension });
    if (action.kind === 'stop' && !body.bridging) {
      // The pathfinder sets the controls again on its own tick, so stopping it is what actually holds the bot back.
      if (!stopped) {
        try {
          (bot as any).pathfinder?.setGoal?.(null);
        } catch {
          // no pathfinder
        }
        onEvent({ reflex: 'void', detail: 'stopped at the edge of the void' });
      }
      bot.setControlState('forward', false);
      bot.setControlState('sprint', false);
      bot.setControlState('sneak', true);
      stopped = true;
      return;
    }
    if (stopped && action.kind === 'none') {
      bot.setControlState('sneak', false);
      stopped = false;
    }
    if (action.kind === 'place') void place(action.placement);
  };
  bot.on('physicsTick', onTick);
  return () => bot.off('physicsTick', onTick);
}
