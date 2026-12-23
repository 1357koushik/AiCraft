import { z } from 'zod';
import type { Bot } from 'mineflayer';
import { Vec3 } from 'vec3';
import { goals } from 'mineflayer-pathfinder';
import { updatePathfinderMovements } from '../actions/techniques.js';
import { body } from '../reflexes/body.js';
import { HOSTILE, bestWeaponInHand, creeperFusing, lowerShield, shieldBetweenSwings } from '../reflexes/guard.js';
import { lootTableItems } from '../knowledge/harvest.js';
import { Precondition, SkillContext, SkillDefinition, SkillOutcome, runSkill } from './contract.js';
import { pickUpDrops } from './collect_drops.js';
import { hasLavaNearPos, isSafePearlDrop } from './enderman_farm.js';
import { dropJunk, JUNK_KEEP } from './junk.js';
import { CREEPER_BACKOFF, creeperBackStep, creeperStrike } from './guard.js';
import { countItems, goTo, sleep, stopMotion, stopPathfinder, stripNs } from './world.js';
import { hasBowAndArrows, hasLineOfSight, hasLineOfSightAt, shootBowAt, meleeAimPoint } from '../reflexes/combat.js';
import { equipItem } from './equip.js';
import { placeSkill } from './place.js';
import { equipFastest } from './dig_stairs.js';

/**
 * hunt: kill passive farm animals for what they drop (beef, porkchop, mutton, chicken, rabbit, leather, feathers...).
 *
 * A hostile mob is hunted only when the LLM names it in `animal` ("zombie", "skeleton", "spider", "creeper"...; the
 * reflexes' HOSTILE list, nothing else): `count` is then kills (or `item` as for animals), `spare` does not apply, and a
 * creeper is hit with a sprinting swing and then backed away from, as the guard skill does. Neutral mobs (endermen,
 * piglins, wolves), players, pets, villagers and golems are never in either list.
 *
 * Who may be attacked among animals: only the animals in HUNTABLE, adults (a calf drops nothing and is the herd's future), with no
 * name tag. Players, villagers, golems, horses and donkeys, wolves, cats, parrots and every other mob are never in
 * the list, so they can never be picked, and a named animal is somebody's pet whatever its species.
 *
 * `count` means "this many more of `item`" when `item` is given (beef x3), else "this many kills" of `animal`.
 * `spare` (default 2) animals of a kind are always left alive within SPARE_RADIUS of where the hunt started, so a
 * pen or a small herd is not wiped out; when only the spare ones are left the skill stops and says so.
 *
 * Kills are counted from the animal's death right after one of the bot's own swings (like guard), and the result is
 * read from the inventory: the item count must really have gone up.
 *
 * explore_for only searches for blocks, not animals, so when none are around the fix hint points at moving to
 * grassland or a village rather than at a search that cannot find them.
 */

/** Animals this skill may kill. Goats drop nothing, so they are hunted only when named in `animal`. */
export const HUNTABLE = ['cow', 'mooshroom', 'pig', 'sheep', 'chicken', 'rabbit', 'goat'] as const;
const PASSIVE_DEFAULT = HUNTABLE.filter((a) => a !== 'goat');

/**
 * Mobs hunted for what they drop when an item is asked for and no farm animal drops it: the way to ender pearls
 * (endermen, neutral until hit) and blaze rods (blazes, which fly), and the common hostile drops. The first
 * independent audit found pearls and blaze rods could not be obtained at all, which blocks the eyes and the End.
 */
export const DROP_MOBS = ['enderman', 'blaze', 'skeleton', 'stray', 'spider', 'cave_spider', 'creeper', 'zombie', 'husk', 'drowned', 'witch', 'wither_skeleton', 'slime', 'magma_cube', 'ghast', 'guardian', 'phantom'] as const;
/** Mobs that fly or hover out of sword reach: shot with a bow when one is held. */
const FLYING = new Set(['blaze', 'ghast', 'phantom']);

const Args = z
  .object({
    animal: z.string().min(1).transform((s) => s.trim().toLowerCase().replace(/^minecraft:/, '').replace(/s$/, '')).optional(),
    item: z.string().min(1).transform(stripNs).optional(),
    count: z.number().int().min(1).max(64).default(1),
    spare: z.number().int().min(0).max(32).default(2),
    radius: z.number().int().min(4).max(48).optional(),
  })
  .refine((a) => a.animal || a.item, { message: 'give an animal or an item to hunt for' });
type HuntArgs = z.infer<typeof Args>;

const SEARCH_RADIUS = 48;
const SPARE_RADIUS = 32;
const SWING_REACH = 3.0;
/** How long a hunt for a mob drop (pearls, rods) waits for another mob to spawn before it gives up. */
const SPAWN_WAIT_MS = 45000;
/** shootBowAt refuses closer than 4 blocks; past this a flyer is shot, inside it the bot closes in to swing. */
const BOW_MIN = 4.5;
/** A creeper is struck from a little farther, as in guard, since the reflex runs from it inside 3 blocks. */
const CREEPER_REACH = 3.2;
/** A sword's attack cooldown, as in the fight reflex. */
const SWING_MS = 650;
const ENGAGE_MS = 25000;
/** Following a target this long without moving a block means the follow goal found no way: walk there instead. */
const CHASE_STALL_MS = 6000;
// 180 s (not 40 s): 6 unreachable endermen at 25 s each took 150 s, so 40 s expired mid-cycle and seed 42 looped for 8 min with 0 swings.
const IGNORE_MS = 180000;
const KILL_WINDOW_MS = 3000;
const DROP_WAIT_MS = 700;

/**
 * True when a mob-drop hunt has given up on enough unreachable targets since its last kill to stop and let the
 * caller walk to new ground rather than cycling the same unreachable mobs forever (stage 5 on seed 42).
 */
export function shouldStopUnreachableHunt(giveUpsSinceKill: number, mobDrops: boolean, limit = 4): boolean {
  return mobDrops && giveUpsSinceKill >= limit;
}

/**
 * True when consecutive item-drop collections failed with no progress, meaning the bot is killing mobs from an
 * unreachable perch (seed 7 killed 11 blazes from a roof 4 blocks above the spawner and collected 0 rods).
 */
export function shouldStopUnreachableDrops(unreachableStreak: number, hasItem: boolean, limit = 3): boolean {
  return hasItem && unreachableStreak >= limit;
}

