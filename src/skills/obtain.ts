import { z } from 'zod';
import type { Bot } from 'mineflayer';
import { FailureCause, runSkill, SkillContext, SkillDefinition, SkillOutcome, SkillResult } from './contract.js';
import { waysToGet } from '../brain/requirements.js';
import { toolPlanFor, blockRequiresTool, minimumTool } from '../knowledge/harvest.js';
import { craftSkill } from './craft.js';
import { mineSkill } from './mine.js';
import { chopTreeSkill } from './chop_tree.js';
import { burnTicks, useStationSkill } from './use_station.js';
import { branchMineForOre, deepTargetY, descendSkill, descentTarget, oreRetryY } from './descend.js';
import { compass, exploreForSkill, nearestBiomeXZ, walkXZ } from './explore_for.js';
import { mobsDropping, huntSkill } from './hunt.js';
import { buildBlazeBunker } from './blaze_spawner.js';
import { buildEndermanRoof, findNearestWarpedFloorTarget, needsClimbToWarpedFloor } from './enderman_farm.js';
import { pillarUp } from './pillar.js';
import { findReusableTrackedStation, PortableStationKind, recoverTrackedStation } from './station_tracker.js';
import { restSkill } from './rest.js';
import { Vec3 } from 'vec3';
import { goTo, setAllowPillar, sleep } from './world.js';
import { goals } from 'mineflayer-pathfinder';
import { castObsidian } from './obsidian.js';
import { FluidBlockAt, fluidAimPoint } from './fluid_aim.js';
import { BlockAtFn, atSurface, digStairsUp, equipFastest, leaveWater, skyAbove, tunnelToward } from './dig_stairs.js';
import { bestWeaponInHand, HOSTILE, suspendLedgeStop } from '../reflexes/guard.js';
import { body } from '../reflexes/body.js';
import { placeSkill } from './place.js';
import { bagCounts } from './store.js';
import { BRIDGE_BLOCKS, bridgeToward, pickBridgeBlock } from './void_bridge.js';
import { dropJunk, JUNK_KEEP } from './junk.js';
import { pickUpDrops } from './collect_drops.js';
import { shelterSkill } from './shelter.js';
import { craftableBedColor, trySleepThroughNight } from './sleep.js';
import { eatSkill } from './eat.js';
import { techniquePillarUp } from '../actions/techniques.js';
import { chooseOption, heldCount as held, isCraftOnlyWood, isLog, minedDeep, woodOf } from './obtain_deps.js';
import { ensureObtainTable } from './obtain_stations.js';
import {
  COOKED_FROM,
  COOKED_MEATS,
  FOOD_WALKS,
  foodFor,
  herdsNear,
  HUNT_RADIUS,
  MEALS,
  mushroomPairCap,
  RAW_FROM,
  RAW_MEATS,
  shouldSearchOverworldMushrooms,
} from './obtain_food.js';
export {
  COOKED_FROM,
  COOKED_MEATS,
  foodFor,
  herdsNear,
  isCraftOnlyWood,
  MEALS,
  minedDeep,
  mushroomPairCap,
  RAW_MEATS,
  shouldSearchOverworldMushrooms,
  woodOf,
};
/** Empty space: caves are full of cave_air, not air (casting found no pit cell in a cave on seed 7 for that). */
const AIR_LIKE = /^(air|cave_air|void_air)$/;

/**
 * obtain: get `count` more of any item, by whatever route the game data offers: chop, craft, smelt or mine,
 * getting the ingredients, tools, fuel and stations along the way (ROADMAP.md Phase 3, CAPABILITIES.md 11).
 *
 * It is the old code planner rebuilt on the skill contract: every step it takes is an ordinary skill, so every
 * step verifies itself. It returns to the LLM at the first real choice instead of guessing: an item that only
 * comes from mobs, chests or trading, or a step that failed in a way it cannot fix.
 */

const Args = z.object({
  item: z.string().min(1).transform((s) => s.replace(/^minecraft:/, '')),
  count: z.number().int().min(1).max(512).default(1),
});
type ObtainArgs = z.infer<typeof Args>;

const MAX_DEPTH = 12;
const MAX_STEPS = 64;
const FUELS = ['coal', 'charcoal', 'coal_block', 'lava_bucket', 'dried_kelp_block'];
/** Burnable things not kept for their use: blaze rods, tables, and chests are never spent as furnace fuel. */
const KEPT_BURNABLE = new Set(['blaze_rod', 'crafting_table', 'chest', 'trapped_chest', 'bookshelf']);

interface Job {
  ctx: SkillContext;
  steps: number;
  evidence: string[];
  /** Items being obtained higher up the chain, to stop cycles (planks -> logs -> ... -> planks). */
  stack: string[];
  /** The surface has been searched for lava once already in this job. */
  searchedSurfaceLava?: boolean;
  /** Food has been gathered for hunger once already in this job. */
  feeding?: boolean;
}

class ObtainStop extends Error {
  constructor(message: string, readonly cause: FailureCause, readonly fix?: string) {
    super(message);
  }
}

async function step(job: Job, label: string, def: SkillDefinition, args: Record<string, unknown>): Promise<SkillResult> {
  if (++job.steps > MAX_STEPS) throw new ObtainStop(`Gave up after ${MAX_STEPS} sub-steps.`, 'no_progress', 'split the task or choose a different route');
  if (job.ctx.signal.aborted) throw new ObtainStop('Cancelled.', 'interrupted');
  job.ctx.log(`[obtain] ${'  '.repeat(job.stack.length)}${label}: ${def.name} ${JSON.stringify(args)}`);
  let r = await runSkill(def, job.ctx, args);
  // A full bag: drop the junk and try once more. Seed 7's stage 3 carried 448 cobbled deepslate, 256 cobblestone and 124
  // tuff, the bag filled during a step, and the logs for its flint and steel's sticks had no room.
  if (r.cause === 'inventory_full' && !job.ctx.signal.aborted) {
    const keep = [...job.stack, 'diamond', 'stick', 'oak_planks', 'spruce_planks', 'birch_planks', 'dark_oak_planks', 'iron_ingot', 'blaze_rod', 'ender_pearl', 'obsidian'];
    const dropped = await dropJunk(job.ctx.bot, 36, keep);
    if (Object.keys(dropped).length) {
      job.evidence.push(`bag full: dropped ${Object.entries(dropped).map(([k, n]) => `${n} ${k}`).join(', ')}; trying again`);
      if (def.name === 'craft') {
        await pickUpDrops(job.ctx, {
          radius: 4,
          around: job.ctx.bot.entity.position,
          wanted: (n: string) => (!(n in JUNK_KEEP) && !/^(wooden|stone)_pickaxe$/.test(n)) || keep.includes(n),
          windowMs: 2500,
        }).catch(() => undefined);
      }
      r = await runSkill(def, job.ctx, args);
    }
  }
  job.evidence.push(`${def.name} ${JSON.stringify(args)} -> ${r.status}${r.cause ? ` (${r.cause})` : ''}`);
  // A failed step's own last few evidence lines, so a failure deep in a chain can be read from the plan's report.
  if (r.status === 'failed' || r.status === 'partial') for (const e of (r.evidence ?? []).slice(-4)) job.evidence.push(`  ${def.name}: ${e}`);
  if (r.status === 'interrupted') throw new ObtainStop('Cancelled.', 'interrupted');
  return r;
}

async function acquire(job: Job, item: string, count: number, alternatives?: string[]): Promise<void> {
  const bot = job.ctx.bot;
  const names = alternatives?.length ? alternatives : [item];
  const target = held(bot, names) + count;
  if (job.stack.includes(item)) throw new ObtainStop(`${item} needs itself further down the chain.`, 'invalid_args');
  if (job.stack.length >= MAX_DEPTH) throw new ObtainStop(`The chain for ${job.stack[0]} is deeper than ${MAX_DEPTH} steps.`, 'no_progress', 'obtain an intermediate item first');
  job.stack.push(item);
  // Hungry with nothing to eat: food before anything else (best effort, once per job). Stage 3 on seed 7 ate its four
  // cooked meat, starved to 1 health, and then fled a cave spider for 48 minutes with the skill unable to move.
  if ((bot.food ?? 20) <= 8 && !job.feeding && !job.stack.includes('food') && !bot.inventory.items().some((i) => COOKED_MEATS.includes(i.name) || /^(bread|baked_potato|cooked_|golden_carrot|apple|carrot|mushroom_stew)/.test(i.name))) {
    job.feeding = true;
    try {
      await acquireFood(job, 3);
      job.evidence.push('hungry with no food: gathered some first');
    } catch (err) {
      if (err instanceof ObtainStop && err.cause === 'interrupted') throw err;
      job.evidence.push(`hungry with no food, and gathering some failed: ${(err as Error).message}`);
    }
  }
  // Room in the bag first: digging fills it with stone, and a full bag picks up nothing (seed 42 cast ten obsidian and
  // then could not take one gravel for flint).
  // Never what is being fetched, or anything further up the chain (a furnace wanted its cobbled deepslate).
  const dropped = await dropJunk(bot, 8, [item, ...names, ...job.stack]);
  if (Object.keys(dropped).length) job.evidence.push(`dropped junk to make room: ${Object.entries(dropped).map(([n, c]) => `${c} ${n}`).join(', ')}`);
  try {
    for (let rounds = 0; held(bot, names) < target; rounds++) {
      if (rounds > 12) throw new ObtainStop(`Could not get ${count} ${item} after several rounds.`, 'no_progress');
      const need = target - held(bot, names);

      // Logs come from trees.
      if (names.every(isLog) || isLog(item)) {
        // Several names of one wood (birch log, birch wood, stripped birch log) still mean that wood: chopping any tree
        // for them got oak, which never counted, round after round (stage 1 on seed 20261109).
        const woods = new Set(names.map(woodOf));
        const oneWood = woods.size === 1 ? [...woods][0] : null;
        const plainLog = oneWood ? names.find((n) => n === `${oneWood}_log` || n === `${oneWood}_stem`) ?? `${oneWood}_log` : null;
        const chopArgs = names.length > 1 ? (plainLog ? { count: need, log: plainLog } : { count: need }) : { count: need, log: item };
        let r = await step(job, `${need} ${item}`, chopTreeSkill, chopArgs);
        // Deep underground (stage 2 on seed 20261109 needed one more stick at y -18 and the only tree it knew of stood in
        // a cave it could not reach): dig stairs up to the open sky, then chop.
        const feet = () => ({ x: Math.floor(bot.entity.position.x), y: Math.floor(bot.entity.position.y), z: Math.floor(bot.entity.position.z) });
        const blockAtC = (x: number, y: number, z: number) => bot.blockAt(new Vec3(x, y, z)) as any;
        if (r.status === 'failed' && (r.cause === 'unreachable' || r.cause === 'not_found_nearby' || r.cause === 'no_progress') && bot.game?.dimension?.includes('overworld') !== false && !atSurface(blockAtC, feet())) {
          await leaveWater(job.ctx);
          for (const [dx, dz] of [[1, 0], [0, 1], [-1, 0], [0, -1]]) {
            if (atSurface(blockAtC, feet()) || job.ctx.signal.aborted) break;
            const up = await digStairsUp(job.ctx, { x: bot.entity.position.x + dx * 64, z: bot.entity.position.z + dz * 64 }, 200, true);
            job.evidence.push(`dug stairs up toward the sky for trees: ${up.stop} after ${up.steps} steps${up.detail ? ` (${up.detail})` : ''}, now at y ${feet().y}`);
          }
          r = await step(job, `${need} ${item}`, chopTreeSkill, chopArgs);
        }
        if (r.status === 'failed' && r.cause === 'not_found_nearby') {
          // No tree within reach: go looking for one, then chop again.
          const found = await step(job, `find ${item}`, exploreForSkill, { target: names.length > 1 ? 'logs' : item });
          if (found.status === 'failed') throw new ObtainStop(`No trees within reach and the search failed: ${found.message}`, found.cause ?? 'not_found_nearby', found.fix);
          r = await step(job, `${need} ${item}`, chopTreeSkill, chopArgs);
        }
        if (r.status === 'failed') throw new ObtainStop(`Could not chop logs: ${r.message}`, r.cause ?? 'unknown', r.fix);
        continue;
      }

      // Obsidian: cast from lava and water (natural obsidian lies by lava, which mine refuses, and no recipe makes it).
      if (item === 'obsidian') {
        if (!held(bot, ['diamond_pickaxe', 'netherite_pickaxe'])) await acquire(job, 'diamond_pickaxe', 1);
        // The empty bucket first, the water last: the stage 3 run poured its water out on a fire while it mined the
        // iron for the second bucket, and reached the casting with two empty ones.
        if (!held(bot, ['bucket', 'lava_bucket']) || (!held(bot, ['water_bucket']) && held(bot, ['bucket']) < 2)) await acquire(job, 'bucket', 1);
        if (!held(bot, ['water_bucket'])) await acquire(job, 'water_bucket', 1);
        let r = await castObsidian(job.ctx, need, job.evidence);
        if (r.stop === 'no_tools' && r.made < need) {
          // Lost a tool on the way (pickaxe broke or water used on a fire): get it back and cast again.
          if (!held(bot, ['diamond_pickaxe', 'netherite_pickaxe'])) await acquire(job, 'diamond_pickaxe', 1);
          if (!held(bot, ['water_bucket'])) await acquire(job, 'water_bucket', 1);
          if (!held(bot, ['bucket', 'lava_bucket'])) await acquire(job, 'bucket', 1);
          r = await castObsidian(job.ctx, need - r.made, job.evidence);
        }
        job.ctx.log(`[obtain] cast ${r.made} obsidian (${r.stop}${r.detail ? `: ${r.detail}` : ''})`);
        // No lava, or none of it reachable or fillable (stage 3 on seed 20261109 cast one from a small pool, then every
        // source in sight was out of reach): lava is plentiful deep down; go there and cast on.
        const lavaShort = r.stop === 'no_lava' || r.stop === 'no_pit' || (r.stop === 'failed' && /no lava came|within reach of the lava/.test(r.detail ?? ''));
        // First look for lava on the surface (pools are common there): every way down from seed 20261109's start ran
        // into an underground lake, three runs in a row.
        if (lavaShort && !job.searchedSurfaceLava) {
          job.searchedSurfaceLava = true;
          // Up to the open sky first: the search walks the surface.
          const ft = () => ({ x: Math.floor(bot.entity.position.x), y: Math.floor(bot.entity.position.y), z: Math.floor(bot.entity.position.z) });
          const at = (x: number, y: number, z: number) => bot.blockAt(new Vec3(x, y, z)) as any;
          await leaveWater(job.ctx);
          for (const [dx, dz] of [[1, 0], [0, 1], [-1, 0], [0, -1]]) {
            if (atSurface(at, ft()) || job.ctx.signal.aborted) break;
            const up = await digStairsUp(job.ctx, { x: bot.entity.position.x + dx * 64, z: bot.entity.position.z + dz * 64 }, 200, true);
            job.evidence.push(`dug stairs up to look for lava on the surface: ${up.stop} after ${up.steps} steps, now at y ${ft().y}`);
          }
          const found = await step(job, 'find lava on the surface', exploreForSkill, { target: 'lava', maxDistance: 384 });
          if (found.status === 'done') continue;
        }
        if (lavaShort && Math.floor(bot.entity.position.y) > -48) {
          // Off wet ground first: at y 16 on seed 20261109 liquid beside every way down refused the stairs and the slant.
          await leaveWater(job.ctx);
          let down = await step(job, 'dig down to y -54 for lava', descendSkill, { y: -54, useBest: true });
          // Refused here (on seed 20261109 the bot floated over an underground lake at y 16): try other spots further off.
          for (const [dx, dz] of [[32, 0], [-32, 0], [0, 32], [0, -32]]) {
            if (down.status === 'done' || Math.floor(bot.entity.position.y) <= -48 || job.ctx.signal.aborted) break;
            const w = await walkXZ(job.ctx, { walked: 0, last: null }, bot.entity.position.x + dx, bot.entity.position.z + dz, 3, () => false);
            job.evidence.push(`moved ${dx} ${dz} to dig down elsewhere: ${w}`);
            await leaveWater(job.ctx);
            down = await step(job, 'dig down to y -54 for lava', descendSkill, { y: -54, useBest: true });
          }
          if (down.status !== 'done') {
            // The staircase refused (liquid or drops on every side at y 16 on seed 20261109): tunnel down on the slant.
            await leaveWater(job.ctx);
            const y0 = Math.floor(bot.entity.position.y);
            const t = await tunnelToward(job.ctx, { x: Math.floor(bot.entity.position.x) + 80, y: -54, z: Math.floor(bot.entity.position.z) }, 2, (y0 + 54) * 2 + 10);
            job.evidence.push(`tunnelled down on the slant for lava: ${t.stop} after ${t.steps} steps, y ${y0} -> ${Math.floor(bot.entity.position.y)}`);
            if (Math.floor(bot.entity.position.y) > Math.min(y0 - 8, -30)) throw new ObtainStop(`No lava within reach to cast obsidian, and digging down failed: ${down.message}`, 'not_found_nearby');
          }
          continue;
        }
        if (r.made === 0 && r.stop !== 'done') throw new ObtainStop(`Could not cast obsidian: ${r.stop}${r.detail ? ` (${r.detail})` : ''}.`, r.stop === 'no_tools' ? 'missing_item' : 'no_progress');
        continue;
      }

      // A water or lava bucket: an empty bucket filled at a source block (no recipe makes one).
      const fluid = FILLS[item];
      if (fluid) {
        if (held(bot, ['bucket']) < 1) await acquire(job, 'bucket', 1);
        await viaFilling(job, item, fluid);
        continue;
      }

      const target1 = alternatives?.length ? chooseOption(bot, alternatives) : item;
      const ways = waysToGet(target1);
      const craft = ways.find((w) => w.kind === 'craft' && !w.inputs.some((i) => names.includes(i.item)));
      const smelt = ways.find((w) => w.kind === 'smelt' && (w.station === 'furnace' || w.station === 'smoker' || w.station === 'blast_furnace'));
      const mine = ways.find((w) => w.kind === 'mine');
      const first = ways[0];

      if (first?.kind === 'mine' || (!craft && !smelt && mine)) {
        await viaMining(job, target1, need, mine as Extract<typeof first, { kind: 'mine' }>);
      } else if (craft && (first?.kind === 'craft' || !smelt)) {
        await viaCrafting(job, target1, need, craft as any);
      } else if (smelt) {
        await viaSmelting(job, target1, need, smelt as any);
      } else if (mine) {
        await viaMining(job, target1, need, mine as any);
      } else {
        const drop = ways.find((w) => w.kind === 'drop');
        const loot = ways.find((w) => w.kind === 'loot');
        // Raw meat, leather, feathers, wool from farm animals; ender pearls, blaze rods, string, bones from mobs: hunt them.
        if (drop && drop.kind === 'drop' && mobsDropping(target1).length) {
          await viaHunting(job, target1, need);
          continue;
        }
        const where = drop && drop.kind === 'drop' ? `it drops from ${drop.entities.slice(0, 4).join(', ')}` : loot && loot.kind === 'loot' ? `it is found in ${loot.tables.slice(0, 3).join(', ')}` : 'there is no known way to get it';
        throw new ObtainStop(`${target1} cannot be crafted, smelted or mined: ${where}.`, 'not_found_nearby', drop && drop.kind === 'drop' ? `hunt ${drop.entities[0]}` : undefined);
      }
    }
  } finally {
    job.stack.pop();
  }
}

