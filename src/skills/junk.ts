import type { Bot } from 'mineflayer';
import { withInventoryLock } from '../actions/reliable_craft.js';

/**
 * Low-value blocks that pile up while digging, and how many of each to keep (bridging, pillaring, filling). Never
 * gravel or flint: flint and steel needs them. Seed 42's stage 3 cast ten obsidian and then could not pick up one
 * gravel for flint, its bag full of deepslate, andesite and dirt.
 */
export const JUNK_KEEP: Record<string, number> = {
  cobblestone: 64,
  cobbled_deepslate: 32,
  dirt: 16,
  coarse_dirt: 0,
  andesite: 0,
  diorite: 0,
  granite: 0,
  tuff: 0,
  calcite: 0,
  netherrack: 32,
  leaf_litter: 0,
  pointed_dripstone: 0,
  dripstone_block: 0,
  rotten_flesh: 0,
  poisonous_potato: 0,
  wheat_seeds: 0,
  clay_ball: 0,
  // Picked up on the way and never used; with them seed 20261109's bag was too full to craft its shield or keep gold.
  raw_copper: 0,
  rail: 0,
  nether_brick_fence: 0,
  soul_sand: 0,
  soul_soil: 0,
  basalt: 0,
  smooth_basalt: 0,
  blackstone: 16,
  sand: 16,
};

/** How many of each junk item to drop so that only the kept amounts remain, given the bag's counts. */
export function junkToDrop(counts: Record<string, number>, spare: string[] = []): Record<string, number> {
  const out: Record<string, number> = {};
  for (const [name, keep] of Object.entries(JUNK_KEEP)) {
    if (spare.includes(name)) continue;
    const have = counts[name] ?? 0;
    if (have > keep) out[name] = have - keep;
  }
  return out;
}

/** With fewer than `minFree` empty slots, drops junk down to the kept amounts. Returns what was dropped. */
export async function dropJunk(bot: Bot, minFree = 4, spare: string[] = []): Promise<Record<string, number>> {
  const inv: any = bot.inventory;
  const free = typeof inv.emptySlotCount === 'function' ? inv.emptySlotCount() : 36;
  if (free >= minFree) return {};
  const counts: Record<string, number> = {};
  for (const it of bot.inventory.items()) counts[it.name] = (counts[it.name] ?? 0) + it.count;
  const drop = junkToDrop(counts, spare);
  for (const [name, n] of Object.entries(drop)) {
    const type = (bot.registry as any).itemsByName[name]?.id;
    if (type === undefined) continue;
    try {
      await withInventoryLock(() => bot.toss(type, null, n));
    } catch {
      // keep going with the rest
    }
  }
  return drop;
}
