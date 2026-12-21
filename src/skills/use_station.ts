import { z } from 'zod';
import { findOrMakePlacementSpot } from './station_spot.js';
import type { Bot } from 'mineflayer';
import { Vec3 } from 'vec3';
import { ProgressWatchdog, Precondition, SkillContext, SkillDefinition, SkillOutcome, FailureCause } from './contract.js';
import { withInventoryLock } from '../actions/reliable_craft.js';
import { getRecipes, resolveTag } from '../knowledge/vanilla.js';
import { ContainerError, closeContainer, moveBetween, openContainer } from './container_io.js';
import { travel } from './go_to.js';
import { body } from '../reflexes/body.js';
import { sleep } from './world.js';
import { pickUpDrops } from './collect_drops.js';
import { equipFastest } from './dig_stairs.js';
import { bagCounts } from './store.js';
import { WINDOW_LAYOUTS, runSpecialStation } from './windows.js';

/**
 * use_station: run a furnace, smoker, blast furnace or stonecutter job from start to finish.
 *
 * `count` is the number of INPUT items to process for every station (4 raw_iron, 8 cobblestone). A furnace makes one
 * output per input; a stonecutter recipe may make several (cobblestone -> 2 slabs), so 8 cobblestone gives 16 slabs.
 *
 * Every slot move is a single click, settled and verified against the server's window contents (container_io), never
 * Mineflayer's furnace helpers, which pipeline their clicks. Success is judged by what the inventory gained.
 */

const COOKING_STATIONS = ['furnace', 'smoker', 'blast_furnace'] as const;
const STATIONS = [
  'furnace', 'smoker', 'blast_furnace', 'stonecutter',
  'enchanting_table', 'anvil', 'smithing_table', 'grindstone',
  'brewing_stand', 'loom', 'cartography_table', 'beacon', 'lectern',
] as const;
type Station = (typeof STATIONS)[number];

const Args = z
  .object({
    station: z.enum(STATIONS),
    input: z.string().min(1).transform((s) => s.replace(/^minecraft:/, '')).optional(),
    input2: z.string().min(1).transform((s) => s.replace(/^minecraft:/, '')).optional(),
    template: z.string().min(1).transform((s) => s.replace(/^minecraft:/, '')).optional(),
    count: z.number().int().min(1).max(2304).optional(),
    output: z.string().min(1).transform((s) => s.replace(/^minecraft:/, '')).optional(),
    fuel: z.string().min(1).transform((s) => s.replace(/^minecraft:/, '')).optional(),
    choice: z.number().int().min(0).max(200).optional(),
    rename: z.string().max(64).optional(),
    /** Beacon: primary effect by name (speed, haste, resistance, jump_boost, strength). */
    effect: z.string().min(1).optional(),
    /** Beacon: secondary effect by name (regeneration, or the primary again); needs a level-4 pyramid. */
    effect2: z.string().min(1).optional(),
    x: z.number().int().optional(),
    y: z.number().int().optional(),
    z: z.number().int().optional(),
  })
  .refine((a) => [a.x, a.y, a.z].every((v) => v === undefined) || [a.x, a.y, a.z].every((v) => v !== undefined), { message: 'give all of x, y, z or none' })
  .refine((a) => a.input !== undefined || (COOKING_STATIONS as readonly string[]).includes(a.station) || a.station === 'lectern', { message: 'this station needs an input item' })
  .refine((a) => a.input === undefined || a.count !== undefined || Boolean(WINDOW_LAYOUTS[a.station]), { message: 'give count for the input item' });
type UseStationArgs = z.infer<typeof Args>;

const REACH = 4.0;
const FIND_DISTANCE = 32;
const RECIPE_TYPE: Partial<Record<Station, string>> = {
  furnace: 'minecraft:smelting',
  smoker: 'minecraft:smoking',
  blast_furnace: 'minecraft:blasting',
  stonecutter: 'minecraft:stonecutting',
};
const DEFAULT_COOK_TICKS: Record<string, number> = { furnace: 200, smoker: 100, blast_furnace: 100 };

// ---------------------------------------------------------------------------------------------
// Recipes
// ---------------------------------------------------------------------------------------------

interface StationRecipe {
  id: string;
  input: string;
  output: string;
  outCount: number;
  cookTicks: number;
}

const recipeCache = new Map<Station, StationRecipe[]>();

function ingredientNames(ing: any): string[] {
  if (typeof ing === 'string') {
    return ing.startsWith('#') ? resolveTag('item', ing.slice(1)).map((s) => s.replace(/^minecraft:/, '')) : [ing.replace(/^minecraft:/, '')];
  }
  if (Array.isArray(ing)) return ing.flatMap(ingredientNames);
  if (ing && typeof ing === 'object') return ingredientNames(ing.item ?? ing.tag ?? ing.id ?? '');
  return [];
}

/** Every recipe for the station, one entry per (input item, recipe), in recipe-id order. */
function stationRecipes(station: Station): StationRecipe[] {
  const recipeType = RECIPE_TYPE[station];
  if (!recipeType) return [];
  const cached = recipeCache.get(station);
  if (cached) return cached;
  const out: StationRecipe[] = [];
  const all = getRecipes();
  for (const id of Object.keys(all).sort()) {
    const r = all[id];
    if (r.type !== recipeType) continue;
    const result = typeof r.result === 'string' ? { id: r.result, count: 1 } : r.result;
    if (!result?.id) continue;
    for (const input of ingredientNames(r.ingredient)) {
      out.push({
        id,
        input,
        output: String(result.id).replace(/^minecraft:/, ''),
        outCount: result.count ?? 1,
        cookTicks: r.cookingtime ?? DEFAULT_COOK_TICKS[station] ?? 200,
      });
    }
  }
  recipeCache.set(station, out);
  return out;
}