/** The lowest a Nether tunnel heads for, clear of the lava sea. */
const NETHER_SAFE_Y = 40;

/**
 * Returns the floor Y of the nearest valid Enderman on a different Nether shelf (>= minY and <= maxY) when the bot is
 * stuck on an empty shelf with endermen 5+ blocks below (seed 42 y=65 above y=42-56) or above (seed 20261109 y=34 below y=46-69).
 */
export function pillarFallbackHeight(
  botY: number,
  floorY: number,
  stairSteps: number,
  hasBlocks: boolean,
  headroomOpen: boolean,
): number {
  if (stairSteps > 0 || !hasBlocks || !headroomOpen) return 0;
  const gap = Math.ceil(floorY - botY);
  if (gap <= 4) return 0;
  return Math.min(12, gap);
}

/**
 * Chooses the target Y floor while hunting Endermen in a warped forest.
 * Stays on the bot's current elevation whenever Endermen are already nearby at the same level (`|dy| <= 4`)
 * so the bot never climbs away to an empty upper warped_nylium shelf (`y=70`/`y=79`).
 */
export function pickEndermanTargetFloorY(
  entities: Iterable<any>,
  botPos: { x: number; y: number; z: number },
  nyliumFloorY: number | null,
  minY = NETHER_SAFE_Y,
  maxHoriz = 36,
): number | null {
  const by = Math.floor(botPos.y);
  let hasSameLevel = false;
  for (const e of entities) {
    if (e?.name !== 'enderman' || e.isValid === false || !e.position) continue;
    const hd = Math.hypot(e.position.x - botPos.x, e.position.z - botPos.z);
    if (hd > maxHoriz) continue;
    if (Math.abs(Math.floor(e.position.y) - by) <= 4) {
      hasSameLevel = true;
      break;
    }
  }
  if (hasSameLevel) return by;
  const maxReachY = Math.min(90, by + 16);
  const mobFloorY = nearestEndermanFloorY(entities, botPos, minY, 48, maxReachY);
  return mobFloorY ?? (nyliumFloorY !== null && nyliumFloorY <= maxReachY ? nyliumFloorY : null);
}

export function nearestEndermanFloorY(
  entities: Iterable<any>,
  botPos: { x: number; y: number; z: number },
  minY = NETHER_SAFE_Y,
  maxHoriz = 48,
  maxY = 105,
): number | null {
  let bestD = Infinity;
  let bestY: number | null = null;
  const by = Math.floor(botPos.y);
  for (const e of entities) {
    if (e?.name !== 'enderman' || e.isValid === false || !e.position) continue;
    const ey = Math.floor(e.position.y);
    if (ey < minY || ey > maxY || Math.abs(ey - by) < 5) continue;
    const hd = Math.hypot(e.position.x - botPos.x, e.position.z - botPos.z);
    if (hd > maxHoriz || hd >= bestD) continue;
    bestD = hd;
    bestY = ey;
  }
  return bestY;
}

/** Endermen and spiders come out at overworld night: wait for dusk when none is already nearby. */
export function shouldWaitOverworldDusk(item: string, dimension: string, targetMobVisible: boolean): boolean {
  if (!dimension.includes('overworld')) return false;
  if (item === 'ender_pearl') return true;
  return item === 'string' && !targetMobVisible;
}

async function cookHeldRawMeats(job: Job, target: number): Promise<void> {
  const bot = job.ctx.bot;
  for (const [kind, rawName] of Object.entries(RAW_FROM)) {
    const rawHeld = held(bot, [rawName]);
    if (rawHeld <= 0 || held(bot, MEALS) >= target) continue;
    // Cook what is held; a shortfall here (a piece eaten meanwhile, no more of that animal about) is not the end of
    // the food: on seed 42 cooking fell through to hunting a cow that was not there and stopped the whole step.
    try {
      await acquire(job, COOKED_FROM[kind], Math.min(rawHeld, target - held(bot, MEALS)));
    } catch (err) {
      if (!(err instanceof ObtainStop) || err.cause === 'interrupted') throw err;
      job.evidence.push(`cooking ${rawName} stopped short: ${err.message}`);
    }
  }
}

async function acquireFood(job: Job, count: number): Promise<void> {
  const bot = job.ctx.bot;
  const target = held(bot, MEALS) + count;
  let walks = 0;
  const exhausted = new Set<string>();
  // Animals are hunted by day: at night stage 5 on seed 42 went out for food and was killed by a witch, then a spider.
  // Shelter until morning first.
  const waitOverworldMorning = async (reason: string): Promise<'slept' | 'done' | 'failed' | 'partial' | 'interrupted'> => {
    const color = craftableBedColor(bagCounts(bot));
    if (color && !job.ctx.signal.aborted) {
      await acquire(job, `${color}_bed`, 1).catch(() => undefined);
    }
    if (await trySleepThroughNight(job.ctx, job.evidence)) return 'slept';
    let sh = await step(job, reason, shelterSkill, { until: 'morning' });
    if (reason.startsWith('shelter until morning before hunting') && sh.status !== 'done' && !job.ctx.signal.aborted) {
      const me = bot.entity.position;
      for (const [dx, dz] of [[5, 0], [-5, 0], [0, 5], [0, -5]]) {
        const g = await goTo(job.ctx, new goals.GoalNear(Math.floor(me.x) + dx, Math.floor(me.y), Math.floor(me.z) + dz, 1), () => 0, 8000, true);
        if (g.ok) break;
      }
      sh = await step(job, 'shelter until morning, a few blocks off', shelterSkill, { until: 'morning' });
    }
    return sh.status === 'done' ? 'done' : sh.status === 'interrupted' ? 'interrupted' : sh.status === 'partial' ? 'partial' : 'failed';
  };
  const tod = ((bot as any).time?.timeOfDay ?? 0) % 24000;
  if (String((bot as any).game?.dimension ?? '').includes('overworld') && tod >= 13000 && tod <= 23000) {
    const st = await waitOverworldMorning('shelter until morning before hunting');
    job.evidence.push(`night (time ${tod}): rested until morning: ${st}`);
    const night = ((bot as any).time?.timeOfDay ?? 0) % 24000;
    if (st !== 'done' && st !== 'slept' && night >= 13000 && night <= 23000 && held(bot, MEALS) > 0) {
      throw new ObtainStop(`It is night, the shelter failed (${st}), and the bot has ${held(bot, MEALS)} meal(s): not hunting in the dark.`, 'too_dangerous', 'hunt by day');
    }
  }
  // Animals are on the surface: from a hole at y 49 the chase found no path, and seed 7 stood still through six
  // 25 s attempts at sheep above it. Dig up to the open sky first.
  const feet = () => ({ x: Math.floor(bot.entity.position.x), y: Math.floor(bot.entity.position.y), z: Math.floor(bot.entity.position.z) });
  const blockAtC = (x: number, y: number, z: number) => bot.blockAt(new Vec3(x, y, z)) as any;
  if ((bot.game as any)?.dimension?.includes('overworld') !== false && !skyAbove(blockAtC, feet())) {
    await leaveWater(job.ctx);
    // Off the portal first: standing in it, every way up began with its blocks over the head (unbreakable), and seed
    // 42's stage 5 never left its portal at y 58 under rock to look for animals.
    const portalNear = () => Boolean(bot.findBlock({ matching: (b: any) => b.name === 'nether_portal', maxDistance: 2 }));
    if (portalNear()) {
      const me = bot.entity.position.clone();
      for (const [dx, dz] of [[0, 3], [0, -3], [3, 0], [-3, 0], [0, 5], [0, -5], [5, 0], [-5, 0]]) {
        if (!portalNear() || job.ctx.signal.aborted) break;
        await goTo(job.ctx, new goals.GoalNear(Math.floor(me.x) + dx, Math.floor(me.y), Math.floor(me.z) + dz, 1), () => 0, 6000, true);
      }
      job.evidence.push(`stepped off the portal before climbing: ${portalNear() ? 'still beside it' : 'clear of it'}`);
    }
    for (const [dx, dz] of [[1, 0], [0, 1], [-1, 0], [0, -1]]) {
      if (skyAbove(blockAtC, feet()) || job.ctx.signal.aborted) break;
      const up = await digStairsUp(job.ctx, { x: bot.entity.position.x + dx * 64, z: bot.entity.position.z + dz * 64 }, 200, true);
      job.evidence.push(`dug stairs up to the sky for animals: ${up.stop} after ${up.steps} steps, now at y ${feet().y}${up.detail ? ` (${up.detail})` : ''}`);
    }
  }
  for (let round = 0; round < 12 && held(bot, MEALS) + held(bot, RAW_MEATS) < target; round++) {
    if (job.ctx.signal.aborted) throw new ObtainStop('Interrupted.', 'interrupted');
    // Night fell while gathering (eight meals take a while): shelter until morning before going on. Seed 42's stage 5
    // was shot by a skeleton walking out for animals after dark.
    const todNow = ((bot as any).time?.timeOfDay ?? 0) % 24000;
    if (round > 0 && String((bot as any).game?.dimension ?? '').includes('overworld') && todNow >= 13000 && todNow <= 23000) {
      await cookHeldRawMeats(job, target);
      if (held(bot, MEALS) >= target) break;
      const st = await waitOverworldMorning('shelter until morning, night fell while gathering food');
      job.evidence.push(`night fell while gathering food (time ${todNow}): rested: ${st}`);
      if (st !== 'done' && st !== 'slept' && held(bot, MEALS) > 0) break;
    }
    const left = target - held(bot, MEALS) - held(bot, RAW_MEATS);
    if (left <= 0) break;
    // Within hunt's own search radius: counted out to 64 the herd looked bigger than hunt would touch, and it refused.
    const spareable = () => Object.entries(herdsNear(bot, HUNT_RADIUS)).filter(([k, n]) => n > 0 && !exhausted.has(k)).sort((a, b) => b[1] - a[1]);
    const best = spareable()[0];
    if (!best) {
      // Walking out from under rock goes through caves: seed 7 did that at night after its climb stopped at y 54, fell
      // 29 blocks and was shot dead with its whole kit. Without open sky, take only what is near.
      if (walks >= FOOD_WALKS.length || !skyAbove(blockAtC, feet())) {
        if (walks < FOOD_WALKS.length) job.evidence.push(`still under rock at y ${feet().y}: not walking out through caves for animals`);
        break;
      }
      const [dx, dz] = FOOD_WALKS[walks++];
      const w = await walkXZ(job.ctx, { walked: 0, last: null }, bot.entity.position.x + dx, bot.entity.position.z + dz, 4, () => Object.entries(herdsNear(bot, HUNT_RADIUS)).some(([k, n]) => n > 0 && !exhausted.has(k)));
      job.evidence.push(`no farm animals to spare in sight; walked out ${dx} ${dz}: ${w}`);
      exhausted.clear();
      continue;
    }
    const [kind, n] = best;
    // Nothing spared: the bot's food comes first. Leaving one alive, hunt counted the spared ones within 32 blocks of a
    // herd that scattered as it was chased, and spent 164 s on seed 7 killing none.
    const kills = Math.min(left, n);
    const rawBefore = held(bot, [RAW_FROM[kind]]);
    const r = await step(job, `${kills} ${kind}`, huntSkill, { animal: kind, count: kills, spare: 0 });
    if (held(bot, [RAW_FROM[kind]]) <= rawBefore) {
      exhausted.add(kind);
      job.evidence.push(`hunting ${kind} gave no ${RAW_FROM[kind]}: ${r.message}`);
    }
  }
  await cookHeldRawMeats(job, target);
  // No animals to be had (the Nether has none; seed 42's overworld had none near the portal): mushroom stew. In the
  // Nether go and find the mushrooms (stage 5 on seed 42 set off with food at 1, starved down to 4.5 health and died in
  // lava); in the overworld only when both are in sight, as they grow in the dark.
  const mushroomsNear = () => ['brown_mushroom', 'red_mushroom'].every((m) => bot.findBlock({ matching: (b: any) => b.name === m, maxDistance: 48 }));
  const anyMushroomNear = () => ['brown_mushroom', 'red_mushroom'].some((m) => bot.findBlock({ matching: (b: any) => b.name === m, maxDistance: 48 }));
  const inNether = String((bot as any).game?.dimension ?? '').includes('nether');
  const short = target - held(bot, MEALS);
  // In the overworld by day too, once the animals are gone: seed 42's dark oak forest gave one cow in eight meals, and
  // its stage 5 went into the Nether on 1 health with nothing to eat. Dark forests grow mushrooms on the floor.
  const todF = ((bot as any).time?.timeOfDay ?? 0) % 24000;
  const dayOverworld = !inNether && String((bot as any).game?.dimension ?? '').includes('overworld') && (todF < 12500 || todF > 23500);
  if (short > 0 && !job.ctx.signal.aborted && shouldSearchOverworldMushrooms(inNether, mushroomsNear(), anyMushroomNear(), held(bot, MEALS), dayOverworld)) {
    try {
      const firstM = held(bot, ['red_mushroom']) > held(bot, ['brown_mushroom']) ? 'red_mushroom' : 'brown_mushroom';
      const secondM = firstM === 'brown_mushroom' ? 'red_mushroom' : 'brown_mushroom';
      if (held(bot, [firstM]) < short) await acquire(job, firstM, short - held(bot, [firstM]));
      const cap2 = mushroomPairCap(short, held(bot, [firstM]));
      if (cap2 > held(bot, [secondM])) await acquire(job, secondM, cap2 - held(bot, [secondM]));
    } catch (err) {
      if (!(err instanceof ObtainStop) || err.cause === 'interrupted') throw err;
      job.evidence.push(`mushroom foraging fell short: ${err.message}`);
    }
    try {
      const pairs = Math.min(target - held(bot, MEALS), held(bot, ['brown_mushroom']), held(bot, ['red_mushroom']));
      for (let i = 0; i < pairs && !job.ctx.signal.aborted; i++) {
        await acquire(job, 'mushroom_stew', 1);
        job.evidence.push('no animals: made a mushroom stew');
      }
    } catch (err) {
      if (!(err instanceof ObtainStop) || err.cause === 'interrupted') throw err;
      job.evidence.push(`mushroom stew fell short: ${err.message}`);
    }
  }
  if (held(bot, MEALS) < target) throw new ObtainStop(`Could only make ${Math.max(0, count - (target - held(bot, MEALS)))} of ${count} cooked meat: not enough farm animals found.`, 'not_found_nearby', 'look for animals further off');
}

/** Buckets filled at a source block, by the fluid they take. */
export const FILLS: Record<string, string> = { water_bucket: 'water', lava_bucket: 'lava' };

/**
 * Source blocks (level 0) of `fluid` within `radius`, best first: those with open air above (a bucket fills only where
 * its aim reaches the surface; the stage 2 run aimed at an underground source through rock), then nearest.
 */
function findSources(bot: Bot, fluid: string, radius: number): Vec3[] {
  const id = (bot.registry as any).blocksByName?.[fluid]?.id;
  if (id === undefined) return [];
  const me = bot.entity.position;
  const open = (p: Vec3) => AIR_LIKE.test((bot.blockAt(p.offset(0, 1, 0)) as any)?.name ?? '');
  return (bot.findBlocks({ matching: (b: any) => b.type === id && (b.metadata ?? 0) === 0, maxDistance: radius, count: 64 }) as Vec3[]).sort((a, b) => Number(open(b)) - Number(open(a)) || a.distanceTo(me) - b.distanceTo(me));
}