/**
 * True when an enderman is out of sword reach across a ledge with eye line-of-sight and has not yet been
 * gaze-pulled in this hunt (seed 42 stage 5 stalled above warped forest shelves because installEndermanGaze avoids eyes).
 */
export function shouldGazePullEnderman(mob: { name?: string; position: Vec3; isValid?: boolean }, me: Vec3, hasEyeLos: boolean, alreadyPulled: boolean): boolean {
  if (mob.name !== 'enderman' || mob.isValid === false || !hasEyeLos || alreadyPulled) return false;
  const d = mob.position.distanceTo(me);
  return d > SWING_REACH && d <= SEARCH_RADIUS;
}

/** Eye target for an enderman, nudged off dead-level pitch so installEndermanGaze lets the look through. */
export function endermanEyePoint(mob: { position: Vec3; height?: number }, me: Vec3): Vec3 {
  let y = mob.position.y + (mob.height ?? 2.9) * 0.88;
  if (Math.abs(y - (me.y + 1.62)) < 0.02) y += 0.04;
  return new Vec3(mob.position.x, y, mob.position.z);
}

/** Animals whose loot table drops `item` (from the game's loot tables), in HUNTABLE order. */
export function animalsDropping(item: string): string[] {
  return HUNTABLE.filter((a) => dropsOf(a).includes(item));
}

/** Who to hunt for `item`: the farm animals that drop it, else the DROP_MOBS that do. */
export function mobsDropping(item: string): string[] {
  const animals = animalsDropping(item);
  if (animals.length) return animals;
  return DROP_MOBS.filter((m) => dropsOf(m).includes(item));
}

/** What an animal drops (game loot table). */
export function dropsOf(animal: string): string[] {
  try {
    return lootTableItems(`entities/${animal}`, { followRefs: true });
  } catch {
    return [];
  }
}

function metaValue(e: any, index: number): any {
  const m = e?.metadata?.[index];
  return m && typeof m === 'object' && !Array.isArray(m) && 'value' in m ? m.value : m;
}

/** Index of a metadata key in the entity's metadata array, from minecraft-data (falls back to the 1.21 layout). */
function metaIndex(bot: Bot | undefined, name: string, key: string, fallback: number): number {
  const keys: string[] | undefined = (bot?.registry as any)?.entitiesByName?.[name]?.metadataKeys;
  const i = keys ? keys.indexOf(key) : -1;
  return i >= 0 ? i : fallback;
}

/** True for a hostile mob this skill may hunt when it is named. */
export const isHostileName = (name: string | undefined): boolean => name !== undefined && HOSTILE.has(name);

/** True for an entity this skill may attack: a listed adult animal, or a named hostile mob, that is alive and has no name tag. */
export function isHuntTarget(e: any, allowed: readonly string[] = PASSIVE_DEFAULT, bot?: Bot): boolean {
  if (!e?.position || !e.name || e.isValid === false) return false;
  if (e.type === 'player' || e.username) return false;
  if (!allowed.includes(e.name) || !((HUNTABLE as readonly string[]).includes(e.name) || isHostileName(e.name) || (DROP_MOBS as readonly string[]).includes(e.name))) return false;
  const nameTag = metaValue(e, metaIndex(bot, e.name, 'custom_name', 2));
  if (nameTag !== undefined && nameTag !== null && nameTag !== false && nameTag !== '') return false;
  if (isHostileName(e.name) || (DROP_MOBS as readonly string[]).includes(e.name)) return true;
  if (metaValue(e, metaIndex(bot, e.name, 'baby', 16)) === true) return false;
  return true;
}

interface Candidates {
  /** Targets that may be killed now, nearest first. */
  targets: any[];
  /** Adults of each species alive near the start. */
  alive: Record<string, number>;
  /** Targets left alone only because of `spare`. */
  spared: number;
}

/** True when a passive food hunt should drop a swimming target immediately instead of risking drowning loops. */
export function shouldSkipSwimmingFoodTarget(
  targetName: string,
  targetInWater: boolean,
  botOxygenLevel: number | undefined,
  engagedMs: number,
): boolean {
  if (!targetInWater) return false;
  if (isHostileName(targetName) || (DROP_MOBS as readonly string[]).includes(targetName)) return false;
  if (botOxygenLevel !== undefined && botOxygenLevel < 18) return true;
  return engagedMs > 4000;
}

/** True when a canopy/Nether hunt should abandon a distant Enderman early instead of waiting 25s at d=38m. */
export function shouldAbandonDistantEnderman(targetName: string, dist: number, engagedMs: number): boolean {
  return targetName === 'enderman' && dist > 14 && engagedMs > 8000;
}

/** Finds an existing valid 3x3 Enderman canopy within `radius` blocks so hunts reuse instead of rebuilding. */
export function findNearbyValidCanopy(bot: any, center: Vec3, radius = 10): Vec3 | null {
  if (typeof bot?.blockAt !== 'function') return null;
  let best: Vec3 | null = null;
  let bestD = Infinity;
  for (let dx = -radius; dx <= radius; dx++) {
    for (let dz = -radius; dz <= radius; dz++) {
      for (let dy = -2; dy <= 2; dy++) {
        const d = Math.hypot(dx, dy, dz);
        if (d >= bestD) continue;
        const cand = center.offset(dx, dy, dz);
        if (isEndermanCanopyValid(bot, cand)) {
          bestD = d;
          best = cand;
        }
      }
    }
  }
  return best;
}

