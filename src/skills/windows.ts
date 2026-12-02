import type { Bot } from 'mineflayer';
import { withInventoryLock } from '../actions/reliable_craft.js';
import { closeContainer, moveBetween, openContainer } from './container_io.js';
import { FailureCause, SkillContext, SkillOutcome } from './contract.js';
import { bagCounts } from './store.js';
import { sleep } from './world.js';

/**
 * Window slot layouts and settled-click runners for the non-furnace/stonecutter workstations on 1.21.6
 * (ROADMAP.md Phase 7, CAPABILITIES.md section 10, docs/ACTION_AUDIT.md section 2).
 */

export interface WindowLayout {
  station: string;
  inputSlots: number[];
  resultSlot: number | null;
  /** Correct player-inventory start index on 1.21.6 (fixes prismarine-windows smithing/crafter offsets). */
  playerStart: number;
}

export const WINDOW_LAYOUTS: Record<string, WindowLayout> = {
  enchanting_table: { station: 'enchanting_table', inputSlots: [0, 1], resultSlot: null, playerStart: 2 },
  anvil: { station: 'anvil', inputSlots: [0, 1], resultSlot: 2, playerStart: 3 },
  smithing_table: { station: 'smithing_table', inputSlots: [0, 1, 2], resultSlot: 3, playerStart: 4 },
  grindstone: { station: 'grindstone', inputSlots: [0, 1], resultSlot: 2, playerStart: 3 },
  brewing_stand: { station: 'brewing_stand', inputSlots: [0, 1, 2, 3, 4], resultSlot: null, playerStart: 5 },
  loom: { station: 'loom', inputSlots: [0, 1, 2], resultSlot: 3, playerStart: 4 },
  cartography_table: { station: 'cartography_table', inputSlots: [0, 1], resultSlot: 2, playerStart: 3 },
  beacon: { station: 'beacon', inputSlots: [0], resultSlot: null, playerStart: 1 },
  lectern: { station: 'lectern', inputSlots: [0], resultSlot: null, playerStart: 1 },
  crafter: { station: 'crafter', inputSlots: [0, 1, 2, 3, 4, 5, 6, 7, 8], resultSlot: 45, playerStart: 9 },
};

export interface ExtraStationArgs {
  station: string;
  input?: string;
  input2?: string;
  template?: string;
  count?: number;
  choice?: number;
  rename?: string;
  fuel?: string;
}

const at = (win: any, i: number): any => win?.slots?.[i] ?? null;

function invRange(win: any, fallbackStart: number): [number, number] {
  const start = typeof win?.inventoryStart === 'number' && win.slots?.length >= fallbackStart + 36 ? Math.max(fallbackStart, win.slots.length - 36) : win?.inventoryStart ?? fallbackStart;
  const end = typeof win?.inventoryEnd === 'number' ? Math.max(win.inventoryEnd, start + 36) : start + 36;
  return [start, Math.min(end, win?.slots?.length ?? end)];
}

async function putOneInto(bot: Bot, win: any, item: string, dst: number, fallbackStart: number, count = 1): Promise<number> {
  const [start, end] = invRange(win, fallbackStart);
  let moved = 0;
  while (moved < count) {
    let src = -1;
    for (let i = start; i < end; i++) {
      if (at(win, i)?.name === item) {
        src = i;
        break;
      }
    }
    if (src < 0) break;
    const n = await moveBetween(bot, win, src, dst, Math.min(count - moved, at(win, src).count));
    if (n <= 0) break;
    moved += n;
  }
  return moved;
}

async function takeSlotToInv(bot: Bot, win: any, slot: number, fallbackStart: number): Promise<number> {
  const it = at(win, slot);
  if (!it) return 0;
  const [start, end] = invRange(win, fallbackStart);
  let dst = -1;
  for (let i = start; i < end; i++) {
    const cur = at(win, i);
    if (cur && cur.name === it.name && (cur.stackSize ?? 64) - cur.count >= it.count) {
      dst = i;
      break;
    }
  }
  if (dst < 0) {
    for (let i = start; i < end; i++) {
      if (!at(win, i)) {
        dst = i;
        break;
      }
    }
  }
  if (dst < 0) return -1;
  return moveBetween(bot, win, slot, dst, it.count);
}