// ---------------------------------------------------------------------------------------------
// Fuel. Burn times in game ticks (20 per second): Minecraft Wiki, "Fuel" page (Java Edition table).
// Tools, armor and other items that merely burn are left out on purpose: they are never wanted as fuel.
// ---------------------------------------------------------------------------------------------

const FUEL_EXACT: Record<string, number> = {
  lava_bucket: 20000,
  coal_block: 16000,
  dried_kelp_block: 4000,
  blaze_rod: 2400,
  coal: 1600,
  charcoal: 1600,
  crafting_table: 300,
  chest: 300,
  trapped_chest: 300,
  bookshelf: 300,
  bamboo_mosaic: 300,
  stick: 100,
  bamboo: 50,
  scaffolding: 50,
};
const NON_FUEL_WOODS = /^(crimson|warped)_/;
const STATION_FUELS = new Set(['crafting_table', 'chest', 'trapped_chest', 'bookshelf']);
/** Fuels kept for recipe progression rather than burned automatically as furnace fuel (seed 42 burned blaze rods smelting gold). */
const RESERVED_AUTO_FUELS = new Set(['blaze_rod']);

export function burnTicks(name: string): number {
  if (FUEL_EXACT[name] !== undefined) return FUEL_EXACT[name];
  if (NON_FUEL_WOODS.test(name)) return 0;
  if (/_(planks|log|wood)$/.test(name)) return 300; // planks, logs, stripped logs, wood
  if (/^(oak|spruce|birch|jungle|acacia|dark_oak|mangrove|cherry|pale_oak|bamboo)_slab$/.test(name)) return 150;
  // Wooden fences and gates: seed 7 carried three oak fences up from a mineshaft and still went looking for coal at y -54
  // for 14 minutes to smelt one raw iron, and a zombie killed it there.
  if (/^(oak|spruce|birch|jungle|acacia|dark_oak|mangrove|cherry|pale_oak|bamboo)_fence(_gate)?$/.test(name)) return 300;
  if (/_sapling$/.test(name)) return 100;
  return 0;
}

function bag(bot: Bot): Record<string, number> {
  return bagCounts(bot);
}

/** Pure order in which held items may be burned automatically (excludes progression items like blaze_rod). */
export function autoFuelOrder(held: Record<string, number>, needTicks: number, excludeInput?: string, excludeOutput?: string): string[] {
  const names = Object.keys(held).filter((n) => burnTicks(n) > 0 && !RESERVED_AUTO_FUELS.has(n) && n !== excludeInput && n !== excludeOutput);
  // Shortest-burning first, but sticks last of all: they make tools, and burned first they left stage 2 on seed 7
  // without the two its diamond pickaxe needed, deep down with no tree in reach.
  // Stations (a table, a chest) only when nothing else burns.
  const kept = (n: string) => Number(STATION_FUELS.has(n));
  names.sort((a, b) => kept(a) - kept(b) || Number(a === 'stick') - Number(b === 'stick') || burnTicks(a) - burnTicks(b));
  const single = names.find((n) => held[n] * burnTicks(n) >= needTicks);
  return single ? [single, ...names.filter((n) => n !== single)] : names;
}

/** Held fuels in the order they should be used: one that covers the whole job alone (the weakest such), then the rest weakest first. */
function fuelOrder(bot: Bot, args: UseStationArgs, needTicks: number): string[] {
  if (args.fuel) return [args.fuel];
  return autoFuelOrder(bag(bot), needTicks, args.input, args.output);
}

// ---------------------------------------------------------------------------------------------
// Checking
// ---------------------------------------------------------------------------------------------

interface Plan {
  recipe?: StationRecipe;
  fuelOnly?: { fuel: string; count: number };
  special?: true;
}

const hasItem = (bot: Bot, name: string) => (bag(bot)[name] ?? 0) > 0;

function stationAt(bot: Bot, args: UseStationArgs): any | null {
  if (args.x !== undefined) {
    const b = bot.blockAt(new Vec3(args.x, args.y!, args.z!));
    return b && b.name === args.station ? b : null;
  }
  return bot.findBlock({ matching: (b: any) => b.name === args.station, maxDistance: FIND_DISTANCE }) ?? null;
}

