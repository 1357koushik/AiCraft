import { Vec3 } from 'vec3';
import { findSafePlacementSpot } from '../actions/techniques.js';
import { SkillContext } from './contract.js';
import { sleep } from './world.js';

type Spot = { placePos: Vec3; refBlock: any; placeVector: Vec3 };

/** Blocks that can be dug away to make room for a station: soft ground and plants, never anything precious. */
const SOFT = /^(dirt|grass_block|coarse_dirt|podzol|rooted_dirt|mud|sand|red_sand|gravel|snow|snow_block|moss_block|.*_leaves|short_grass|tall_grass|fern|large_fern|dead_bush|.*_flower|dandelion|poppy|vine)$/;
/** Rock dug for room (a stone tunnel at y 36 had no soft block); by hand when no pickaxe is held. */
const ROCK = /^(stone|deepslate|cobblestone|cobbled_deepslate|andesite|diorite|granite|tuff|calcite|netherrack|dripstone_block)$/;
const LIQUID = /^(water|lava|flowing_water|flowing_lava)$/;

/**
 * A spot to place a station (furnace, crafting table): a free one if there is any; else dig a soft block beside the
 * feet that has solid ground under it; else step a few blocks to each side and look again. One attempt at a free spot
 * was all there was, and stage 1 on seed 42 stopped at "could not place the furnace" boxed in by a tree.
 */
export async function findOrMakePlacementSpot(ctx: SkillContext, evidence: string[], exclude: (p: Vec3) => boolean = () => false): Promise<Spot | null> {
  const bot = ctx.bot;
  let spot = findSafePlacementSpot(bot, exclude);
  if (spot) return spot;
  const feet = bot.entity.position.floored();
  for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
    const cell = feet.offset(dx, 0, dz);
    const b: any = bot.blockAt(cell);
    const below: any = bot.blockAt(cell.offset(0, -1, 0));
    const pick = bot.inventory.items().some((i: any) => /_pickaxe$/.test(i.name));
    // Rock is dug even by hand (slow, and it drops nothing, but the room is what is wanted): with its pickaxe worn out,
    // stage 2 on seed 7 needed a table to craft a new one and had nowhere in a stone tunnel to put the table.
    if (!b || !(SOFT.test(b.name) || ROCK.test(b.name)) || below?.boundingBox !== 'block') continue;
    // Never open a cell beside a liquid: it would pour in where the station should go.
    if ([[1, 0, 0], [-1, 0, 0], [0, 0, 1], [0, 0, -1], [0, 1, 0]].some(([x, y, z]) => LIQUID.test((bot.blockAt(cell.offset(x, y, z)) as any)?.name ?? ''))) continue;
    if (pick && ROCK.test(b.name)) {
      const tool = bot.inventory.items().find((i: any) => /_pickaxe$/.test(i.name));
      if (tool) await bot.equip(tool, 'hand').catch(() => undefined);
    }
    try {
      await bot.dig(b, true);
      evidence.push(`dug the ${b.name} at ${cell} to make room for a station`);
    } catch {
      continue;
    }
    spot = findSafePlacementSpot(bot, exclude);
    if (spot) return spot;
  }
  for (const yaw of [0, Math.PI / 2, Math.PI, -Math.PI / 2]) {
    if (ctx.signal.aborted) return null;
    const start = bot.entity.position.clone();
    await bot.look(yaw, 0, true);
    bot.setControlState('forward', true);
    bot.setControlState('jump', true);
    await sleep(900);
    bot.clearControlStates();
    await sleep(200);
    if (bot.entity.position.distanceTo(start) < 1) continue;
    spot = findSafePlacementSpot(bot, exclude);
    if (spot) {
      evidence.push(`moved to ${bot.entity.position.floored()} to find room for a station`);
      return spot;
    }
  }
  return null;
}