/** Fills one empty bucket at a `fluid` source: walks beside it, aims where the line to it is clear, uses the bucket; tries up to six. */
async function viaFilling(job: Job, item: string, fluid: string): Promise<void> {
  const bot = job.ctx.bot;
  let sources = findSources(bot, fluid, 48);
  if (!sources.length) {
    const found = await step(job, `find ${fluid}`, exploreForSkill, { target: fluid });
    sources = findSources(bot, fluid, 48);
    if (!sources.length) throw new ObtainStop(`No ${fluid} source within reach to fill a bucket${found.status === 'failed' ? `: ${found.message}` : ''}.`, 'not_found_nearby', found.fix);
  }
  const before = held(bot, [item]);
  const blockAt: FluidBlockAt = (x, y, z) => bot.blockAt(new Vec3(x, y, z)) as any;
  const eye = () => bot.entity.position.offset(0, 1.62, 0);
  for (const src of sources.slice(0, 12)) {
    const surface = src.offset(0.5, 0.9, 0.5);
    // Stand beside it, never in it (lava), and close enough to reach.
    await goTo(job.ctx, new goals.GoalNear(src.x, src.y + 1, src.z, 2), () => eye().distanceTo(surface), 15000, true);
    // No path: dig a way to it (stage 2 on seed 7 could walk to none of six sources and said nothing of why).
    if (eye().distanceTo(surface) > 4.4 && fluid === 'water') {
      const t = await tunnelToward(job.ctx, { x: src.x, y: src.y + 1, z: src.z }, 2, 24);
      job.evidence.push(`no path to the ${fluid} at ${src}; dug toward it: ${t.stop} after ${t.steps} steps`);
    }
    if (eye().distanceTo(surface) > 4.4) {
      job.evidence.push(`could not get within reach of the ${fluid} at ${src} (${eye().distanceTo(surface).toFixed(1)} blocks off)`);
      continue;
    }
    // Aim at a part of it the line from the eye reaches before any rock: underground, the surface's middle was often
    // behind a ledge.
    let aim = fluidAimPoint(blockAt, eye(), src, fluid);
    if (!aim) {
      await goTo(job.ctx, new goals.GoalNear(src.x, src.y + 1, src.z, 1), () => eye().distanceTo(surface), 8000, true);
      aim = fluidAimPoint(blockAt, eye(), src, fluid);
    }
    if (!aim) {
      // A source in a recess under rock (cave water): open the block over it, then the one between it and the bot, so
      // the bucket can be aimed down at its surface.
      const me = bot.entity.position;
      const sx = Math.sign(Math.floor(me.x) - src.x);
      const sz = Math.sign(Math.floor(me.z) - src.z);
      for (const cell of [src.offset(0, 1, 0), src.offset(sx, 1, sz)]) {
        if (aim) break;
        const b = bot.blockAt(cell) as any;
        if (!b || b.boundingBox !== 'block' || /bedrock|obsidian|chest|furnace|crafting_table/.test(b.name) || eye().distanceTo(cell.offset(0.5, 0.5, 0.5)) > 4.4) continue;
        try {
          await equipFastest(bot, b);
          await bot.dig(b, true);
        } catch {
          continue;
        }
        aim = fluidAimPoint(blockAt, eye(), src, fluid);
      }
      if (aim) job.evidence.push(`opened the rock over the ${fluid} at ${src} to reach it`);
    }
    if (!aim) {
      job.evidence.push(`no clear line from the eye to the ${fluid} at ${src}; trying another`);
      continue;
    }
    const bucket = bot.inventory.items().find((i) => i.name === 'bucket');
    if (!bucket) throw new ObtainStop('No empty bucket to fill.', 'missing_item');
    await bot.equip(bucket, 'hand');
    for (let i = 0; i < 2 && held(bot, [item]) <= before; i++) {
      await bot.lookAt(aim, true);
      bot.activateItem();
      await sleep(300);
    }
    if (held(bot, [item]) > before) {
      job.ctx.log(`[obtain] filled a bucket with ${fluid} at ${src}`);
      return;
    }
    job.evidence.push(`the bucket did not fill at the ${fluid} at ${src} (eye ${eye().floored()}, aimed at ${aim.x.toFixed(2)} ${aim.y.toFixed(2)} ${aim.z.toFixed(2)}, block there now ${bot.blockAt(src)?.name}); trying another`);
  }
  throw new ObtainStop(`Tried up to twelve ${fluid} sources, but no ${item} came of it.`, 'server_rejected');
}

async function viaCrafting(job: Job, item: string, need: number, way: { station: string; makes: number; inputs: { item: string; count: number; options?: string[] }[] }): Promise<void> {
  const bot = job.ctx.bot;
  const times = Math.ceil(need / way.makes);
  // The station first: making a crafting table uses planks the recipe itself may need.
  // Reuses tracked/nearby stations before crafting duplicates (stage 2 on seed 7).
  const ensureTable = async () => {
    if (way.station !== 'crafting_table') return;
    await ensureObtainTable(bot, () => acquire(job, 'crafting_table', 1), 24);
  };
  await ensureTable();
  // Getting one ingredient can use up another (sticks are made from the planks the recipe also needs),
  // so check them all again until every one is held at once.
  for (let pass = 0; ; pass++) {
    await ensureTable();
    // One kind of an option must cover it: mineflayer crafts each recipe variant with a single plank kind, so 3 oak and
    // 3 birch planks made no shield ("missing birch_planks", stage 2 on seed 7).
    const heldOf = (input: { item: string; options?: string[] }) => (input.options && input.options.length > 1 ? Math.max(...input.options.map((o) => held(bot, [o]))) : held(bot, input.options ?? [input.item]));
    const short = way.inputs.filter((input) => heldOf(input) < input.count * times);
    if (!short.length) break;
    if (pass >= 4) throw new ObtainStop(`Could not hold all the ingredients for ${item} at once.`, 'no_progress');
    // Whatever is mined deep (diamonds) last: dug out first, the bot was left at y -18 needing one more stick, with the
    // only trees in reach in caves (stage 2, seeds 7 and 20261109).
    short.sort((a, b) => Number(minedDeep(a.item)) - Number(minedDeep(b.item)));
    for (const input of short) {
      const options = input.options ?? [input.item];
      if (options.length > 1) {
        // When any plank kind works and none has enough held logs yet, chop the nearest tree of any species once before committing to one plank variant.
        if (options.some((o) => o.endsWith('_planks'))) {
          const needCount = input.count * times;
          const anySatisfied = options.some((o) => {
            const log = waysToGet(o).find((w) => w.kind === 'craft')?.inputs[0]?.item;
            return held(bot, [o]) + (log ? held(bot, [log]) * 4 : 0) >= needCount;
          });
          if (!anySatisfied) {
            const logsNeed = Math.max(1, Math.ceil(needCount / 4));
            const chopped = await step(job, `${logsNeed} logs (any tree)`, chopTreeSkill, { count: logsNeed });
            if (chopped.status !== 'done' && !job.ctx.signal.aborted) {
              const feet = () => ({ x: Math.floor(bot.entity.position.x), y: Math.floor(bot.entity.position.y), z: Math.floor(bot.entity.position.z) });
              const blockAtC = (x: number, y: number, z: number) => bot.blockAt(new Vec3(x, y, z)) as any;
              if (bot.game?.dimension?.includes('overworld') !== false && !atSurface(blockAtC, feet())) {
                await leaveWater(job.ctx);
                for (const [dx, dz] of [[1, 0], [0, 1], [-1, 0], [0, -1]]) {
                  if (atSurface(blockAtC, feet()) || job.ctx.signal.aborted) break;
                  const up = await digStairsUp(job.ctx, { x: bot.entity.position.x + dx * 64, z: bot.entity.position.z + dz * 64 }, 200, true);
                  job.evidence.push(`dug stairs up toward the sky for planks: ${up.stop} after ${up.steps} steps${up.detail ? ` (${up.detail})` : ''}, now at y ${feet().y}`);
                }
              }
              const posBeforeExplore = bot.entity.position.clone();
              const found = await step(job, 'find trees', exploreForSkill, { target: 'logs' });
              if (found.status === 'done' && !job.ctx.signal.aborted) {
                // explore_for returns 'found' in 0s when the same unreachable tree is within 64m; step away before retrying.
                if (bot.entity.position.distanceTo(posBeforeExplore) < 3) {
                  for (const [ox, oz] of [[24, 0], [0, 24], [-24, 0], [0, -24]]) {
                    if (job.ctx.signal.aborted || bot.entity.position.distanceTo(posBeforeExplore) >= 3) break;
                    const tx = Math.floor(bot.entity.position.x + ox);
                    const tz = Math.floor(bot.entity.position.z + oz);
                    const moved = await goTo(job.ctx, new goals.GoalNearXZ(tx, tz, 4), () => Math.hypot(bot.entity.position.x - tx, bot.entity.position.z - tz), 10000, true).catch((e) => ({ ok: false, reason: 'error', detail: String(e) }));
                    if (!moved.ok) job.ctx.log?.(`[obtain] step-off toward (${tx},${tz}) failed: ${moved.reason}${moved.detail ? ` (${moved.detail})` : ''}`);
                  }
                }
                if (bot.entity.position.distanceTo(posBeforeExplore) < 3 && !job.ctx.signal.aborted) {
                  const targetY = feet().y + 6;
                  for (const [dx, dz] of [[1, 0], [0, 1], [-1, 0], [0, -1]]) {
                    if (feet().y >= targetY || job.ctx.signal.aborted) break;
                    const up = await digStairsUp(job.ctx, { x: bot.entity.position.x + dx * 24, z: bot.entity.position.z + dz * 24 }, 24, false, false, targetY);
                    job.evidence.push(`stair-escaped pinned spot: ${up.stop} after ${up.steps} steps, now at y ${feet().y}`);
                  }
                }
                if (bot.entity.position.distanceTo(posBeforeExplore) >= 3 && !job.ctx.signal.aborted) {
                  await step(job, `${logsNeed} logs (any tree)`, chopTreeSkill, { count: logsNeed });
                }
              }
            }
          }
        }
        // More of the kind held most, that kind alone; skip bark/stripped variants unless held, and fall back if a source runs out nearby.
        const gatherable = options.filter((o) => !isCraftOnlyWood(o) || held(bot, [o]) > 0);
        let remaining = gatherable.length ? [...gatherable] : [...options];
        while (remaining.length) {
          const kind = chooseOption(bot, remaining);
          const want = input.count * times - held(bot, [kind]);
          if (want <= 0) break;
          try {
            await acquire(job, kind, want);
            break;
          } catch (err) {
            if (!(err instanceof ObtainStop) || err.cause !== 'not_found_nearby') throw err;
            remaining = remaining.filter((o) => o !== kind);
            if (!remaining.length) throw err;
          }
        }
      } else {
        const want = input.count * times - held(bot, options);
        if (want > 0) await acquire(job, input.item, want);
      }
    }
  }
  let r = await step(job, `${need} ${item}`, craftSkill, { item, count: need });
  // A table "near" that could not be reached, and no wood to make one (stage 2 on seed 42): get a table, then again.
  if (r.status === 'failed' && (r.cause === 'missing_station' || r.cause === 'unreachable') && way.station === 'crafting_table' && held(bot, ['crafting_table']) === 0) {
    await acquire(job, 'crafting_table', 1);
    r = await step(job, `${need} ${item}`, craftSkill, { item, count: need });
  }
  if (r.status === 'failed') throw new ObtainStop(`Crafting ${item} failed: ${r.message}`, r.cause ?? 'unknown', r.fix);
}

async function viaSmelting(job: Job, item: string, need: number, way: { station: string; input: string; options?: string[] }): Promise<void> {
  const bot = job.ctx.bot;
  const inputs = way.options ?? [way.input];
  const have = held(bot, inputs);
  if (have < need) await acquire(job, inputs.length > 1 ? chooseOption(bot, inputs) : way.input, need - have, inputs.length > 1 ? inputs : undefined);
  // The station before the fuel: made after, the table and furnace used up the wood fetched to burn, and stage 2 on
  // seed 7 tried to cook three chickens on one stick.
  const station = way.station;
  const trackedStation = findReusableTrackedStation(bot, station as PortableStationKind, 96);
  let canReuseTracked = false;
  if (trackedStation && held(bot, [station]) === 0 && !job.ctx.signal.aborted) {
    if (bot.entity.position.distanceTo(trackedStation.pos) <= 24) {
      canReuseTracked = true;
    } else {
      const g = await goTo(job.ctx, new goals.GoalNear(trackedStation.pos.x, trackedStation.pos.y, trackedStation.pos.z, 2), () => bot.entity.position.distanceTo(trackedStation.pos), 15000, false);
      if (g.ok) {
        canReuseTracked = true;
        job.ctx.log(`[obtain] reusing tracked ${station} at ${trackedStation.pos.x},${trackedStation.pos.y},${trackedStation.pos.z} instead of crafting a duplicate`);
      } else {
        canReuseTracked = await recoverTrackedStation(job.ctx, trackedStation.pos, trackedStation.blockName, job.evidence).catch(() => false);
      }
    }
  }
  const stationNear = canReuseTracked || Boolean(bot.findBlock({ matching: (b: any) => b.name === station, maxDistance: 64 }));
  if (!stationNear && held(bot, [station]) === 0) await acquire(job, station, 1);
  const ensureSmeltFuel = async (wantItems: number): Promise<void> => {
    const coal = held(bot, FUELS);
    const wood = bot.inventory.items().filter((i) => !FUELS.includes(i.name) && !KEPT_BURNABLE.has(i.name)).reduce((a, i) => a + (i.count * burnTicks(i.name)) / 200, 0);
    if (coal * 8 + wood >= wantItems) return;
    const coalNeeded = Math.ceil((wantItems - wood) / 8);
    // No coal ore outside the overworld: the search for it in the Nether walked into lava. Burn wood there.
    const overworld = /overworld/.test(String((bot as any).game?.dimension ?? 'overworld'));
    try {
      if (!overworld) throw new ObtainStop('No coal outside the overworld.', 'not_found_nearby');
      await acquire(job, 'coal', Math.max(1, coalNeeded));
    } catch (err) {
      if (!(err instanceof ObtainStop) || err.cause === 'interrupted') throw err;
      // Logs burn whole, 1.5 items each.
      await acquire(job, 'oak_log', Math.max(1, Math.ceil((wantItems - wood) / 1.5)));
    }
  };
  // An adjacent lit furnace still holds remaining burn time from the previous batch (e.g. mixed raw meats).
  const litNear = Boolean(bot.findBlock({ matching: (b: any) => b.name === station && (b.getProperties?.()?.lit === true || b.getProperties?.()?.lit === 'true'), maxDistance: 12 }));
  if (!litNear) await ensureSmeltFuel(need);
  const input = held(bot, [way.input]) >= need ? way.input : inputs.find((i) => held(bot, [i]) > 0) ?? way.input;
  const outStart = held(bot, [item]);
  let r = await step(job, `${need} ${item}`, useStationSkill, { station, input, count: need });
  if (r.status === 'failed' && r.cause === 'missing_item' && litNear && !job.ctx.signal.aborted) {
    const leftNeed = Math.max(1, outStart + need - held(bot, [item]));
    await ensureSmeltFuel(leftNeed);
    r = await step(job, `${leftNeed} ${item}`, useStationSkill, { station, input, count: leftNeed });
  }
  // The station in sight is out of reach: make one to set down where the bot stands, and smelt there.
  // Any cause: the pathfinder giving up ("took too long to decide") came back as unknown (stage 2 on seed 7).
  if (r.status === 'failed' && /Could not reach/.test(r.message ?? '') && held(bot, [station]) === 0) {
    await ensureSmeltFuel(need);
    await acquire(job, station, 1);
    r = await step(job, `${need} ${item}`, useStationSkill, { station, input, count: need });
  }
  if (r.status === 'failed') throw new ObtainStop(`Smelting ${input} failed: ${r.message}`, r.cause ?? 'unknown', r.fix);
}

/**
 * A warped nylium block on the far side of the forest from the bot, along heading `walk` (turning a little more than a
 * third of a circle each walk), at least 12 blocks off; null when the forest does not reach that far that way.
 */
export function forestWalkTarget(bot: any, walk: number, minScore = 12): { x: number; z: number } | null {
  const id = bot.registry?.blocksByName?.warped_nylium?.id;
  if (id === undefined) return null;
  const me = bot.entity.position;
  const ang = walk * 2.4;
  const hx = Math.cos(ang);
  const hz = Math.sin(ang);
  let best: { x: number; z: number } | null = null;
  let score = minScore;
  // Scan past the nearest shelf (count 512 fills inside ~12 blocks on sloped terrain, leaving score > 12 empty).
  for (const p of bot.findBlocks({ matching: id, maxDistance: 64, count: 4096 }) as Array<{ x: number; z: number }>) {
    const s = (p.x - me.x) * hx + (p.z - me.z) * hz;
    if (s > score) {
      score = s;
      best = { x: p.x + 0.5, z: p.z + 0.5 };
    }
  }
  return best;
}

/** Try `forestWalkTarget` along `walk` first (preferring >= 24m walks out of tight shelves), then other headings. */
export function pickForestWalkTarget(bot: any, walk: number): { x: number; z: number } | null {
  for (const minScore of [24, 12]) {
    for (let offset = 0; offset < 12; offset++) {
      const target = forestWalkTarget(bot, (walk + offset) % 12, minScore);
      if (target) return target;
    }
  }
  return null;
}

/**
 * Standing Y (`nylium.y + 1`) on open `warped_nylium` near `(tx, tz)` with 3 blocks of air above so a 3-tall
 * enderman can stand there; null when none is found (keeps stage 5 from getting stranded at y=60 above warped shelves on seed 42).
 */
