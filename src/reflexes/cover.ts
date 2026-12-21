import type { Bot } from 'mineflayer';
import { Vec3 } from 'vec3';
import { placeBlockWithTimeout } from '../utils/bot_timeout.js';
import { bagCounts } from '../skills/store.js';
import { pickBridgeBlock } from '../skills/void_bridge.js';

/**
 * Cover from archers: two blocks (feet and head height) on the side the arrows come from. A skeleton across a cave is
 * out of sword reach; the fight reflex left one alone for 30 s while it shot, and stage 2 on seed 20261109 died to it on
 * the way down to the diamonds.
 */

export const ARCHERS = new Set(['skeleton', 'stray', 'bogged', 'pillager', 'blaze']);

type Cell = { x: number; y: number; z: number };

/** The two cells beside the bot's feet and head, one step toward `from` along its main axis. */
export function coverCells(feet: Cell, from: { x: number; z: number }): [Cell, Cell] {
  const dx = from.x - (feet.x + 0.5);
  const dz = from.z - (feet.z + 0.5);
  const step = Math.abs(dx) >= Math.abs(dz) ? { x: Math.sign(dx) || 1, z: 0 } : { x: 0, z: Math.sign(dz) || 1 };
  const low = { x: feet.x + step.x, y: feet.y, z: feet.z + step.z };
  return [low, { ...low, y: feet.y + 1 }];
}

const open = (b: any) => Boolean(b) && (b.name === 'air' || b.name === 'cave_air' || (b.boundingBox === 'empty' && !/water|lava|fire/.test(b.name)));

/**
 * True when at least one cover block toward `from` can be placed on solid ground (false over cliff edges so the bot
 * shields instead of freezing unshielded for 1.5 s while placing 0 blocks, seed 7).
 */
export function hasCoverSupport(blockAt: (p: Vec3) => any, feet: Cell, from: { x: number; z: number }): boolean {
  const [low, high] = coverCells(feet, from);
  const lowAt = new Vec3(low.x, low.y, low.z);
  const highAt = new Vec3(high.x, high.y, high.z);
  const lowBlock = blockAt(lowAt);
  if (open(lowBlock) && (blockAt(lowAt.offset(0, -1, 0)) as any)?.boundingBox === 'block') return true;
  return lowBlock?.boundingBox === 'block' && open(blockAt(highAt)) && lowBlock?.boundingBox === 'block';
}

/** Places the cover; returns how many blocks went down. */
export async function takeCover(bot: Bot, attacker: { position: Vec3 }): Promise<number> {
  const block = pickBridgeBlock(bagCounts(bot));
  if (!block) return 0;
  const feet = bot.entity.position.floored();
  let placed = 0;
  for (const c of coverCells(feet, attacker.position)) {
    const at = new Vec3(c.x, c.y, c.z);
    if (!open(bot.blockAt(at))) continue;
    const below = bot.blockAt(at.offset(0, -1, 0)) as any;
    if (!below || below.boundingBox !== 'block') continue;
    const item = bot.inventory.items().find((i) => i.name === block);
    if (!item) break;
    try {
      await bot.equip(item, 'hand');
      // Bounded: placeBlock waits for a block update that may never come, and the reflex held the body all that time.
      await placeBlockWithTimeout(bot, below, new Vec3(0, 1, 0), 1500);
    } catch {
      // the world decides below
    }
    await bot.waitForTicks(2);
    if (bot.blockAt(at)?.name === block) placed++;
  }
  return placed;
}