export function pickTargets(entities: Iterable<any>, species: readonly string[], me: Vec3, spot: Vec3, spare: number, ignored: Map<number, number>, now: number, dead: Set<number>, bot?: Bot, radius = SEARCH_RADIUS, pulled?: Set<number>): Candidates {
  const alive: Record<string, number> = {};
  const all: any[] = [];
  for (const e of entities) {
    if (!isHuntTarget(e, species, bot) || dead.has(e.id)) continue;
    if (e.position.distanceTo(spot) <= SPARE_RADIUS) alive[e.name] = (alive[e.name] ?? 0) + 1;
    if (e.position.distanceTo(me) <= radius && (radius >= SEARCH_RADIUS || e.position.distanceTo(spot) <= radius) && (ignored.get(e.id) ?? 0) <= now) all.push(e);
  }
  // With nothing to spare every one in range is a target: the spared ones are counted within SPARE_RADIUS only, so an
  // animal 32 to 48 blocks off counted none alive and was never taken, even at spare 0 ("only 3 sheep ... 0 spared").
  // Endermen one at a time: one hit draws in the others near it, and two at once took seed 42 from 12 health to 1 in
  // five seconds. An enderman with others within 8 blocks counts 24 blocks further off for each; already gaze-pulled
  // targets keep focus first so hunt finishes them before exiting (seed 42 pulled 7416 then abandoned hunt 3 s later).
  const crowd = (e: any) => (e.name === 'enderman' ? all.filter((o) => o !== e && o.name === 'enderman' && o.position.distanceTo(e.position) <= 8).length * 24 : 0);
  const inWater = (e: any) => Boolean(e.isInWater) || (typeof (bot as any)?.blockAt === 'function' && /water/.test((bot as any).blockAt(e.position.floored())?.name ?? ''));
  const verticalPenalty = (e: any) => (e.name === 'enderman' && Math.abs(e.position.y - me.y) > 4 ? 25 : 0);
  const score = (e: any) => e.position.distanceTo(me) + crowd(e) + verticalPenalty(e) + (inWater(e) ? 40 : 0) - (pulled?.has(e.id) ? 32 : 0);
  const targets = all.filter((e) => spare === 0 || isHostileName(e.name) || (DROP_MOBS as readonly string[]).includes(e.name) || (alive[e.name] ?? 0) > spare).sort((a, b) => score(a) - score(b));
  return { targets, alive, spared: all.length - targets.length };
}

function speciesFor(args: HuntArgs): { species: string[]; error?: string } {
  if (args.animal) {
    if (!(HUNTABLE as readonly string[]).includes(args.animal) && !isHostileName(args.animal)) {
      return { species: [], error: `${args.animal} is not a mob this skill hunts (cow, mooshroom, pig, sheep, chicken, rabbit, goat, or a hostile mob such as zombie, skeleton, spider, creeper). Pets, villagers, golems, horses and neutral mobs are never attacked.` };
    }
    return { species: [args.animal] };
  }
  const list = mobsDropping(args.item!);
  if (!list.length) return { species: [], error: `No animal or mob this skill hunts drops ${args.item}.` };
  return { species: list };
}

function check(ctx: { bot: Bot }, args: HuntArgs): Precondition {
  const bot = ctx.bot;
  if (!(bot as any).pathfinder) return { ok: false, cause: 'unknown', message: 'The pathfinder is not available.' };
  if (args.item && !bot.registry.itemsByName[args.item]) return { ok: false, cause: 'invalid_args', message: `There is no item called "${args.item}".` };
  const s = speciesFor(args);
  if (s.error) return { ok: false, cause: 'invalid_args', message: s.error, fix: 'name a farm animal (cow, pig, sheep, chicken, rabbit), a hostile mob (zombie, skeleton, spider, creeper...) or an item one of them drops (beef, porkchop, mutton, chicken, rabbit, leather, feather, wool)' };
  const me = bot.entity.position;
  const c = pickTargets(Object.values(bot.entities), s.species, me, me, args.spare, new Map(), Date.now(), new Set(), bot);
  if (c.targets.length) return { ok: true };
  // Pearls and rods come from mobs that keep spawning: none in sight yet is a wait (SPAWN_WAIT_MS), not a refusal.
  if (args.item && s.species.length && s.species.every((m) => (DROP_MOBS as readonly string[]).includes(m))) return { ok: true };
  const what = s.species.join(' or ');
  if (c.spared > 0) {
    return { ok: false, cause: 'blocked', message: `Only ${c.spared} ${what} within ${SEARCH_RADIUS} blocks and ${args.spare} must be spared.`, fix: `set spare lower to take them, or find another herd of ${what}` };
  }
  return { ok: false, cause: 'not_found_nearby', message: `No ${what} within ${SEARCH_RADIUS} blocks.`, fix: `walk to where ${what} live (grassland or a village; explore_for searches blocks only, so try explore_for {target:"village"} or another direction) and hunt again` };
}

function heldCount(bot: Bot, item: string): number {
  return countItems(bot, (n) => n === item);
}

/**
 * Below this health a hunt for drops (rods, pearls) stops and hands back to heal. 14, not 10: a blaze sets the bot
 * alight, the fire cannot be put out in the Nether, and seed 20261109 burned to death from there while building its
 * shelter, three rods in hand.
 */
const HUNT_MIN_HEALTH = 16;

const CANOPY_BLOCKS = ['netherrack', 'cobblestone', 'dirt', 'cobbled_deepslate', 'basalt', 'blackstone', 'soul_sand', 'soul_soil'];

function pickCanopyBlock(bot: Bot): string | null {
  for (const name of CANOPY_BLOCKS) {
    if (bot.inventory.items().some((i) => i.name === name && i.count > 0)) return name;
  }
  return null;
}

export function isEndermanCanopyValid(bot: any, c: Vec3): boolean {
  if (typeof bot.blockAt !== 'function') return false;
  const isSolidBlock = (p: Vec3) => bot.blockAt(p)?.boundingBox === 'block';
  if (!isSolidBlock(c.offset(0, 2, 0))) return false;
  if (!isSolidBlock(c.offset(0, -1, 0))) return false;
  // Require open standing space inside the canopy (never treat solid rock/tunnel walls as a canopy).
  if (isSolidBlock(c) || isSolidBlock(c.offset(0, 1, 0))) return false;
  for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
    if (!isSolidBlock(c.offset(dx, 2, dz))) return false;
  }
  // Require at least 3 open sides at feet+head height so Endermen can approach into melee reach.
  let openSides = 0;
  for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
    if (!isSolidBlock(c.offset(dx, 0, dz)) && !isSolidBlock(c.offset(dx, 1, dz))) openSides++;
  }
  return openSides >= 3;
}

/**
 * Builds a 2-block-tall 3x3 overhead canopy over a flat spot when hunting Endermen: Endermen (2.9 blocks tall) cannot
 * walk under y+2 blocks and stop outside reach while the bot swings safely from center.
 */