function evaluate(bot: Bot, args: UseStationArgs): (Precondition & { plan?: Plan }) {
  const reg: any = bot.registry;
  if (WINDOW_LAYOUTS[args.station]) {
    const need: Record<string, number> = {};
    for (const item of [args.input, args.input2, args.template].filter(Boolean) as string[]) {
      if (!reg.itemsByName[item]) return { ok: false, cause: 'invalid_args', message: `There is no item called "${item}".` };
      need[item] = (need[item] ?? 0) + 1;
    }
    for (const [item, qty] of Object.entries(need)) {
      if ((bag(bot)[item] ?? 0) < qty) return { ok: false, cause: 'missing_item', message: `Needs ${qty} ${item} in inventory.` };
    }
    if (!stationAt(bot, args) && !(args.x === undefined && hasItem(bot, args.station))) {
      return {
        ok: false,
        cause: 'missing_station',
        message: args.x !== undefined ? `There is no ${args.station} at ${args.x}, ${args.y}, ${args.z}.` : `No ${args.station} within ${FIND_DISTANCE} blocks and none in the inventory to place.`,
      };
    }
    return { ok: true, plan: { special: true } };
  }
  if (args.input === undefined) {
    if (args.fuel && burnTicks(args.fuel) <= 0) return { ok: false, cause: 'invalid_args', message: `${args.fuel} is not a fuel.` };
    const want = args.count ?? 1;
    const fuel = args.fuel ?? fuelOrder(bot, args, 1).find((n) => hasItem(bot, n));
    if (!fuel || (bag(bot)[fuel] ?? 0) < want) {
      return {
        ok: false,
        cause: 'missing_item',
        message: fuel ? `Needs ${want} ${fuel} for fuel, the inventory holds ${bag(bot)[fuel] ?? 0}.` : 'No fuel held to add to the station.',
        fix: 'get coal, charcoal, logs or planks',
      };
    }
    if (!stationAt(bot, args) && !(args.x === undefined && hasItem(bot, args.station))) {
      return {
        ok: false,
        cause: 'missing_station',
        message: args.x !== undefined ? `There is no ${args.station} at ${args.x}, ${args.y}, ${args.z}.` : `No ${args.station} within ${FIND_DISTANCE} blocks and none in the inventory to place.`,
        fix: `craft a ${args.station} or go to one`,
      };
    }
    return { ok: true, plan: { fuelOnly: { fuel, count: want } } };
  }
  const count = args.count!;
  if (!reg.itemsByName[args.input]) return { ok: false, cause: 'invalid_args', message: `There is no item called "${args.input}".` };
  const recipes = stationRecipes(args.station).filter((r) => r.input === args.input);
  if (!recipes.length) {
    return { ok: false, cause: 'invalid_args', message: `A ${args.station} has no recipe that takes ${args.input}.`, fix: args.station === 'furnace' ? 'check the item, or try the smoker (food) or blast_furnace (ores and metal gear)' : `check the item or use another station` };
  }
  let recipe: StationRecipe | undefined;
  if (args.output) {
    recipe = recipes.find((r) => r.output === args.output);
    if (!recipe) return { ok: false, cause: 'invalid_args', message: `A ${args.station} cannot turn ${args.input} into ${args.output}; it makes ${recipes.map((r) => r.output).join(', ')}.` };
  } else if (recipes.length === 1) {
    recipe = recipes[0];
  } else {
    return { ok: false, cause: 'invalid_args', message: `${args.input} has several results in a ${args.station}; name one with "output": ${recipes.map((r) => r.output).join(', ')}.` };
  }

  const have = bag(bot)[args.input] ?? 0;
  if (have < count) {
    return { ok: false, cause: 'missing_item', message: `Needs ${count} ${args.input}, the inventory holds ${have}.`, fix: `get ${count - have} more ${args.input}, or ask for fewer` };
  }
  if (args.station !== 'stonecutter') {
    if (args.fuel && burnTicks(args.fuel) <= 0) return { ok: false, cause: 'invalid_args', message: `${args.fuel} is not a fuel.` };
    const order = fuelOrder(bot, args, 1);
    const fuelHeld = order.filter((n) => hasItem(bot, n));
    if (!fuelHeld.length) {
      return { ok: false, cause: 'missing_item', message: `No fuel held${args.fuel ? ` (no ${args.fuel})` : ''}; ${count} ${args.input} needs ${((recipe.cookTicks * count) / 20).toFixed(0)} s of burning.`, fix: 'get coal, charcoal, logs or planks' };
    }
  }
  if (!stationAt(bot, args) && !(args.x === undefined && hasItem(bot, args.station))) {
    return {
      ok: false,
      cause: 'missing_station',
      message: args.x !== undefined ? `There is no ${args.station} at ${args.x}, ${args.y}, ${args.z}.` : `No ${args.station} within ${FIND_DISTANCE} blocks and none in the inventory to place.`,
      fix: args.station === 'stonecutter' ? 'craft a stonecutter (1 iron_ingot + 3 stone)' : `craft a ${args.station} or go to one`,
    };
  }
  return { ok: true, plan: { recipe } };
}

// ---------------------------------------------------------------------------------------------
// Slot helpers (all clicks go through container_io's moveBetween: one slot per click, settled, verified)
// ---------------------------------------------------------------------------------------------

const at = (win: any, i: number): any => win.slots?.[i] ?? null;
const stackOf = (bot: Bot, it: any): number => it.stackSize ?? (bot.registry as any).items?.[it.type]?.stackSize ?? 64;

/** A player-inventory slot that can take `n` more of `name` in one placement, or -1. */
function destFor(bot: Bot, win: any, name: string, n: number): number {
  for (let i = win.inventoryStart; i < win.inventoryEnd; i++) {
    const it = at(win, i);
    if (it && it.name === name && stackOf(bot, it) - it.count >= n) return i;
  }
  for (let i = win.inventoryStart; i < win.inventoryEnd; i++) if (!at(win, i)) return i;
  return -1;
}