export function forestFloorY(bot: any, tx: number, tz: number, maxDist = 48): number | null {
  const id = bot.registry?.blocksByName?.warped_nylium?.id;
  if (id === undefined || typeof bot.findBlocks !== 'function') return null;
  const solid = (b: any) => Boolean(b && b.boundingBox === 'block');
  let bestY: number | null = null;
  let bestD = Infinity;
  for (const p of bot.findBlocks({ matching: id, maxDistance: maxDist, count: 2048 }) as Array<{ x: number; y: number; z: number }>) {
    if (typeof bot.blockAt === 'function') {
      if ([1, 2, 3].some((dy) => solid(bot.blockAt(new Vec3(p.x, p.y + dy, p.z))))) continue;
    }
    const d = Math.hypot(p.x + 0.5 - tx, p.z + 0.5 - tz);
    if (d < bestD) {
      bestD = d;
      bestY = p.y + 1;
    }
  }
  return bestY;
}

/**
 * Below `below` health, heal before going on: seal in for a minute and a half (mining netherrack for the walls first
 * when short of blocks in the Nether), then rest in the open if that did not do it. Travelling hurt killed seed
 * 20261109 on its way along the fortress (blazes, 8 health down to dead) and seed 42 on its way to the warped forest
 * (set alight on 6 health; water does not put fire out in the Nether).
 */
function hasEdibleFood(bot: Bot): boolean {
  return bot.inventory
    .items()
    .some((i) => COOKED_MEATS.includes(i.name) || /^(bread|baked_potato|cooked_|golden_carrot|golden_apple|enchanted_golden_apple|apple|carrot|mushroom_stew)/.test(i.name));
}

async function ensureNetherBlocks(job: Job, minCount: number, minHealth: number, label: string, maxDistance = 24): Promise<void> {
  const bot = job.ctx.bot;
  const blocks = ['cobblestone', 'netherrack', 'dirt', 'cobbled_deepslate', 'blackstone', 'soul_soil', 'basalt', 'soul_sand'];
  if (held(bot, blocks) >= minCount || (bot.health ?? 20) < minHealth || job.ctx.signal.aborted) return;
  await dropJunk(bot, 2, ['netherrack', 'cobblestone', 'cobbled_deepslate']).catch(() => undefined);
  const rackId = (bot.registry as any).blocksByName?.netherrack?.id;
  if (rackId === undefined || !bot.findBlock({ matching: rackId, maxDistance })) return;
  await step(job, label, mineSkill, { block: 'netherrack', count: minCount - held(bot, blocks), maxDistance }).catch((err: any) => {
    job.ctx.log(`[obtain] no netherrack (${label}): ${err?.message ?? err}`);
  });
}

async function tryEmergencyFood(job: Job): Promise<void> {
  const bot = job.ctx.bot;
  if (hasEdibleFood(bot) || (bot.health ?? 20) < 8 || job.ctx.signal.aborted) return;
  const rawNames = Object.values(RAW_FROM);
  if (held(bot, rawNames) > 0) {
    await cookHeldRawMeats(job, held(bot, MEALS) + 2);
    if (hasEdibleFood(bot)) return;
  }
  const nether = String((bot as any).game?.dimension ?? '').includes('nether');
  if (!nether || (held(bot, ['bowl']) < 1 && held(bot, [...Object.values(RAW_FROM)]) < 1 && held(bot, ['brown_mushroom', 'red_mushroom']) < 1)) return;
  for (const m of ['brown_mushroom', 'red_mushroom'] as const) {
    if (held(bot, [m]) >= 1 || job.ctx.signal.aborted) continue;
    const mId = (bot.registry as any).blocksByName?.[m]?.id;
    if (mId !== undefined && bot.findBlock({ matching: mId, maxDistance: 64 })) {
      await step(job, `2 ${m}`, mineSkill, { block: m, count: 2, maxDistance: 64 }).catch(() => undefined);
    }
  }
  if (held(bot, ['brown_mushroom']) >= 1 && held(bot, ['red_mushroom']) >= 1) {
    await acquire(job, 'mushroom_stew', Math.min(2, held(bot, ['brown_mushroom']), held(bot, ['red_mushroom']))).catch(() => undefined);
  }
}

async function healIfLow(job: Job, below: number, where: string): Promise<void> {
  const bot = job.ctx.bot;
  if ((bot.health ?? 20) >= below || job.ctx.signal.aborted) return;
  if ((bot.food ?? 20) < 18 && !hasEdibleFood(bot)) {
    if (held(bot, ['brown_mushroom']) >= 1 && held(bot, ['red_mushroom']) >= 1) {
      await acquire(job, 'mushroom_stew', 1).catch(() => undefined);
    }
    if (!hasEdibleFood(bot)) await tryEmergencyFood(job);
  }
  if ((bot.food ?? 20) < 18 && !hasEdibleFood(bot)) {
    if (outOfFoodToHeal(bot.health ?? 20, bot.food ?? 20)) {
      throw new ObtainStop(`Out of food to heal ${where} (health ${Math.round(bot.health ?? 0)}, food ${bot.food ?? 0}).`, 'missing_item', 'bring more cooked food before hunting');
    }
    job.evidence.push(`skipped healing ${where}: no edible food left (health ${Math.round(bot.health ?? 0)}, food ${bot.food ?? 0})`);
    return;
  }
  const nether = String((bot as any).game?.dimension ?? '').includes('nether');
  // In the Nether when not starving, seal inside a shelter BEFORE eating so ghast fireballs don't interrupt meals.
  if ((!nether || (bot.food ?? 20) < 12) && (bot.food ?? 20) < 20 && hasEdibleFood(bot)) {
    await runSkill(eatSkill, job.ctx, {});
  }
  if (nether) await ensureNetherBlocks(job, 16, 10, '16 netherrack');
  const sh = await runSkill(shelterSkill, job.ctx, { minutes: 2.5, untilHealth: below, open_after: true });
  let note = `shelter ${sh.status}`;
  if ((bot.health ?? 20) < below) {
    if ((bot.food ?? 20) < 20 && hasEdibleFood(bot)) {
      await runSkill(eatSkill, job.ctx, {});
    }
    if (outOfFoodToHeal(bot.health ?? 20, bot.food ?? 20) && !hasEdibleFood(bot)) {
      throw new ObtainStop(`Out of food to heal ${where} (health ${Math.round(bot.health ?? 0)}, food ${bot.food ?? 0}).`, 'missing_item', 'bring more cooked food before hunting');
    }
    const rest = await runSkill(restSkill, job.ctx, { health: 18, maxSec: 90 });
    note += `, ${rest.message}`;
    if ((bot.health ?? 20) < below && outOfFoodToHeal(bot.health ?? 20, bot.food ?? 20) && !hasEdibleFood(bot)) {
      throw new ObtainStop(`Out of food to heal ${where} (health ${Math.round(bot.health ?? 0)}, food ${bot.food ?? 0}).`, 'missing_item', 'bring more cooked food before hunting');
    }
  }
  job.evidence.push(`healed ${where}: ${note}; health ${Math.round(bot.health ?? 0)}`);
}

/**
 * True when a fortress-floor hop actually reached the brick target rather than returning an empty-path 'arrived'
 * dozens of blocks away. On seed 7 the pathfinder resolved arrived 30-51 blocks above the fortress, skipped
 * tunnelling down, and left the bot on the y=97 cliff where a ghast burned it.
 */
export function reachedFortressHop(goOk: boolean, distToTarget: number, maxDist = 5): boolean {
  return goOk && distToTarget <= maxDist;
}

/** How many disposable bridge blocks to mine before crossing open Nether space to a fortress (1.5x distance, clamped 48..128). */
export function fortressBridgeBlockTarget(distToFortress: number): number {
  return Math.min(128, Math.max(48, Math.ceil(distToFortress * 1.5)));
}

/**
 * Picks a straight cardinal waypoint when bridging across open Nether space to a fortress brick.
 * Traveling the longer horizontal axis first at current elevation avoids diagonal E/N bridge forks
 * from the same junction while still closing toward the target.
 */
export function fortressBridgeWaypoint(
  from: { x: number; y: number; z: number },
  target: { x: number; y: number; z: number },
  minSplit = 6,
): { x: number; y: number; z: number; axis: { dx: number; dz: number } } {
  const dx = target.x - from.x;
  const dz = target.z - from.z;
  const absX = Math.abs(dx);
  const absZ = Math.abs(dz);
  const nz = (n: number) => (n === 0 ? 0 : n);
  if (absX >= minSplit && absZ >= minSplit) {
    if (absX >= absZ) {
      return { x: Math.floor(target.x), y: Math.floor(from.y + 0.01), z: Math.floor(from.z), axis: { dx: nz(Math.sign(dx)) || 1, dz: 0 } };
    }
    return { x: Math.floor(from.x), y: Math.floor(from.y + 0.01), z: Math.floor(target.z), axis: { dx: 0, dz: nz(Math.sign(dz)) || 1 } };
  }
  const axis = absX >= absZ
    ? { dx: nz(Math.sign(dx)), dz: 0 }
    : { dx: 0, dz: nz(Math.sign(dz)) };
  return { x: target.x, y: target.y + 1, z: target.z, axis };
}

/** Picks the nearest unvisited open nether-brick floor within 64 blocks, widening to 128 when explore_for stopped outside 64 (seed 7 stopped 62m horizontal + 24m above). */
export function pickFortressHop(bot: Bot, brickId: number, seen: Vec3[]): Vec3 | null {
  const isFloor = (b: Vec3) =>
    AIR_LIKE.test(bot.blockAt(b.offset(0, 1, 0))?.name ?? '') &&
    AIR_LIKE.test(bot.blockAt(b.offset(0, 2, 0))?.name ?? '') &&
    b.y >= 36;
  const pickFrom = (radius: number): Vec3 | null => {
    const floors = ((bot.findBlocks({ matching: brickId, maxDistance: radius, count: 4000 }) as Vec3[]) ?? []).filter(isFloor);
    const hit = floors
      .map((b) => ({ b, d: Math.min(...seen.map((s) => s.distanceTo(b))) }))
      .filter((x) => x.d > 12)
      .sort((a, c) => a.b.distanceTo(bot.entity.position) - c.b.distanceTo(bot.entity.position))[0];
    return hit?.b ?? null;
  };
  return pickFrom(64) ?? pickFrom(128);
}

/** Picks a level fortress corridor floor 14-28 blocks from the spawner so healing retreat stays near spawner height instead of jumping off cliffs. */
export function pickSpawnerRetreat(bot: Bot, sp: Vec3, fortressPath: Vec3[]): { pos: Vec3; standingY: number } | null {
  const pathHit = fortressPath
    .filter((q) => q.distanceTo(sp) >= 14 && q.distanceTo(sp) <= 40 && Math.abs(q.y - sp.y) <= 6)
    .sort((a, c) => a.distanceTo(bot.entity.position) - c.distanceTo(bot.entity.position))[0];
  if (pathHit) return { pos: pathHit, standingY: pathHit.y };
  const brickId = (bot.registry as any).blocksByName?.nether_bricks?.id;
  if (brickId === undefined) return null;
  const levelBrick = ((bot.findBlocks({ matching: brickId, maxDistance: 32, count: 2000 }) as Vec3[]) ?? [])
    .filter(
      (b) =>
        b.distanceTo(sp) >= 14 &&
        b.distanceTo(sp) <= 28 &&
        Math.abs(b.y - sp.y) <= 4 &&
        AIR_LIKE.test(bot.blockAt(b.offset(0, 1, 0))?.name ?? '') &&
        AIR_LIKE.test(bot.blockAt(b.offset(0, 2, 0))?.name ?? ''),
    )
    .sort((a, c) => a.distanceTo(bot.entity.position) - c.distanceTo(bot.entity.position))[0];
  return levelBrick ? { pos: levelBrick, standingY: levelBrick.y + 1 } : null;
}

/**
 * True when the post-shelter rest step must still run: either the shelter failed or health has not reached 18.
 * Seed 20261109 left its spawner shelter at 14.46 health (food 17, regen stalled), skipped rest (< 14), and died
 * walking back into three blazes.
 */
export function needsSpawnerRest(shelterStatus: string, health: number): boolean {
  return shelterStatus !== 'done' || health < 18;
}

/**
 * True when the bot is within 8 blocks of `spawner` and near its floor height (within 2 blocks vertically).
 * Seed 7 stopped on a roof 4 blocks above its spawner (5 blocks away), killed 11 blazes, and collected 0 rods.
 */
export function atSpawnerFloor(pos: { x: number; y: number; z: number }, spawner: { x: number; y: number; z: number }): boolean {
  return Math.hypot(pos.x - spawner.x, pos.y - spawner.y, pos.z - spawner.z) <= 8 && Math.abs(pos.y - spawner.y) <= 2;
}

/**
 * True when rest by the spawner still left health below 14 and food below 18 (out of food to regenerate).
 * Seed 20261109 reached 4 rods, ran out of its 8 meals, and looped sheltering/resting at 6 health and 17 food.
 */
export function outOfFoodToHeal(health: number, food: number): boolean {
  return health < 14 && food < 18;
}

/**
 * True when an enderman search walk or tunnel actually left the current spot so running a 45 s hunt makes sense.
 * Seed 42 stranded at (163, 33, -80) in stage 5, stuck on all 12 walkXZ offsets, and burnt 9 min waiting there.
 */
export function movedEnoughForEndermen(walked: number, tunnelSteps: number): boolean {
  return walked >= 4 || tunnelSteps >= 4;
}

const ROOF_UNBREAKABLE = /^(bedrock|barrier|spawner|obsidian|crying_obsidian|end_portal_frame|end_portal|nether_portal)$/;
const ROOF_HAZARD = /^(lava|flowing_lava|water|flowing_water|fire|soul_fire|magma_block)$/;

/**
 * Finds a column within 2 blocks horizontally of `botFeet` (and within 5 of `spawner`) where breaking 1-2 roof
 * blocks drops safely onto a solid, non-lava floor at `spawner.y +- 2`. Seed 7 walked onto the y=80 balcony roof
 * directly over its y=76 spawner, where tunnelToward refused to step into mid-air over the room and looped 200 steps.
 */
export function findRoofDropCell(
  blockAt: BlockAtFn,
  botFeet: { x: number; y: number; z: number },
  spawner: { x: number; y: number; z: number }
): { x: number; z: number; landY: number } | null {
  const candidates: Array<{ x: number; z: number; rank: number }> = [];
  for (let dx = -2; dx <= 2; dx++) {
    for (let dz = -2; dz <= 2; dz++) {
      const cx = botFeet.x + dx;
      const cz = botFeet.z + dz;
      if (Math.hypot(cx - spawner.x, cz - spawner.z) > 5) continue;
      const manhattan = Math.abs(dx) + Math.abs(dz);
      candidates.push({ x: cx, z: cz, rank: manhattan === 0 ? 99 : manhattan });
    }
  }
  candidates.sort((a, b) => a.rank - b.rank);
  for (const c of candidates) {
    let landY: number | null = null;
    for (let y = botFeet.y - 2; y >= Math.max(spawner.y - 2, botFeet.y - 6); y--) {
      const b = blockAt(c.x, y, c.z);
      if (!b) continue;
      if (ROOF_HAZARD.test(b.name) || b.name === 'spawner') break;
      if (b.boundingBox === 'block') {
        if (Math.abs(y + 1 - spawner.y) <= 2) landY = y;
        break;
      }
    }
    if (landY === null) continue;
    let safe = true;
    for (let y = botFeet.y + 1; y >= landY + 1 && safe; y--) {
      const b = blockAt(c.x, y, c.z);
      if (b && (ROOF_UNBREAKABLE.test(b.name) || ROOF_HAZARD.test(b.name))) safe = false;
      for (const [ox, oz] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
        const nb = blockAt(c.x + ox, y, c.z + oz);
        if (nb && /^(lava|flowing_lava|water|flowing_water)$/.test(nb.name)) safe = false;
      }
    }
    if (safe) return { x: c.x, z: c.z, landY };
  }
  return null;
}

async function dropThroughRoofToSpawner(ctx: SkillContext, spawner: Vec3): Promise<boolean> {
  const bot: any = ctx.bot;
  if (typeof bot.blockAt !== 'function') return false;
  const feet = () => ({ x: Math.floor(bot.entity.position.x), y: Math.floor(bot.entity.position.y + 0.01), z: Math.floor(bot.entity.position.z) });
  const at = feet();
  if (Math.hypot(at.x - spawner.x, at.z - spawner.z) > 6 || at.y <= spawner.y + 2) return false;
  const blockAt: BlockAtFn = (x, y, z) => bot.blockAt(new Vec3(x, y, z)) as any;
  const cell = findRoofDropCell(blockAt, at, spawner);
  if (!cell) return false;
  for (let y = at.y + 1; y >= cell.landY + 1; y--) {
    if (ctx.signal.aborted) return false;
    const b = bot.blockAt(new Vec3(cell.x, y, cell.z));
    if (!b || b.boundingBox !== 'block') continue;
    try {
      await equipFastest(bot, b);
      await bot.dig(b, true);
    } catch {
      return false;
    }
  }
  if (cell.x !== at.x || cell.z !== at.z) {
    const dest = new Vec3(cell.x + 0.5, at.y, cell.z + 0.5);
    await bot.lookAt(dest.offset(0, 1.6, 0), true);
    suspendLedgeStop(2500);
    bot.setControlState('forward', true);
    const until = Date.now() + 2000;
    while (Date.now() < until && !ctx.signal.aborted && bot.entity.position.y > spawner.y + 2) {
      await sleep(50);
    }
    bot.clearControlStates();
  }
  await sleep(300);
  return atSpawnerFloor(bot.entity.position, spawner);
}