async function buildEndermanCanopy(ctx: SkillContext): Promise<Vec3 | null> {
  const bot: any = ctx.bot;
  if (typeof bot.blockAt !== 'function' || typeof bot.placeBlock !== 'function') return null;
  const totalBlocks = bot.inventory.items().filter((i: any) => CANOPY_BLOCKS.includes(i.name)).reduce((s: number, i: any) => s + i.count, 0);
  if (totalBlocks < 11) return null;
  const me = bot.entity.position.floored();
  const reused = findNearbyValidCanopy(bot, me, 10);
  if (reused) {
    ctx.log(`[hunt] reusing existing 3x3 enderman canopy at ${reused.x} ${reused.y} ${reused.z}`);
    return reused;
  }
  const isFlatCanopySpot = (cx: number, cy: number, cz: number): boolean => {
    const cFloor = bot.blockAt(new Vec3(cx, cy - 1, cz));
    if (!cFloor || cFloor.boundingBox !== 'block' || /lava|fire|magma/.test(cFloor.name ?? '')) return false;
    for (let dx = -1; dx <= 1; dx++) {
      for (let dz = -1; dz <= 1; dz++) {
        const below0 = bot.blockAt(new Vec3(cx + dx, cy - 1, cz + dz));
        const at0 = bot.blockAt(new Vec3(cx + dx, cy, cz + dz));
        // Allow flat (floor at cy-1) or a 1-block step up (solid at cy); both keep roof clearance <= 2.0m so Endermen stay out.
        const stepUp = (dx !== 0 || dz !== 0) && at0?.boundingBox === 'block' && !/lava|fire|magma/.test(at0?.name ?? '');
        const flatFloor = below0?.boundingBox === 'block' && !/lava|fire|magma/.test(below0?.name ?? '') && (!at0 || (at0.boundingBox !== 'block' && !/lava|fire/.test(at0.name ?? '')));
        if (!flatFloor && !stepUp) return false;
        for (const dy of stepUp ? [1, 2] : [1, 2]) {
          const b = bot.blockAt(new Vec3(cx + dx, cy + dy, cz + dz));
          if (b && (b.boundingBox === 'block' || /lava|fire/.test(b.name ?? ''))) return false;
        }
      }
    }
    return true;
  };
  let spot: Vec3 | null = null;
  let bestD = Infinity;
  for (let dx = -5; dx <= 5; dx++) {
    for (let dz = -5; dz <= 5; dz++) {
      for (let dy = -1; dy <= 1; dy++) {
        const d = Math.hypot(dx, dz);
        if (d < bestD && isFlatCanopySpot(me.x + dx, me.y + dy, me.z + dz)) {
          bestD = d;
          spot = new Vec3(me.x + dx, me.y + dy, me.z + dz);
        }
      }
    }
  }
  if (!spot) return null;
  const g = await goTo(ctx, new goals.GoalBlock(spot.x, spot.y, spot.z), () => bot.entity.position.distanceTo(spot!.offset(0.5, 0, 0.5)), 3500, false);
  if (!g.ok && bot.entity.position.distanceTo(spot.offset(0.5, 0, 0.5)) > 0.9) return null;
  let postDir: [number, number] | null = null;
  for (const [ox, oz] of [[1, 0], [-1, 0], [0, 1], [0, -1]] as Array<[number, number]>) {
    let ok = true;
    for (let dy = 0; dy <= 2; dy++) {
      if (ctx.signal.aborted) return null;
      const pos = spot.offset(ox, dy, oz);
      if (bot.blockAt(pos)?.boundingBox === 'block') continue;
      const blk = pickCanopyBlock(bot);
      if (!blk) { ok = false; break; }
      const r = await runSkill(placeSkill, ctx, { item: blk, x: pos.x, y: pos.y, z: pos.z });
      if (r.status !== 'done') { ok = false; break; }
    }
    if (ok) {
      postDir = [ox, oz];
      break;
    }
  }
  if (!postDir) return null;
  const roofOrder: Array<[number, number]> = [[0, 0], [1, 0], [-1, 0], [0, 1], [0, -1], [1, 1], [1, -1], [-1, 1], [-1, -1]];
  for (let pass = 0; pass < 3 && !ctx.signal.aborted; pass++) {
    for (const [dx, dz] of roofOrder) {
      const pos = spot.offset(dx, 2, dz);
      if (bot.blockAt(pos)?.boundingBox === 'block') continue;
      const blk = pickCanopyBlock(bot);
      if (!blk) break;
      await runSkill(placeSkill, ctx, { item: blk, x: pos.x, y: pos.y, z: pos.z });
    }
  }
  // Open the temporary support post so all four sides around the canopy are clear up to the edge.
  for (const dy of [1, 0]) {
    if (ctx.signal.aborted) break;
    const postBlk = bot.blockAt(spot.offset(postDir[0], dy, postDir[1]));
    if (postBlk && postBlk.boundingBox === 'block') {
      try {
        await equipFastest(bot, postBlk);
        await bot.dig(postBlk, true);
      } catch { /* ignore */ }
    }
  }
  if (!isEndermanCanopyValid(bot, spot)) return null;
  ctx.log(`[hunt] built 3x3 enderman canopy at ${spot.x} ${spot.y} ${spot.z}`);
  return spot;
}