/** Moves up to `k` of `name` from the player's inventory into window slot `dst`, across stacks. Returns how many arrived. */
async function putInto(bot: Bot, win: any, name: string, dst: number, k: number): Promise<number> {
  let moved = 0;
  let stalls = 0;
  while (moved < k) {
    let src = -1;
    for (let i = win.inventoryStart; i < win.inventoryEnd; i++) {
      const it = at(win, i);
      if (it && it.name === name && (src < 0 || it.count < at(win, src).count)) src = i;
    }
    if (src < 0) break;
    const room = (() => {
      const cur = at(win, dst);
      return cur ? stackOf(bot, cur) - cur.count : stackOf(bot, at(win, src));
    })();
    const kk = Math.min(at(win, src).count, k - moved, room);
    if (kk <= 0) break;
    const arrived = await moveBetween(bot, win, src, dst, kk);
    if (arrived <= 0) {
      if (++stalls >= 2) break;
      continue;
    }
    moved += arrived;
  }
  return moved;
}

/** Moves everything in window slot `slot` into the inventory. Returns how many items moved; -1 when there was no room. */
async function takeSlot(bot: Bot, win: any, slot: number): Promise<number> {
  const it = at(win, slot);
  if (!it) return 0;
  const n = it.count;
  const dst = destFor(bot, win, it.name, n);
  if (dst < 0) return -1;
  return moveBetween(bot, win, slot, dst, n);
}

// ---------------------------------------------------------------------------------------------
// Getting to a station (walk, or place one that is held)
// ---------------------------------------------------------------------------------------------

export async function placeStation(ctx: SkillContext, name: string, evidence: string[]): Promise<any | null> {
  const bot = ctx.bot;
  const item = bot.inventory.items().find((i) => i.name === name);
  if (!item) return null;
  // Up to three spots: a placement the server refuses (a bat in the cell, a late block update) left stage 2 on seed 7
  // with a furnace in the bag and nowhere to smelt.
  const failed: string[] = [];
  for (let attempt = 0; attempt < 3 && !ctx.signal.aborted; attempt++) {
    // Never take the hand from a reflex: setting a table down mid-fight swapped it in over the sword again and again,
    // and zombies took stage 5's bot from 14 health to dead in 20 s on seed 42.
    if (body.reflexActive) await body.waitForRelease(ctx.signal);
    const spot = await findOrMakePlacementSpot(ctx, evidence, (p) => failed.includes(p.toString()));
    if (!spot) return null;
    const held = bot.inventory.items().find((i) => i.name === name);
    if (!held) return null;
    if (body.reflexActive) await body.waitForRelease(ctx.signal);
    await bot.equip(held, 'hand');
    let placeTimer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        bot.placeBlock(spot.refBlock, spot.placeVector) as Promise<void>,
        new Promise<never>((_, reject) => {
          placeTimer = setTimeout(() => reject(new Error('placeBlock timed out after 5 s')), 5000);
        }),
      ]);
    } catch {
      // Mineflayer can time out waiting for the block update although the server placed it; the world decides.
    } finally {
      if (placeTimer) clearTimeout(placeTimer);
    }
    let placed = bot.blockAt(spot.placePos);
    for (let t = 0; t < 5 && placed?.name !== name; t++) {
      await bot.waitForTicks(4);
      placed = bot.blockAt(spot.placePos);
    }
    evidence.push(`placed ${name} at ${spot.placePos}: ${placed?.name}`);
    if (placed?.name === name) return placed;
    failed.push(spot.placePos.toString());
  }
  return null;
}

interface Acquired {
  block?: any;
  placed?: { x: number; y: number; z: number; block: string };
  failure?: SkillOutcome;
}

async function acquire(ctx: SkillContext, args: UseStationArgs, evidence: string[]): Promise<Acquired> {
  const bot = ctx.bot;
  const fail = (cause: FailureCause, message: string, fix?: string): Acquired => ({ failure: { status: cause === 'interrupted' ? 'interrupted' : 'failed', cause, message, fix, evidence } });
  let block = stationAt(bot, args);
  let placed: Acquired['placed'];
  if (!block && args.x === undefined && hasItem(bot, args.station)) {
    block = await placeStation(ctx, args.station, evidence);
    if (!block) return fail('blocked', `Could not place the ${args.station} from the inventory.`, 'stand on open flat ground');
    placed = { x: block.position.x, y: block.position.y, z: block.position.z, block: args.station };
  }
  if (!block) return fail('missing_station', `No ${args.station} to use.`);
  if (bot.entity.position.distanceTo(block.position.offset(0.5, 0.5, 0.5)) > REACH) {
    const t = await travel(ctx, block.position.x, block.position.y, block.position.z, 3);
    evidence.push(`walked ${t.start} -> ${t.end}`);
    if (!t.ok) {
      // Out of reach (seed 42's stage 1 could not walk back to its furnace 11 blocks off): set down one held here.
      if (t.cause !== 'interrupted' && args.x === undefined && hasItem(bot, args.station)) {
        const here = await placeStation(ctx, args.station, evidence);
        if (here) {
          evidence.push(`could not reach the ${args.station} at ${block.position} (${t.message}); used one placed here instead`);
          return { block: here, placed: { x: here.position.x, y: here.position.y, z: here.position.z, block: args.station } };
        }
      }
      return fail(t.cause === 'interrupted' ? 'interrupted' : (t.cause ?? 'unreachable'), `Could not reach the ${args.station}: ${t.message}`);
    }
  }
  return { block, placed };
}

// ---------------------------------------------------------------------------------------------
// Furnace, smoker, blast furnace
// ---------------------------------------------------------------------------------------------

interface Session {
  win: any;
}