export interface SpawnerSlotPlan {
  cell: { x: number; y: number; z: number };
  openDir: { dx: number; dz: number };
  /** Wall, back-scaffold and roof cells in placeable order. */
  blocks: Array<{ x: number; y: number; z: number }>;
}

/**
 * Chooses a 1-wide, 2-high cell 2 to 3 blocks from `spawner` on the spawner floor where side walls and a roof
 * shield the bot from blaze fireballs and keep 2.4-tall wither skeletons out (DRAGON_PLAN 6.2.3).
 */
export function chooseSpawnerCell(
  blockAt: BlockAtFn,
  botFeet: { x: number; y: number; z: number },
  spawner: { x: number; y: number; z: number }
): SpawnerSlotPlan | null {
  const solid = (x: number, y: number, z: number) => blockAt(x, y, z)?.boundingBox === 'block';
  const hazard = (x: number, y: number, z: number) => ROOF_HAZARD.test(blockAt(x, y, z)?.name ?? '');
  const open = (x: number, y: number, z: number) => !solid(x, y, z) && !hazard(x, y, z);
  const candidates: Array<{ x: number; y: number; z: number; dist: number }> = [];
  for (let dy = -1; dy <= 1; dy++) {
    const cy = spawner.y + dy;
    for (let dx = -3; dx <= 3; dx++) {
      for (let dz = -3; dz <= 3; dz++) {
        const flat = Math.hypot(dx, dz);
        if (flat < 2 || flat > 3.6) continue;
        const cx = spawner.x + dx;
        const cz = spawner.z + dz;
        candidates.push({ x: cx, y: cy, z: cz, dist: Math.hypot(cx - botFeet.x, cy - botFeet.y, cz - botFeet.z) });
      }
    }
  }
  candidates.sort((a, b) => a.dist - b.dist);
  for (const c of candidates) {
    if (!solid(c.x, c.y - 1, c.z) || hazard(c.x, c.y - 1, c.z)) continue;
    if (!open(c.x, c.y, c.z) || !open(c.x, c.y + 1, c.z) || hazard(c.x, c.y + 2, c.z)) continue;
    const ax = spawner.x - c.x;
    const az = spawner.z - c.z;
    const openDir = Math.abs(ax) >= Math.abs(az) ? { dx: Math.sign(ax) || 1, dz: 0 } : { dx: 0, dz: Math.sign(az) || 1 };
    const doorX = c.x + openDir.dx;
    const doorZ = c.z + openDir.dz;
    if (!open(doorX, c.y, doorZ) || !open(doorX, c.y + 1, doorZ)) continue;
    if (!solid(doorX, c.y - 1, doorZ) || hazard(doorX, c.y - 1, doorZ)) continue;
    const left = { dx: -openDir.dz, dz: openDir.dx };
    const right = { dx: openDir.dz, dz: -openDir.dx };
    const back = { dx: -openDir.dx, dz: -openDir.dz };
    const blocks: Array<{ x: number; y: number; z: number }> = [];
    for (const d of [back, left, right]) {
      for (const y of [c.y, c.y + 1]) {
        const p = { x: c.x + d.dx, y, z: c.z + d.dz };
        if (hazard(p.x, p.y, p.z)) continue;
        if (!solid(p.x, p.y, p.z)) blocks.push(p);
      }
    }
    const roof = { x: c.x, y: c.y + 2, z: c.z };
    if (!solid(roof.x, roof.y, roof.z)) {
      const scaffold = { x: c.x + back.dx, y: c.y + 2, z: c.z + back.dz };
      if (!solid(scaffold.x, scaffold.y, scaffold.z) && !hazard(scaffold.x, scaffold.y, scaffold.z)) blocks.push(scaffold);
      blocks.push(roof);
    }
    return { cell: { x: c.x, y: c.y, z: c.z }, openDir, blocks };
  }
  return null;
}

export function isInsideSpawnerCell(pos: { x: number; y: number; z: number }, cell: { x: number; y: number; z: number }): boolean {
  return Math.abs(pos.x - (cell.x + 0.5)) <= 0.75 && Math.abs(pos.z - (cell.z + 0.5)) <= 0.75 && Math.abs(pos.y - cell.y) <= 1.2;
}

/** True when standing tight enough inside `cell` (|dx|, |dz| <= 0.18) that a 0.6-wide hitbox clears all 4 walls. */
export function isCenteredInSpawnerCell(pos: { x: number; y: number; z: number }, cell: { x: number; y: number; z: number }): boolean {
  return Math.abs(pos.x - (cell.x + 0.5)) <= 0.18 && Math.abs(pos.z - (cell.z + 0.5)) <= 0.18 && Math.abs(pos.y - cell.y) <= 1.2;
}

/** Nudges the bot toward the center of `cell` so `placeSkill` does not step out through an open wall to clear its own hitbox. */
async function centerInCell(bot: any, cell: { x: number; y: number; z: number }): Promise<void> {
  const cx = cell.x + 0.5;
  const cz = cell.z + 0.5;
  try {
    for (let i = 0; i < 12; i++) {
      const p = bot.entity?.position;
      if (!p || isCenteredInSpawnerCell(p, cell)) break;
      const dx = cx - p.x;
      const dz = cz - p.z;
      if (Math.hypot(dx, dz) > 2.5) break;
      await bot.lookAt(new Vec3(cx, p.y + 1, cz), true).catch(() => undefined);
      // Sneak while nudging so a single 60ms step does not overshoot the +/-0.18 cell core out the doorway.
      bot.setControlState('sneak', true);
      bot.setControlState('forward', true);
      await sleep(60);
      bot.setControlState('forward', false);
    }
  } finally {
    bot.setControlState('forward', false);
    bot.setControlState('sneak', false);
  }
}

async function buildSpawnerSlot(job: Job, spawner: Vec3, planOnly = false): Promise<SpawnerSlotPlan | null> {
  const bot: any = job.ctx.bot;
  if (typeof bot.blockAt !== 'function') return null;
  const blockAt: BlockAtFn = (x, y, z) => bot.blockAt(new Vec3(x, y, z)) as any;
  const feet = { x: Math.floor(bot.entity.position.x), y: Math.floor(bot.entity.position.y + 0.01), z: Math.floor(bot.entity.position.z) };
  const slot = chooseSpawnerCell(blockAt, feet, spawner);
  if (!slot || planOnly) return slot;
  const prevHold = body.holdFight;
  body.holdFight = true;
  try {
    await goTo(job.ctx, new goals.GoalBlock(slot.cell.x, slot.cell.y, slot.cell.z), () => bot.entity.position.distanceTo(new Vec3(slot.cell.x + 0.5, slot.cell.y, slot.cell.z + 0.5)), 8000, false);
    for (const b of slot.blocks) {
      if (job.ctx.signal.aborted || (bot.health ?? 20) < 14) break;
      await centerInCell(bot, slot.cell);
      const item = pickBridgeBlock(bagCounts(bot));
      if (!item) break;
      await runSkill(placeSkill, job.ctx, { item, x: b.x, y: b.y, z: b.z });
    }
  } finally {
    body.holdFight = prevHold;
  }
  return slot;
}

