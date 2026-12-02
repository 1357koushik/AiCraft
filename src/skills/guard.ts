import { z } from 'zod';
import type { Bot } from 'mineflayer';
import { Vec3 } from 'vec3';
import { goals } from 'mineflayer-pathfinder';
import { updatePathfinderMovements } from '../actions/techniques.js';
import { body } from '../reflexes/body.js';
import { withInventoryLock } from '../actions/reliable_craft.js';
import { HOSTILE, bestWeaponInHand, creeperFusing, dropAhead, hasMeleeWeapon } from '../reflexes/guard.js';
import { canJumpCrit, hasBowAndArrows, hasLineOfSight, hasLineOfSightAt, meleeStrike, shootBowAt, threatRank } from '../reflexes/combat.js';
import { equipItem } from './equip.js';
import { runSkill, SkillDefinition, SkillOutcome } from './contract.js';
import { takeSkill } from './take.js';
import { playerEntity } from './come_to.js';
import { CONTAINER_RE } from './container_io.js';
import { getPlaces } from '../memory/places.js';
import { sleep, stopMotion, stopPathfinder } from './world.js';

/**
 * guard: protect a player (or a place) from hostile mobs. The bot stays within a few blocks of the protected spot
 * and goes out to meet any hostile mob that comes within `radius` of it, the one nearest to the protected spot
 * first, so a mob is fought away from the owner rather than next to them.
 *
 * Working with the reflexes (src/reflexes/guard.ts): they fight anything that comes within 4.5 blocks of the bot
 * and hold the body while they do. This skill never moves or swings while a reflex holds the body; it carries on
 * afterwards. It swings itself only when it is the one closing in, with the same ~650 ms between hits. A creeper
 * walking toward the owner is a target here: it is hit with a sprinting swing (knock-back) and the bot then steps
 * back so its fuse cannot run. The reflex only runs from a creeper whose fuse is lit or that is within 3 blocks,
 * and when it does this skill waits for it, like for any other reflex.
 *
 * Never attacked: players, pets, villagers, iron golems, and mobs that are only hostile when provoked (endermen,
 * piglins, zombified piglins, wolves, bees). Only the mob names in the reflexes' HOSTILE list are engaged.
 *
 * Kills are counted from the entity's death right after one of the bot's own swings at it, not from it merely
 * disappearing (a despawn or an unloaded chunk does not count).
 */

const Args = z.object({
  player: z.string().min(1).max(16).optional(),
  place: z.object({ x: z.number(), y: z.number(), z: z.number() }).optional(),
  radius: z.number().min(4).max(32).default(12),
  minutes: z.number().positive().max(240).optional(),
  /** Guard until the clock reaches morning (time of day back under MORNING_BEFORE after a night). */
  until: z.literal('morning').optional(),
});
type GuardArgs = z.infer<typeof Args>;

/** Where the bot waits when nothing threatens: this close to the protected spot. */
const STAY = 3;
/** Reach for a melee swing, from the bot's position to the mob's. */
const SWING_REACH = 3.2;
/** Same pace as the reflex fight: a sword's attack cooldown. */
const SWING_MS = 650;
/** A mob not dead after this long of trying is left alone for IGNORE_MS (stuck behind something, out of reach). */
const ENGAGE_MS = 25000;
const IGNORE_MS = 30000;
/** How long after the bot's last swing at a mob its death still counts as the bot's kill. */
const KILL_WINDOW_MS = 3000;
/** The player may be out of sight this long before the skill gives up. */
const LOST_MS = 20000;
/** Back-off after a hit on a creeper. */
const CREEPER_BACKOFF_MS = 600;
/**
 * A creeper's fuse starts when its target is under 3 blocks away, and the server accepts a hit from a little further
 * than that. So the bot waits about 3.5 blocks out, hits as the creeper walks into 3.8, and the knock-back sends it
 * back before its fuse can start. Chasing it to 1 block (as before) lit the fuse every time (guard_night, seed 7).
 */
export const CREEPER_STRIKE_AT = 3.8;
export const CREEPER_HOLD_AT = 3.5;
const CREEPER_FUSE_RANGE = 3;

/** The next move against an unlit creeper `d` blocks away, given whether the sword is ready to swing. */
export function creeperMove(d: number, swingReady: boolean): 'strike' | 'hold' | 'step_back' | 'approach' {
  if (d <= CREEPER_STRIKE_AT && swingReady) return 'strike';
  if (d < CREEPER_FUSE_RANGE) return 'step_back';
  if (d <= CREEPER_STRIKE_AT) return 'hold';
  return 'approach';
}
/** A creeper is met this much farther out than other mobs: a late response to one costs the owner the most. */
const CREEPER_EXTRA_RADIUS = 8;

