import { z } from 'zod';
import { placeStation } from './use_station.js';
import { equipFastest } from './dig_stairs.js';
import type { Bot } from 'mineflayer';
import { goals } from 'mineflayer-pathfinder';
import { getAllRecipesForItem } from '../actions/crafting.js';
import { craftReliably, CraftError } from '../actions/reliable_craft.js';
import { Precondition, SkillContext, SkillDefinition, SkillOutcome, runSkill } from './contract.js';
import { resolveTag } from '../knowledge/vanilla.js';
import { goTo, GoalReachBlock, eyeDistance, sleep } from './world.js';
import { pickUpDrops } from './collect_drops.js';

/**
 * craft: make `count` more of one item from ingredients the bot already holds.
 *
 * It does one thing. It never crafts the ingredients themselves: if sticks are missing for a pickaxe it fails
 * with cause missing_item and says how many more are needed, and the LLM (or the obtain skill) decides the
 * next step. This is the reference implementation for the other skills: check is cheap and side-effect free,
 * run re-checks, acts, then verifies against the inventory.
 */

const Args = z.object({
  item: z.string().min(1).transform((s) => s.replace(/^minecraft:/, '')),
  count: z.number().int().min(1).max(2304).default(1),
});
type CraftArgs = z.infer<typeof Args>;

/** How close a crafting table must be to use it without walking. */
const REACH = 4.5;
/** How far the skill will walk to a table it can see. Beyond this it places one from the inventory, if it has one. */
const WALK_TO_TABLE = 32;

interface Choice {
  recipe: any;
  executions: number;
  needsTable: boolean;
  missing: { name: string; count: number }[];
}

function heldById(bot: Bot): Map<number, number> {
  const out = new Map<number, number>();
  for (const it of bot.inventory.items()) out.set(it.type, (out.get(it.type) ?? 0) + it.count);
  return out;
}

/** Picks the recipe that needs nothing more, or failing that the one missing the fewest items. */
function chooseRecipe(bot: Bot, itemId: number, count: number): Choice | null {
  const recipes = getAllRecipesForItem(bot, itemId);
  if (!recipes.length) return null;
  const held = heldById(bot);
  const reg: any = bot.registry;
  let best: Choice | null = null;
  for (const recipe of recipes) {
    const perCraft = recipe.result?.count ?? 1;
    const executions = Math.ceil(count / perCraft);
    const need = new Map<number, number>();
    for (const d of recipe.delta ?? []) if (d.count < 0) need.set(d.id, (need.get(d.id) ?? 0) + -d.count * executions);
    const missing: Choice['missing'] = [];
    for (const [id, n] of need) {
      const short = n - (held.get(id) ?? 0);
      if (short > 0) missing.push({ name: reg.items[id]?.name ?? `item#${id}`, count: short });
    }
    const choice: Choice = { recipe, executions, needsTable: Boolean(recipe.requiresTable), missing };
    const total = (c: Choice) => c.missing.reduce((a, m) => a + m.count, 0);
    if (!best || total(choice) < total(best) || (total(choice) === total(best) && !choice.needsTable && best.needsTable)) best = choice;
    if (!missing.length && !choice.needsTable) break;
  }
  return best;
}

function findTable(bot: Bot, maxDistance: number): any | null {
  return bot.findBlock({ matching: (b: any) => b.name === 'crafting_table', maxDistance }) ?? null;
}

function hasTableItem(bot: Bot): boolean {
  return bot.inventory.items().some((i) => i.name === 'crafting_table');
}

const isPlanks = (n: string) => n.endsWith('_planks');
const isLog = (n: string) => /_(log|wood|stem|hyphae)$/.test(n);

/** True when the bot holds what a new crafting table takes: 4 planks, or a log to make them from. */
export function canMakeTable(items: Array<{ name: string; count: number }>): boolean {
  const planks = items.filter((i) => isPlanks(i.name)).reduce((a, i) => a + i.count, 0);
  return planks >= 4 || items.some((i) => isLog(i.name));
}

/**
 * Crafts a crafting table from what is held (logs into planks first when needed). A table needs no table, so this
 * works anywhere: the seed 42 diamond run mined 24 diamonds far from its table and then could not craft the armor.
 */