async function ensureOpen(bot: Bot, block: any, s: Session, ctx?: SkillContext): Promise<void> {
  if (s.win && bot.currentWindow === s.win) return;
  // Back within reach first: a flee reflex ran seed 42's bot off while its iron smelted, and reopening from there
  // failed three times with the 8 raw iron inside.
  if (ctx && block?.position && bot.entity.position.offset(0, 1.62, 0).distanceTo(block.position.offset(0.5, 0.5, 0.5)) > REACH) {
    if (body.reflexActive) await body.waitForRelease(ctx.signal);
    await travel(ctx, block.position.x, block.position.y, block.position.z, 3);
  }
  s.win = await withInventoryLock(() => openContainer(bot, block));
}

async function runCooking(ctx: SkillContext, args: UseStationArgs, recipe: StationRecipe, block: any, evidence: string[]): Promise<SkillOutcome> {
  const bot = ctx.bot;
  const input = args.input!;
  const count = args.count!;
  const held0 = bag(bot);
  const outBefore = held0[recipe.output] ?? 0;
  const inBefore = held0[input] ?? 0;
  const fuelNames = fuelOrder(bot, args, recipe.cookTicks * count);
  const fuelBefore = Object.fromEntries(fuelNames.map((n) => [n, held0[n] ?? 0]));
  const s: Session = { win: null };
  const cookMs = recipe.cookTicks * 50;
  evidence.push(`${args.station}: ${count} ${input} -> ${recipe.output}, ${recipe.cookTicks / 20} s each, expect about ${Math.round((cookMs * count) / 1000)} s; fuel order ${fuelNames.join(', ') || 'none'}`);

  let taken = 0;
  let outOfFuel = false;
  let stuck = false;
  let invFull = false;
  let rejected = '';
  let startedWork = false;

  const isLit = () => {
    try {
      return bot.blockAt(block.position)?.getProperties?.()?.lit === true;
    } catch {
      return false;
    }
  };

  /** Puts fuel in slot 1 for what is still in the input slot. Returns how many fuel items were added. */
  const topUpFuel = async (): Promise<number> => {
    const win = s.win;
    const pending = at(win, 0)?.count ?? 0;
    if (pending <= 0) return 0;
    const cur = at(win, 1);
    const curTicks = cur ? cur.count * burnTicks(cur.name) : 0;
    const deficit = pending * recipe.cookTicks - curTicks;
    if (deficit <= 0) return 0;
    for (const name of fuelNames) {
      if (cur && cur.name !== name) continue;
      const have = bag(bot)[name] ?? 0;
      if (have <= 0) continue;
      const room = cur ? stackOf(bot, cur) - cur.count : 64;
      const want = Math.min(have, Math.ceil(deficit / burnTicks(name)), room);
      if (want <= 0) continue;
      const moved = await withInventoryLock(() => putInto(bot, win, name, 1, want));
      evidence.push(`fuel: put ${moved} ${name}`);
      if (moved > 0) return moved;
    }
    return 0;
  };

  const collect = async (): Promise<void> => {
    const out = at(s.win, 2);
    if (!out) return;
    const n = await withInventoryLock(() => takeSlot(bot, s.win, 2));
    if (n < 0) {
      invFull = true;
      return;
    }
    taken += n;
  };

  try {
    await ensureOpen(bot, block, s, ctx);
    evidence.push(`opened ${block.name}: input ${at(s.win, 0)?.name ?? '-'}, fuel ${at(s.win, 1)?.name ?? '-'}, output ${at(s.win, 2)?.name ?? '-'}`);
    let slot0 = at(s.win, 0);
    if (slot0 && slot0.name !== input) {
      await withInventoryLock(() => takeSlot(bot, s.win, 0));
      slot0 = at(s.win, 0);
      if (slot0 && slot0.name !== input) {
        return { status: 'failed', cause: 'blocked', message: `The ${args.station} is busy: its input slot holds ${slot0.name}.`, fix: 'use another station or empty it', evidence };
      }
    }
    const slot2 = at(s.win, 2);
    if (slot2 && slot2.name !== recipe.output) {
      return { status: 'failed', cause: 'blocked', message: `The ${args.station}'s output slot holds ${slot2.name}.`, fix: 'empty it first', evidence };
    }

    let remaining = count;
    while (remaining > 0 && !ctx.signal.aborted && !outOfFuel && !stuck && !invFull && !rejected) {
      await ensureOpen(bot, block, s, ctx);
      const heldNow = bag(bot)[input] ?? 0;
      const room = stackOf(bot, { type: bot.registry.itemsByName[input].id }) - (at(s.win, 0)?.count ?? 0);
      const batch = Math.min(remaining, heldNow, room);
      if (batch <= 0) break;
      const before0 = at(s.win, 0)?.count ?? 0;
      const moved = await withInventoryLock(() => putInto(bot, s.win, input, 0, batch));
      evidence.push(`input: put ${moved}/${batch} ${input} (slot had ${before0})`);
      if (moved <= 0) {
        rejected = `the server did not accept ${input} into the input slot`;
        break;
      }
      startedWork = true;
      const added = await topUpFuel();
      if (added <= 0 && !at(s.win, 1) && !isLit()) {
        outOfFuel = true;
        break;
      }

      const gotAtStart = taken;
      const wd = new ProgressWatchdog(cookMs + 20000, taken, false);
      let lastIn = at(s.win, 0)?.count ?? 0;
      let darkPolls = 0;
      for (;;) {
        if (ctx.signal.aborted) break;
        await sleep(400);
        await ensureOpen(bot, block, s, ctx);
        const beforeTaken = taken;
        await collect();
        if (invFull) break;
        if (taken > beforeTaken) wd.report(taken);
        const inNow = at(s.win, 0)?.count ?? 0;
        if (inNow !== lastIn) {
          lastIn = inNow;
          wd.touch();
        }
        if (taken - gotAtStart >= moved) break;
        if (inNow === 0 && !at(s.win, 2)) {
          // Nothing left cooking and nothing to take. Give the server one more look before deciding.
          await sleep(700);
          if (!at(s.win, 0) && !at(s.win, 2)) break;
          continue;
        }
        if (inNow > 0 && !at(s.win, 1) && !isLit()) {
          if (++darkPolls >= 2) {
            const more = await topUpFuel();
            if (more <= 0) {
              outOfFuel = true;
              break;
            }
            darkPolls = 0;
            wd.touch();
          }
        } else {
          darkPolls = 0;
        }
        if (wd.stuck) {
          stuck = true;
          break;
        }
      }
      remaining -= taken - gotAtStart;
      if (taken - gotAtStart < moved) break;
    }
  } catch (err) {
    if (err instanceof ContainerError) {
      evidence.push(`container error: ${err.message}`);
      rejected = err.message;
    } else {
      evidence.push(`error: ${(err as Error).message}`);
      rejected = (err as Error).message;
    }
  } finally {
    // Take back everything we put there that did not get used, plus any output, then close.
    if (s.win) {
      try {
        await ensureOpen(bot, block, s, ctx);
        await withInventoryLock(async () => {
          const out = at(s.win, 2);
          if (out && out.name === recipe.output) {
            const n = await takeSlot(bot, s.win, 2);
            if (n > 0) taken += n;
          }
          for (const slot of [0, 1]) {
            const it = at(s.win, slot);
            if (it && (it.name === input || fuelNames.includes(it.name))) {
              const n = await takeSlot(bot, s.win, slot);
              evidence.push(`took back ${it.name} x${it.count} from slot ${slot}${n < 0 ? ' (no room, left in the station)' : ''}`);
            }
          }
          await closeContainer(bot, s.win);
        });
      } catch (err) {
        evidence.push(`cleanup error: ${(err as Error).message}`);
      }
    }
  }

  const after = bag(bot);
  const gained = (after[recipe.output] ?? 0) - outBefore;
  const used = inBefore - (after[input] ?? 0);
  evidence.push(`${recipe.output} ${outBefore} -> ${after[recipe.output] ?? 0}; ${input} ${inBefore} -> ${after[input] ?? 0}`);
  for (const n of fuelNames) if ((fuelBefore[n] ?? 0) !== (after[n] ?? 0)) evidence.push(`fuel ${n} ${fuelBefore[n]} -> ${after[n] ?? 0}`);
  if ((bot.inventory as any).selectedItem) evidence.push(`cursor still holds ${(bot.inventory as any).selectedItem.name}`);

  if (gained >= count) {
    return { status: 'done', message: `Made ${gained} ${recipe.output} from ${used} ${input} in the ${args.station}.`, evidence };
  }
  let cause: FailureCause = 'server_rejected';
  let why = rejected || 'it stopped short';
  let fix: string | undefined;
  if (ctx.signal.aborted) {
    cause = 'interrupted';
    why = 'it was cancelled';
  } else if (invFull) {
    cause = 'inventory_full';
    why = 'there was no room for the output';
    fix = 'free inventory slots, then use_station again';
  } else if (outOfFuel) {
    cause = 'missing_item';
    why = 'the fuel ran out';
    fix = `get more fuel (coal, charcoal, logs) for the remaining ${count - gained} ${input}`;
  } else if (stuck) {
    cause = 'no_progress';
    why = 'the station stopped producing';
  } else if (!startedWork && !rejected) {
    cause = 'missing_item';
    why = 'there was no input to load';
  }
  return {
    status: ctx.signal.aborted ? 'interrupted' : gained > 0 ? 'partial' : 'failed',
    cause,
    message: `${args.station} made ${gained} of ${count} ${recipe.output}: ${why}.`,
    fix,
    evidence,
  };
}

