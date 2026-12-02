import { z } from 'zod';
import type { Bot } from 'mineflayer';
import { Vec3 } from 'vec3';
import { withInventoryLock } from '../actions/reliable_craft.js';
import { closeContainer, moveBetween, openContainer } from './container_io.js';
import { Precondition, SkillContext, SkillDefinition, SkillOutcome } from './contract.js';
import { travel } from './go_to.js';
import { bagCounts } from './store.js';

/**
 * sort_storage: consolidate and organize items across nearby chests/barrels by category
 * (`tools_combat`, `ores_metals`, `stone_building`, `wood_plants`, `food`, `misc`).
 */

const Args = z.object({
  x: z.number().int().optional(),
  y: z.number().int().optional(),
  z: z.number().int().optional(),
  radius: z.number().int().min(2).max(24).default(12),
});
type SortArgs = z.infer<typeof Args>;

export type StorageCategory = 'tools_combat' | 'ores_metals' | 'stone_building' | 'wood_plants' | 'food' | 'misc';

export function storageCategory(name: string): StorageCategory {
  if (/_(sword|pickaxe|axe|shovel|hoe|helmet|chestplate|leggings|boots)$|^bow$|^crossbow$|^shield$|^arrow$|^trident$/.test(name)) return 'tools_combat';
  if (/^(raw_|coal|charcoal|diamond|emerald|lapis_lazuli|redstone|quartz|amethyst_shard)|_(ingot|nugget|ore)$/.test(name)) return 'ores_metals';
  if (/stone|cobble|deepslate|granite|diorite|andesite|brick|sand|gravel|terracotta|concrete|glass|dirt|obsidian/.test(name)) return 'stone_building';
  if (/log|plank|wood|stick|sapling|leaves|bamboo|cactus|flower|seed|wheat|sugar_cane/.test(name)) return 'wood_plants';
  if (/beef|porkchop|mutton|chicken|bread|apple|carrot|potato|melon|berry|stew|cooked_|cake|cookie/.test(name)) return 'food';
  return 'misc';
}

const CONTAINER_NAMES = ['chest', 'trapped_chest', 'barrel'];

function findContainers(bot: Bot, center: Vec3, radius: number): Vec3[] {
  const reg: any = bot.registry;
  const ids = CONTAINER_NAMES.map((n) => reg.blocksByName?.[n]?.id).filter((id) => id !== undefined);
  if (!ids.length) return [];
  const searchRadius = Math.min(64, Math.ceil((bot.entity?.position?.distanceTo(center) ?? 0) + radius));
  return bot
    .findBlocks({ point: center, matching: ids, maxDistance: searchRadius, count: 16 })
    .filter((p) => p.distanceTo(center) <= radius);
}

function evaluate(bot: Bot, args: SortArgs): Precondition {
  if (!(bot as any).pathfinder) return { ok: false, cause: 'unknown', message: 'The pathfinder is not available.' };
  const center = args.x !== undefined && args.y !== undefined && args.z !== undefined ? new Vec3(args.x, args.y, args.z) : bot.entity.position.floored();
  const chests = findContainers(bot, center, args.radius);
  if (!chests.length) return { ok: false, cause: 'missing_station', message: `No chest or barrel within ${args.radius} blocks.`, fix: 'place a chest or walk near storage' };
  return { ok: true };
}