async function viaHunting(job: Job, item: string, need: number): Promise<void> {
  const bot = job.ctx.bot;
  // Into the plan log as well as the evidence: a run stopped by a death keeps no evidence, and seed 20261109 stood 40 s
  // burning by its fortress with nothing in the log to say what the hunt was doing.
  const note = (line: string) => {
    job.evidence.push(line);
    job.ctx.log(`[obtain] ${line}`);
  };
  // Blazes come from their spawner deep in a fortress; at the fortress's edge none came within 48 blocks (stage 4 on
  // seed 42). Find the spawner (searching the fortress when none is in sight) and wait a few blocks from it.
  const before = bot.entity.position.clone();
  let spawnerAt: Vec3 | null = null;
  let spawnerSlot: SpawnerSlotPlan | null = null;
  /** Fortress floors the bot has stood on, on its way to the spawner: where it can fall back to heal. */
  const fortressPath: Vec3[] = [];
  const withHealthAbort = async <T>(minHealth: number, abortedValue: T, fn: (ctx: SkillContext) => Promise<T>): Promise<T> => {
    if ((bot.health ?? 20) < minHealth) return abortedValue;
    const ac = new AbortController();
    const onParentAbort = () => ac.abort();
    job.ctx.signal.addEventListener('abort', onParentAbort, { once: true });
    const hpWatch = setInterval(() => {
      if ((bot.health ?? 20) < minHealth) ac.abort();
    }, 250);
    try {
      return await fn({ ...job.ctx, signal: ac.signal });
    } finally {
      clearInterval(hpWatch);
      job.ctx.signal.removeEventListener('abort', onParentAbort);
    }
  };
  const goToWhileHealthy = async (dest: Vec3, allowPillar: boolean) => {
    setAllowPillar(allowPillar);
    try {
      return await withHealthAbort(16, { ok: false, reason: 'aborted' as const }, (walkCtx) =>
        goTo(walkCtx, new goals.GoalNear(dest.x, dest.y, dest.z, 2), () => bot.entity.position.distanceTo(dest), 30000, true, 20000),
      );
    } finally {
      setAllowPillar(false);
    }
  };
  const tunnelWhileHealthy = (
    dest: { x: number; y: number; z: number },
    clearHeight: number,
    maxSteps: number,
    minHealth = 14,
    maxOpenBridge = 3,
    forbidDir?: { dx: number; dz: number } | Array<{ dx: number; dz: number }>,
  ) =>
    withHealthAbort(minHealth, { steps: 0, stop: 'aborted' as const }, (tunnelCtx) =>
      tunnelToward(tunnelCtx, dest, clearHeight, maxSteps, maxOpenBridge, forbidDir),
    );
  const ensureSolidFoot = async () => {
    const f = bot.entity.position.floored();
    if ((bot.blockAt(f.offset(0, -1, 0)) as any)?.boundingBox === 'block') return;
    const solidSpot = bot.findBlock({
      matching: (b: any) => b.boundingBox === 'block' && !/magma|lava|fire/.test(b.name ?? ''),
      maxDistance: 4,
      useExtraInfo: (b: any) =>
        (bot.blockAt(b.position.offset(0, 1, 0)) as any)?.boundingBox !== 'block' &&
        (bot.blockAt(b.position.offset(0, 2, 0)) as any)?.boundingBox !== 'block',
    });
    if (solidSpot) {
      const top = solidSpot.position.offset(0, 1, 0);
      await goTo(job.ctx, new goals.GoalBlock(top.x, top.y, top.z), () => bot.entity.position.distanceTo(top.offset(0.5, 0, 0.5)), 2500, false);
      await centerInCell(bot, top);
    }
  };
  const runShelterSolid = async () => {
    let sh = await runSkill(shelterSkill, job.ctx, { minutes: 2.5, untilHealth: 18, open_after: true });
    if (sh.status === 'failed' && /not standing on solid ground|holds .* which a block cannot be placed over|cannot wall in/i.test(sh.message ?? '') && !job.ctx.signal.aborted) {
      const me = bot.entity.position.floored();
      for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1], [1, 1], [-1, 1], [1, -1], [-1, -1]]) {
        const fl = bot.blockAt(new Vec3(me.x + dx, me.y - 1, me.z + dz));
        const ft = bot.blockAt(new Vec3(me.x + dx, me.y, me.z + dz));
        const hd = bot.blockAt(new Vec3(me.x + dx, me.y + 1, me.z + dz));
        if (fl?.boundingBox === 'block' && ft?.boundingBox !== 'block' && hd?.boundingBox !== 'block') {
          await goTo(job.ctx, new goals.GoalBlock(me.x + dx, me.y, me.z + dz), () => bot.entity.position.distanceTo(new Vec3(me.x + dx + 0.5, me.y, me.z + dz + 0.5)), 4000, false);
          sh = await runSkill(shelterSkill, job.ctx, { minutes: 2.5, untilHealth: 18, open_after: true });
          break;
        }
      }
    }
    return sh;
  };
  if (item === 'blaze_rod') {
    const brickIdInit = (bot.registry as any).blocksByName?.nether_bricks?.id;
    const initFortress = brickIdInit !== undefined ? bot.findBlock({ matching: brickIdInit, maxDistance: 128 }) : null;
    const bridgeNeed = initFortress ? fortressBridgeBlockTarget(bot.entity.position.distanceTo(initFortress.position)) : 48;
    await ensureNetherBlocks(job, bridgeNeed, 14, `${bridgeNeed} netherrack`);
    let spawner = bot.findBlock({ matching: (b: any) => b.name === 'spawner', maxDistance: 96 });
    let ranOutOfBridgeBlocks = false;
    // Along the fortress first, hopping between nether brick floors it has not stood near yet (4000 bricks: the nearest
    // 600 were all within 12 blocks of the bot, and it never hopped once). The open search spiral
    // stuck at one spot by the lava sea on seed 20261109 run after run, the fortress 20 blocks off.
    if (!spawner) {
      const seen: Vec3[] = [bot.entity.position.clone()];
      const brickId = (bot.registry as any).blocksByName?.nether_bricks?.id;
      let lockedTarget: Vec3 | null = null;
      let lastBridgeAxis: { dx: number; dz: number } | null = null;
      let refilledBridgeOnce = false;
      for (let hop = 0; hop < 16 && !spawner && brickId !== undefined && !job.ctx.signal.aborted; hop++) {
        await healIfLow(job, 12, 'on the way along the fortress');
        const nextPos: Vec3 | null = lockedTarget ?? pickFortressHop(bot, brickId, seen) ?? (hop === 0 ? bot.findBlock({ matching: brickId, maxDistance: 128 })?.position ?? null : null);
        if (!nextPos) break;
        // Pillaring allowed, and a straight cardinal tunnel when the walk sticks: seed 7's fortress stood 64m across
        // and 18m down over a 24-block chasm, so rotating diagonal targets every 3 blocks forked E/N bridges.
        setAllowPillar(true);
        let g;
        try {
          g = await goTo(job.ctx, new goals.GoalNear(nextPos.x, nextPos.y + 1, nextPos.z, 2), () => bot.entity.position.distanceTo(nextPos), 20000, true, 10000);
        } finally {
          setAllowPillar(false);
        }
        const distBeforeTunnel = bot.entity.position.distanceTo(nextPos);
        let how = g.ok ? (reachedFortressHop(g.ok, distBeforeTunnel) ? 'arrived' : 'arrived short') : g.reason;
        let madeBridgeProgress = false;
        let noBridgeBlock = false;
        if (!reachedFortressHop(g.ok, distBeforeTunnel) && !job.ctx.signal.aborted) {
          const wp = distBeforeTunnel > 10
            ? fortressBridgeWaypoint(bot.entity.position, nextPos)
            : { x: nextPos.x, y: nextPos.y + 1, z: nextPos.z, axis: { dx: 0, dz: 0 } };
          const forbidDirs: Array<{ dx: number; dz: number }> = [];
          if (lastBridgeAxis && (lastBridgeAxis.dx !== 0 || lastBridgeAxis.dz !== 0)) {
            forbidDirs.push({ dx: -lastBridgeAxis.dx, dz: -lastBridgeAxis.dz });
          }
          const maxBridge = distBeforeTunnel > 10 ? 12 : 3;
          const t = await tunnelWhileHealthy(
            { x: wp.x, y: wp.y, z: wp.z },
            2,
            Math.max(120, Math.ceil(distBeforeTunnel * 2.5)),
            14,
            maxBridge,
            forbidDirs.length ? forbidDirs : undefined,
          );
          if (t.steps > 0 && (wp.axis.dx !== 0 || wp.axis.dz !== 0)) {
            lastBridgeAxis = wp.axis;
          }
          noBridgeBlock = Boolean(t.detail && /no block to fill it/i.test(t.detail));
          const distAfterTunnel = bot.entity.position.distanceTo(nextPos);
          madeBridgeProgress = distAfterTunnel < distBeforeTunnel - 4;
          how += `, then tunnelled: ${t.stop}${t.detail ? ` [${t.detail}]` : ''} (${t.steps} steps)`;
        }
        if (bot.entity.position.distanceTo(nextPos) <= 5) fortressPath.push(bot.entity.position.clone());
        note(`along the fortress to ${nextPos}: ${how}; ${bot.entity.position.distanceTo(nextPos).toFixed(0)} blocks off`);
        if (noBridgeBlock) {
          if (!refilledBridgeOnce) {
            refilledBridgeOnce = true;
            await ensureNetherBlocks(job, 64, 14, '64 netherrack', 64);
            if (held(bot, ['cobblestone', 'netherrack', 'dirt', 'cobbled_deepslate', 'blackstone', 'soul_soil', 'basalt', 'soul_sand']) > 0) {
              lockedTarget = nextPos;
              spawner = bot.findBlock({ matching: (b: any) => b.name === 'spawner', maxDistance: 96 });
              continue;
            }
          }
          ranOutOfBridgeBlocks = true;
          note('stopping fortress crossing: out of bridging blocks');
          break;
        }
        if (madeBridgeProgress && bot.entity.position.distanceTo(nextPos) > 5) {
          lockedTarget = nextPos;
        } else {
          lockedTarget = null;
          seen.push(nextPos.clone(), bot.entity.position.clone());
        }
        spawner = bot.findBlock({ matching: (b: any) => b.name === 'spawner', maxDistance: 96 });
      }
    }
    if (!spawner && ranOutOfBridgeBlocks) {
      throw new ObtainStop(
        'Stopped crossing to the fortress: ran out of bridging blocks (and could not mine more netherrack).',
        'missing_item',
        'carry a pickaxe and extra building blocks before entering the Nether',
      );
    }
    if (!spawner && !ranOutOfBridgeBlocks) {
      const found = await step(job, 'find the blaze spawner', exploreForSkill, { target: 'spawner', maxDistance: 256 });
      note(`looked for a spawner: ${found.status}`);
      spawner = bot.findBlock({ matching: (b: any) => b.name === 'spawner', maxDistance: 96 });
    }
    const shelterAndRest = async (label: string, minHealth = 16, retreatFrom?: Vec3) => {
      if ((bot.food ?? 20) < 20 && hasEdibleFood(bot) && !job.ctx.signal.aborted) {
        await runSkill(eatSkill, job.ctx, {});
      }
      if (retreatFrom && (bot.health ?? 20) > 12 && !job.ctx.signal.aborted) {
        const back = pickSpawnerRetreat(bot, retreatFrom, fortressPath);
        if (back) {
          const g = await goTo(job.ctx, new goals.GoalNear(back.pos.x, back.standingY, back.pos.z, 1), () => bot.entity.position.distanceTo(back.pos), 7000, true);
          note(`${label}: stepped back to ${back.pos.floored()} to heal: ${g.ok ? 'arrived' : g.reason}`);
        }
      }
      await ensureSolidFoot();
      let sh = await runShelterSolid();
      if (sh.status !== 'done' && retreatFrom && !job.ctx.signal.aborted) {
        const back = pickSpawnerRetreat(bot, retreatFrom, fortressPath);
        if (back) {
          const g = await goTo(job.ctx, new goals.GoalNear(back.pos.x, back.standingY, back.pos.z, 1), () => bot.entity.position.distanceTo(back.pos), 7000, true);
          note(`${label}: retreated after failed shelter to ${back.pos.floored()}: ${g.ok ? 'arrived' : g.reason}`);
          await ensureSolidFoot();
          sh = await runShelterSolid();
        }
      }
      note(`${label}: shelter ${sh.status}; health ${Math.round(bot.health ?? 0)}`);
      if ((bot.health ?? 20) < minHealth && !job.ctx.signal.aborted) {
        const raiseShield = (bot.inventory.slots as any[])?.[45]?.name === 'shield';
        if (raiseShield) {
          try { bot.activateItem(true); } catch { /* ignore */ }
        }
        try {
          const rest = await runSkill(restSkill, job.ctx, { health: 18, maxSec: 90 });
          note(`rested ${label}: ${rest.message}`);
        } finally {
          if (raiseShield) {
            try { bot.deactivateItem(); } catch { /* ignore */ }
          }
        }
      }
    };
    if (spawner) {
      const p = spawner.position;
      // Heal first, away from it: seed 20261109 came along the fortress fighting wither skeletons, reached its spawner on
      // 8 health and died to the blazes while building a shelter beside it.
      if ((bot.health ?? 20) < 16 && !job.ctx.signal.aborted) {
        await shelterAndRest('before going to the spawner', 16, p);
      }
      // Up to three tries with time to plan and dig: seed 42's spawner stood 39 blocks above the bot, one 15 s walk gave
      // up 43 blocks off, and no blaze came within reach in 72 s of waiting there.
      // From the second try, pillaring up is allowed: with digging alone all three tries stuck 47 blocks off.
      for (let tries = 0; tries < 3 && !atSpawnerFloor(bot.entity.position, p) && !job.ctx.signal.aborted; tries++) {
        const r = await goToWhileHealthy(p, tries > 0);
        note(`walk to the spawner, try ${tries + 1}${tries > 0 ? ' (pillaring allowed)' : ''}: ${r.ok ? 'arrived' : r.reason}; ${bot.entity.position.distanceTo(p).toFixed(0)} blocks off`);
        if (atSpawnerFloor(bot.entity.position, p)) break;
        if ((bot.health ?? 20) < 16 && !job.ctx.signal.aborted) {
          await shelterAndRest('hurt while walking to the spawner', 16, p);
        }
      }
      // Standing directly above the spawner on a roof/balcony: drop through onto the spawner floor instead of circling 200 tunnel steps.
      if (!atSpawnerFloor(bot.entity.position, p) && !job.ctx.signal.aborted) {
        if (await dropThroughRoofToSpawner(job.ctx, p)) {
          note(`dropped through roof onto spawner floor; ${bot.entity.position.distanceTo(p).toFixed(0)} blocks off`);
        }
      }
      // Still far (seed 42 stood 39 blocks under its spawner, the walks and the pillar both stuck): dig a tunnel up to it.
      if (!atSpawnerFloor(bot.entity.position, p) && !job.ctx.signal.aborted) {
        const t = await tunnelWhileHealthy({ x: p.x, y: p.y - 1, z: p.z }, 2, 80);
        note(`tunnelled toward the spawner: ${t.stop} after ${t.steps} steps${t.detail ? ` (${t.detail})` : ''}; ${bot.entity.position.distanceTo(p).toFixed(0)} blocks off`);
      }
      note(`waiting for blazes ${bot.entity.position.distanceTo(p).toFixed(0)} blocks from the spawner at ${p}`);
      if (atSpawnerFloor(bot.entity.position, p) && !job.ctx.signal.aborted) {
        await ensureNetherBlocks(job, 16, 14, '16 netherrack');
        const hurtOnArrival = (bot.health ?? 20) < 17;
        spawnerSlot = await buildSpawnerSlot(job, p, hurtOnArrival);
        if (spawnerSlot && !hurtOnArrival) note(`built safe spawner cell at ${spawnerSlot.cell.x} ${spawnerSlot.cell.y} ${spawnerSlot.cell.z} (${spawnerSlot.blocks.length} block(s))`);
      }
      spawnerAt = p;
    }
  }
  // Endermen and spiders come out at night in the overworld: wait for dusk (12 min at most) when none is visible nearby.
  const spiderVisible = Object.values(bot.entities ?? {}).some((e: any) => e?.isValid !== false && (e?.name === 'spider' || e?.name === 'cave_spider'));
  if (shouldWaitOverworldDusk(item, String((bot as any).game?.dimension ?? ''), spiderVisible)) {
    const until = Date.now() + 12 * 60000;
    let waited = false;
    while (Date.now() < until && !job.ctx.signal.aborted && (((bot as any).time?.timeOfDay ?? 13000) % 24000) < 13000) {
      waited = true;
      await sleep(5000);
    }
    if (waited) note(`waited for night to hunt ${item} (time of day ${(bot as any).time?.timeOfDay})`);
  }
  // In the Nether, endermen crowd the warped forests at any hour with nothing else hostile about (seed 42's portal sat in
  // crimson forest with hoglins, and the overworld nights killed the bot eight times): go to one first.
  const inNether = String((bot as any).game?.dimension ?? '').includes('nether');
  const nyliumNear = (r: number) => Boolean(bot.findBlock({ matching: (b: any) => b.name === 'warped_nylium', maxDistance: r }));
  // Straight for a warped forest the loaded chunks show: the search spiral went every other way first.
  const forest = item === 'ender_pearl' && inNether && !nyliumNear(24) ? nearestBiomeXZ(bot, 'warped_forest', 192) : null;
  if (item === 'ender_pearl' && inNether) {
    const id = (bot as any).world?.getBiome?.(bot.entity.position.floored());
    note(`biome here: ${(bot.registry as any).biomes?.[id]?.name ?? `id ${id}`}; a warped forest ${forest ? `at ${Math.floor(forest.x)} ${Math.floor(forest.z)}` : 'not in the loaded chunks'}`);
  }
  // None loaded yet: walk out 48 blocks at a time, each way in turn, and look at the loaded biomes again after each leg
  // (chunks load as the bot goes). The open spiral looked only for nylium blocks in sight, dug for twenty minutes and
  // starved seed 42's stage 5 on its way to a forest 160 blocks off.
  let probe = forest;
  if (item === 'ender_pearl' && inNether && !nyliumNear(24) && !probe) {
    const from = bot.entity.position.clone();
    for (const [dx, dz] of [[48, 0], [0, 48], [-48, 0], [0, -48], [48, 48], [-48, -48], [48, -48], [-48, 48]]) {
      if (probe || job.ctx.signal.aborted) break;
      await healIfLow(job, 12, 'before a probe for the warped forest');
      const w = await walkXZ(job.ctx, { walked: 0, last: null }, from.x + dx, from.z + dz, 6, () => Boolean(nearestBiomeXZ(bot, 'warped_forest', 192)));
      probe = nearestBiomeXZ(bot, 'warped_forest', 192);
      note(`probed ${dx} ${dz} for a warped forest: ${w}; ${probe ? `one at ${Math.floor(probe.x)} ${Math.floor(probe.z)}` : 'none loaded'}`);
    }
  }
  if (probe) {
    const forest = probe;
    // Keep heading for it, tunnelling or bridging across chasms when walks stick: falling back to the open spiral
    // leaves chasm-locked portals (such as seed 20261109 over the lava sea) unable to reach the warped forest.
    for (let tries = 0; tries < 10 && !nyliumNear(12) && !job.ctx.signal.aborted; tries++) {
      await healIfLow(job, 16, 'on the way to the warped forest');
      const w = await walkXZ(job.ctx, { walked: 0, last: null }, forest.x, forest.z, 6, () => nyliumNear(12) || (bot.health ?? 20) < 15);
      note(`walked toward the warped forest at ${Math.floor(forest.x)} ${Math.floor(forest.z)}: ${w}`);
      if (w === 'arrived' || nyliumNear(12)) break;
      await healIfLow(job, 16, 'before tunnelling toward the warped forest');
      const me = bot.entity.position;
      const farNylium = bot.findBlock({ matching: (b: any) => b.name === 'warped_nylium', maxDistance: 64 });
      const bridgeGapToward = async (target: { x: number; y?: number; z: number }) => {
        const horiz = Math.hypot(target.x - bot.entity.position.x, target.z - bot.entity.position.z);
        const wantBlocks = Math.min(128, Math.max(48, Math.ceil(horiz) + 16));
        if (held(bot, BRIDGE_BLOCKS) < wantBlocks) {
          await dropJunk(bot, 2, ['netherrack', 'cobblestone', 'cobbled_deepslate']).catch(() => undefined);
          const rackId = (bot.registry as any).blocksByName?.netherrack?.id;
          if (rackId !== undefined && bot.findBlock({ matching: rackId, maxDistance: 32 })) {
            const needMore = Math.max(32, wantBlocks - held(bot, BRIDGE_BLOCKS));
            await step(job, `${needMore} netherrack`, mineSkill, { block: 'netherrack', count: needMore, maxDistance: 32 }).catch((err: any) => {
              note(`could not mine netherrack before bridging: ${err?.message ?? err}`);
            });
          }
        }
        await healIfLow(job, 16, 'before bridging toward the warped forest');
        const bridgeDest = { x: Math.floor(target.x), y: Math.max(NETHER_SAFE_Y, Math.floor(bot.entity.position.y)), z: Math.floor(target.z) };
        const br = await withHealthAbort(9, { placed: 0, drops: 0, stop: 'aborted' as const }, (bCtx) => bridgeToward(bCtx, bridgeDest, wantBlocks, true));
        note(`bridged toward the warped forest: placed ${br.placed} (${br.stop})`);
      };
      if (farNylium) {
        const dest = farNylium.position.offset(0, 1, 0);
        const wN = await walkXZ(job.ctx, { walked: 0, last: null }, dest.x, dest.z, 4, () => nyliumNear(12) || (bot.health ?? 20) < 15);
        note(`walked toward warped_nylium at ${dest.x} ${dest.y} ${dest.z}: ${wN}`);
        let tNStop: string = 'arrived';
        if (!nyliumNear(12) && !job.ctx.signal.aborted) {
          const tN = await tunnelWhileHealthy(dest, 2, 48, 15);
          tNStop = tN.stop;
          note(`tunnelled to warped_nylium at ${dest.x} ${dest.y} ${dest.z}: ${tN.stop} after ${tN.steps} steps`);
        }
        if ((tNStop === 'unsafe' || tNStop === 'stuck' || wN === 'no_path' || wN === 'stuck') && !nyliumNear(12) && !job.ctx.signal.aborted) {
          await bridgeGapToward(dest);
        }
      } else {
        const len = Math.hypot(forest.x - me.x, forest.z - me.z) || 1;
        const dist = Math.min(24, len);
        const t = await tunnelWhileHealthy({ x: Math.floor(me.x + ((forest.x - me.x) / len) * dist), y: Math.max(NETHER_SAFE_Y, Math.floor(me.y)), z: Math.floor(me.z + ((forest.z - me.z) / len) * dist) }, 2, 40, 15);
        note(`tunnelled toward the warped forest: ${t.stop} after ${t.steps} steps`);
        if ((t.stop === 'unsafe' || t.stop === 'stuck') && !nyliumNear(12) && !job.ctx.signal.aborted) {
          await bridgeGapToward(forest);
        }
      }
    }
  }
  const farNylium = item === 'ender_pearl' && inNether && !nyliumNear(24) ? bot.findBlock({ matching: (b: any) => b.name === 'warped_nylium', maxDistance: 64 }) : null;
  if (farNylium) {
    const dest = farNylium.position.offset(0, 1, 0);
    await tunnelWhileHealthy(dest, 2, 48, 15);
    note(`dropped down toward nearby warped_nylium at ${dest.x} ${dest.y} ${dest.z} (within 64 blocks)`);
  }
  if (item === 'ender_pearl' && inNether && !nyliumNear(24)) {
    const dir = probe ? compass(probe.x - bot.entity.position.x, probe.z - bot.entity.position.z) : undefined;
    let found = await step(job, 'find a warped forest', exploreForSkill, { target: 'warped_nylium', maxDistance: 384, ...(dir ? { direction: dir } : {}) });
    if (dir && found.status === 'failed' && !nyliumNear(24) && !job.ctx.signal.aborted) {
      found = await step(job, 'search wider for a warped forest', exploreForSkill, { target: 'warped_nylium', maxDistance: 384 });
    }
    note(`looked for a warped forest: ${found.status}${found.status === 'failed' ? ` (${found.message})` : ''}`);
  }
  const clearSpawnerDoorwayMob = async (doorLow: { x: number; y: number; z: number }): Promise<boolean> => {
    const doorCenter = new Vec3(doorLow.x + 0.5, doorLow.y + 0.9, doorLow.z + 0.5);
    let cleared = false;
    for (let hit = 0; hit < 5 && !job.ctx.signal.aborted; hit++) {
      const intruder = (Object.values(bot.entities ?? {}) as any[]).find(
        (e) =>
          e &&
          e !== bot.entity &&
          e.isValid !== false &&
          HOSTILE.has(e.name ?? '') &&
          e.position &&
          e.position.distanceTo(doorCenter) <= 2.4,
      );
      if (!intruder) return cleared;
      cleared = true;
      await bestWeaponInHand(bot).catch(() => undefined);
      await bot.lookAt(intruder.position.offset(0, (intruder.height ?? 1.8) * 0.5, 0), true).catch(() => undefined);
      try {
        bot.attack(intruder);
      } catch {
        // ignore if out of reach
      }
      await sleep(380);
    }
    return cleared;
  };
  const canReachSpawnerCell = (): boolean => {
    if (!spawnerSlot) return false;
    const p = bot.entity.position;
    // Only sprint directly back into the built spawner cell when close on the same level; climbing stairs from >5.5m
    // away under Blaze fire burns too much health compared to sheltering/retreating immediately.
    return Math.abs(p.y - spawnerSlot.cell.y) <= 1.5 && Math.hypot(p.x - (spawnerSlot.cell.x + 0.5), p.z - (spawnerSlot.cell.z + 0.5)) <= 5.5;
  };
  const sealAndHealAtSpawner = async (): Promise<boolean> => {
    if (!spawnerSlot || !canReachSpawnerCell()) return false;
    const cellCenter = new Vec3(spawnerSlot.cell.x + 0.5, spawnerSlot.cell.y, spawnerSlot.cell.z + 0.5);
    const doorLow = { x: spawnerSlot.cell.x + spawnerSlot.openDir.dx, y: spawnerSlot.cell.y, z: spawnerSlot.cell.z + spawnerSlot.openDir.dz };
    const doorHigh = { x: doorLow.x, y: doorLow.y + 1, z: doorLow.z };
    const doorBlocks = [doorLow, doorHigh];
    const prevHoldCover = body.holdCover;
    body.holdCover = true;
    try {
      if (!isInsideSpawnerCell(bot.entity.position, spawnerSlot.cell)) {
        await goTo(job.ctx, new goals.GoalBlock(spawnerSlot.cell.x, spawnerSlot.cell.y, spawnerSlot.cell.z), () => bot.entity.position.distanceTo(cellCenter), 2500, false);
      }
      if (!isInsideSpawnerCell(bot.entity.position, spawnerSlot.cell)) return false;
      // Clear any blaze overlapping the spawner cell or doorway before holding fight off while placing blocks.
      await clearSpawnerDoorwayMob(spawnerSlot.cell);
      await clearSpawnerDoorwayMob(doorLow);
      const prevHold = body.holdFight;
      body.holdFight = true;
      try {
        await clearSpawnerDoorwayMob(doorLow);
        const needed = [...doorBlocks, ...spawnerSlot.blocks];
        for (let pass = 0; pass < 3; pass++) {
          for (const b of needed) {
            if (job.ctx.signal.aborted) break;
            const cur = bot.blockAt(new Vec3(b.x, b.y, b.z));
            if (cur && (cur as any).boundingBox === 'block') continue;
            if (!isInsideSpawnerCell(bot.entity.position, spawnerSlot.cell)) {
              await goTo(job.ctx, new goals.GoalBlock(spawnerSlot.cell.x, spawnerSlot.cell.y, spawnerSlot.cell.z), () => bot.entity.position.distanceTo(cellCenter), 2000, false);
              if (!isInsideSpawnerCell(bot.entity.position, spawnerSlot.cell)) return false;
            }
            await centerInCell(bot, spawnerSlot.cell);
            const itemName = pickBridgeBlock(bagCounts(bot));
            if (!itemName) break;
            const res = await runSkill(placeSkill, job.ctx, { item: itemName, x: b.x, y: b.y, z: b.z });
            if (res.status !== 'done' && (b === doorLow || b === doorHigh) && /standing at/i.test(res.message ?? '')) {
              await clearSpawnerDoorwayMob(doorLow);
              await centerInCell(bot, spawnerSlot.cell);
              await runSkill(placeSkill, job.ctx, { item: itemName, x: b.x, y: b.y, z: b.z });
            }
          }
          const doorSealed = doorBlocks.every((b) => (bot.blockAt(new Vec3(b.x, b.y, b.z)) as any)?.boundingBox === 'block');
          if (doorSealed && pass >= 1) break;
        }
        const wallAndRoof = needed.filter((b) => !(b.y === spawnerSlot.cell.y + 2 && (b.x !== spawnerSlot.cell.x || b.z !== spawnerSlot.cell.z)));
        const sealed = wallAndRoof.every((b) => (bot.blockAt(new Vec3(b.x, b.y, b.z)) as any)?.boundingBox === 'block');
        if (!sealed) return false;
        note(`sealed spawner cell doorway at ${doorLow.x} ${doorLow.y} ${doorLow.z} to heal`);
        if ((bot.food ?? 20) < 20 && hasEdibleFood(bot) && !job.ctx.signal.aborted) {
          await runSkill(eatSkill, job.ctx, {});
        }
        const rest = await runSkill(restSkill, job.ctx, { health: 18, maxSec: 90 });
        note(`rested inside spawner cell: ${rest.message}`);
        for (const b of [doorHigh, doorLow]) {
          if (job.ctx.signal.aborted) break;
          const blk = bot.blockAt(new Vec3(b.x, b.y, b.z));
          if (blk && (blk as any).boundingBox === 'block') {
            try {
              await equipFastest(bot, blk);
              await bot.dig(blk);
            } catch {
              // keep hunting if already broken
            }
          }
        }
      } finally {
        body.holdFight = prevHold;
      }
    } finally {
      body.holdCover = prevHoldCover;
    }
    if (outOfFoodToHeal(bot.health ?? 20, bot.food ?? 20) && !hasEdibleFood(bot)) {
      throw new ObtainStop(`Out of food to heal by the spawner (health ${Math.round(bot.health ?? 0)}, food ${bot.food ?? 0}).`, 'missing_item', 'bring more cooked food before hunting blaze rods');
    }
    return true;
  };
  const healNearSpawner = async (sp: Vec3, label: string, allowRetreat = true): Promise<void> => {
    if ((bot.food ?? 20) < 20 && hasEdibleFood(bot) && !job.ctx.signal.aborted) {
      await runSkill(eatSkill, job.ctx, {});
    }
    if (await sealAndHealAtSpawner()) return;
    // Never walk along exposed fortress bridges when critically hurt (health <= 12); seal in immediately instead.
    if (allowRetreat && (bot.health ?? 20) > 12) {
      const back = pickSpawnerRetreat(bot, sp, fortressPath);
      if (back) {
        const g = await goTo(job.ctx, new goals.GoalNear(back.pos.x, back.standingY, back.pos.z, 1), () => bot.entity.position.distanceTo(back.pos), 7000, true);
        note(`stepped back from spawner (${label}) to ${back.pos.floored()} to heal: ${g.ok ? 'arrived' : g.reason}`);
      }
    }
    await ensureSolidFoot();
    let sh = await runShelterSolid();
    if (sh.status !== 'done') {
      if (await sealAndHealAtSpawner()) return;
      const back = pickSpawnerRetreat(bot, sp, fortressPath);
      if (back) {
        const g = await goTo(job.ctx, new goals.GoalNear(back.pos.x, back.standingY, back.pos.z, 1), () => bot.entity.position.distanceTo(back.pos), 7000, true);
        note(`retreated after failed shelter (${label}) to ${back.pos.floored()}: ${g.ok ? 'arrived' : g.reason}`);
        await ensureSolidFoot();
        sh = await runShelterSolid();
      }
    }
    note(`${label} shelter: ${sh.status}${sh.status === 'done' ? '' : ` (${sh.message})`}`);
    if (needsSpawnerRest(sh.status, bot.health ?? 20)) {
      const raiseShield = (bot.inventory.slots as any[])?.[45]?.name === 'shield';
      if (raiseShield) {
        try { bot.activateItem(true); } catch { /* ignore */ }
      }
      try {
        const rest = await runSkill(restSkill, job.ctx, { health: 18, maxSec: 90 });
        note(`rested by the spawner: ${rest.message}`);
      } finally {
        if (raiseShield) {
          try { bot.deactivateItem(); } catch { /* ignore */ }
        }
      }
      if (outOfFoodToHeal(bot.health ?? 20, bot.food ?? 20) && !hasEdibleFood(bot)) {
        throw new ObtainStop(`Out of food to heal by the spawner (health ${Math.round(bot.health ?? 0)}, food ${bot.food ?? 0}).`, 'missing_item', 'bring more cooked food before hunting blaze rods');
      }
    }
  };
  if (item === 'blaze_rod' && spawnerAt && (bot.health ?? 20) < 17 && !job.ctx.signal.aborted) {
    note(`hurt before starting blaze hunt (health ${Math.round(bot.health ?? 0)}); sealing to heal first`);
    await healNearSpawner(spawnerAt, 'pre-hunt spawner');
  }
  const ensurePickaxeIfArmedWithWood = async () => {
    if (bot.inventory.items().some((i: any) => /_pickaxe$/.test(i.name)) || job.ctx.signal.aborted) return;
    const hasWood = bot.inventory.items().some((i: any) => /(_log|_stem|_planks|stick)$/.test(i.name));
    if (!hasWood) return;
    const stoneKind = ['cobblestone', 'cobbled_deepslate', 'blackstone'].find((s) => held(bot, [s]) >= 3);
    try {
      await acquire(job, stoneKind ? 'stone_pickaxe' : 'wooden_pickaxe', 1);
    } catch {
      // keep going without blocking
    }
  };
  const stepDownToWarpedFloor = async (tx: number, tz: number): Promise<boolean> => {
    if (!inNether || job.ctx.signal.aborted) return false;
    // Only dig down when open warped_nylium is right underfoot/nearby (<=16m), not across a 45m cliff valley.
    const floorY = forestFloorY(bot, tx, tz, 16);
    if (floorY === null || bot.entity.position.y <= floorY + 4) return false;
    await ensurePickaxeIfArmedWithWood();
    const targetY = Math.max(NETHER_SAFE_Y, floorY);
    await healIfLow(job, 18, 'before stepping down onto the warped floor');
    const d = await withHealthAbort(
      15,
      { status: 'failed' as const, cause: 'too_dangerous' as const, message: 'aborted', inventoryDelta: {}, durationMs: 0, evidence: [] },
      (dCtx) => runSkill(descendSkill, dCtx, { y: targetY, useBest: true }),
    );
    note(`stepped down toward warped floor y=${targetY}: ${d.status} (${d.message})`);
    return Math.abs(bot.entity.position.y - targetY) <= 4;
  };
  const climbUpToWarpedFloor = async (tx: number, tz: number): Promise<boolean> => {
    if (!inNether || job.ctx.signal.aborted) return false;
    const nearbyTarget = findNearestWarpedFloorTarget(bot, 64);
    const floorY = nearbyTarget?.y ?? forestFloorY(bot, tx, tz, 24);
    if (!needsClimbToWarpedFloor(bot.entity.position.y, floorY, 3) || floorY === null) return false;
    const goalX = nearbyTarget?.x ?? tx;
    const goalZ = nearbyTarget?.z ?? tz;
    await ensurePickaxeIfArmedWithWood();
    await healIfLow(job, 18, 'before climbing onto the warped floor');
    const stepCap = Math.min(64, Math.max(8, Math.ceil(floorY - bot.entity.position.y) * 2 + 8));
    const up = await digStairsUp(job.ctx, { x: goalX, z: goalZ }, stepCap, false, false, floorY);
    note(`climbed stairs toward warped floor y=${floorY} (${goalX},${goalZ}): ${up.stop} after ${up.steps} steps, now at y ${Math.floor(bot.entity.position.y)}`);
    if (needsClimbToWarpedFloor(bot.entity.position.y, floorY, 3) && !job.ctx.signal.aborted) {
      const climbH = Math.min(12, Math.max(1, Math.ceil(floorY - bot.entity.position.y)));
      const p = await pillarUp(bot, climbH, job.ctx.signal);
      note(`pillared up toward warped floor y=${floorY}: ${p.status} placed ${p.placed}, now at y ${Math.floor(bot.entity.position.y)}`);
    }
    if (nearbyTarget && !job.ctx.signal.aborted) {
      setAllowPillar(true);
      try {
        const g = await goTo(job.ctx, new goals.GoalNear(goalX, floorY, goalZ, 2), () => bot.entity.position.distanceTo(new Vec3(goalX, floorY, goalZ)), 12000, true, 6000);
        note(`walked onto warped_nylium at ${goalX} ${floorY} ${goalZ}: ${g.ok ? 'arrived' : g.reason}`);
      } finally {
        setAllowPillar(false);
      }
    }
    return Math.abs(bot.entity.position.y - floorY) <= 3;
  };
  let onWarpedLevel = true;
  if (item === 'ender_pearl') {
    await stepDownToWarpedFloor(bot.entity.position.x, bot.entity.position.z);
    if (inNether) {
      await climbUpToWarpedFloor(bot.entity.position.x, bot.entity.position.z);
    }
    await healIfLow(job, 18, 'before the first round of endermen');
    if (inNether && !job.ctx.signal.aborted) {
      const nearFloor = findNearestWarpedFloorTarget(bot, 8);
      onWarpedLevel = nearFloor !== null && Math.abs(bot.entity.position.y - nearFloor.y) <= 2;
      if (onWarpedLevel) {
        const roofOk = await buildEndermanRoof(job.ctx, bot.entity.position);
        if (roofOk) note(`built 3x3 Enderman roof at y+2 above ${bot.entity.position.floored()}`);
      } else {
        note(`skipping 3x3 Enderman roof and bridge hunt until on warped_nylium level (y=${Math.floor(bot.entity.position.y)}, target=${nearFloor?.y ?? 'none'})`);
      }
    }
  }
  if (item === 'blaze_rod' && spawnerAt && !job.ctx.signal.aborted) {
    await buildBlazeBunker(job.ctx, spawnerAt, note);
  }
  const beforeHunt = held(bot, [item]);
  let r: SkillOutcome =
    item === 'ender_pearl' && inNether && !onWarpedLevel
      ? { status: 'failed', cause: 'not_found_nearby', message: 'Not on warped_nylium floor yet; killed none.', evidence: [] }
      : await step(job, `${need} ${item}`, huntSkill, {
          item,
          count: spawnerAt ? Math.min(need, 2) : need,
          ...(spawnerAt ? { radius: 16 } : {}),
        });
  // At the spawner, two blazes at a time, backing off to heal between: seed 42 killed two, then went from 19 health to
  // dead in ten seconds under their fire.
  if (item === 'blaze_rod' && spawnerAt) {
    const sp = spawnerAt;
    for (let round = 0; round < 16 && held(bot, [item]) - beforeHunt < need && !job.ctx.signal.aborted; round++) {
      // Heal where it stands, sealed in out of the fireballs: walking back 63 blocks along the fortress bridges, seed
      // 20261109 went off one into the lava sea with its first rod in hand.
      if ((bot.health ?? 20) < 16) {
        const nearBuiltCell = canReachSpawnerCell();
        let didRetreat = false;
        if (nearBuiltCell) {
          note(`hurt (health ${Math.round(bot.health ?? 0)}); sealing inside built spawner cell to heal`);
        } else if ((bot.health ?? 20) > 13) {
          const back = pickSpawnerRetreat(bot, sp, fortressPath);
          if (back) {
            const g = await goTo(job.ctx, new goals.GoalNear(back.pos.x, back.standingY, back.pos.z, 1), () => bot.entity.position.distanceTo(back.pos), 7000, true);
            note(`fell back along the fortress to ${back.pos.floored()} to heal: ${g.ok ? 'arrived' : g.reason}`);
            didRetreat = true;
          } else {
            note(`no level fortress retreat within 32 blocks; sealing in near the spawner to heal`);
          }
        } else {
          note(`critically hurt (health ${Math.round(bot.health ?? 0)}); sealing in immediately to heal`);
        }
        await ensureNetherBlocks(job, 16, 10, '16 netherrack');
        await healNearSpawner(sp, 'sheltered by the spawner', !didRetreat);
      }
      // Back to the spawner before each round (pillaring allowed): seed 42 hunted ten rounds 40 blocks off it, out of
      // reach of every blaze.
      if (!atSpawnerFloor(bot.entity.position, sp)) {
        // Abort the return walk if health drops below 14 on the way so the next iteration falls back to heal instead of
        // walking straight into the spawner hurt (seed 20261109 died in 4 s walking back at 14.46 -> 11.96 -> 0).
        const g = await goToWhileHealthy(sp, true);
        note(`back toward the spawner: ${g.ok ? 'arrived' : g.reason}; ${bot.entity.position.distanceTo(sp).toFixed(0)} blocks off`);
        if ((bot.health ?? 20) < 14 && !job.ctx.signal.aborted) {
          note(`hurt on the way back to the spawner (health ${Math.round(bot.health ?? 0)}); healing first`);
          continue;
        }
        if (!atSpawnerFloor(bot.entity.position, sp) && !job.ctx.signal.aborted) {
          if (await dropThroughRoofToSpawner(job.ctx, sp)) {
            note(`dropped through roof back onto spawner floor; ${bot.entity.position.distanceTo(sp).toFixed(0)} blocks off`);
          }
        }
        if (!atSpawnerFloor(bot.entity.position, sp) && !job.ctx.signal.aborted) {
          const t = await tunnelWhileHealthy({ x: sp.x, y: sp.y - 1, z: sp.z }, 2, 80);
          note(`tunnelled back toward the spawner: ${t.stop}; ${bot.entity.position.distanceTo(sp).toFixed(0)} blocks off`);
        }
        if ((bot.health ?? 20) < 14 && !job.ctx.signal.aborted) {
          note(`hurt while tunnelling back to the spawner (health ${Math.round(bot.health ?? 0)}); healing first`);
          continue;
        }
        // Out of reach of its blazes all the same: more rounds here only spend the time (seed 42 hunted ten, 39 blocks
        // under the spawner, for nothing).
        if (bot.entity.position.distanceTo(sp) > 16) {
          note(`could not get back within 16 blocks of the spawner; stopping the rounds`);
          break;
        }
      }
      const left = need - (held(bot, [item]) - beforeHunt);
      if (left <= 0) break;
      r = await step(job, `${left} ${item}`, huntSkill, { item, count: Math.min(left, 2), radius: 16 });
      if (r.status === 'failed' && r.cause !== 'not_found_nearby' && r.cause !== 'too_dangerous') break;
    }
  }
  // Endermen wander: none in sight is a walk to new ground, not the end (up to six walks of 64 blocks).
  if (item === 'ender_pearl') {
    const start = held(bot, [item]);
    let idleWalks = 0;
    let forestStalls = 0;
    let skipNear: Vec3 | null = (r.status === 'failed' && /killed none/i.test(r.message ?? '')) ? bot.entity.position.clone() : null;
    for (let walk = 0; walk < 64 && idleWalks < 20 && held(bot, [item]) - start < need && r.status !== 'done' && !job.ctx.signal.aborted; walk++) {
      // Heal before moving on: a partial hunt or hoglin pillar reflex can leave the bot low, and walking off a pillar at 4 HP is fatal.
      await healIfLow(job, 18, 'while looking for endermen');
      let [dx, dz] = [[64, 0], [0, 64], [-64, 0], [0, -64], [64, 64], [-64, -64], [64, -64], [-64, 64], [96, 0], [0, 96], [-96, 0], [0, -96]][walk % 12];
      // In the Nether, stay in the warped forest: walk to its far side along a turning heading, unless two consecutive
      // walks toward the forest edge stalled at a chasm (then detour along open cardinal/diagonal headings first).
      const inForest = inNether && forestStalls < 2 ? pickForestWalkTarget(bot, walk) : null;
      if (inForest) [dx, dz] = [inForest.x - bot.entity.position.x, inForest.z - bot.entity.position.z];
      const walkState = { walked: 0, last: null };
      const w = await walkXZ(job.ctx, walkState, bot.entity.position.x + dx, bot.entity.position.z + dz, 4, () =>
        (!skipNear || walkState.walked >= 20) &&
        Object.values(bot.entities).some((e: any) => e?.name === 'enderman' && e.position && (!skipNear || e.position.distanceTo(skipNear) >= 20) && e.position.distanceTo(bot.entity.position) < (walkState.walked >= 20 ? 36 : 14))
      );
      note(`walked ${dx} ${dz} looking for endermen: ${w}`);
      let tunnelSteps = 0;
      const goalX = bot.entity.position.x + dx;
      const goalZ = bot.entity.position.z + dz;
      const nyliumFloorY = inNether ? forestFloorY(bot, goalX, goalZ, 16) : null;
      const floorY = inNether
        ? pickEndermanTargetFloorY(Object.values(bot.entities ?? {}), bot.entity.position, nyliumFloorY)
        : null;
      const offFloor = floorY !== null && Math.abs(bot.entity.position.y - floorY) > 4;
      if (offFloor && floorY !== null && bot.entity.position.y > floorY + 4 && !job.ctx.signal.aborted) {
        if (await stepDownToWarpedFloor(goalX, goalZ)) tunnelSteps = Math.max(tunnelSteps, 4);
      } else if (offFloor && floorY !== null && floorY > bot.entity.position.y + 4 && !job.ctx.signal.aborted) {
        const stepCap = Math.min(64, Math.max(8, Math.ceil(floorY - bot.entity.position.y) * 2 + 8));
        const up = await digStairsUp(job.ctx, { x: goalX, z: goalZ }, stepCap, false, false, floorY);
        tunnelSteps = Math.max(tunnelSteps, up.steps);
        note(`dug stairs up toward warped floor y=${floorY}: ${up.stop} after ${up.steps} steps, now at y ${Math.floor(bot.entity.position.y)}`);
        const hasBlocks = BRIDGE_BLOCKS.some((n) => (bagCounts(bot)[n] ?? 0) > 0);
        const meNow = bot.entity.position;
        const head1 = bot.blockAt(new Vec3(Math.floor(meNow.x), Math.floor(meNow.y) + 2, Math.floor(meNow.z)));
        const head2 = bot.blockAt(new Vec3(Math.floor(meNow.x), Math.floor(meNow.y) + 3, Math.floor(meNow.z)));
        const headroomOpen = (!head1 || AIR_LIKE.test(head1.name)) && (!head2 || AIR_LIKE.test(head2.name));
        const climb = pillarFallbackHeight(meNow.y, floorY, up.steps, hasBlocks, headroomOpen);
        if (climb > 0 && !body.reflexActive && !job.ctx.signal.aborted) {
          const yBefore = Math.floor(meNow.y);
          const p = await techniquePillarUp(bot, climb, job.ctx.signal);
          const gained = Math.max(0, Math.floor(bot.entity.position.y) - yBefore);
          tunnelSteps = Math.max(tunnelSteps, gained);
          note(`pillared up toward warped floor y=${floorY}: ${p.status} gained ${gained}, now at y ${Math.floor(bot.entity.position.y)}`);
        }
      }
      if (((w !== 'arrived' && walkState.walked < 16) || offFloor) && !job.ctx.signal.aborted) {
        await healIfLow(job, 18, 'before tunnelling for endermen');
        const me = bot.entity.position;
        const targetY = Math.max(NETHER_SAFE_Y, floorY ?? Math.floor(me.y));
        const t = await tunnelWhileHealthy({ x: Math.floor(me.x + dx * 0.4), y: targetY, z: Math.floor(me.z + dz * 0.4) }, 2, 40, 15);
        tunnelSteps = Math.max(tunnelSteps, t.steps);
        note(`tunnelled looking for endermen: ${t.stop} after ${t.steps} steps`);
      }
      if (!movedEnoughForEndermen(walkState.walked, tunnelSteps)) {
        idleWalks++;
        if (inForest) forestStalls++;
        continue;
      }
      forestStalls = 0;
      const left = need - (held(bot, [item]) - start);
      // Back to health before the next round: endermen hit hard, and one night of rounds back to back killed the bot
      // eight times. Sealed in and rested to 18, not just fed: seed 42 went back at 14.9 and an enderman took it to 3.6
      // in three seconds.
      await healIfLow(job, 18, 'before the next round of endermen');
      const beforeRoundHeld = held(bot, [item]);
      r = await step(job, `${left} ${item}`, huntSkill, { item, count: left });
      const progressed = held(bot, [item]) > beforeRoundHeld || !/killed none/i.test(r.message ?? '');
      idleWalks = progressed ? 0 : idleWalks + 1;
      const sameLevelNearby = Object.values(bot.entities ?? {}).some(
        (e: any) =>
          e?.name === 'enderman' &&
          e.isValid !== false &&
          e.position &&
          Math.abs(e.position.y - bot.entity.position.y) <= 4 &&
          e.position.distanceTo(bot.entity.position) <= 28,
      );
      skipNear = (r.status === 'failed' && /killed none/i.test(r.message ?? '') && !sameLevelNearby)
        ? bot.entity.position.clone()
        : null;
    }
  }
  // Back to the portal the Nether hunt started by, so the next step can go through it.
  if (item === 'ender_pearl' && inNether) {
    const back = await walkXZ(job.ctx, { walked: 0, last: null }, before.x, before.z, 3, () => false);
    note(`walked back from the warped forest toward ${before.floored()}: ${back}`);
  }
  // Away from the spawner and fed again before going on: stage 4 ended at the spawner on 9.9 health, and the next
  // stage, starting there, was fireballed dead in 2 s.
  if (item === 'blaze_rod') {
    await healIfLow(job, 18, 'before leaving the spawner');
    for (let leg = 0; leg < 3 && Math.hypot(bot.entity.position.x - before.x, bot.entity.position.z - before.z) > 6 && !job.ctx.signal.aborted; leg++) {
      await walkXZ(job.ctx, { walked: 0, last: null }, before.x, before.z, 3, () => (bot.health ?? 20) < 15);
      if ((bot.health ?? 20) < 18) await healIfLow(job, 18, 'while leaving the spawner');
      else break;
    }
    for (let i = 0; i < 4 && (bot.health ?? 20) < 18 && (bot.food ?? 20) < 20; i++) {
      const e = await runSkill(eatSkill, job.ctx, {});
      if (e.status !== 'done') break;
    }
    note(`left the spawner; health ${Math.round(bot.health ?? 0)}, food ${bot.food}`);
  }
  // A partial hunt (some got, then none left or none to spare) is retried by the caller's loop, which then stops on the failure.
  if (r.status === 'failed') throw new ObtainStop(`Hunting for ${item} failed: ${r.message}`, r.cause ?? 'unknown', r.fix);
}