async function makeTable(ctx: SkillContext, evidence: string[]): Promise<boolean> {
  const items = () => ctx.bot.inventory.items();
  const planks = () => items().filter((i) => isPlanks(i.name)).reduce((a, i) => a + i.count, 0);
  if (planks() < 4) {
    const r = await runSkill(craftSkill, ctx, { item: '#planks', count: 4 });
    evidence.push(`planks for a new table: ${r.status}`);
  }
  if (planks() < 4) return false;
  const r = await runSkill(craftSkill, ctx, { item: 'crafting_table', count: 1 });
  evidence.push(`crafted a new crafting table: ${r.status}`);
  return hasTableItem(ctx.bot);
}

/**
 * An item name, or an item tag such as "#planks" or "#wooden_slabs" meaning any one of its members. For a tag,
 * the first member that can be crafted from what is held wins, so "#planks" crafts whatever wood the bot has.
 */
function evaluate(bot: Bot, args: CraftArgs): Precondition & { choice?: Choice; item?: string } {
  if (args.item.startsWith('#')) {
    const members = resolveTag('item', args.item.slice(1)).map((id) => id.replace(/^minecraft:/, ''));
    if (!members.length) return { ok: false, cause: 'invalid_args', message: `There is no item tag called "${args.item}".` };
    let firstFailure: (Precondition & { ok: false }) | null = null;
    for (const member of members) {
      const r = evaluate(bot, { ...args, item: member });
      if (r.ok) return r;
      if (!firstFailure && r.cause !== 'invalid_args') firstFailure = r;
    }
    return firstFailure ?? { ok: false, cause: 'invalid_args', message: `No member of ${args.item} has a crafting recipe.` };
  }
  const def = bot.registry.itemsByName[args.item];
  if (!def) return { ok: false, cause: 'invalid_args', message: `There is no item called "${args.item}".` };
  const choice = chooseRecipe(bot, def.id, args.count);
  if (!choice) {
    return { ok: false, cause: 'invalid_args', message: `${args.item} has no crafting recipe; it is obtained another way (mined, smelted, dropped, traded).` };
  }
  if (choice.missing.length) {
    const list = choice.missing.map((m) => `${m.count} more ${m.name}`).join(', ');
    return { ok: false, cause: 'missing_item', message: `Crafting ${args.count} ${args.item} needs ${list}.`, fix: `get ${list}` };
  }
  if (choice.needsTable && !findTable(bot, WALK_TO_TABLE) && !hasTableItem(bot) && !canMakeTable(bot.inventory.items())) {
    return {
      ok: false,
      cause: 'missing_station',
      message: `${args.item} needs a crafting table, and there is none within ${WALK_TO_TABLE} blocks or in the inventory.`,
      fix: 'craft a crafting_table (4 planks) or go to one',
    };
  }
  return { ok: true, choice, item: args.item };
}

/** Walks until the table is within reach. Digging is allowed, so the bot can climb out of a hole it mined. */
async function walkTo(ctx: SkillContext, block: any, evidence: string[]): Promise<boolean> {
  const goal = new GoalReachBlock(block.position, REACH - 0.4);
  const r = await goTo(ctx, goal, () => eyeDistance(ctx.bot, block.position), 15000, true);
  const dist = eyeDistance(ctx.bot, block.position);
  evidence.push(`walk to table: ${r.reason}${r.detail ? ` (${r.detail})` : ''}, ${dist.toFixed(1)} blocks away`);
  return dist <= REACH;
}

async function placeTable(ctx: SkillContext, evidence: string[] = []): Promise<any | null> {
  // The station placer: up to three spots, rock dug for room. One try here left stage 2 on seed 7 with a table in the
  // bag and no chestplate. Failing where the bot stands (by the portal on seed 42), it walks six blocks each way and
  // tries again.
  const bot = ctx.bot;
  if (!bot.inventory.items().some((i) => i.name === 'crafting_table')) return null;
  let table = await placeStation(ctx, 'crafting_table', evidence);
  for (const [dx, dz] of [[6, 0], [-6, 0], [0, 6], [0, -6]]) {
    if (table || ctx.signal.aborted || !bot.inventory.items().some((i) => i.name === 'crafting_table')) break;
    const me = bot.entity.position;
    await goTo(ctx, new goals.GoalNear(Math.floor(me.x) + dx, Math.floor(me.y), Math.floor(me.z) + dz, 1), () => 0, 6000, true);
    table = await placeStation(ctx, 'crafting_table', evidence);
  }
  return table;
}