export const huntSkill: SkillDefinition<HuntArgs> = {
  name: 'hunt',
  summary:
    'hunt {animal?, item?, count, spare?=2}: kill passive farm animals (cow, mooshroom, pig, sheep, chicken, rabbit) and pick up the drops, until `count` more of `item` is held (item "beef", count 3) or, with only `animal`, `count` animals are killed. Leaves `spare` animals of a kind alive nearby. Also kills a hostile mob when you name it in `animal` ("zombie", "skeleton", "spider", "creeper"...), count = kills, spare does not apply: "kill that zombie" -> hunt {animal:"zombie", count:1}. With an `item` that only mobs drop it hunts those mobs: ender_pearl -> endermen, blaze_rod -> blazes (shot with a bow when they fly out of reach), string -> spiders, bone -> skeletons. Otherwise never touches players, pets, villagers, golems, horses, neutral mobs (piglins, wolves) or named mobs.',
  args: Args,
  check: (ctx, args) => check(ctx, args),
  async run(ctx: SkillContext, args): Promise<SkillOutcome> {
    const bot: any = ctx.bot;
    const evidence: string[] = [];
    const { species } = speciesFor(args);
    const movements = updatePathfinderMovements(ctx.bot);
    if (movements) movements.canDig = false; // Hunting never digs through the world.
    // Nor bridges in the Nether: seed 42 chased an enderman out over a drop placing blocks, its sword away, and was hit
    // there. A bridge one placement short is the lava sea.
    if (movements && /nether/.test(String((bot.game as any)?.dimension ?? ''))) (movements as any).scafoldingBlocks = [];
    bot.pathfinder.thinkTimeout = 3000;

    const spot: Vec3 = bot.entity.position.clone();
    // Pearls and rods come from mobs that keep spawning (at night, at a fortress spawner): wait a while for the next one.
    const mobDrops = Boolean(args.item) && species.every((m) => (DROP_MOBS as readonly string[]).includes(m));
    const startedAt = Date.now();
    const startHeld = args.item ? heldCount(ctx.bot, args.item) : 0;
    const wantHeld = startHeld + args.count;

    // --- Kill bookkeeping, as in guard: a death right after one of the bot's own swings is its kill. ---
    const lastSwingAt = new Map<number, number>();
    const originalAttack = bot.attack.bind(bot);
    bot.attack = (target: any, ...rest: any[]) => {
      if (target?.id !== undefined) lastSwingAt.set(target.id, Date.now());
      return originalAttack(target, ...rest);
    };
    const kills: Record<string, number> = {};
    const counted = new Set<number>();
    const pending: Vec3[] = []; // where kills fell, to collect their drops
    const totalKills = () => Object.values(kills).reduce((a, b) => a + b, 0);
    const speciesKills = () => (args.animal ? kills[args.animal] ?? 0 : totalKills());
    const swungRecently = (e: any) => {
      const at = lastSwingAt.get(e.id);
      return at !== undefined && Date.now() - at <= KILL_WINDOW_MS;
    };
    const countKill = (e: any) => {
      counted.add(e.id);
      kills[e.name] = (kills[e.name] ?? 0) + 1;
      // A hostile mob's drops are collected only when an item was asked for.
      if (e.position && (args.item || (!isHostileName(e.name) && !(DROP_MOBS as readonly string[]).includes(e.name)))) pending.push(e.position.clone());
      ctx.log(`[hunt] killed ${e.name} (${totalKills()} so far)`);
    };
    // entityDead (the death animation) arrives before entityGone; either counts, once.
    const onDeath = (e: any) => {
      if (!e || counted.has(e.id) || !(species as string[]).includes(e.name) || !swungRecently(e)) return;
      countKillAndReset(e);
    };
    // A creeper that explodes is removed without a death status, so one that vanishes with its fuse lit is not a kill.
    const fusingSeenAt = new Map<number, number>();
    const onGone = (e: any) => {
      if (e?.name === 'creeper' && (creeperFusing(e) || Date.now() - (fusingSeenAt.get(e.id) ?? 0) < 1500)) {
        if (!counted.has(e.id)) ctx.log('[hunt] a creeper exploded (not counted as a kill)');
        counted.add(e.id);
        return;
      }
      onDeath(e);
    };
    bot.on('entityDead', onDeath);
    bot.on('entityGone', onGone);
    const killText = () => (totalKills() ? Object.entries(kills).map(([k, n]) => `${k} x${n}`).join(', ') : 'none');

    const ignored = new Map<number, number>();
    const engagedSince = new Map<number, number>();
    const gazePulled = new Set<number>();
    let canopyCenter: Vec3 | null = null;
    let canopyTried = false;
    let lastSwing = 0;
    let backoffUntil = 0;
    let goalFor: number | null = null;
    let chaseFrom: Vec3 | null = null;
    let chaseSince = 0;
    let chaseBestDist = Infinity;
    let sparedSeen = 0;
    let noneSeenSince: number | null = null;
    let collected = 0;
    let giveUpsSinceKill = 0;
    let unreachableDropStreak = 0;

    const countKillAndReset = (e: any) => {
      giveUpsSinceKill = 0;
      countKill(e);
    };

    const done = () => (args.item ? heldCount(ctx.bot, args.item) >= wantHeld : speciesKills() >= args.count);
    const gained = () => (args.item ? heldCount(ctx.bot, args.item) - startHeld : speciesKills());
    const unit = args.item ?? `${args.animal} kill(s)`;

    const tryGazePull = async (e: any): Promise<'pulled' | 'no_progress' | 'skip'> => {
      const eyeTarget = endermanEyePoint(e, bot.entity.position);
      const eyeLos = typeof bot.blockAt === 'function' ? hasLineOfSightAt((p: Vec3) => bot.blockAt(p), bot.entity.position.offset(0, 1.62, 0), eyeTarget) : true;
      if (!shouldGazePullEnderman(e, bot.entity.position, eyeLos, gazePulled.has(e.id))) return 'skip';
      gazePulled.add(e.id);
      stopPathfinder(ctx.bot);
      goalFor = null;
      const before = e.position.distanceTo(bot.entity.position);
      const until = Date.now() + 5000;
      while (Date.now() < until && !ctx.signal.aborted && !body.reflexActive && e.isValid !== false) {
        if (e.position.distanceTo(bot.entity.position) <= SWING_REACH + 3) break;
        await bot.lookAt(endermanEyePoint(e, bot.entity.position), true);
        await sleep(180);
      }
      const after = e.position.distanceTo(bot.entity.position);
      ctx.log(`[hunt] gaze-pulled enderman ${e.id} (${before.toFixed(1)}m -> ${after.toFixed(1)}m)`);
      // Only keep chasing this enderman if staring actually pulled it meaningfully closer or within melee reach.
      if (after > before - 1.0 && after > SWING_REACH + 0.5) return 'no_progress';
      engagedSince.set(e.id, Date.now());
      return 'pulled';
    };

    const cleanup = () => {
      bot.attack = originalAttack;
      bot.off('entityDead', onDeath);
      bot.off('entityGone', onGone);
      stopMotion(ctx.bot);
    };
    const finish = (o: Pick<SkillOutcome, 'status' | 'message'> & Partial<SkillOutcome>): SkillOutcome => {
      cleanup();
      evidence.push(`hunted ${species.join('/')} for ${Math.round((Date.now() - startedAt) / 1000)} s: killed ${killText()}${args.item ? `; ${args.item} ${startHeld} -> ${heldCount(ctx.bot, args.item)}` : ''}; picked up ${collected} item(s)`);
      return { evidence, ...o };
    };

    const collectKills = async (force = false) => {
      while (pending.length && !ctx.signal.aborted) {
        if (args.item && (bot.health ?? 20) < HUNT_MIN_HEALTH) {
          pending.length = 0;
          break;
        }
        // Wait to step outside a protective enderman canopy until no aggressive enderman is right outside it.
        if (!force && canopyCenter && Object.values(bot.entities ?? {}).some((mob: any) => mob?.name === 'enderman' && mob.isValid !== false && mob.position?.distanceTo(bot.entity.position) <= 5)) {
          break;
        }
        const at = pending.shift()!;
        await sleep(DROP_WAIT_MS); // the drops appear when the death animation ends
        if (args.item && (bot.health ?? 20) < HUNT_MIN_HEALTH) {
          pending.length = 0;
          break;
        }
        if (args.item && !ctx.signal.aborted && ((ctx.bot.inventory as any).emptySlotCount?.() ?? 36) < 4) {
          const keep = [args.item, args.animal].filter((x): x is string => Boolean(x));
          const dropped = await dropJunk(ctx.bot, 4, keep);
          if (Object.keys(dropped).length) {
            ctx.log(`[hunt] bag tight: dropped ${Object.entries(dropped).map(([k, n]) => `${n} ${k}`).join(', ')}`);
          }
        }
        const dropAc = new AbortController();
        const onParentAbort = () => dropAc.abort();
        ctx.signal.addEventListener('abort', onParentAbort, { once: true });
        const hpWatch = args.item ? setInterval(() => {
          if ((bot.health ?? 20) < HUNT_MIN_HEALTH) dropAc.abort();
        }, 200) : null;
        const keep = [args.item, args.animal].filter((x): x is string => Boolean(x));
        const dropNearLava = args.item === 'ender_pearl' && typeof bot.blockAt === 'function' && hasLavaNearPos((p) => bot.blockAt(p), at, 3);
        const wanted = args.item
          ? (n: string) =>
              args.item === 'ender_pearl' && dropNearLava
                ? isSafePearlDrop(n, true)
                : keep.includes(n) || (!(n in JUNK_KEEP) && !/^(wooden|stone)_pickaxe$/.test(n))
          : undefined;
        let r;
        try {
          r = await pickUpDrops({ ...ctx, signal: dropAc.signal }, { radius: 6, around: at, windowMs: 5000, ...(wanted ? { wanted } : {}) });
        } finally {
          if (hpWatch) clearInterval(hpWatch);
          ctx.signal.removeEventListener('abort', onParentAbort);
        }
        if (r.stoppedBy === 'inventory_full' && !ctx.signal.aborted && (!args.item || (bot.health ?? 20) >= HUNT_MIN_HEALTH)) {
          const dropped = await dropJunk(ctx.bot, 4, keep);
          if (Object.keys(dropped).length) {
            ctx.log(`[hunt] bag full: dropped ${Object.entries(dropped).map(([k, n]) => `${n} ${k}`).join(', ')}`);
            r = await pickUpDrops(ctx, { radius: 6, around: at, windowMs: 5000, ...(wanted ? { wanted } : {}) });
          }
        }
        collected += r.pickedUp;
        if (r.pickedUp > 0) unreachableDropStreak = 0;
        else if (r.stoppedBy === 'no_progress') unreachableDropStreak++;
        ctx.log(`[hunt] collected ${r.pickedUp} item(s) near ${at.floored()}; stopped by ${r.stoppedBy}`);
      }
    };

    try {
      while (!done()) {
        if (ctx.signal.aborted) return finish({ status: 'interrupted', cause: 'interrupted', message: `hunt was cancelled; killed ${killText()}, gained ${gained()} ${unit} of ${args.count}.` });
        // Too hurt to go on: hand back so the caller can back off and heal. At a blaze spawner seed 42 killed three and
        // fought on at 3 to 5 health until it burned to death. Checked before waiting out a reflex: the fight reflex took
        // and released the body every 250 ms at seed 20261109's spawner, the hunt never got this far, and it burned and
        // was shot from 18 health to dead holding six rods.
        if ((bot.health ?? 20) < HUNT_MIN_HEALTH && args.item) {
          return finish({ status: gained() > 0 ? 'partial' : 'failed', cause: 'too_dangerous', message: `stopped hunting at ${Math.round(bot.health ?? 0)} health to heal; killed ${killText()}, gained ${gained()} ${unit} of ${args.count}.` });
        }
        if (body.reflexActive) {
          await sleep(100);
          continue;
        }
        const endermanAtCanopy = Boolean(canopyCenter && Object.values(bot.entities ?? {}).some((mob: any) => mob?.name === 'enderman' && mob.isValid !== false && mob.position?.distanceTo(bot.entity.position) <= 5));
        if (pending.length && !endermanAtCanopy) {
          await collectKills();
          if (shouldStopUnreachableDrops(unreachableDropStreak, Boolean(args.item))) break;
          if (!pending.length) continue;
        }
        const now = Date.now();
        const me: Vec3 = bot.entity.position;
        for (const m of Object.values(bot.entities) as any[]) if (m?.name === 'creeper' && creeperFusing(m)) fusingSeenAt.set(m.id, now);
        const c = pickTargets(Object.values(bot.entities), species, me, spot, args.spare, ignored, now, counted, ctx.bot, args.radius ?? SEARCH_RADIUS, gazePulled);
        sparedSeen = Math.max(sparedSeen, c.spared);
        if (!c.targets.length) {
          if (pending.length) {
            await collectKills(true);
            if (shouldStopUnreachableDrops(unreachableDropStreak, Boolean(args.item))) break;
            continue;
          }
          // Give the entity list a moment: animals can be briefly out of the loaded set while chasing.
          noneSeenSince = noneSeenSince ?? now;
          if (now - noneSeenSince < (mobDrops ? SPAWN_WAIT_MS : 1500)) {
            await sleep(200);
            continue;
          }
          break;
        }
        noneSeenSince = null;
        const e = c.targets[0];
        if (canopyCenter && bot.entity.position.distanceTo(canopyCenter) > 16) canopyTried = false;
        if (args.item === 'ender_pearl' && e.name === 'enderman' && !canopyTried) {
          canopyTried = true;
          canopyCenter = await buildEndermanCanopy(ctx);
        }
        const canopyHold = Boolean(
          canopyCenter &&
          isEndermanCanopyValid(bot, canopyCenter) &&
          e.name === 'enderman' &&
          e.position.distanceTo(canopyCenter.offset(0.5, 0, 0.5)) <= 20 &&
          Math.abs(e.position.y - canopyCenter.y) <= 4,
        );
        if (canopyHold && canopyCenter && bot.entity.position.distanceTo(canopyCenter.offset(0.5, 0, 0.5)) > 1.8 && bot.entity.position.distanceTo(canopyCenter) <= 8) {
          await goTo(ctx, new goals.GoalBlock(canopyCenter.x, canopyCenter.y, canopyCenter.z), () => bot.entity.position.distanceTo(canopyCenter!.offset(0.5, 0, 0.5)), 2500, false);
        }
        // Refresh engagement start after building the canopy so construction time doesn't consume the pull budget.
        if (!engagedSince.has(e.id)) engagedSince.set(e.id, Date.now());
        if (e.name === 'enderman' && !gazePulled.has(e.id) && (canopyHold || Date.now() - engagedSince.get(e.id)! > 2500)) {
          const pull = await tryGazePull(e);
          if (pull === 'pulled') continue;
          const inNetherCliff = String(bot.game?.dimension ?? '').includes('nether') && (Boolean(canopyCenter && isEndermanCanopyValid(bot, canopyCenter)) || Math.abs(e.position.y - bot.entity.position.y) > 2.5);
          if (pull === 'no_progress' && (e.position.distanceTo(bot.entity.position) > 12 || inNetherCliff)) {
            ignored.set(e.id, now + IGNORE_MS);
            engagedSince.delete(e.id);
            giveUpsSinceKill++;
            ctx.log(`[hunt] giving up on enderman ${e.id} after gaze pull failed to close gap`);
            if (shouldStopUnreachableHunt(giveUpsSinceKill, mobDrops)) break;
            continue;
          }
        }
        // Never dive repeatedly after passive food animals swimming in water (prevents stage 5 drown_repeat loops).
        const targetInWater = Boolean(e.isInWater) || (typeof bot.blockAt === 'function' && /water/.test(bot.blockAt(e.position.floored())?.name ?? ''));
        if (shouldSkipSwimmingFoodTarget(e.name, targetInWater, (bot as any).oxygenLevel, now - engagedSince.get(e.id)!)) {
          ignored.set(e.id, now + IGNORE_MS);
          engagedSince.delete(e.id);
          ctx.log(`[hunt] skipping swimming ${e.name} ${e.id} to avoid drowning loop`);
          continue;
        }
        const engageLimit = canopyHold ? 20000 : FLYING.has(e.name) ? ENGAGE_MS * 2 : ENGAGE_MS;
        const engagedMs = now - engagedSince.get(e.id)!;
        if (shouldAbandonDistantEnderman(e.name, e.position.distanceTo(me), engagedMs)) {
          ignored.set(e.id, now + IGNORE_MS);
          engagedSince.delete(e.id);
          giveUpsSinceKill++;
          ctx.log(`[hunt] abandoning distant enderman ${e.id} after ${Math.round(engagedMs / 1000)} s (d=${e.position.distanceTo(me).toFixed(1)}, dy=${(e.position.y - me.y).toFixed(1)})`);
          if (shouldStopUnreachableHunt(giveUpsSinceKill, mobDrops)) break;
          continue;
        }
        if (engagedMs > engageLimit) {
          if ((await tryGazePull(e)) === 'pulled') continue;
          ignored.set(e.id, now + IGNORE_MS);
          engagedSince.delete(e.id);
          giveUpsSinceKill++;
          const curDist = e.position.distanceTo(me);
          const curDy = e.position.y - me.y;
          ctx.log(`[hunt] giving up on ${e.name} ${e.id} for a while: not dead after ${engageLimit / 1000} s (d=${curDist.toFixed(1)}, dy=${curDy.toFixed(1)})`);
          if (shouldStopUnreachableHunt(giveUpsSinceKill, mobDrops)) break;
          continue;
        }
        const d = e.position.distanceTo(me);
        if (e.name === 'creeper') {
          // Hit and step back, as guard does, so the fuse (inside about 3 blocks) cannot run.
          if (now < backoffUntil) {
            creeperBackStep(ctx.bot, e.position);
            await sleep(50);
            continue;
          }
          bot.setControlState('back', false);
          if (d <= CREEPER_REACH && now - lastSwing >= SWING_MS) {
            goalFor = null;
            if (await creeperStrike(ctx, e, CREEPER_REACH)) lastSwing = Date.now();
            backoffUntil = Date.now() + CREEPER_BACKOFF;
            await sleep(30);
            continue;
          }
        }
        // A blaze hovers out of sword reach: shoot it when a bow is held, from where the bot stands.
        if (FLYING.has(e.name) && d > BOW_MIN && hasBowAndArrows(ctx.bot) && d <= 28 && hasLineOfSight(ctx.bot, e)) {
          stopPathfinder(ctx.bot);
          goalFor = null;
          if (Date.now() - lastSwing >= 1200 && !body.reflexActive && !(await equipItem(ctx.bot, 'bow', 'hand')) && !body.reflexActive) {
            if (await shootBowAt(ctx.bot, e, 1050, { stopIf: () => body.reflexActive })) {
              lastSwing = Date.now();
              // An arrow kill is the bot's kill too: count it and collect what it drops.
              lastSwingAt.set(e.id, lastSwing);
            }
          }
          await sleep(100);
          continue;
        }
        if (d > SWING_REACH) {
          // Under an Enderman canopy: stay protected inside and step to the canopy edge closest to the target if needed.
          if (canopyHold && canopyCenter) {
            stopPathfinder(ctx.bot);
            goalFor = null;
            if (d <= 6) {
              const ex = canopyCenter.x + Math.sign(Math.round(e.position.x - (canopyCenter.x + 0.5)));
              const ez = canopyCenter.z + Math.sign(Math.round(e.position.z - (canopyCenter.z + 0.5)));
              const meFloored = bot.entity.position.floored();
              if ((meFloored.x !== ex || meFloored.z !== ez) && Math.abs(ex - canopyCenter.x) <= 1 && Math.abs(ez - canopyCenter.z) <= 1) {
                await goTo(ctx, new goals.GoalBlock(ex, canopyCenter.y, ez), () => bot.entity.position.distanceTo(new Vec3(ex + 0.5, canopyCenter!.y, ez + 0.5)), 1200, false);
              }
            }
            await bot.lookAt(endermanEyePoint(e, bot.entity.position), true).catch(() => undefined);
            await sleep(180);
            continue;
          }
          // In the Nether, never chase an Enderman across shelves/cliffs when protected under a canopy or when vertically offset.
          const hasValidCanopy = Boolean(canopyCenter && isEndermanCanopyValid(bot, canopyCenter));
          if (e.name === 'enderman' && String(bot.game?.dimension ?? '').includes('nether') && (hasValidCanopy || Math.abs(e.position.y - me.y) > 2.5)) {
            stopPathfinder(ctx.bot);
            goalFor = null;
            if (hasValidCanopy && canopyCenter && bot.entity.position.distanceTo(canopyCenter.offset(0.5, 0, 0.5)) > 1.8 && bot.entity.position.distanceTo(canopyCenter) <= 10) {
              await goTo(ctx, new goals.GoalBlock(canopyCenter.x, canopyCenter.y, canopyCenter.z), () => bot.entity.position.distanceTo(canopyCenter!.offset(0.5, 0, 0.5)), 2500, false);
            }
            const pull = await tryGazePull(e);
            if (pull === 'no_progress' || Date.now() - engagedSince.get(e.id)! > (hasValidCanopy ? 15000 : 10000)) {
              ignored.set(e.id, Date.now() + IGNORE_MS);
              engagedSince.delete(e.id);
              giveUpsSinceKill++;
              ctx.log(`[hunt] ignoring out-of-reach Nether enderman ${e.id} (dy=${(e.position.y - me.y).toFixed(1)})`);
              if (shouldStopUnreachableHunt(giveUpsSinceKill, mobDrops)) break;
            }
            await sleep(180);
            continue;
          }
          if (!(bot.pathfinder.goal && goalFor === e.id)) {
            bot.pathfinder.setGoal(new goals.GoalFollow(e, 1.5), true);
            goalFor = e.id;
            chaseFrom = bot.entity.position.clone();
            chaseSince = Date.now();
            chaseBestDist = d;
          } else if (d < chaseBestDist - 1.5) {
            chaseBestDist = d;
            chaseFrom = bot.entity.position.clone();
            chaseSince = Date.now();
          }
          // Following and not getting closer: either standing still (seed 7 sheep) or pacing along a ledge for 25 s
          // (seed 42 warped forest endermen). Walk directly with dig/fallback, else gaze-pull or drop the target sooner.
          if (chaseFrom && Date.now() - chaseSince > CHASE_STALL_MS) {
            if (bot.entity.position.distanceTo(chaseFrom) < 1 || (Date.now() - chaseSince > 14000 && d >= chaseBestDist - 1.5)) {
              stopPathfinder(ctx.bot);
              goalFor = null;
              const target = e.position.clone();
              const g = await goTo(ctx, new goals.GoalNear(Math.floor(target.x), Math.floor(target.y), Math.floor(target.z), 2), () => bot.entity.position.distanceTo(e.position), 8000, true);
              if (!g.ok && e.isValid !== false && e.position.distanceTo(bot.entity.position) > SWING_REACH) {
                if ((await tryGazePull(e)) === 'pulled') {
                  chaseFrom = bot.entity.position.clone();
                  chaseSince = Date.now();
                  chaseBestDist = e.position.distanceTo(bot.entity.position);
                  continue;
                }
                ignored.set(e.id, Date.now() + IGNORE_MS);
                engagedSince.delete(e.id);
                giveUpsSinceKill++;
                ctx.log(`[hunt] giving up on ${e.name} ${e.id} for a while: ${g.reason}`);
                if (shouldStopUnreachableHunt(giveUpsSinceKill, mobDrops)) break;
                continue;
              }
            }
            chaseFrom = bot.entity.position.clone();
            chaseSince = Date.now();
            chaseBestDist = e.position.distanceTo(bot.entity.position);
          }
          await sleep(100);
          continue;
        }
        stopPathfinder(ctx.bot);
        goalFor = null;
        await bestWeaponInHand(ctx.bot);
        await bot.lookAt(meleeAimPoint(e), true);
        const meleeCooldown = e.name === 'enderman' && (bot.inventory?.slots as any[])?.[45]?.name === 'shield' ? 950 : SWING_MS;
        if (!body.reflexActive) shieldBetweenSwings(ctx.bot, e, lastSwing, meleeCooldown);
        if (Date.now() - lastSwing >= meleeCooldown && e.isValid !== false && !body.reflexActive && e.position.distanceTo(bot.entity.position) <= SWING_REACH + 0.5) {
          shieldBetweenSwings(ctx.bot, e, Date.now() - meleeCooldown, meleeCooldown);
          bot.attack(e);
          lastSwing = Date.now();
          shieldBetweenSwings(ctx.bot, e, lastSwing - 60, meleeCooldown);
        }
        await sleep(100);
      }
      lowerShield(ctx.bot);
      // A kill made on the last swing: collect its drops before judging.
      await collectKills(true);
      if (!done()) await sleep(300);
    } catch (err) {
      return finish({ status: ctx.signal.aborted ? 'interrupted' : 'failed', cause: ctx.signal.aborted ? 'interrupted' : 'unknown', message: `hunt stopped: ${(err as Error).message}; killed ${killText()}.` });
    }

    const got = gained();
    if (done()) {
      return finish({ status: 'done', message: args.item ? `Hunted ${killText()} and now hold ${got} more ${args.item} (${heldCount(ctx.bot, args.item)} in all).` : `Killed ${killText()}.` });
    }
    const what = species.join(' or ');
    const sparing = sparedSeen > 0;
    if (totalKills() > 0 && args.item && got <= 0) {
      // A mob drop is a chance per kill (a pearl or a rod is 0 or 1): no drop from a few kills is bad luck, not an error.
      if (mobDrops) {
        return finish({ status: 'failed', cause: 'not_found_nearby', message: `Killed ${killText()}, and none of them dropped ${args.item} (each drops at most one, about half the time); no more ${species.join(' or ')} came within ${SEARCH_RADIUS} blocks.`, fix: `hunt more ${species.join(' or ')} where they spawn` });
      }
      return finish({ status: 'failed', cause: 'server_rejected', message: `Killed ${killText()} but ${args.item} did not enter the inventory.`, fix: 'collect_drops near where the animals died, then check the inventory' });
    }
    return finish({
      status: got > 0 ? 'partial' : 'failed',
      cause: sparing ? 'blocked' : 'not_found_nearby',
      message: `Got ${got} of ${args.count} ${unit}: ${sparing ? `only the ${args.spare} animals to spare are left within ${SPARE_RADIUS} blocks` : `no more ${what} within ${SEARCH_RADIUS} blocks`}; killed ${killText()}.`,
      fix: sparing
        ? `only the ${args.spare} spared ${what} are left here; set spare lower to take them, or find another herd`
        : mobDrops
          ? `go where ${what} spawn (blazes at a nether fortress, endermen on open ground at night, in the warped forest or the End) and hunt again`
          : `walk to where ${what} live (grassland or a village; explore_for searches blocks only) and hunt again`,
    });
  },
};