async function safeClose(bot: Bot, win: any, returnSlots: number[], fallbackStart: number): Promise<void> {
  if (!win) return;
  try {
    await withInventoryLock(async () => {
      for (const s of returnSlots) {
        if (at(win, s)) await takeSlotToInv(bot, win, s, fallbackStart).catch(() => undefined);
      }
      await closeContainer(bot, win);
    });
  } catch {
    // ignore cleanup errors
  }
}

function fail(cause: FailureCause, message: string, evidence: string[], fix?: string): SkillOutcome {
  return { status: cause === 'interrupted' ? 'interrupted' : 'failed', cause, message, fix, evidence };
}

/** Runs enchanting_table, anvil, smithing_table, grindstone, brewing_stand, loom, cartography_table, beacon, lectern. */
export async function runSpecialStation(ctx: SkillContext, args: ExtraStationArgs, block: any, evidence: string[]): Promise<SkillOutcome> {
  const bot = ctx.bot;
  const layout = WINDOW_LAYOUTS[args.station];
  if (!layout) return fail('invalid_args', `Unsupported station "${args.station}".`, evidence);

  let win: any = null;
  try {
    win = await withInventoryLock(() => openContainer(bot, block));

    // --- Enchanting table ---
    if (args.station === 'enchanting_table') {
      if (!args.input) return fail('invalid_args', 'enchanting_table needs "input" (item to enchant).', evidence);
      const lapisCount = (args.choice ?? 0) + 1;
      if ((bagCounts(bot).lapis_lazuli ?? 0) < lapisCount) {
        return fail('missing_item', `Need ${lapisCount} lapis_lazuli for enchanting option ${(args.choice ?? 0) + 1}.`, evidence, 'obtain lapis_lazuli');
      }
      const m0 = await withInventoryLock(() => putOneInto(bot, win, args.input!, 0, layout.playerStart, 1));
      const m1 = await withInventoryLock(() => putOneInto(bot, win, 'lapis_lazuli', 1, layout.playerStart, lapisCount));
      if (m0 < 1 || m1 < lapisCount) return fail('server_rejected', 'Could not place item and lapis into the enchanting table.', evidence);
      const btn = Math.max(0, Math.min(2, args.choice ?? 0));
      (bot as any)._client.write('enchant_item', { windowId: win.id, enchantment: btn });
      await sleep(400);
      const out = await withInventoryLock(() => takeSlotToInv(bot, win, 0, layout.playerStart));
      await safeClose(bot, win, [0, 1], layout.playerStart);
      win = null;
      if (out > 0) return { status: 'done', message: `Enchanted ${args.input} at option ${btn + 1}.`, evidence };
      return fail('blocked', `Enchanting option ${btn + 1} did not complete (check experience level and bookshelves).`, evidence);
    }

    // --- Anvil ---
    if (args.station === 'anvil') {
      if (!args.input) return fail('invalid_args', 'anvil needs "input".', evidence);
      const m0 = await withInventoryLock(() => putOneInto(bot, win, args.input!, 0, layout.playerStart, 1));
      if (m0 < 1) return fail('missing_item', `Could not load ${args.input} into the anvil.`, evidence);
      if (args.input2) {
        const m1 = await withInventoryLock(() => putOneInto(bot, win, args.input2!, 1, layout.playerStart, 1));
        if (m1 < 1) return fail('missing_item', `Could not load ${args.input2} into the anvil.`, evidence);
      }
      if (args.rename !== undefined) {
        (bot as any)._client.write('name_item', { name: args.rename });
        await sleep(250);
      }
      await sleep(250);
      if (!at(win, 2)) return fail('blocked', 'Anvil produced no output (check compatibility or XP levels).', evidence);
      const outName = at(win, 2).name;
      const taken = await withInventoryLock(() => takeSlotToInv(bot, win, 2, layout.playerStart));
      await safeClose(bot, win, [0, 1], layout.playerStart);
      win = null;
      if (taken > 0) return { status: 'done', message: `Used anvil to produce ${outName}.`, evidence };
      return fail('blocked', 'Could not take the anvil result (not enough experience levels or inventory full).', evidence);
    }

    // --- Smithing table (1.20+: 0 template, 1 base, 2 addition, 3 result) ---
    if (args.station === 'smithing_table') {
      if (!args.input || !args.input2) return fail('invalid_args', 'smithing_table needs "input" (base gear) and "input2" (addition material), plus optional "template".', evidence);
      if (args.template) {
        const mt = await withInventoryLock(() => putOneInto(bot, win, args.template!, 0, layout.playerStart, 1));
        if (mt < 1) return fail('missing_item', `Could not place template ${args.template}.`, evidence);
      }
      const mBase = await withInventoryLock(() => putOneInto(bot, win, args.input!, 1, layout.playerStart, 1));
      const mAdd = await withInventoryLock(() => putOneInto(bot, win, args.input2!, 2, layout.playerStart, 1));
      if (mBase < 1 || mAdd < 1) return fail('missing_item', 'Could not load smithing base and addition items.', evidence);
      await sleep(250);
      if (!at(win, 3)) return fail('invalid_args', 'Smithing table produced no result for those inputs.', evidence);
      const outName = at(win, 3).name;
      const taken = await withInventoryLock(() => takeSlotToInv(bot, win, 3, layout.playerStart));
      await safeClose(bot, win, [0, 1, 2], layout.playerStart);
      win = null;
      if (taken > 0) return { status: 'done', message: `Smithed ${outName}.`, evidence };
      return fail('inventory_full', 'Could not take the smithed item.', evidence);
    }

    // --- Grindstone ---
    if (args.station === 'grindstone') {
      if (!args.input) return fail('invalid_args', 'grindstone needs "input".', evidence);
      const m0 = await withInventoryLock(() => putOneInto(bot, win, args.input!, 0, layout.playerStart, 1));
      if (m0 < 1) return fail('missing_item', `Could not load ${args.input} into the grindstone.`, evidence);
      if (args.input2) await withInventoryLock(() => putOneInto(bot, win, args.input2!, 1, layout.playerStart, 1));
      await sleep(200);
      if (!at(win, 2)) return fail('invalid_args', 'Grindstone produced no result.', evidence);
      const taken = await withInventoryLock(() => takeSlotToInv(bot, win, 2, layout.playerStart));
      await safeClose(bot, win, [0, 1], layout.playerStart);
      win = null;
      if (taken > 0) return { status: 'done', message: `Disenchanted/repaired ${args.input} at grindstone.`, evidence };
      return fail('inventory_full', 'Could not take grindstone result.', evidence);
    }

    // --- Brewing stand (0..2 bottles, 3 ingredient, 4 blaze_powder fuel) ---
    if (args.station === 'brewing_stand') {
      if (!args.input || !args.input2) return fail('invalid_args', 'brewing_stand needs "input" (bottle/potion) and "input2" (ingredient).', evidence);
      const bottles = Math.min(3, Math.max(1, args.count ?? 1));
      const [pStart, pEnd] = invRange(win, layout.playerStart);
      const countInv = (item: string) => {
        let total = 0;
        for (let i = pStart; i < pEnd; i++) {
          const it = at(win, i);
          if (it?.name === item) total += it.count ?? 0;
        }
        return total;
      };
      const fuelBefore = countInv('blaze_powder');
      let fuelReady = Boolean(at(win, 4));
      if (!fuelReady && fuelBefore > 0) {
        const movedFuel = await withInventoryLock(() => putOneInto(bot, win, 'blaze_powder', 4, layout.playerStart, 1));
        const fuelAfter = countInv('blaze_powder');
        // Vanilla immediately consumes 1 blaze_powder from slot 4 into internal brew fuel (clearing slot 4).
        fuelReady = Boolean(at(win, 4)) || movedFuel > 0 || fuelAfter < fuelBefore;
      }
      if (!fuelReady) return fail('missing_item', 'Brewing stand has no blaze_powder fuel.', evidence, 'obtain blaze_powder');
      let loaded = 0;
      for (let slot = 0; slot < bottles; slot++) {
        loaded += await withInventoryLock(() => putOneInto(bot, win, args.input!, slot, layout.playerStart, 1));
      }
      const ing = await withInventoryLock(() => putOneInto(bot, win, args.input2!, 3, layout.playerStart, 1));
      if (loaded < 1 || ing < 1) return fail('missing_item', 'Could not load bottles and brewing ingredient.', evidence);
      const until = Date.now() + 24000;
      while (Date.now() < until && !ctx.signal.aborted && at(win, 3)) {
        await sleep(500);
      }
      let out = 0;
      for (let slot = 0; slot < bottles; slot++) {
        out += await withInventoryLock(() => takeSlotToInv(bot, win, slot, layout.playerStart));
      }
      await safeClose(bot, win, [0, 1, 2, 3], layout.playerStart);
      win = null;
      if (out > 0 && !at(win, 3)) return { status: 'done', message: `Brewed ${out} potion(s) with ${args.input2}.`, evidence };
      return fail('no_progress', 'Brewing did not finish.', evidence);
    }

    // --- Cartography / Loom ---
    if (args.station === 'cartography_table' || args.station === 'loom') {
      if (!args.input) return fail('invalid_args', `${args.station} needs "input".`, evidence);
      const m0 = await withInventoryLock(() => putOneInto(bot, win, args.input!, 0, layout.playerStart, 1));
      if (m0 < 1) return fail('missing_item', `Could not load ${args.input}.`, evidence);
      if (args.input2) await withInventoryLock(() => putOneInto(bot, win, args.input2!, 1, layout.playerStart, 1));
      if (args.station === 'loom' && args.template) await withInventoryLock(() => putOneInto(bot, win, args.template!, 2, layout.playerStart, 1));
      if (args.station === 'loom' && args.choice !== undefined) {
        (bot as any)._client.write('enchant_item', { windowId: win.id, enchantment: args.choice });
      }
      await sleep(250);
      const resSlot = layout.resultSlot!;
      if (!at(win, resSlot)) return fail('invalid_args', `${args.station} produced no output.`, evidence);
      const outName = at(win, resSlot).name;
      const taken = await withInventoryLock(() => takeSlotToInv(bot, win, resSlot, layout.playerStart));
      await safeClose(bot, win, layout.inputSlots, layout.playerStart);
      win = null;
      if (taken > 0) return { status: 'done', message: `Crafted ${outName} in ${args.station}.`, evidence };
      return fail('inventory_full', `Could not take result from ${args.station}.`, evidence);
    }

    // --- Beacon / Lectern ---
    if (args.station === 'beacon') {
      if (!args.input) return fail('invalid_args', 'beacon needs "input" (iron_ingot, gold_ingot, diamond, emerald, netherite_ingot).', evidence);
      const m0 = await withInventoryLock(() => putOneInto(bot, win, args.input!, 0, layout.playerStart, 1));
      if (m0 < 1) return fail('missing_item', `Could not place ${args.input} into beacon.`, evidence);
      (bot as any)._client.write('set_beacon_effect', { primaryEffect: args.choice ?? 1, secondaryEffect: undefined });
      await sleep(200);
      await safeClose(bot, win, [], layout.playerStart);
      win = null;
      return { status: 'done', message: `Configured beacon with ${args.input} (effect ${args.choice ?? 1}).`, evidence };
    }

    if (args.station === 'lectern') {
      const btn = args.choice ?? 2; // 1 prev, 2 next, 3 take book
      (bot as any)._client.write('enchant_item', { windowId: win.id, enchantment: btn });
      await sleep(200);
      await safeClose(bot, win, [], layout.playerStart);
      win = null;
      return { status: 'done', message: `Clicked lectern button ${btn}.`, evidence };
    }

    return fail('invalid_args', `Station ${args.station} is not implemented.`, evidence);
  } catch (err) {
    return fail('server_rejected', `${args.station} error: ${(err as Error).message}`, evidence);
  } finally {
    if (win) await safeClose(bot, win, layout.inputSlots, layout.playerStart);
  }
}
