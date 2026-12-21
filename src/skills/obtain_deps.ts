import type { Bot } from 'mineflayer';
import { waysToGet } from '../brain/requirements.js';
import { deepTargetY } from './descend.js';

/** Counts matching items across inventory, armor slots (5..8), and offhand (45). */
export function heldCount(bot: Bot, names: string[]): number {
  const items = bot.inventory.items();
  const seen = new Set(items);
  let n = 0;
  for (const it of items) if (names.includes(it.name)) n += it.count;
  // Armor reflex moves crafted shields/helmets into slots 5..8 or 45 (offhand), outside inventory.items().
  const slots = (bot.inventory as any).slots as Array<any> | undefined;
  if (slots) {
    for (const s of [5, 6, 7, 8, 45]) {
      const it = slots[s];
      if (it && !seen.has(it) && names.includes(it.name)) n += it.count;
    }
  }
  return n;
}

export const isLog = (name: string): boolean => /_(log|wood|stem|hyphae)$/.test(name) && !name.startsWith('stripped_');

/** The wood a log-like item is of: "stripped_birch_wood" -> "birch". */
export function woodOf(name: string): string {
  return name.replace(/^stripped_/, '').replace(/_(log|wood|stem|hyphae)$/, '');
}

/** True when `item` comes from an ore that is dug deep (diamond, redstone), directly or by smelting its raw form. */
export function minedDeep(item: string): boolean {
  return waysToGet(item).some((w) => w.kind === 'mine' && w.blocks.some((b: string) => deepTargetY(b) !== null));
}

/** Craft-only bark/stripped variants (`*_wood`, `*_hyphae`, `stripped_*`) do not generate in natural trees. */
export function isCraftOnlyWood(name: string): boolean {
  return /^stripped_|_(?:wood|hyphae)$/.test(name);
}

/** Picks which member of an ingredient's options to go for: one held, else one craftable from what is held, else nearest source block. */
export function chooseOption(bot: Bot, options: string[]): string {
  let best = options[0];
  let bestHeld = -1;
  for (const o of options) {
    const h = heldCount(bot, [o]);
    if (h > bestHeld) {
      best = o;
      bestHeld = h;
    }
  }
  if (bestHeld > 0) return best;
  // Planks and similar: prefer the variant whose source (its log) is held.
  for (const o of options) {
    const craft = waysToGet(o).find((w) => w.kind === 'craft');
    if (craft && craft.kind === 'craft' && craft.inputs.every((i) => heldCount(bot, i.options ?? [i.item]) >= i.count)) return o;
  }
  // Nothing held: prefer the variant whose source is nearby (a birch forest means birch planks), nearest first.
  let nearest: { option: string; d: number } | null = null;
  for (const o of options) {
    const craft = waysToGet(o).find((w) => w.kind === 'craft');
    const sources = craft && craft.kind === 'craft' ? craft.inputs.flatMap((i) => i.options ?? [i.item]) : [o];
    const block = bot.findBlock({ matching: (b: any) => sources.includes(b.name), maxDistance: 48 });
    if (block) {
      const d = block.position.distanceTo(bot.entity.position);
      if (!nearest || d < nearest.d) nearest = { option: o, d };
    }
  }
  return nearest?.option ?? options[0];
}