export const sortStorageSkill: SkillDefinition<SortArgs> = {
  name: 'sort_storage',
  summary: 'sort_storage {x?, y?, z?, radius?=12}: inspect nearby chests/barrels and group items by category across them, leaving the bot inventory clean.',
  args: Args,
  check(ctx, args) {
    return evaluate(ctx.bot, args);
  },
  async run(ctx, args): Promise<SkillOutcome> {
    const bot = ctx.bot;
    const pre = evaluate(bot, args);
    if (!pre.ok) return { status: 'failed', cause: pre.cause, message: pre.message, fix: pre.fix, evidence: [] };
    const center = args.x !== undefined && args.y !== undefined && args.z !== undefined ? new Vec3(args.x, args.y, args.z) : bot.entity.position.floored();
    const chests = findContainers(bot, center, args.radius);
    const evidence: string[] = [`found ${chests.length} container(s)`];
    const startBag = bagCounts(bot);

    // 1. Scan contents of each chest to assign a category per chest.
    const snapshots: Array<{ pos: Vec3; counts: Record<string, number> }> = [];
    for (const pos of chests) {
      if (ctx.signal.aborted) break;
      if (bot.entity.position.distanceTo(pos.offset(0.5, 0.5, 0.5)) > 4) {
        const t = await travel(ctx, pos.x, pos.y, pos.z, 3);
        if (!t.ok) continue;
      }
      const block = bot.blockAt(pos);
      if (!block) continue;
      try {
        const win: any = await withInventoryLock(() => openContainer(bot, block));
        const counts: Record<string, number> = {};
        for (let i = 0; i < win.inventoryStart; i++) {
          const it = win.slots?.[i];
          if (it) counts[it.name] = (counts[it.name] ?? 0) + it.count;
        }
        await withInventoryLock(() => closeContainer(bot, win));
        snapshots.push({ pos, counts });
      } catch {
        // skip unreadable chest
      }
    }
    if (!snapshots.length) return { status: 'failed', cause: 'unreachable', message: 'Could not open any chest in range.', evidence };

    // Assign each chest its dominant category (or unused category).
    const categories: StorageCategory[] = ['tools_combat', 'ores_metals', 'stone_building', 'wood_plants', 'food', 'misc'];
    const chestCat = new Map<number, StorageCategory>();
    const usedCats = new Set<StorageCategory>();
    for (let i = 0; i < snapshots.length; i++) {
      const catCounts = new Map<StorageCategory, number>();
      for (const [item, count] of Object.entries(snapshots[i].counts)) {
        const c = storageCategory(item);
        catCounts.set(c, (catCounts.get(c) ?? 0) + count);
      }
      const best = [...catCounts.entries()].sort((a, b) => b[1] - a[1]).find(([c]) => !usedCats.has(c))?.[0];
      if (best) {
        chestCat.set(i, best);
        usedCats.add(best);
      }
    }
    for (let i = 0; i < snapshots.length; i++) {
      if (!chestCat.has(i)) {
        const unused = categories.find((c) => !usedCats.has(c)) ?? 'misc';
        chestCat.set(i, unused);
        usedCats.add(unused);
      }
    }

    const chestIndexFor = (item: string): number => {
      const c = storageCategory(item);
      for (const [idx, assigned] of chestCat.entries()) if (assigned === c) return idx;
      return 0;
    };

    // 2. Pull misplaced items from each chest (leaving what already belongs there), then deposit into target chests.
    let moved = 0;
    if (snapshots.length > 1) {
      for (let i = 0; i < snapshots.length && !ctx.signal.aborted; i++) {
        const targetCat = chestCat.get(i)!;
        const pos = snapshots[i].pos;
        if (bot.entity.position.distanceTo(pos.offset(0.5, 0.5, 0.5)) > 4) await travel(ctx, pos.x, pos.y, pos.z, 3);
        const block = bot.blockAt(pos);
        if (!block) continue;
        try {
          const win: any = await withInventoryLock(() => openContainer(bot, block));
          for (let s = 0; s < win.inventoryStart; s++) {
            const it = win.slots?.[s];
            if (!it || storageCategory(it.name) === targetCat || chestIndexFor(it.name) === i) continue;
            // Only pull items that did not start in the bot's bag (we avoid overfilling).
            let dst = -1;
            for (let k = win.inventoryStart; k < win.inventoryEnd; k++) {
              if (!win.slots?.[k]) {
                dst = k;
                break;
              }
            }
            if (dst < 0) break;
            const n = await withInventoryLock(() => moveBetween(bot, win, s, dst, it.count));
            if (n > 0) moved += n;
          }
          await withInventoryLock(() => closeContainer(bot, win));
        } catch {
          // continue
        }
      }
    }

    // 3. Deposit items held above startBag back into their assigned category chest.
    const toStore: Array<{ item: string; count: number }> = [];
    for (const [item, nowCount] of Object.entries(bagCounts(bot))) {
      const extra = nowCount - (startBag[item] ?? 0);
      if (extra > 0) toStore.push({ item, count: extra });
    }
    const byChest = new Map<number, Array<{ item: string; count: number }>>();
    for (const entry of toStore) {
      const idx = chestIndexFor(entry.item);
      const list = byChest.get(idx) ?? [];
      list.push(entry);
      byChest.set(idx, list);
    }
    for (const [idx, entries] of byChest.entries()) {
      const pos = snapshots[idx].pos;
      if (bot.entity.position.distanceTo(pos.offset(0.5, 0.5, 0.5)) > 4) await travel(ctx, pos.x, pos.y, pos.z, 3);
      const block = bot.blockAt(pos);
      if (!block) continue;
      try {
        const win: any = await withInventoryLock(() => openContainer(bot, block));
        for (const entry of entries) {
          let left = entry.count;
          for (let s = win.inventoryStart; s < win.inventoryEnd && left > 0; s++) {
            const it = win.slots?.[s];
            if (!it || it.name !== entry.item) continue;
            let dst = -1;
            for (let c = 0; c < win.inventoryStart; c++) {
              const cur = win.slots?.[c];
              if (!cur || (cur.name === entry.item && cur.count < (cur.stackSize ?? 64))) {
                dst = c;
                break;
              }
            }
            if (dst < 0) break;
            const n = await withInventoryLock(() => moveBetween(bot, win, s, dst, Math.min(left, it.count)));
            if (n > 0) {
              left -= n;
              moved += n;
            }
          }
        }
        await withInventoryLock(() => closeContainer(bot, win));
      } catch {
        // ignore
      }
    }

    evidence.push(`sorted ${snapshots.length} chest(s), moved ${moved} item(s)`);
    return { status: 'done', message: `Sorted ${snapshots.length} container(s) (${moved} item(s) moved).`, evidence };
  },
};