/** Morning has come when the clock is back under this after the night (0 is sunrise, night is 12542 to 23459). */
const MORNING_BEFORE = 1000;
const NIGHT_FROM = 12000;
/** `until: "morning"` stops waiting for a morning that never comes (a full day is 20 minutes). */
const MAX_UNTIL_MORNING_MS = 25 * 60 * 1000;

const fmtSec = (ms: number) => `${Math.round(ms / 1000)} s`;

/** Mobs this skill may attack: the reflexes' hostile list, never a player or anything tame or neutral. */
export function isGuardTarget(name: string | undefined): boolean {
  return name !== undefined && HOSTILE.has(name);
}

interface Threat {
  entity: any;
  /** Distance from the protected spot. */
  fromSpot: number;
  /** Distance from the bot. */
  fromBot: number;
  los: boolean;
  isArcher: boolean;
}

export const ARCHER_NAMES = new Set(['skeleton', 'stray', 'bogged', 'pillager']);

/**
 * Hostile mobs within `radius` + `creeperBonus` of `spot`, skipping those in `ignored`
 * (entity id -> until), most urgent first:
 * 0. a melee mob already within 2 blocks of the spot;
 * 1. an archer that can see the spot from within 15 blocks, or a creeper that can reach it within 10 s;
 * 2. any other melee mob;
 * 3. any other archer.
 * Within a group, the one that reaches the spot soonest goes first; line of sight from the bot only breaks ties.
 * The old order (line of sight first, then archers before melee) sent the guard after a far skeleton while a zombie
 * walked past it to the owner.
 */
export function threatsNear(entities: Iterable<any>, spot: Vec3, radius: number, ignored: Map<number, number>, now: number, self?: any, creeperBonus = 0, bot?: Bot): Threat[] {
  const out: Array<Threat & { group: number; eta: number }> = [];
  const botPos = (bot as any)?.entity?.position as Vec3 | undefined;
  const canCheckSight = bot && typeof (bot as any).blockAt === 'function';
  for (const e of entities) {
    if (e === self || !e?.position || e.isValid === false || !isGuardTarget(e.name)) continue;
    if ((ignored.get(e.id) ?? 0) > now) continue;
    const d = e.position.distanceTo(spot);
    const isArcher = ARCHER_NAMES.has(e.name);
    // Everything is watched out to radius + creeperBonus: an archer hits from range, a creeper late costs the most, and a
    // zombie coming in must outrank a far skeleton before it is in reach. How far the bot goes is the leash's job.
    if (d > radius + creeperBonus) continue;
    const fromBot = botPos ? e.position.distanceTo(botPos) : Infinity;
    const los = bot ? hasLineOfSight(bot, e) : true;
    const seesSpot = isArcher && canCheckSight ? hasLineOfSightAt((p) => (bot as any).blockAt(p), e.position.offset(0, 1.5, 0), spot.offset(0, 1.5, 0)) : true;
    const { group, eta } = threatRank(e.name, d, seesSpot);
    out.push({ entity: e, fromSpot: d, fromBot, los, isArcher, group, eta });
  }
  return out.sort((a, b) => a.group - b.group || a.eta - b.eta || (a.los === b.los ? 0 : a.los ? -1 : 1) || a.fromSpot - b.fromSpot);
}

/**
 * Computes a forward guard post ~2.5 blocks (default) from `spot` toward the nearest approaching hostile
 * (preferring ranged shooters) within `scanRadius`, or null when none is nearby or the step is unsafe.
 */
export function guardPostPosition(spot: Vec3, entities: Iterable<any>, self?: any, scanRadius = 24, bot?: Bot, forwardDist = 2.5): Vec3 | null {
  let best: any = null;
  let bestArcher = false;
  let bestD = Infinity;
  for (const e of entities) {
    if (e === self || !e?.position || e.isValid === false || !isGuardTarget(e.name)) continue;
    const d = e.position.distanceTo(spot);
    if (d > scanRadius) continue;
    const isArcher = ARCHER_NAMES.has(e.name);
    if (!best || (isArcher && !bestArcher) || (isArcher === bestArcher && d < bestD)) {
      best = e;
      bestArcher = isArcher;
      bestD = d;
    }
  }
  if (!best) return null;
  const dx = best.position.x - spot.x;
  const dz = best.position.z - spot.z;
  const horiz = Math.hypot(dx, dz);
  if (horiz < 0.5) return null;
  const ux = dx / horiz;
  const uz = dz / horiz;
  if (bot && typeof (bot as any).blockAt === 'function' && dropAhead(bot, ux, uz)) return null;
  return new Vec3(spot.x + ux * forwardDist, spot.y, spot.z + uz * forwardDist);
}