async function viaMining(job: Job, item: string, need: number, way: { blocks: string[] }): Promise<void> {
  const bot = job.ctx.bot;
  const startHeld = held(bot, [item]);
  // The tool first: the search below may dig (deep ores) and the mining needs it anyway.
  const plan = toolPlanFor(way.blocks[0], blockRequiresTool(way.blocks[0]));
  // Every mining call makes a new pickaxe when the old one wore out (a tunnel to an ore wore out seed 7's, and the
  // mining after it stopped with missing_tool).
  const mineOn = async (label: string, args: { block: string; count: number; maxDistance: number }): Promise<SkillResult> => {
    let res = await step(job, label, mineSkill, args);
    for (let again = 0; again < 2 && res.status !== 'done' && res.cause === 'missing_tool' && plan.requiresTool; again++) {
      const tool = minimumTool(plan);
      if (!tool) break;
      job.ctx.log(`[obtain] ${args.block}: the tool is gone; making a ${tool} and mining on`);
      await acquire(job, tool, 1);
      res = await step(job, label, mineSkill, args);
    }
    return res;
  };
  if (plan.requiresTool && !plan.workingTools.some((t) => held(bot, [t]) > 0)) {
    const tool = minimumTool(plan);
    if (!tool) throw new ObtainStop(`No tool can harvest ${way.blocks[0]}.`, 'missing_tool');
    await acquire(job, tool, 1);
  }
  // Prefer a block kind that is actually nearby; ores come in stone and deepslate forms.
  const nearBlock = () => way.blocks.find((b) => bot.findBlock({ matching: (x: any) => x.name === b, maxDistance: 64 }));
  let near = nearBlock();
  // Deep ores (diamond, redstone): dig a staircase down to their level first, then look again, so the bot never walks
  // into caves on the way. With one already in sight, go only as deep as it is.
  const oreY = () => {
    const found = bot.findBlock({ matching: (x: any) => way.blocks.includes(x.name), maxDistance: 64 });
    return found ? found.position.y : null;
  };
  const deepY = descentTarget(way.blocks[0], Math.floor(bot.entity.position.y), oreY());
  if (deepY !== null) {
    const dropLevels = Math.floor(bot.entity.position.y) - deepY;
    if (dropLevels > 24) {
      if (held(bot, ['stick']) < 8) {
        await acquire(job, 'stick', 8 - held(bot, ['stick'])).catch(() => undefined);
      }
      if (held(bot, ['crafting_table']) < 1) {
        await acquire(job, 'crafting_table', 1).catch(() => undefined);
      }
    }
    const down = await step(job, `dig down to y ${deepY}`, descendSkill, { y: deepY });
    if (down.status !== 'done') throw new ObtainStop(`Could not dig down to ${way.blocks[0]} level: ${down.message}`, down.cause ?? 'unknown', down.fix);
    near = nearBlock();
  }
  if (!near) {
    // Nothing within reach: go looking (the places memory first, then outward), or branch-mine if deep underground.
    const found = await step(job, `find ${way.blocks[0]}`, exploreForSkill, { target: way.blocks[0], ...(/mushroom$/.test(way.blocks[0]) ? { maxDistance: 96 } : {}) });
    near = nearBlock();
    if (!near && deepTargetY(way.blocks[0]) !== null && Math.floor(bot.entity.position.y) <= 0) {
      job.ctx.log(`[obtain] branch-mining at depth for ${way.blocks[0]}`);
      await branchMineForOre(job.ctx, way.blocks, 48);
      near = nearBlock();
    }
    if (!near && found.status === 'failed') throw new ObtainStop(`No ${way.blocks[0]} within reach and the search failed: ${found.message}`, found.cause ?? 'not_found_nearby', found.fix);
  }
  near ??= way.blocks[0];
  // Descending 120 blocks and branch-mining fills empty slots with deepslate/tuff/cobblestone: clear junk before mining ore.
  const freeBeforeMine = await dropJunk(bot, 6, [item, ...job.stack]);
  if (Object.keys(freeBeforeMine).length) {
    job.evidence.push(`dropped junk before mining ${near}: ${Object.entries(freeBeforeMine).map(([n, c]) => `${c} ${n}`).join(', ')}`);
  }
  // A chance drop (flint from gravel, about one in ten): break several blocks for each one wanted.
  const blocks = item === 'flint' ? need * 8 : need;
  let r = await step(job, `${need} ${item}`, mineSkill, { block: near, count: blocks, maxDistance: 64 });
  if (r.status === 'failed' && r.cause === 'inventory_full') {
    await dropJunk(bot, 8, [item, ...job.stack]);
    const left = need - (held(bot, [item]) - startHeld);
    if (left > 0) r = await step(job, `${left} ${item}`, mineSkill, { block: nearBlock() ?? near, count: item === 'flint' ? left * 8 : left, maxDistance: 64 });
  }
  // The pickaxe wore out partway (stage 2 on seed 20261109 broke its iron one on the diamonds): make another, go on.
  for (let again = 0; again < 2 && r.status !== 'done' && r.cause === 'missing_tool' && plan.requiresTool; again++) {
    const tool = minimumTool(plan);
    if (!tool) break;
    job.ctx.log(`[obtain] ${near}: the tool is gone; making a ${tool} and mining on`);
    await acquire(job, tool, 1);
    const left = need - (held(bot, [item]) - startHeld);
    if (left <= 0) break;
    r = await step(job, `${left} ${item}`, mineSkill, { block: nearBlock() ?? near, count: item === 'flint' ? left * 8 : left, maxDistance: 64 });
  }
  if (held(bot, [item]) - startHeld >= need) return;
  // An ore in sight the pathfinder finds no way to (stage 3 on seed 7: iron 20 blocks off, "no path"): tunnel straight
  // to it, then mine again.
  if (r.status === 'failed' && (r.cause === 'unreachable' || r.cause === 'no_progress')) {
    // Off wet ground first: every digger refuses to cut beside water.
    if (!(await leaveWater(job.ctx))) job.evidence.push('could not get clear of the water around the bot');
    const ore = bot.findBlock({ matching: (x: any) => way.blocks.includes(x.name), maxDistance: 32 });
    if (ore) {
      const t = await tunnelToward(job.ctx, { x: ore.position.x, y: ore.position.y, z: ore.position.z }, 2, 64);
      job.evidence.push(`tunnelled toward the ${ore.name} at ${ore.position}: ${t.stop} after ${t.steps} steps${t.detail ? ` (${t.detail})` : ''}`);
      const left = need - (held(bot, [item]) - startHeld);
      if (left > 0) r = await mineOn(`${left} ${item}`, { block: ore.name, count: item === 'flint' ? left * 8 : left, maxDistance: 64 });
      if (held(bot, [item]) - startHeld >= need) return;
    }
  }
  // Deep down, ores out of reach or too slow to get to: branch-mine a fresh stretch and try once more.
  // Any ore, not just the deep ones: out of reach, go down to where it is common and branch-mine there.
  const deepest = oreRetryY(way.blocks[0]);
  if (r.status === 'failed' && (r.cause === 'no_progress' || r.cause === 'unreachable' || r.cause === 'not_found_nearby') && deepest !== null) {
    // The one ore that set the depth may be out of reach (seed 42 stopped at y 9 on a lone diamond it never got to):
    // go down to the ore's usual level first, then branch-mine.
    if (Math.floor(bot.entity.position.y) > deepest + 6) {
      const down = await step(job, `dig down to y ${deepest}`, descendSkill, { y: deepest });
      if (down.status !== 'done') throw new ObtainStop(`Could not dig down to ${way.blocks[0]} level: ${down.message}`, down.cause ?? 'unknown', down.fix);
    }
    job.ctx.log(`[obtain] ${near}: ${r.cause}; branch-mining a fresh stretch and trying again`);
    // Only an ore close by ends the branch: the far ones in sight are the ones that could not be reached.
    // An ore within 4: the ores further off in sight may be the unreachable ones (stage 3 on seed 7 stopped at once on one).
    await branchMineForOre(job.ctx, way.blocks, 48, 4);
    const again = way.blocks.find((b) => bot.findBlock({ matching: (x: any) => x.name === b, maxDistance: 4 })) ?? nearBlock();
    if (again) r = await mineOn(`${need} ${item}`, { block: again, count: need, maxDistance: 64 });
  }
  if (r.status === 'failed') throw new ObtainStop(`Mining ${near} failed: ${r.message}`, r.cause ?? 'unknown', r.fix);
}

