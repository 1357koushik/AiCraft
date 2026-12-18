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
  basalt: 16,
  smooth_basalt: 0,
  blackstone: 16,
  sand: 16,
  // Surface saplings, mob drops and non-recipe clutter that fill deep-mining bags when left unguarded.
  oak_sapling: 0,
  birch_sapling: 0,
  spruce_sapling: 0,
  dark_oak_sapling: 0,
  acacia_sapling: 0,
  jungle_sapling: 0,
  cherry_sapling: 0,
  mangrove_propagule: 0,
  pale_oak_sapling: 0,
  spider_eye: 0,
  gray_wool: 0,
  white_wool: 0,
  black_wool: 0,
  brown_wool: 0,
  light_gray_wool: 0,
  lapis_lazuli: 0,
  feather: 0,
  // Warped/crimson forest clutter and mob drops that crowd Nether bags during long hunts.
  warped_wart_block: 0,
  nether_wart_block: 0,
  crimson_stem: 0,
  warped_stem: 0,
  crimson_roots: 0,
  warped_roots: 0,
  nether_sprouts: 0,
  twisting_vines: 0,
  weeping_vines: 0,
  shroomlight: 0,
  blue_egg: 0,
  brown_egg: 0,
  rooted_dirt: 0,
  warped_nylium: 0,
  crimson_nylium: 0,
  // Seed 20261109's stage 4 bag was too full to chop logs for its golden helmet, holding these among 37 kinds.
  egg: 0,
  lily_pad: 0,
  bone_block: 0,
  nether_bricks: 0,
  wildflowers: 0,
  poppy: 0,
  dandelion: 0,
  pink_petals: 0,
  azure_bluet: 0,
  oxeye_daisy: 0,
  cornflower: 0,
  lily_of_the_valley: 0,
  kelp: 0,
  seagrass: 0,
};

const BETTER_PICKS = ['iron_pickaxe', 'diamond_pickaxe', 'netherite_pickaxe'];

/**
 * Gear the bag holds twice over: copies of armour pieces already worn, a wooden or stone pickaxe beside an iron or
 * better one, furnaces and crafting tables past the first, shields past one spare when one is on the arm.
 */
export function redundantGear(counts: Record<string, number>, worn: string[], offhand: string | null): Record<string, number> {
  const out: Record<string, number> = {};
  for (const w of worn) if ((counts[w] ?? 0) > 0 && /_(helmet|chestplate|leggings|boots)$/.test(w)) out[w] = counts[w];
  if (BETTER_PICKS.some((p) => (counts[p] ?? 0) > 0)) {
    for (const p of ['wooden_pickaxe', 'stone_pickaxe']) if ((counts[p] ?? 0) > 0) out[p] = counts[p];
  }
  for (const n of ['furnace', 'crafting_table']) if ((counts[n] ?? 0) > 1) out[n] = counts[n] - 1;
  if (offhand === 'shield' && (counts.shield ?? 0) > 1) out.shield = counts.shield - 1;
  return out;
}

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
  const slots: any[] = (inv as any).slots ?? [];
  const worn = [5, 6, 7, 8].map((i) => slots[i]?.name).filter(Boolean) as string[];
  const drop = { ...junkToDrop(counts, spare), ...redundantGear(counts, worn, slots[45]?.name ?? null) };
  for (const s of spare) delete drop[s];
  if (Object.keys(drop).length > 0 && (bot as any).entity && typeof (bot as any).look === 'function') {
    try {
      // Throw down the longest open tunnel/space at head height (and wait one tick) so tossed stacks do not rebound onto the bot.
      const pos = (bot as any).entity.position;
      const backYaw = ((bot as any).entity.yaw ?? 0) + Math.PI;
      let bestYaw = backYaw;
      if (pos && typeof pos.offset === 'function' && typeof (bot as any).blockAt === 'function') {
        let bestClear = -1;
        for (const offset of [0, Math.PI / 4, -Math.PI / 4, Math.PI / 2, -Math.PI / 2, (3 * Math.PI) / 4, (-3 * Math.PI) / 4, Math.PI]) {
          const y = backYaw + offset;
          const dx = -Math.sin(y);
          const dz = -Math.cos(y);
          let clear = 0;
          for (let d = 1; d <= 4; d++) {
            const b = (bot as any).blockAt(pos.offset(dx * d, 1.4, dz * d));
            if (b && b.boundingBox === 'block') break;
            clear = d;
          }
          if (clear > bestClear) {
            bestClear = clear;
            bestYaw = y;
          }
          if (bestClear >= 4) break;
        }
      }
      await (bot as any).look(bestYaw, 0.25, true);
      await new Promise((r) => setTimeout(r, 60));
    } catch {
      // best effort
    }
  }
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