/** With two or more mobs about, the bot stays within this many blocks of the owner instead of chasing one away. */
export const LEASH = 6;
/** Where the bot waits for a leashed target: this far from the owner, on the line toward the mob. */
const INTERCEPT_DIST = 3;

/** The point `dist` blocks from `spot` toward `target` (or `spot` itself when they coincide). */
export function interceptPoint(spot: Vec3, target: Vec3, dist = INTERCEPT_DIST): Vec3 {
  const dx = target.x - spot.x;
  const dz = target.z - spot.z;
  const len = Math.hypot(dx, dz);
  if (len < 0.5) return spot.clone();
  return new Vec3(spot.x + (dx / len) * dist, spot.y, spot.z + (dz / len) * dist);
}

/** True when the bot should hold the intercept point rather than chase: several mobs about and this one still far off. */
export function leashed(fromSpot: number, threatCount: number): boolean {
  return threatCount >= 2 && fromSpot > LEASH;
}

/** Sprinting at an archer is only worth it when no melee mob is nearer the owner than the bot is. */
export function mayRushArcher(threats: Array<{ entity: any; fromSpot: number; isArcher: boolean }>, archer: any, botFromSpot: number): boolean {
  return !threats.some((o) => o.entity !== archer && !o.isArcher && o.fromSpot < botFromSpot);
}

/** True once the clock shows morning after a night: `sawNight` is whether a time of day of NIGHT_FROM or more was seen. */
export function morningReached(tod: number | undefined, sawNight: boolean): boolean {
  return sawNight && tod !== undefined && tod < MORNING_BEFORE;
}

/** The creeper tactic shared with hunt: a sprinting swing (knock-back), after which the caller steps back so the fuse cannot run. */
export async function creeperStrike(ctx: { bot: Bot }, e: any, swingReach: number): Promise<boolean> {
  const bot: any = ctx.bot;
  stopPathfinder(ctx.bot);
  await bestWeaponInHand(ctx.bot);
  await bot.lookAt(e.position.offset(0, (e.height ?? 1.7) * 0.8, 0), true);
  // A sprinting swing knocks the creeper back; sprint is toggled so the server sees a fresh sprint start.
  bot.setControlState('sprint', false);
  bot.setControlState('sprint', true);
  bot.setControlState('forward', true);
  await sleep(60);
  let swung = false;
  if (e.isValid !== false && e.position.distanceTo(bot.entity.position) <= swingReach + 0.6) {
    bot.attack(e);
    swung = true;
  }
  bot.setControlState('forward', false);
  bot.setControlState('sprint', false);
  return swung;
}

/** One step back (call every ~50 ms while backing off a creeper). Stops short of a drop or lava behind the bot. */
export function creeperBackStep(bot: Bot, creeperPos?: Vec3): void {
  bot.setControlState('sprint', false);
  bot.setControlState('forward', false);
  const away = creeperPos
    ? bot.entity.position.minus(creeperPos)
    : new Vec3(Math.sin(bot.entity.yaw), 0, Math.cos(bot.entity.yaw));
  if (typeof (bot as any).blockAt === 'function' && dropAhead(bot, away.x, away.z)) {
    bot.setControlState('back', false);
    return;
  }
  bot.setControlState('back', true);
  bot.setControlState('jump', (bot.entity as any).isCollidedHorizontally === true);
}

export const CREEPER_BACKOFF = CREEPER_BACKOFF_MS;

const ARMOR_SLOTS: Array<['head' | 'torso' | 'legs' | 'feet', string]> = [['head', 'helmet'], ['torso', 'chestplate'], ['legs', 'leggings'], ['feet', 'boots']];
const ARMOR_TIERS = ['netherite', 'diamond', 'iron', 'chainmail', 'golden', 'leather'];