// ---------------------------------------------------------------------------------------------
// Stonecutter. Window slots: 0 input, 1 result, player inventory 2..37. The recipe is chosen with a window button
// (container_button_click, which minecraft-protocol calls enchant_item): the button index is the recipe's position
// in the list the server offers for the input. The order is not assumed: each button is tried and the result slot
// is read until it shows the wanted item.
// ---------------------------------------------------------------------------------------------

async function selectRecipe(bot: Bot, win: any, args: UseStationArgs, recipe: StationRecipe, evidence: string[]): Promise<boolean> {
  const options = stationRecipes('stonecutter').filter((r) => r.input === args.input);
  const wantIdx = options.findIndex((r) => r === recipe);
  const order = [wantIdx, ...options.map((_, i) => i).filter((i) => i !== wantIdx)];
  for (const idx of order) {
    (bot as any)._client.write('enchant_item', { windowId: win.id, enchantment: idx });
    for (let wait = 0; wait < 8; wait++) {
      await sleep(150);
      const res = at(win, 1);
      if (res) {
        if (res.name === recipe.output) {
          evidence.push(`stonecutter button ${idx} gives ${recipe.output} (listed ${options.map((o) => o.output).join(', ')}; guessed index ${wantIdx})`);
          return true;
        }
        break; // a different result: try the next button
      }
    }
  }
  return false;
}