export const obtainSkill: SkillDefinition<ObtainArgs> = {
  name: 'obtain',
  summary:
    'obtain {item, count}: get `count` more of any item ("food": cooked meat from any farm animals about; "logs": logs of any wood) by chopping, crafting, smelting or mining, fetching the ingredients, tools, fuel and stations along the way. Raw meat, leather, feathers and wool come from hunting passive animals, so cooked food works end to end. Stops and reports when the item only comes from other mobs, chests or trading, or a step fails.',
  args: Args,
  check(ctx, a) {
    if (a.item === 'food' || a.item === 'logs') return { ok: true };
    if (!(ctx.bot.registry as any).itemsByName[a.item]) return { ok: false, cause: 'invalid_args', message: `There is no item called "${a.item}".` };
    if (!waysToGet(a.item).length && !isLog(a.item)) return { ok: false, cause: 'invalid_args', message: `${a.item} cannot be obtained in survival.` };
    return { ok: true };
  },
  async run(ctx, args): Promise<SkillOutcome> {
    const job: Job = { ctx, steps: 0, evidence: [], stack: [] };
    // "food": cooked meat of any kind, from whatever farm animals the seed has about.
    if (args.item === 'food') {
      const before = held(ctx.bot, MEALS);
      try {
        await acquireFood(job, args.count);
      } catch (err) {
        const got = Math.max(0, held(ctx.bot, MEALS) - before);
        if (err instanceof ObtainStop) return { status: got > 0 ? 'partial' : err.cause === 'interrupted' ? 'interrupted' : 'failed', cause: err.cause, message: `${err.message} (got ${got} of ${args.count} meals)`, fix: err.fix, evidence: job.evidence };
        throw err;
      }
      return { status: 'done', message: `Obtained ${held(ctx.bot, MEALS) - before} meals in ${job.steps} steps.`, evidence: job.evidence };
    }
    // "logs": logs of any wood, from whatever trees are about. Carried down, they become the sticks deep work needs
    // (stage 2 on seed 7 reached its diamond pickaxe at y 58 under sand with no wood, torches having used its sticks).
    if (args.item === 'logs') {
      const names = Object.keys((ctx.bot.registry as any).itemsByName).filter((n) => /_log$/.test(n) && !n.startsWith('stripped_'));
      const before = held(ctx.bot, names);
      try {
        await acquire(job, 'oak_log', args.count, names);
      } catch (err) {
        const got = held(ctx.bot, names) - before;
        if (err instanceof ObtainStop) return { status: got > 0 ? 'partial' : err.cause === 'interrupted' ? 'interrupted' : 'failed', cause: err.cause, message: `${err.message} (got ${got} of ${args.count} logs)`, fix: err.fix, evidence: job.evidence };
        throw err;
      }
      return { status: 'done', message: `Obtained ${held(ctx.bot, names) - before} logs in ${job.steps} steps.`, evidence: job.evidence };
    }
    const a = args;
    const before = held(ctx.bot, [a.item]);
    try {
      await acquire(job, a.item, a.count);
    } catch (err) {
      const got = held(ctx.bot, [a.item]) - before;
      if (err instanceof ObtainStop) {
        return { status: got > 0 ? 'partial' : err.cause === 'interrupted' ? 'interrupted' : 'failed', cause: err.cause, message: `${err.message} (got ${got} of ${a.count} ${a.item})`, fix: err.fix, evidence: job.evidence };
      }
      throw err;
    }
    const got = held(ctx.bot, [a.item]) - before;
    return { status: 'done', message: `Obtained ${got} ${a.item} in ${job.steps} steps.`, evidence: job.evidence };
  },
};