/** Puts on the best armor piece held for each empty or weaker slot. Never fails the skill. */
async function wearBestArmor(bot: Bot, evidence: string[]): Promise<void> {
  for (const [dest, kind] of ARMOR_SLOTS) {
    const rank = (n?: string) => (n ? ARMOR_TIERS.findIndex((t) => n === `${t}_${kind}`) : 99);
    const worn = (bot.inventory.slots as any[])[bot.getEquipmentDestSlot(dest)];
    const best = bot.inventory.items().filter((i) => rank(i.name) >= 0).sort((a, b) => rank(a.name) - rank(b.name))[0];
    if (!best || (worn && rank(worn.name) >= 0 && rank(worn.name) <= rank(best.name))) continue;
    try {
      await withInventoryLock(() => bot.equip(best, dest));
      evidence.push(`put on ${best.name}`);
    } catch (err) {
      evidence.push(`could not put on ${best.name}: ${(err as Error).message}`);
    }
  }
}

const WEAPON_RE = /_(sword|axe)$/;

/**
 * Where to get a weapon fast: a remembered container that held one, else the nearest container in sight. Named with
 * its coordinates, because a bare "take from a known chest" left the LLM making a stone sword on a stone platform
 * with a full kit in a chest 7 blocks away (guard_night_kit, seed 42).
 */
export function weaponSourceHint(bot: Bot): string | null {
  const me = bot.entity?.position;
  if (!me) return null;
  const remembered = getPlaces()
    .containersNear(me, 48)
    .find((c) => Object.keys(c.items).some((n) => WEAPON_RE.test(n)));
  if (remembered) {
    const w = Object.keys(remembered.items).find((n) => WEAPON_RE.test(n))!;
    return `the ${remembered.block} at ${remembered.x} ${remembered.y} ${remembered.z} held ${w} (take {x, y, z, items})`;
  }
  const reg: any = bot.registry;
  if (typeof (bot as any).findBlocks !== 'function' || !reg?.blocksByName) return null;
  const ids = Object.values(reg.blocksByName as Record<string, any>).filter((b) => CONTAINER_RE.test(b.name)).map((b) => b.id);
  if (!ids.length) return null;
  const near = (bot.findBlocks({ matching: ids, maxDistance: 24, count: 8 }) as Vec3[]).sort((a, b) => a.distanceTo(me) - b.distanceTo(me))[0];
  return near ? `there is a container at ${near.x} ${near.y} ${near.z}, ${Math.round(near.distanceTo(me))} blocks away: inspect_container it, then guard again (guard takes the weapon and armor itself from a chest it has seen inside)` : null;
}

const TIER = ['netherite', 'diamond', 'iron', 'golden', 'chainmail', 'stone', 'wooden', 'leather'];
const tierOf = (name: string) => {
  const i = TIER.findIndex((t) => name.startsWith(`${t}_`));
  return i < 0 ? TIER.length : i;
};
const KIT_ARMOR: Array<{ slot: 'head' | 'chest' | 'legs' | 'feet'; index: number; re: RegExp }> = [
  { slot: 'head', index: 5, re: /_helmet$/ },
  { slot: 'chest', index: 6, re: /_chestplate$/ },
  { slot: 'legs', index: 7, re: /_leggings$/ },
  { slot: 'feet', index: 8, re: /_boots$/ },
];
/** How far guard walks to a known chest for its kit. */
const KIT_RADIUS = 24;

/**
 * What to take from a container's `items` to be fit to guard: the best weapon when none is held, the best piece for
 * each empty armor slot, and a shield for an empty off hand. A guard that took only the sword fought the night
 * unarmored and died (guard_night_kit, seed 20261109), so guard fetches the whole kit itself.
 */
export function pickKit(have: { weapon: boolean; head: boolean; chest: boolean; legs: boolean; feet: boolean; offhand: boolean }, items: Record<string, number>): Record<string, number> {
  const names = Object.keys(items).filter((n) => items[n] > 0);
  const best = (re: RegExp) => names.filter((n) => re.test(n)).sort((a, b) => tierOf(a) - tierOf(b) || (a.endsWith('_sword') ? -1 : 1))[0];
  const out: Record<string, number> = {};
  if (!have.weapon) {
    const w = best(WEAPON_RE);
    if (w) out[w] = 1;
  }
  for (const s of KIT_ARMOR) {
    if (have[s.slot]) continue;
    const a = best(s.re);
    if (a) out[a] = 1;
  }
  if (!have.offhand && names.includes('shield')) out.shield = 1;
  return out;
}