async function runCutting(ctx: SkillContext, args: UseStationArgs, recipe: StationRecipe, block: any, evidence: string[]): Promise<SkillOutcome> {
  const bot = ctx.bot;
  const input = args.input!;
  const count = args.count!;
  const held0 = bag(bot);
  const outBefore = held0[recipe.output] ?? 0;
  const inBefore = held0[input] ?? 0;
  const s: Session = { win: null };
  let crafts = 0;
  let invFull = false;
  let stuck = false;
  let noButton = false;
  let rejected = '';
  try {
    await ensureOpen(bot, block, s, ctx);
    if (at(s.win, 0) && at(s.win, 0).name !== input) {
      return { status: 'failed', cause: 'blocked', message: `The stonecutter's input slot holds ${at(s.win, 0).name}.`, evidence };
    }
    let remaining = count;
    const wd = new ProgressWatchdog(15000, 0, false);
    while (remaining > 0 && !ctx.signal.aborted && !invFull && !stuck && !noButton && !rejected) {
      await ensureOpen(bot, block, s, ctx);
      const batch = Math.min(remaining, bag(bot)[input] ?? 0, stackOf(bot, { type: bot.registry.itemsByName[input].id }) - (at(s.win, 0)?.count ?? 0));
      if (batch <= 0) break;
      const moved = await withInventoryLock(() => putInto(bot, s.win, input, 0, batch));
      evidence.push(`input: put ${moved}/${batch} ${input}`);
      if (moved <= 0) {
        rejected = 'the server did not accept the input';
        break;
      }
      if (!(await selectRecipe(bot, s.win, args, recipe, evidence))) {
        noButton = true;
        break;
      }
      let left = at(s.win, 0)?.count ?? 0;
      while (left > 0 && !ctx.signal.aborted) {
        let res = at(s.win, 1);
        for (let w = 0; w < 10 && !res; w++) {
          await sleep(150);
          res = at(s.win, 1);
        }
        if (!res || res.name !== recipe.output) {
          stuck = !res;
          if (res) rejected = `the result slot showed ${res.name}`;
          break;
        }
        const n = await withInventoryLock(() => takeSlot(bot, s.win, 1));
        if (n < 0) {
          invFull = true;
          break;
        }
        if (n === 0) {
          stuck = true;
          break;
        }
        crafts++;
        remaining--;
        wd.report(crafts);
        left = at(s.win, 0)?.count ?? 0;
        if (left === 0 || remaining === 0) break;
      }
    }
  } catch (err) {
    evidence.push(`error: ${(err as Error).message}`);
    rejected = (err as Error).message;
  } finally {
    if (s.win) {
      try {
        await ensureOpen(bot, block, s, ctx);
        await withInventoryLock(async () => {
          const out = at(s.win, 1);
          if (out && out.name === recipe.output) await takeSlot(bot, s.win, 1);
          const it = at(s.win, 0);
          if (it && it.name === input) {
            const n = await takeSlot(bot, s.win, 0);
            evidence.push(`took back ${it.count} ${it.name}${n < 0 ? ' (no room, left in the station)' : ''}`);
          }
          await closeContainer(bot, s.win);
        });
      } catch (err) {
        evidence.push(`cleanup error: ${(err as Error).message}`);
      }
    }
  }
  const after = bag(bot);
  const gained = (after[recipe.output] ?? 0) - outBefore;
  const used = inBefore - (after[input] ?? 0);
  evidence.push(`${recipe.output} ${outBefore} -> ${after[recipe.output] ?? 0}; ${input} ${inBefore} -> ${after[input] ?? 0}; ${crafts} cuts`);
  if ((bot.inventory as any).selectedItem) evidence.push(`cursor still holds ${(bot.inventory as any).selectedItem.name}`);
  const want = count * recipe.outCount;
  if (gained >= want && used === count) {
    return { status: 'done', message: `Cut ${used} ${input} into ${gained} ${recipe.output}.`, evidence };
  }
  let cause: FailureCause = 'server_rejected';
  let why = rejected || 'it stopped short';
  if (ctx.signal.aborted) {
    cause = 'interrupted';
    why = 'it was cancelled';
  } else if (invFull) {
    cause = 'inventory_full';
    why = 'there was no room for the output';
  } else if (noButton) {
    cause = 'invalid_args';
    why = `no button of the stonecutter produced ${recipe.output} from ${args.input}`;
  } else if (stuck) {
    cause = 'no_progress';
    why = 'the result slot stayed empty';
  }
  return {
    status: ctx.signal.aborted ? 'interrupted' : gained > 0 ? 'partial' : 'failed',
    cause,
    message: `stonecutter made ${gained} of ${want} ${recipe.output}: ${why}.`,
    evidence,
  };
}

// ---------------------------------------------------------------------------------------------