export const craftSkill: SkillDefinition<CraftArgs> = {
  name: 'craft',
  summary: 'craft {item, count}: make `count` more of one item (or any member of an item tag like "#planks") from ingredients already held; uses or places a crafting table when needed. Does not craft the ingredients.',
  args: Args,
  check(ctx, args) {
    const r = evaluate(ctx.bot, args);
    return r.ok ? { ok: true } : r;
  },
  async run(ctx, args): Promise<SkillOutcome> {
    const bot = ctx.bot;
    const evidence: string[] = [];
    const r = evaluate(bot, args);
    if (!r.ok) return { status: 'failed', cause: r.cause, message: r.message, fix: r.fix, evidence };
    const choice = r.choice!;
    const item = r.item!; // the concrete item when args.item was a tag
    if (item !== args.item) evidence.push(`${args.item} -> ${item}`);
    const before = bot.inventory.items().filter((i) => i.name === item).reduce((a, i) => a + i.count, 0);
    let table: any = null;
    const placedBlocks: { x: number; y: number; z: number; block: string }[] = [];

    if (choice.needsTable) {
      table = findTable(bot, REACH);
      if (!table) {
        const seen = findTable(bot, WALK_TO_TABLE);
        if (seen && (await walkTo(ctx, seen, evidence))) table = seen;
      }
      if (!table && !hasTableItem(bot) && canMakeTable(bot.inventory.items())) await makeTable(ctx, evidence);
      if (!table && hasTableItem(bot)) {
        table = await placeTable(ctx, evidence);
        if (table) placedBlocks.push({ x: table.position.x, y: table.position.y, z: table.position.z, block: 'crafting_table' });
      }
      if (!table) {
        return {
          status: 'failed',
          cause: 'unreachable',
          message: `Could not reach or place a crafting table for ${item}.`,
          fix: hasTableItem(bot) ? undefined : 'go to the crafting table, or craft a new one (4 planks)',
          evidence,
        };
      }
      evidence.push(`crafting table at ${table.position}`);
    }

    try {
      try {
        await craftReliably(bot, choice.recipe, choice.executions, table, ctx.signal);
      } catch (first) {
        // The window can lag the inventory: items picked up just before opening it are held but not yet in its slots
        // (stage 1 on seed 42 mined its cobblestone and then "missed" it). When the inventory has them, try once more.
        if (!(first instanceof CraftError) || first.cause !== 'missing_item' || !evaluate(bot, args).ok) throw first;
        evidence.push(`the window missed an ingredient the inventory holds; trying again`);
        await sleep(600);
        await craftReliably(bot, choice.recipe, choice.executions, table, ctx.signal);
      }
    } catch (err) {
      const cause = err instanceof CraftError ? err.cause : 'unknown';
      if (err instanceof CraftError) evidence.push(...err.evidence);
      return {
        status: cause === 'interrupted' ? 'interrupted' : 'failed',
        cause,
        message: `Crafting ${item} failed: ${(err as Error).message}`,
        evidence,
        worldDelta: { placed: placedBlocks, broken: [] },
      };
    }

    const after = bot.inventory.items().filter((i) => i.name === item).reduce((a, i) => a + i.count, 0);
    evidence.push(`${item} ${before} -> ${after}`);
    const gained = after - before;
    const broken: { x: number; y: number; z: number; block: string }[] = [];
    // A table this craft set down goes back in the bag: left behind, each one cost a log, and deep down stage 2 on
    // seed 7 ran out of wood for the next and could not craft the furnace for its diamond pickaxe.
    if (table && placedBlocks.length && item !== 'crafting_table' && !ctx.signal.aborted) {
      const at = table.position.clone();
      try {
        const placedTable = bot.blockAt(at);
        if (placedTable?.name === 'crafting_table') {
          await equipFastest(bot, placedTable);
          await bot.dig(placedTable, true);
        }
        await pickUpDrops(ctx, { radius: 4, around: at.offset(0.5, 0.5, 0.5), wanted: (n: string) => n === 'crafting_table', windowMs: 3000 }).catch(() => undefined);
        if (bot.blockAt(at)?.name !== 'crafting_table') broken.push({ x: at.x, y: at.y, z: at.z, block: 'crafting_table' });
        evidence.push(`took the crafting table back: ${hasTableItem(bot) ? 'in the bag' : 'not picked up'}`);
      } catch {
        // leave it there
      }
    }
    const worldDelta = { placed: placedBlocks, broken };
    if (gained >= args.count) {
      return { status: 'done', message: `Crafted ${gained} ${item}.`, evidence, worldDelta };
    }
    return {
      status: gained > 0 ? 'partial' : 'failed',
      cause: 'server_rejected',
      message: `Expected ${args.count} more ${item}, got ${gained}.`,
      evidence,
      worldDelta,
    };
  },
};