/** What the bot wears and holds now, for pickKit. */
function kitHeld(bot: Bot): Parameters<typeof pickKit>[0] {
  const slots: any[] = (bot.inventory as any)?.slots ?? [];
  return { weapon: hasMeleeWeapon(bot), head: Boolean(slots[5]), chest: Boolean(slots[6]), legs: Boolean(slots[7]), feet: Boolean(slots[8]), offhand: Boolean(slots[45]) };
}

/** A remembered container within KIT_RADIUS with something guard lacks (a weapon first), and what to take from it. */
export function kitSource(bot: Bot): { x: number; y: number; z: number; block: string; items: Record<string, number> } | null {
  const me = bot.entity?.position;
  if (!me) return null;
  const held = kitHeld(bot);
  const options = getPlaces()
    .containersNear(me, KIT_RADIUS)
    .map((c) => ({ c, take: pickKit(held, c.items) }))
    .filter((o) => Object.keys(o.take).length > 0);
  // A container with a weapon comes first when there is no weapon in hand.
  const pick = (held.weapon ? options : options.filter((o) => Object.keys(o.take).some((n) => WEAPON_RE.test(n))))[0];
  return pick ? { x: pick.c.x, y: pick.c.y, z: pick.c.z, block: pick.c.block, items: pick.take } : null;
}

function check(ctx: { bot: Bot }, args: GuardArgs) {
  if (!(ctx.bot as any).pathfinder) return { ok: false as const, cause: 'unknown' as const, message: 'The pathfinder is not available.' };
  // Guarding bare-handed loses to the first zombie: a weapon in hand, or one in a chest guard knows of and fetches.
  if (!hasMeleeWeapon(ctx.bot) && !kitSource(ctx.bot)) {
    const hint = weaponSourceHint(ctx.bot);
    return {
      ok: false as const,
      cause: 'missing_tool' as const,
      message: 'guard needs a sword or an axe, and none is held.',
      fix: hint ? `take a sword first: ${hint}; only if that fails, obtain stone_sword` : 'take or obtain a sword first (take from a known chest, else obtain stone_sword)',
    };
  }
  if (args.player && !playerEntity(ctx.bot, args.player)) {
    return { ok: false as const, cause: 'not_found_nearby' as const, message: `${args.player} is not in sight.`, fix: 'use come_to first, or walk toward where they were last seen' };
  }
  return { ok: true as const };
}