async function runFuelOnly(ctx: SkillContext, args: UseStationArgs, fuel: string, count: number, block: any, evidence: string[]): Promise<SkillOutcome> {
  const bot = ctx.bot;
  const before = bag(bot)[fuel] ?? 0;
  const s: Session = { win: null };
  let moved = 0;
  let blockedMsg = '';
  try {
    await ensureOpen(bot, block, s, ctx);
    const cur = at(s.win, 1);
    if (cur && cur.name !== fuel) {
      blockedMsg = `The ${args.station}'s fuel slot already holds ${cur.name}.`;
    } else {
      const room = cur ? stackOf(bot, cur) - cur.count : stackOf(bot, { type: bot.registry.itemsByName[fuel].id });
      const want = Math.min(count, room);
      if (want > 0) moved = await withInventoryLock(() => putInto(bot, s.win, fuel, 1, want));
    }
  } catch (err) {
    evidence.push(`error: ${(err as Error).message}`);
    return { status: 'failed', cause: 'server_rejected', message: `Adding fuel failed: ${(err as Error).message}`, evidence };
  } finally {
    if (s.win) {
      try {
        await withInventoryLock(() => closeContainer(bot, s.win));
      } catch {
        // ignore
      }
    }
  }
  const used = before - (bag(bot)[fuel] ?? 0);
  evidence.push(`fuel ${fuel}: ${before} -> ${bag(bot)[fuel] ?? 0} (moved ${moved})`);
  if (blockedMsg) return { status: 'failed', cause: 'blocked', message: blockedMsg, fix: `use ${at(s.win, 1)?.name ?? 'the current fuel'} or wait for it to burn`, evidence };
  if (used > 0) return { status: 'done', message: `Added ${used} ${fuel} to the ${args.station}.`, evidence };
  return { status: 'failed', cause: 'blocked', message: `Could not add ${fuel} to the ${args.station} (fuel slot may be full).`, evidence };
}

const RAW_FOOD_SET = new Set(['beef', 'porkchop', 'mutton', 'chicken', 'rabbit', 'cod', 'salmon', 'potato', 'kelp']);
const RAW_ORE_SET = new Set(['raw_iron', 'raw_gold', 'raw_copper', 'iron_ore', 'gold_ore', 'copper_ore']);

/** True when a self-placed furnace/smoker/blast_furnace is done smelting and no sibling raw inputs remain to share its burn time. */
export function shouldRecoverPlacedFurnace(station: string, status: string, inv: Record<string, number>, currentInput: string | undefined): boolean {
  if (status !== 'done' || !/^(furnace|smoker|blast_furnace)$/.test(station)) return false;
  if (currentInput && RAW_FOOD_SET.has(currentInput)) {
    return !Object.entries(inv).some(([k, v]) => RAW_FOOD_SET.has(k) && v > 0);
  }
  if (currentInput && RAW_ORE_SET.has(currentInput)) {
    return !Object.entries(inv).some(([k, v]) => RAW_ORE_SET.has(k) && v > 0);
  }
  return true;
}

export const useStationSkill: SkillDefinition<UseStationArgs> = {
  name: 'use_station',
  summary:
    'use_station {station: furnace|smoker|blast_furnace|stonecutter|enchanting_table|anvil|smithing_table|grindstone|brewing_stand|loom|cartography_table|beacon|lectern, input?, input2?, template?, count?, output?, fuel?, choice?, rename?, effect?, effect2?, x?, y?, z?}: process items in any workstation (or omit input to fuel a furnace). Beacon: input is the payment, effect the primary effect by name (effect2 the secondary). Lectern: choice 1 previous page, 2 next page, 3 take the book, 100+n go to page n.',
  args: Args,
  check(ctx, args) {
    const r = evaluate(ctx.bot, args);
    return r.ok ? { ok: true } : r;
  },
  async run(ctx, args): Promise<SkillOutcome> {
    const evidence: string[] = [];
    const r = evaluate(ctx.bot, args);
    if (!r.ok) return { status: 'failed', cause: r.cause, message: r.message, fix: r.fix, evidence };
    const acq = await acquire(ctx, args, evidence);
    if (acq.failure) return acq.failure;
    const block = acq.block;
    evidence.push(`using ${block.name} at ${block.position}`);
    if (r.plan!.special) {
      const out = await runSpecialStation(ctx, args, block, evidence);
      if (acq.placed) out.worldDelta = { placed: [acq.placed], broken: [] };
      return out;
    }
    if (r.plan!.fuelOnly) {
      const out = await runFuelOnly(ctx, args, r.plan!.fuelOnly.fuel, r.plan!.fuelOnly.count, block, evidence);
      if (acq.placed) out.worldDelta = { placed: [acq.placed], broken: [] };
      return out;
    }
    const recipe = r.plan!.recipe!;
    const out = args.station === 'stonecutter' ? await runCutting(ctx, args, recipe, block, evidence) : await runCooking(ctx, args, recipe, block, evidence);
    const broken: { x: number; y: number; z: number; block: string }[] = [];
    if (acq.placed && !ctx.signal.aborted && shouldRecoverPlacedFurnace(args.station, out.status, bag(ctx.bot), args.input)) {
      const atPos = new Vec3(acq.placed.x, acq.placed.y, acq.placed.z);
      try {
        const live = ctx.bot.blockAt(atPos);
        if (live?.name === args.station) {
          await equipFastest(ctx.bot, live);
          await ctx.bot.dig(live, true);
          await pickUpDrops(ctx, { radius: 4, around: atPos.offset(0.5, 0.5, 0.5), wanted: (n: string) => n === args.station, windowMs: 3000 }).catch(() => undefined);
          if (ctx.bot.blockAt(atPos)?.name !== args.station) broken.push(acq.placed);
          evidence.push(`recovered ${args.station}: ${hasItem(ctx.bot, args.station) ? 'in the bag' : 'not picked up'}`);
        }
      } catch {
        // leave it in place rather than fail the completed smelt
      }
    }
    if (acq.placed) out.worldDelta = { placed: [acq.placed], broken };
    return out;
  },
};