export const guardSkill: SkillDefinition<GuardArgs> = {
  name: 'guard',
  summary:
    'guard {player?, place?: {x,y,z}, radius?=12, minutes?, until?: "morning"}: stay near the player (or the place; with neither, where you stand) and kill hostile mobs that come within `radius` of it, nearest to them first; never touches players, pets or peaceful mobs. With `until: "morning"` it guards through the night and ends when the sun is up (use that for "guard me for the night" / "all night"; done_when {"time_of_day": "<2000"}); with `minutes` it guards that long; with neither it guards until the owner says stop. Use for "protect me", "guard me", "kill the zombies near my house".',
  args: Args,
  untilStopped: (raw) => raw.minutes === undefined && raw.until === undefined,
  check: (ctx, args) => check(ctx, args),
  async run(ctx, args): Promise<SkillOutcome> {
    const bot: any = ctx.bot;
    const evidence: string[] = [];
    const movements = updatePathfinderMovements(ctx.bot);
    if (movements) {
      movements.canDig = false; // Guarding never digs through the world.
      movements.allowSprinting = true;
    }
    bot.pathfinder.thinkTimeout = 3000;

    const startedAt = Date.now();
    const endAt = args.minutes ? startedAt + args.minutes * 60000 : args.until ? startedAt + MAX_UNTIL_MORNING_MS : Infinity;
    let sawNight = false;
    const clock = () => (typeof bot.time?.timeOfDay === 'number' ? (bot.time.timeOfDay as number) : undefined);
    const fixedSpot = args.place ? new Vec3(args.place.x, args.place.y, args.place.z) : args.player ? null : bot.entity.position.clone();
    const what = args.player ?? (args.place ? `${args.place.x} ${args.place.y} ${args.place.z}` : 'this spot');

    // --- Kill bookkeeping: remember when the bot last swung at each entity, and count deaths soon after. ---
    const lastSwingAt = new Map<number, number>();
    const originalAttack = bot.attack.bind(bot);
    bot.attack = (target: any, ...rest: any[]) => {
      if (target?.id !== undefined) lastSwingAt.set(target.id, Date.now());
      return originalAttack(target, ...rest);
    };
    const kills: Record<string, number> = {};
    const fusingSeenAt = new Map<number, number>();
    let explosions = 0;
    const counted = new Set<number>();
    const countKill = (e: any) => {
      counted.add(e.id);
      kills[e.name] = (kills[e.name] ?? 0) + 1;
      ctx.log(`[guard] killed ${e.name} (${Object.values(kills).reduce((a, b) => a + b, 0)} so far)`);
    };
    const swungRecently = (e: any) => {
      const at = lastSwingAt.get(e.id);
      return at !== undefined && Date.now() - at <= KILL_WINDOW_MS;
    };
    // The death status (entityDead) only comes from a mob that was killed. A creeper that explodes is removed without
    // it, so a creeper that vanishes with its fuse running is an explosion, not a kill.
    const onDeath = (e: any) => {
      if (!e || counted.has(e.id) || !isGuardTarget(e.name) || !swungRecently(e)) return;
      countKill(e);
    };
    const onGone = (e: any) => {
      if (!e || counted.has(e.id) || !isGuardTarget(e.name) || !swungRecently(e)) return;
      if (e.name === 'creeper' && (creeperFusing(e) || Date.now() - (fusingSeenAt.get(e.id) ?? 0) < 1500)) {
        counted.add(e.id);
        explosions++;
        ctx.log('[guard] a creeper exploded (not counted as a kill)');
        return;
      }
      countKill(e);
    };
    // Death animation (status 3) arrives before the removal; either one counts, once.
    bot.on('entityDead', onDeath);
    bot.on('entityGone', onGone);
    let ownerHurt = 0;
    const onHurt = (e: any) => {
      if (args.player && e?.username === args.player) ownerHurt++;
    };
    bot.on('entityHurt', onHurt);

    const ignored = new Map<number, number>();
    const engagedSince = new Map<number, number>();
    let backoffUntil = 0;
    let lastSwing = 0;
    let goalFor: any = null;
    let lostSince: number | null = null;
    let engagedTicks = 0;
    const took = () => fmtSec(Date.now() - startedAt);
    const total = () => Object.values(kills).reduce((a, b) => a + b, 0);
    const killText = () => (total() ? Object.entries(kills).map(([k, n]) => `${k} x${n}`).join(', ') : 'none');

    const cleanup = () => {
      bot.attack = originalAttack;
      bot.off('entityDead', onDeath);
      bot.off('entityGone', onGone);
      bot.off('entityHurt', onHurt);
      stopMotion(ctx.bot);
      body.guardSpot = null;
    };
    const finish = (extra: Pick<SkillOutcome, 'status' | 'message'> & Partial<SkillOutcome>): SkillOutcome => {
      cleanup();
      evidence.push(`guarded ${what} for ${took()}: killed ${killText()}; ${engagedTicks > 0 ? 'engaged mobs' : 'no hostile mob came within reach'}; owner hurt events seen: ${ownerHurt}; creepers that exploded: ${explosions}`);
      return { evidence, ...extra };
    };
    const setGoal = (goal: any, key: any) => {
      if (body.reflexActive) return;
      if (bot.pathfinder.goal && goalFor === key) return;
      bot.pathfinder.setGoal(goal, true);
      goalFor = key;
    };

    try {
      // The kit first: a weapon and any armor or shield it lacks, from a chest it knows of nearby.
      const kit = kitSource(ctx.bot);
      if (kit) {
        const what = Object.keys(kit.items).join(', ');
        ctx.log(`[guard] fetching ${what} from the ${kit.block} at ${kit.x} ${kit.y} ${kit.z}`);
        const r = await runSkill(takeSkill, ctx, { x: kit.x, y: kit.y, z: kit.z, items: kit.items });
        evidence.push(`took ${what} from the ${kit.block} at ${kit.x} ${kit.y} ${kit.z}: ${r.status}${r.status === 'done' ? '' : ` (${r.message})`}`);
        if (!hasMeleeWeapon(ctx.bot)) return finish({ status: 'failed', cause: 'missing_tool', message: `Could not fetch a weapon from the ${kit.block} at ${kit.x} ${kit.y} ${kit.z}: ${r.message}`, fix: 'obtain stone_sword' });
      }
      await wearBestArmor(ctx.bot, evidence);
      for (;;) {
        if (ctx.signal.aborted) {
          // Open-ended: being told to stop is the normal end. With minutes it was cut short.
          return args.minutes
            ? finish({ status: 'interrupted', cause: 'interrupted', message: `Stopped guarding ${what} after ${took()}, before the ${args.minutes} minutes were up; killed ${killText()}.` })
            : args.until
            ? finish({ status: 'interrupted', cause: 'interrupted', message: `Stopped guarding ${what} after ${took()}, before morning; killed ${killText()}.` })
            : finish({ status: 'done', message: `Guarded ${what} for ${took()} until told to stop; killed ${killText()}.` });
        }
        const tod = clock();
        if (tod !== undefined && tod >= NIGHT_FROM) sawNight = true;
        if (args.until && morningReached(tod, sawNight)) {
          return finish({ status: 'done', message: `Guarded ${what} until morning (time of day ${tod}) after ${took()}; killed ${killText()}.` });
        }
        if (Date.now() >= endAt) {
          if (args.until && !args.minutes) {
            return finish({ status: 'partial', cause: 'no_progress', message: `Guarded ${what} for ${took()} but morning had not come (time of day ${tod ?? 'unknown'}); killed ${killText()}.`, fix: 'guard again, or check the clock' });
          }
          return finish({ status: 'done', message: `Guarded ${what} for ${took()} (${args.minutes} min asked); killed ${killText()}.` });
        }

        // Where the protected spot is right now.
        let spot: Vec3;
        if (fixedSpot) spot = fixedSpot;
        else {
          const p = playerEntity(ctx.bot, args.player!);
          if (!p) {
            lostSince = lostSince ?? Date.now();
            if (Date.now() - lostSince > LOST_MS) {
              return finish({ status: 'failed', cause: 'not_found_nearby', message: `Lost sight of ${args.player} after guarding for ${took()}; killed ${killText()}.`, fix: 'ask where they are' });
            }
            await sleep(250);
            continue;
          }
          lostSince = null;
          spot = p.position;
        }
        body.guardSpot = spot;

        for (const e of Object.values(bot.entities) as any[]) if (e?.name === 'creeper' && creeperFusing(e)) {
          if (!fusingSeenAt.has(e.id)) ctx.log(`[guard] creeper ${e.id} fuse lit; metadata[15..18] = ${JSON.stringify((e.metadata ?? []).slice(15, 19))}`);
          fusingSeenAt.set(e.id, Date.now());
        }

        // A reflex holds the body (fighting, fleeing, eating): wait, it was told to do that first.
        if (body.reflexActive) {
                    await sleep(100);
          continue;
        }

        const now = Date.now();
        const me = bot.entity.position as Vec3;
        const dSpot = me.distanceTo(spot);
        const threats = threatsNear(Object.values(bot.entities), spot, args.radius, ignored, now, bot.entity, CREEPER_EXTRA_RADIUS, ctx.bot);

        if (threats.length === 0) {
          // Nothing in active range: position slightly forward toward approaching mobs, or stay close to the spot.
          if (now < backoffUntil) {
            await sleep(60);
            continue;
          }
          bot.clearControlStates();
          const forwardPost = args.player
            ? guardPostPosition(spot, Object.values(bot.entities), bot.entity, args.radius, ctx.bot, 2.5)
            : null;
          if (forwardPost) {
            if (me.distanceTo(forwardPost) > 1.2) {
              setGoal(
                new goals.GoalNear(forwardPost.x, forwardPost.y, forwardPost.z, 1),
                `idle-forward-${Math.round(forwardPost.x)},${Math.round(forwardPost.z)}`
              );
            } else if (bot.pathfinder.goal && goalFor !== null) {
              stopPathfinder(ctx.bot);
              goalFor = null;
            }
          } else if (dSpot > STAY + 1) {
            if (args.player) setGoal(new goals.GoalFollow(playerEntity(ctx.bot, args.player)!, STAY - 1), 'idle-follow');
            else setGoal(new goals.GoalNear(spot.x, spot.y, spot.z, STAY - 1), 'idle-near');
          } else if (bot.pathfinder.goal && goalFor !== null && dSpot <= STAY) {
            stopPathfinder(ctx.bot);
            goalFor = null;
          }
          await sleep(150);
          continue;
        }

        // Something to fight: the one nearest the protected spot. Far from the owner the bot would be leaving them alone.
        const t = threats[0];
        const e = t.entity;
        engagedTicks++;
        if (!engagedSince.has(e.id)) engagedSince.set(e.id, now);
        if (now - engagedSince.get(e.id)! > ENGAGE_MS) {
          ignored.set(e.id, now + IGNORE_MS);
          engagedSince.delete(e.id);
          ctx.log(`[guard] giving up on ${e.name} ${e.id} for ${fmtSec(IGNORE_MS)}: not dead after ${fmtSec(ENGAGE_MS)}`);
          continue;
        }
        const d = e.position.distanceTo(me);

        // Several mobs about and this one still far from the owner: wait between them instead of chasing it away, and do
        // not count the wait against the give-up timer.
        // Creepers are met, not waited for: one let in to the owner explodes next to them.
        if (e.name !== 'creeper' && leashed(t.fromSpot, threats.length)) {
          engagedSince.delete(e.id);
          const post = interceptPoint(spot, e.position);
          if (me.distanceTo(post) > 1.2) setGoal(new goals.GoalNear(post.x, post.y, post.z, 1), `intercept-${Math.round(post.x)},${Math.round(post.z)}`);
          else if (bot.pathfinder.goal && goalFor !== null) {
            stopPathfinder(ctx.bot);
            goalFor = null;
          }
          await sleep(100);
          continue;
        }

        if (e.name === 'creeper') {
          // Step back after a hit so the fuse (which only runs within about 3 blocks) resets.
          if (now < backoffUntil) {
            creeperBackStep(ctx.bot, e.position);
            await sleep(50);
            continue;
          }
          bot.setControlState('back', false);
          const move = creeperMove(d, now - lastSwing >= SWING_MS);
          if (move === 'strike') {
            goalFor = null;
            if (await creeperStrike(ctx, e, CREEPER_STRIKE_AT - 0.6)) lastSwing = Date.now();
            backoffUntil = Date.now() + CREEPER_BACKOFF_MS;
            await sleep(30);
            continue;
          }
          if (move === 'step_back') {
            stopPathfinder(ctx.bot);
            goalFor = null;
            creeperBackStep(ctx.bot, e.position);
          } else if (move === 'hold') {
            // Let it walk into reach: it is coming for the bot.
            if (bot.pathfinder.goal && goalFor !== null) {
              stopPathfinder(ctx.bot);
              goalFor = null;
            }
            await bot.lookAt(e.position.offset(0, (e.height ?? 1.7) * 0.8, 0), true).catch(() => undefined);
          } else {
            setGoal(new goals.GoalFollow(e, CREEPER_HOLD_AT), `chase-${e.id}`);
          }
          await sleep(50);
          continue;
        }

        // Ranged option: shoot a bow at clear-LOS threats that are still far away, if arrows are held.
        if (d > 6 && d <= 18 && t.los && hasBowAndArrows(ctx.bot) && Date.now() - lastSwing >= 1200) {
          stopPathfinder(ctx.bot);
          goalFor = null;
          if (!(await equipItem(ctx.bot, 'bow', 'hand'))) {
            if (await shootBowAt(ctx.bot, e)) lastSwing = Date.now();
          }
          await sleep(100);
          continue;
        }
        // Any other hostile mob: close in, sprinting to intercept ranged shooters fast, then swing at the sword's pace.
        if (d > SWING_REACH) {
          setGoal(new goals.GoalFollow(e, 1.0), `chase-${e.id}`);
          if (
            t.isArcher &&
            t.los &&
            mayRushArcher(threats, e, dSpot) &&
            Math.abs(e.position.y - me.y) < 1.2 &&
            typeof bot.blockAt === 'function' &&
            !dropAhead(ctx.bot, e.position.x - me.x, e.position.z - me.z) &&
            !bot.pathfinder.isMoving?.()
          ) {
            await bot.lookAt(e.position.offset(0, (e.height ?? 1.8) * 0.8, 0), true);
            bot.setControlState('forward', true);
            bot.setControlState('sprint', true);
          }
          await sleep(100);
          continue;
        }
        stopPathfinder(ctx.bot);
        goalFor = null;
        await bestWeaponInHand(ctx.bot);
        await bot.lookAt(e.position.offset(0, (e.height ?? 1.8) * 0.8, 0), true);
        if (Date.now() - lastSwing >= SWING_MS && e.isValid !== false && !body.reflexActive) {
          await meleeStrike(ctx.bot, e, { crit: threats.length === 1 && canJumpCrit(ctx.bot), sprintReset: true });
          lastSwing = Date.now();
        }
        await sleep(100);
      }
    } catch (err) {
      return finish({ status: ctx.signal.aborted ? 'interrupted' : 'failed', cause: ctx.signal.aborted ? 'interrupted' : 'unknown', message: `guard stopped: ${(err as Error).message}; killed ${killText()}.` });
    }
  },
};
