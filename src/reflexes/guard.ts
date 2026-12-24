import type { Bot } from 'mineflayer';
import type { Entity } from 'prismarine-entity';
import { Vec3 } from 'vec3';
import { body } from './body.js';
import { dropAhead } from '../skills/world.js';
export { dropAhead };
import { inventoryLockBusy, settleInventory, withInventoryLock } from '../actions/reliable_craft.js';
import { ProgressWatchdog } from '../skills/contract.js';
import { installArmorUpkeep } from './armor.js';
import { installVoidGuard } from './void_guard.js';
import { installBreathGuard, isBurning } from './breath_guard.js';
import { pillarUp } from '../skills/pillar.js';
import { installFallGuard } from './fall_guard.js';
import { installEndermanGaze } from './enderman_gaze.js';
import { ARCHERS as COVER_FROM, hasCoverSupport, takeCover } from './cover.js';
import { isCharging } from './breath_guard.js';
import { hasLineOfSight, meleeStrike, threatRank, meleeAimPoint } from './combat.js';
import { canPreemptReflex, ReflexSignals, ReflexStateMachine } from './state_machine.js';
import { consumeWithTimeout as sharedConsumeWithTimeout, placeBlockWithTimeout } from '../utils/bot_timeout.js';
/** Empty space: caves are full of cave_air, not air (casting found no pit cell in a cave on seed 7 for that). */
const AIR_LIKE = /^(air|cave_air|void_air)$/;

/**
 * Reflexes: the per-tick layer that keeps the bot alive while a skill runs (ROADMAP.md section 3, the reflex
 * clock). Checked four times a second; when one fires it takes over the body, acts, and releases, and the skill
 * resumes. In priority order: get out of lava, swim up when drowning, flee a creeper or anything when health is
 * low, fight a hostile mob that comes close, eat when hungry and safe.
 *
 * Players are never attacked here. Fighting players happens only when a task calls for it.
 */

export const HOSTILE = new Set([
  'zombie', 'husk', 'drowned', 'zombie_villager', 'skeleton', 'stray', 'bogged', 'spider', 'cave_spider', 'creeper', 'witch',
  'slime', 'magma_cube', 'phantom', 'pillager', 'vindicator', 'evoker', 'ravager', 'vex', 'silverfish', 'endermite', 'blaze',
  'wither_skeleton', 'guardian', 'elder_guardian', 'hoglin', 'zoglin', 'piglin_brute', 'breeze', 'ghast',
]);
/** Mobs to run from rather than fight. */
const FLEE_FROM = new Set(['creeper', 'warden', 'ravager', 'elder_guardian']);
const WEAPONS = ['netherite_sword', 'diamond_sword', 'iron_sword', 'stone_sword', 'golden_sword', 'wooden_sword', 'netherite_axe', 'diamond_axe', 'iron_axe', 'stone_axe', 'wooden_axe'];
/**
 * Picks that hit for 3 to 5 damage: a fight with one beats fists (1) by far, so a bot holding only these still fights.
 * They come last, after every sword and axe, so a real weapon is always preferred and the picks stay for mining.
 */
const FIGHTING_PICKS = ['netherite_pickaxe', 'diamond_pickaxe', 'iron_pickaxe', 'stone_pickaxe'];
const FIGHT_ITEMS = [...WEAPONS, ...FIGHTING_PICKS];
const BAD_FOOD = new Set(['rotten_flesh', 'spider_eye', 'poisonous_potato', 'pufferfish', 'chorus_fruit', 'suspicious_stew', 'golden_apple', 'enchanted_golden_apple', 'chicken']);
/**
 * Raw meat a furnace makes better: eaten only when nothing else is held. Eaten raw while it waited for the furnace,
 * stage 2 on seed 42 had nothing left to cook ("no input to load").
 */
const RAW_MEAT = new Set(['beef', 'porkchop', 'mutton', 'rabbit', 'cod', 'salmon']);

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/**
 * Creeper fuse state. minecraft-data 1.21.6 lists the creeper's metadata keys in index order as the entity keys 0-7,
 * living entity keys 8-14, mob_flags 15, then swell_dir 16, is_powered 17, is_ignited 18. swell_dir is -1 while idle
 * and 1 while the fuse is running; is_ignited is true once lit with flint and steel or fire.
 */
const CREEPER_SWELL_DIR = 16;
const CREEPER_IGNITED = 18;
/** A creeper this close is an emergency even before its fuse is lit (its fuse starts inside about 3 blocks). */
const CREEPER_DANGER_RANGE = 3;
/** A visible creeper this close is fled before it steps inside its 3-block fuse trigger. */
const CREEPER_LOS_DANGER_RANGE = 4.5;

export function creeperFusing(e: Entity): boolean {
  const m: any[] = ((e as any).metadata ?? []) as any[];
  const v = (i: number) => (m[i] && typeof m[i] === 'object' && 'value' in m[i] ? m[i].value : m[i]);
  return v(CREEPER_SWELL_DIR) === 1 || v(CREEPER_IGNITED) === true;
}

/** The creeper (or warden, ravager...) the bot must run from: a fuse is lit, or it is within the danger range. */
/** While guard runs, an unlit creeper this close is still guard's to hit (it strikes at about 3 and backs off). */
const GUARD_CREEPER_TOO_CLOSE = 2;

/**
 * Whether a creeper is an emergency to run from: always when its fuse is lit (within 12), and when it is within 3
 * blocks. While the guard skill runs, an unlit creeper at 2 to 3 blocks is guard's: it hits at the edge of reach and
 * steps back, which a flee would cut short every time.
 */
export function creeperIsEmergency(o: { fusing: boolean; d: number; guarding: boolean; health?: number; los?: boolean }): boolean {
  if (o.fusing) return o.d < 12;
  // Hurt, any creeper close by is one blast from death: keep 8 blocks off. Seed 7 came out of its portal on 5 health
  // and was blown up three mornings running beside it.
  if ((o.health ?? 20) <= 8) return o.d < 8;
  const dangerRange = o.guarding ? GUARD_CREEPER_TOO_CLOSE : o.los === false ? CREEPER_DANGER_RANGE : CREEPER_LOS_DANGER_RANGE;
  return o.d < dangerRange;
}

function explosiveEmergency(bot: Bot): Entity | null {
  let best: Entity | null = null;
  let bestD = Infinity;
  const guarding = body.activeSkill === 'guard';
  for (const e of Object.values(bot.entities)) {
    if (e === bot.entity || !e.position || e.name !== 'creeper' || (e as any).isValid === false) continue;
    const d = e.position.distanceTo(bot.entity.position);
    if (creeperIsEmergency({ fusing: creeperFusing(e), d, guarding, health: bot.health, los: hasLineOfSight(bot, e) })) {
      if (d < bestD) {
        bestD = d;
        best = e;
      }
    }
  }
  return best;
}

/** How long a mob the fight reflex could not hurt is left alone. Fleeing and explosions still see it. */
const OUT_OF_REACH_MS = 30000;

export interface ReflexEvent {
  reflex: string;
  detail: string;
}

const REFLEX_IMMEDIATE_DIST = 3.2;
/** The longest one reflex action may run before the guard gives up on it and lets the others act again. */
const REFLEX_ACT_MAX_MS = 45000;

/** Natural healing runs only at this food level or above. */
const REGEN_FOOD = 18;

/**
 * Whether the eat reflex should eat now: when hungry (food 14 or less), or when hurt with food under 18, because below
 * that the body does not heal at all. A bot that guarded through a fight at 11 health and 16 food stayed at 11 and was
 * worn down by the next wave. Never with a threat close: eating takes 1.6 s with the sword out of hand.
 */
export function shouldEat(health: number, food: number, threatNear: boolean): boolean {
  if (threatNear || food >= 20) return false;
  return food <= 14 || (health < 20 && food < REGEN_FOOD);
}

/** At or below this health a held golden apple is eaten whatever the hunger. */
const APPLE_HEALTH = 8;

/** Low health for eating under pressure, and the gap a mob must keep for the 1.6 s it takes (a zombie covers ~3.7). */
const EMERGENCY_EAT_HEALTH = 10;
const EMERGENCY_EAT_GAP = 5;

/**
 * Eat now even with a mob about: low on health, not full, and the nearest threat at least 5 blocks off without an
 * active shooter in line of sight. A bot at 6 health and food 13 fled a zombie for 45 s without ever eating (the zombie
 * never fell 8 blocks behind), never healed, and died (guard_night_kit, seed 20261109), while eating in open view of a
 * shooting skeleton dropped the shield and died before consuming finished (seed 7).
 */
export function shouldEatUnderPressure(health: number, food: number, nearestThreat: number | null, rangedInLoS = false, endermanNear = false): boolean {
  if (food >= 20 || health > EMERGENCY_EAT_HEALTH || rangedInLoS || endermanNear) return false;
  return nearestThreat === null || nearestThreat >= EMERGENCY_EAT_GAP;
}

/** True when `a` sorts before `b`, comparing element by element. */
function lexLess(a: number[], b: number[]): boolean {
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return a[i] < b[i];
  return false;
}

/**
 * The nearest hostile within `range` of the bot (in sight first). With `prioritizeRanged` the most urgent by threatRank instead, with the
 * bot as the spot and its swing reach as "already hitting": a mob at arm's length, then an archer in sight, then the
 * melee mob that arrives first. Line of sight breaks ties either way.
 */
export function nearestThreat(bot: Bot, range: number, skipCreepers = false, ignored?: Map<number, number>, prioritizeRanged = false): Entity | null {
  const me = bot.entity.position;
  let best: { e: Entity; key: number[] } | null = null;
  const now = Date.now();
  for (const e of Object.values(bot.entities)) {
    if (e === bot.entity || !e.position || !e.name || !HOSTILE.has(e.name) || (skipCreepers && e.name === 'creeper')) continue;
    if ((e as any).isValid === false || (ignored?.get(e.id) ?? 0) > now) continue;
    const d = e.position.distanceTo(me);
    if (d >= range) continue;
    const los = hasLineOfSight(bot, e);
    let key: number[];
    if (prioritizeRanged) {
      const rank = threatRank(e.name, d, los, REFLEX_IMMEDIATE_DIST);
      key = [rank.group, rank.eta, los ? 0 : 1, d];
    } else key = [los ? 0 : 1, d];
    if (!best || lexLess(key, best.key)) best = { e, key };
  }
  return best?.e ?? null;
}

function stopEverything(bot: Bot): void {
  try {
    const pf: any = (bot as any).pathfinder;
    if (pf?.goal || pf?.isMoving?.()) {
      pf.stop();
      pf.setGoal(null);
    }
  } catch {
    // nothing to stop
  }
  try {
    bot.stopDigging();
  } catch {
    // not digging
  }
  // A bow left drawn by an interrupted shot walks at a fifth of the pace: let it go before fleeing or fighting.
  try {
    bot.deactivateItem();
  } catch {
    // nothing in use
  }
  shieldRaised = false;
  bot.clearControlStates();
}

/**
 * True when walking from here toward (dx, dz) would, within the next 2 blocks, step over a drop of more than 3 blocks
 * (a fall that hurts), into lava, or into a column with nothing solid below (void or unloaded). Water below is a
 * safe landing. Used before the reflexes set forward/sprint, so a fight or a flight never runs the bot off a ledge.
 */
/** A cell the head cannot breathe in: water, a water plant, a bubble column or a waterlogged block. */
export function underWater(b: any): boolean {
  if (!b) return false;
  if (/^(water|flowing_water|kelp|kelp_plant|seagrass|tall_seagrass|sea_pickle|bubble_column)$/.test(b.name)) return true;
  try {
    return b.getProperties?.()?.waterlogged === true;
  } catch {
    return false;
  }
}

/**
 * First unobstructed cardinal step toward the nearest swim-reachable column within `maxDist` where there is passable
 * room at (fy, fy+1) and no solid ceiling above (fy+2, fy+3) so swimming up reaches open air.
 * BFS reachability + dig fallback fixes seed 42 drowning at y=59.2/61.2 pinned under riverbank overhangs.
 */
export function findOpenWaterSurface(blockAt: (p: Vec3) => any, fx: number, fy: number, fz: number, maxDist = 10): { x: number; z: number } | null {
  const solid = (x: number, y: number, z: number) => blockAt(new Vec3(x, y, z))?.boundingBox === 'block';
  const hazard = (x: number, y: number, z: number) => /lava|fire/.test(blockAt(new Vec3(x, y, z))?.name ?? '');
  const passable = (x: number, z: number) =>
    !solid(x, fy, z) && !solid(x, fy + 1, z) && !hazard(x, fy, z) && !hazard(x, fy + 1, z);
  const key = (x: number, z: number) => `${x},${z}`;
  const seen = new Set<string>([key(fx, fz)]);
  const queue: Array<{ x: number; z: number; step: { x: number; z: number } | null; dist: number }> = [
    { x: fx, z: fz, step: null, dist: 0 },
  ];
  const openHits: Array<{ step: { x: number; z: number }; dist: number; dryTop: boolean }> = [];
  let head = 0;
  while (head < queue.length) {
    const cur = queue[head++];
    if (cur.dist >= maxDist) continue;
    for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
      const nx = cur.x + dx;
      const nz = cur.z + dz;
      const k = key(nx, nz);
      if (seen.has(k)) continue;
      seen.add(k);
      if (!passable(nx, nz)) continue;
      const firstStep = cur.step ?? { x: nx, z: nz };
      const dist = cur.dist + 1;
      const headBlock = blockAt(new Vec3(nx, fy + 1, nz));
      const hasAirPocket = Boolean(headBlock) && !underWater(headBlock);
      let openUp = true;
      let reachesAir = false;
      for (let dy = 2; dy <= 10; dy++) {
        const b = blockAt(new Vec3(nx, fy + dy, nz));
        if (b?.boundingBox === 'block') { openUp = false; break; }
        if (b && !underWater(b)) { reachesAir = true; break; }
      }
      if (hasAirPocket || openUp) {
        openHits.push({ step: firstStep, dist, dryTop: hasAirPocket || reachesAir });
      }
      queue.push({ x: nx, z: nz, step: firstStep, dist });
    }
  }
  openHits.sort((a, b) => (a.dryTop !== b.dryTop ? (a.dryTop ? -1 : 1) : a.dist - b.dist));
  return openHits[0]?.step ?? null;
}

/** Timeout for breaking a ceiling block while drowning: long enough not to reset progress mid-break, bounded by remaining reflex budget. */
export function drowningDigTimeoutMs(estDigMs: number, remainingMs: number): number {
  const safeEst = Number.isFinite(estDigMs) && estDigMs > 0 ? Math.ceil(estDigMs) + 1500 : 5000;
  return Math.max(1500, Math.min(Math.max(5000, safeEst), Math.min(12000, Math.max(1500, remainingMs))));
}

/**
 * First solid, breakable block overlapping the top of the bot's 0.6-wide hitbox (`±0.35` cardinal and diagonal
 * at `y + 2`). Seed 42 pinned at `[35.5, 61.2, -19.3]` against an edge/corner missed by `±0.3` cardinal checks.
 */
export function findCeilingBlock(blockAt: (p: Vec3) => any, p: Vec3): any | null {
  for (const [ox, oy, oz] of [
    [0, 2, 0], [0.35, 2, 0], [-0.35, 2, 0], [0, 2, 0.35], [0, 2, -0.35],
    [0.35, 2, 0.35], [0.35, 2, -0.35], [-0.35, 2, 0.35], [-0.35, 2, -0.35],
  ]) {
    const b = blockAt(p.offset(ox, oy, oz));
    if (b && b.boundingBox === 'block' && !/bedrock|obsidian/.test(b.name)) return b;
  }
  return null;
}

/**
 * True on Nether physics ticks when horizontal motion at any speed >= 0.008 b/tick (catching slow Soul Sand / sneaking
 * creeps whose post-drag velocity stays below 0.03) is heading within [0.4, 0.8] blocks of a >3-block drop or lava.
 */
/** True when the bot's 0.6x1.8 hitbox intersects any lava block (catches corner/edge clipping where center is air). */
/** True when lava escape should place a block underfoot immediately instead of waiting while swimming against an unclimbable cliff. */
/** True when a fast eat abort (< 700ms with no food gain) should trigger a backoff so `eat` cannot spin at 2 Hz. */
export function shouldApplyEatBackoff(elapsedMs: number, foodBefore: number, foodAfter: number): boolean {
  return elapsedMs < 700 && foodAfter <= foodBefore;
}

/** Triggers drowning escape when underwater with low oxygen, or immediately if taking damage underwater despite stale oxygenLevel. */
export function shouldTriggerDrowning(headWater: boolean, eyeWater: boolean, oxygenLevel: number | undefined, hurtRecently: boolean): boolean {
  if (!headWater && !eyeWater) return false;
  if (oxygenLevel !== undefined && oxygenLevel < 15) return true;
  return eyeWater && hurtRecently;
}

export function shouldPlaceLavaPillar(safeY: number | undefined, botY: number, elapsedMs: number): boolean {
  if (safeY === undefined) return true;
  if (safeY > Math.floor(botY) + 1) return true;
  return elapsedMs > 1200;
}

export function isTouchingLava(bot: Bot): boolean {
  if (!bot.entity?.position) return false;
  if ((bot.entity as any).isInLava === true) return true;
  const pos = bot.entity.position;
  for (const oy of [0.05, 0.9, 1.6]) {
    for (const ox of [-0.3, 0, 0.3]) {
      for (const oz of [-0.3, 0, 0.3]) {
        const name = bot.blockAt(pos.offset(ox, oy, oz))?.name ?? '';
        if (/lava/.test(name)) return true;
      }
    }
  }
  return false;
}

/** True when any edge/corner of the bot's 0.6x0.6 foot footprint overlaps a magma_block at y - 0.2 (Minecraft damages on corner overlap, e.g. x=0.7 against x=1). */
export function isStandingOnMagma(bot: Bot): boolean {
  if (!bot.entity?.position) return false;
  const pos = bot.entity.position;
  for (const ox of [-0.305, 0, 0.305]) {
    for (const oz of [-0.305, 0, 0.305]) {
      if (bot.blockAt(pos.offset(ox, -0.2, oz))?.name === 'magma_block') return true;
    }
  }
  return false;
}

export function shouldStopAtNetherLedge(bot: Bot): boolean {
  if (!bot.entity || !String((bot as any).game?.dimension ?? '').includes('nether')) return false;
  if (bot.blockAt(bot.entity.position)?.name === 'lava') return false;
  const v: any = (bot.entity as any).velocity;
  if (!v || !(bot.entity.onGround || v.y > -0.45) || Math.hypot(v.x, v.z) < 0.008) return false;
  return dropAhead(bot, v.x, v.z, [0.4, 0.8, 1.2]);
}

/** The direction to run, nearest to straight away from the threat, that has no drop ahead; null when every way is a ledge. */
const FLEE_OFFSETS = [0, Math.PI / 4, -Math.PI / 4, Math.PI / 2, -Math.PI / 2, (3 * Math.PI) / 4, (-3 * Math.PI) / 4];

/**
 * The order to try flee headings in: straight away first, then turning further. With `protect` (what guard keeps
 * safe), headings that would take the bot, and the mob following it, toward `protect` go last: a guard that ran from a
 * lit creeper past its owner led the creeper to the owner (guard_night, seed 7).
 */
export function fleeHeadings(me: { x: number; z: number }, away: { x: number; z: number }, protect?: { x: number; z: number } | null): Array<{ dx: number; dz: number }> {
  const base = Math.atan2(away.z, away.x);
  const all = FLEE_OFFSETS.map((off) => ({ dx: Math.cos(base + off), dz: Math.sin(base + off) }));
  if (!protect) return all;
  const now = Math.hypot(me.x - protect.x, me.z - protect.z);
  if (now < 0.5) return all;
  const to = { x: (protect.x - me.x) / now, z: (protect.z - me.z) / now };
  // Not pointing at the protected spot (no running through the owner) and not ending closer to it.
  const keepsAway = (h: { dx: number; dz: number }) =>
    h.dx * to.x + h.dz * to.z <= 0.2 && Math.hypot(me.x + h.dx * 4 - protect.x, me.z + h.dz * 4 - protect.z) >= now - 0.5;
  return [...all.filter(keepsAway), ...all.filter((h) => !keepsAway(h))];
}

function safeAwayDir(bot: Bot, away: Vec3): Vec3 | null {
  for (const h of fleeHeadings(bot.entity.position, away, body.guardSpot)) {
    if (!dropAhead(bot, h.dx, h.dz)) return new Vec3(h.dx, 0, h.dz);
  }
  return null;
}

// Shield: raised only while a skeleton is drawing its bow or a creeper's fuse is lit close and there is nowhere to run.
let shieldRaised = false;
function setShield(bot: Bot, up: boolean): void {
  if (up === shieldRaised && (!up || (bot as any).usingHeldItem !== false)) return;
  if (up && (bot.inventory?.slots as any[])?.[45]?.name !== 'shield') return;
  try {
    if (up) bot.activateItem(true);
    else bot.deactivateItem();
    shieldRaised = up;
  } catch {
    // no shield to use right now
  }
}

/** Melee mobs whose blows are worth taking on the shield between swings. */
const SHIELD_FROM = /^(enderman|hoglin|zoglin|piglin_brute|wither_skeleton|vindicator|zombified_piglin|piglin)$/;

/**
 * Against a hard-hitting melee mob at arm's length, the shield is up between swings and down for the swing: up from
 * 150 ms after a swing until 200 ms before the next one is due (`swingMs` apart). Endermen hit seed 42 for about 4 a
 * blow through iron, two at once.
 */
export function fightSwingIntervalMs(targetName: string | undefined, hasShield: boolean, hardNear: boolean, health: number): number {
  if (!hasShield) return 650;
  if (targetName === 'enderman' && health <= 12) return 1350;
  if (hardNear || targetName === 'wither_skeleton' || targetName === 'enderman') return 950;
  return 650;
}

export function shieldBetweenSwings(bot: Bot, target: Entity, lastSwing: number, swingMs: number, forceShieldFrom = false): void {
  const d = target.position.distanceTo(bot.entity.position);
  const since = Date.now() - lastSwing;
  // Wither skeletons and endermen hit hard: keep the shield raised right up until the swing tick instead of dropping 70 ms early.
  const dropBefore = forceShieldFrom || target.name === 'wither_skeleton' || target.name === 'enderman' ? 0 : 70;
  setShield(bot, (forceShieldFrom || SHIELD_FROM.test(target.name ?? '')) && d <= 4 && since >= 50 && since < swingMs - dropBefore);
}

/**
 * Until when the Nether ledge stop stands aside: a tunnel step moves onto floor it has checked or filled, and on a
 * cliff top the stop, seeing the drop beyond that cell, kept seed 7's tunnels from taking a single step.
 */
let ledgeStopOffUntil = 0;
export function suspendLedgeStop(ms: number): void {
  ledgeStopOffUntil = Date.now() + ms;
}

/** Lowers the shield if it is up. */
export function lowerShield(bot: Bot): void {
  setShield(bot, false);
}

const ARCHERS = new Set(['skeleton', 'stray', 'bogged']);
const FIREBALL_THROWERS = new Set(['blaze', 'ghast']);
/** A skeleton within 16 blocks with clear line of sight and its bow drawn (living-entity hand-state flag, metadata 8, bit 1). */
function archerAiming(bot: Bot): boolean {
  for (const e of Object.values(bot.entities)) {
    if (e === bot.entity || !e.position || !e.name || e.position.distanceTo(bot.entity.position) > 16) continue;
    // Blazes and ghasts throw fireballs with no drawn bow to watch for: in sight is aiming. At the spawner seed 42 took
    // them unshielded until it burned to death on its pillar.
    if (FIREBALL_THROWERS.has(e.name) && hasLineOfSight(bot, e)) return true;
    if (!ARCHERS.has(e.name)) continue;
    const m: any = ((e as any).metadata ?? [])[8];
    const flags = m && typeof m === 'object' && 'value' in m ? m.value : m;
    if (typeof flags === 'number' && (flags & 1) !== 0 && hasLineOfSight(bot, e)) return true;
  }
  return false;
}

function fuseLitNear(bot: Bot, range: number): boolean {
  return Object.values(bot.entities).some((e) => e !== bot.entity && e.position && e.name === 'creeper' && creeperFusing(e) && e.position.distanceTo(bot.entity.position) <= range);
}

/**
 * Until when the bot counts as cornered: a flee that could not get away (every way a ledge, or held at one). Fights
 * then go on to the usual low mark rather than break off at 12 for a run that cannot happen: seed 42's stage 5 broke
 * off from a hoglin at 12, could not pillar or run on a Nether ledge, and stood still for five seconds while it died.
 */
let corneredUntil = 0;
export const isCornered = (): boolean => Date.now() < corneredUntil;
export function setCornered(ms: number): void {
  corneredUntil = Date.now() + ms;
}

/** Stall window before `moveAwayFrom` concludes it is cornered: shorter for a 1.5 s creeper fuse so knockback still acts in time (seed 20261109). */
export function fleeStallThreshold(fusingExplosion: boolean): { stallMs: number; minBlocks: number } {
  return fusingExplosion ? { stallMs: 600, minBlocks: 0.8 } : { stallMs: 1500, minBlocks: 1.5 };
}

/**
 * Runs away from `from`. False when it could not get away within `stall`.
 */
async function moveAwayFrom(bot: Bot, from: Vec3, ms: number, shouldStop: () => boolean, stall = fleeStallThreshold(false), stopOnCloseFuse = false): Promise<boolean> {
  const until = Date.now() + ms;
  let mark = bot.entity.position.clone();
  let markAt = Date.now();
  while (Date.now() < until && !shouldStop()) {
    if (stopOnCloseFuse && fuseLitNear(bot, 3.5)) {
      bot.clearControlStates();
      return false;
    }
    if (Date.now() - markAt > stall.stallMs) {
      if (bot.entity.position.distanceTo(mark) < stall.minBlocks) {
        setShield(bot, false);
        bot.clearControlStates();
        return false;
      }
      mark = bot.entity.position.clone();
      markAt = Date.now();
    }
    const me = bot.entity.position;
    const away = me.minus(from);
    const dir = safeAwayDir(bot, new Vec3(away.x, 0, away.z));
    if (!dir) {
      // Every way is a ledge: shield a fusing creeper, otherwise give up at once so cornered fight-back acts instead of
      // eating hits for 1.5 s (seed 20261109 lost 8 HP to a wither skeleton before cornered even triggered).
      bot.clearControlStates();
      if (!fuseLitNear(bot, 5)) return false;
      setShield(bot, true);
      await sleep(150);
      continue;
    }
    setShield(bot, false);
    await bot.lookAt(me.plus(dir.scaled(4)).offset(0, 1.6, 0), true);
    bot.setControlState('forward', true);
    bot.setControlState('sprint', true);
    // Jump over one-block steps when blocked, unless a drop lies right beyond it.
    bot.setControlState(
      'jump',
      (bot.entity as any).isCollidedHorizontally === true && !dropAhead(bot, dir.x, dir.z, [0.4, 0.8, 1.4]),
    );
    await sleep(150);
  }
  setShield(bot, false);
  bot.clearControlStates();
  return true;
}

/** Mob health at or below which even bare fists finish the job quickly enough to be worth it. */
const FIST_FINISH_HEALTH = 4;

/** Whether to fight `mob` rather than step away: always with a weapon; bare-handed only when it is nearly dead. */
export function worthBrawling(armed: boolean, mob: { health?: number } | null): boolean {
  if (armed) return true;
  const h = typeof mob?.health === 'number' ? mob.health : undefined;
  return h !== undefined && h > 0 && h <= FIST_FINISH_HEALTH;
}

/**
 * True when an unarmed bot should step away rather than brawl, unless a recent flee could not move (e.g. trapped on a
 * Nether ledge: seed 7 lost its sword and looped a 1.5 s flee forever, starving out eating and the skill).
 */
export function shouldFleeUnarmed(armed: boolean, mob: { health?: number } | null, now: number, blockedUntil: number): boolean {
  return now >= blockedUntil && !worthBrawling(armed, mob);
}

/** True when the bot holds something worth fighting with: a sword, an axe, or a stone-or-better pickaxe. */
export function hasFightingItem(bot: Bot): boolean {
  const items: any[] = (bot.inventory as any)?.items?.() ?? [];
  return items.some((i) => FIGHT_ITEMS.includes(i?.name));
}

/** True when the bot holds any sword or axe (in the bag, the hotbar or the hand). */
export function hasMeleeWeapon(bot: Bot): boolean {
  const items: any[] = (bot.inventory as any)?.items?.() ?? [];
  return items.some((i) => WEAPONS.includes(i?.name));
}

export async function bestWeaponInHand(bot: Bot): Promise<void> {
  const weapon = FIGHT_ITEMS.map((n) => bot.inventory.items().find((i) => i.name === n)).find(Boolean);
  if (!weapon || bot.heldItem?.name === weapon.name) return;
  // A craft, window interaction, or another equip is in progress: fight with what is in hand rather than race or queue.
  const win: any = (bot as any).currentWindow;
  if (inventoryLockBusy() || (win && win !== (bot.inventory as any))) return;
  try {
    await withInventoryLock(async () => {
      if ((bot.inventory as any).slots) await settleInventory(bot);
      await bot.equip(weapon, 'hand');
      const inv: any = bot.inventory;
      if (inv.slots && inv.selectedItem) {
        for (let i = 9; i < 45; i++) {
          const it = inv.slots[i];
          if (!it || (it.type === inv.selectedItem.type && it.count < (it.stackSize ?? 64))) {
            await Promise.race([bot.clickWindow(i, 0, 0).catch(() => undefined), sleep(1000)]);
            await settleInventory(bot);
            if (!inv.selectedItem) break;
          }
        }
      }
    });
  } catch {
    // keep what is in hand
  }
}

/** Fights `target` for up to 15 s. Returns 'killed' when dead, 'engaged' when hurt/interrupted, or 'unreachable' when never hurt. */
/** An unlit creeper within this many blocks of the bot is guard's to handle (hit and step back), not the fight reflex's. */
const CREEPER_HANDOVER_RANGE = 6;

/** True when guard is running and an unlit creeper is close: the fight reflex should let go so guard can meet it. */
export function creeperForGuard(bot: Bot, skill: string | null): boolean {
  if (skill !== 'guard') return false;
  const me = bot.entity?.position;
  if (!me) return false;
  return Object.values(bot.entities).some((e: any) => e !== bot.entity && e?.name === 'creeper' && e.isValid !== false && e.position && !creeperFusing(e) && e.position.distanceTo(me) <= CREEPER_HANDOVER_RANGE);
}

/**
 * Mobs that hit too hard to trade blows with when hurt: the fight breaks off and the bot gets away at 12. Wither
 * skeletons too: one took seed 20261109, in full iron, from 15.5 health to 4 in three seconds at the fortress.
 */
export const HARD_HITTERS = /^(hoglin|zoglin|piglin_brute|wither_skeleton)$/;

/**
 * The health at which a fight breaks off so the flee and pillar rules get their turn: 12 with a hoglin or brute on the
 * bot (those rules act at 12), 10 with two or more hostiles at arm's length, else 0. Seed 42's stage 5 fought a hoglin
 * with an enderman beside it from 20 health to 4 in six seconds, the fight holding the body until it fell below 6.
 */
export function fightBreakHealth(bot: Bot, target: Entity): number {
  const me = bot.entity?.position;
  if (!me || isCornered()) return 0;
  const brute = (n?: string) => HARD_HITTERS.test(n ?? '');
  const hasShield = (bot.inventory?.slots as any[])?.[45]?.name === 'shield';
  // Turning to run at 12 HP in a fortress corridor drops the shield and gets stabbed in the back for 8 dmg (seed 20261109 x2).
  // Stand and fight behind the shield against wither skeletons; only flee early when unshielded.
  const witherNoShield = (n?: string) => n === 'wither_skeleton' && !hasShield;
  if (brute(target.name) && (target.name !== 'wither_skeleton' || witherNoShield(target.name))) return 12;
  // A blaze sets the bot alight, which nothing puts out in the Nether: break off at the hunt's own floor (14) so it can
  // fall back and heal. A 15 s fight with one at seed 20261109's spawner ran it down to 6, then 0, six rods in hand.
  if (target.name === 'blaze') return 14;
  let close = 0;
  for (const e of Object.values(bot.entities)) {
    if (e === bot.entity || !e?.position || (e as any).isValid === false || !HOSTILE.has(e.name ?? '')) continue;
    const d = e.position.distanceTo(me);
    if (brute(e.name) && (e.name !== 'wither_skeleton' || witherNoShield(e.name)) && d <= 6) return 12;
    if (d <= 4) close++;
  }
  return close >= 2 && !(target.name === 'enderman' && hasShield) ? 10 : 0;
}

/**
 * Health below which the fight reflex breaks off (6 normally, 8 with a golden apple, or higher from fightBreakHealth).
 * Seed 20261109 dropped to 9.4 health against two magma cubes (fightBreakHealth 10), broke off on entry, logged
 * 'out of reach', had line 924 clear outOfReach at < 3.5 blocks, and thrashed every 250 ms until it died.
 */
export function effectiveFightBreakHealth(bot: Bot, target: Entity): number {
  if (isCornered()) return 0;
  const hasShield = (bot.inventory?.slots as any[])?.[45]?.name === 'shield';
  if (hasShield && (target.name === 'wither_skeleton' || target.name === 'enderman' || target.name === 'piglin')) {
    const closeHard = Object.values(bot.entities ?? {}).some(
      (e) => e !== bot.entity && e !== target && e?.position && (e as any).isValid !== false && HARD_HITTERS.test(e.name ?? '') && e.position.distanceTo(bot.entity.position) <= 6,
    );
    if (!closeHard) return 0;
  }
  const apple = bot.inventory?.items?.().some((i) => i.name === 'golden_apple' || i.name === 'enchanted_golden_apple') ? APPLE_HEALTH : 6;
  return Math.max(apple, fightBreakHealth(bot, target));
}

/**
 * Health at which the flee reflex retreats from `from` (0 for blazes/ghasts/shielded wither_skeletons, endermen & piglins, else
 * at least 6 and matching fightBreakHealth so there is no gap where fight breaks off at 10/12 while flee waits for 6).
 * Turning unshielded to run from a wither skeleton in a fortress corridor gets the bot stabbed in the back (seed 20261109).
 */
export function fleeHealthThreshold(bot: Bot, from: Entity | null | undefined): number {
  const hasShield = (bot.inventory?.slots as any[])?.[45]?.name === 'shield';
  if (!from || isCornered() || /^(blaze|ghast|enderman)$/.test(from.name ?? '')) return 0;
  // Never turn unshielded to run from another mob while an enderman is beside us, unless a hoglin/brute requires immediate retreat.
  if (
    hasShield &&
    !/^(hoglin|zoglin|piglin_brute)$/.test(from.name ?? '') &&
    bot.entity?.position &&
    Object.values(bot.entities ?? {}).some(
      (e: any) => e !== bot.entity && e?.isValid !== false && e?.name === 'enderman' && e.position?.distanceTo(bot.entity.position) <= 8,
    )
  ) {
    return 0;
  }
  if ((from.name === 'wither_skeleton' || from.name === 'piglin') && hasShield && effectiveFightBreakHealth(bot, from) === 0 && fightBreakHealth(bot, from) === 0) return 0;
  return Math.max(6, fightBreakHealth(bot, from));
}

/**
 * True when the shield should be up while closing in on a ranged or hard-hitting melee mob.
 * Seed 20261109 closed on a wither skeleton unshielded, ate two 4.5-HP hits in 1.8 s, and died fleeing.
 */
/** Raise the shield even after placing cover when a blaze is within 6 blocks, since hovering fireballs bypass 1–2 block walls (stage5_42_55). */
export function shouldRaiseShieldAfterCover(shooterName: string | undefined, dist: number, hasShield: boolean): boolean {
  return hasShield && shooterName === 'blaze' && dist <= 6;
}

export function shouldShieldApproaching(targetName: string | undefined, dist: number, archerAim: boolean): boolean {
  return archerAim || (SHIELD_FROM.test(targetName ?? '') && dist <= 5);
}

async function fight(bot: Bot, target: Entity, log: (e: ReflexEvent) => void, piglinAggro = false): Promise<'killed' | 'engaged' | 'unreachable' | 'handed_over'> {
  const hasShieldHardNear = () =>
    Object.values(bot.entities ?? {}).some(
      (e: any) =>
        e !== bot.entity &&
        e?.isValid !== false &&
        e?.position &&
        SHIELD_FROM.test(e?.name ?? '') &&
        (e.name !== 'zombified_piglin' || piglinAggro) &&
        e.position.distanceTo(bot.entity.position) <= 4.8,
    );
  const initialHardNear = SHIELD_FROM.test(target.name ?? '') || hasShieldHardNear();
  if (initialHardNear) setShield(bot, true);
  await bestWeaponInHand(bot);
  const until = Date.now() + 15000;
  let lastSwing = initialHardNear ? Date.now() - 100 : 0;
  const aggroSwungAt = new Map<number, number>();
  let hurt = false;
  let targetDead = false;
  let handedOver = false;
  const breakAt = () => effectiveFightBreakHealth(bot, target);
  const onHurt = (e: Entity) => {
    if (e === target) hurt = true;
  };
  const onDead = (e: Entity) => {
    if (e === target) targetDead = true;
  };
  bot.on('entityHurt', onHurt);
  bot.on('entityDead', onDead);
  try {
  // A lit fuse or a creeper at arm's length ends the fight at once, so the next tick can flee (explosions come first).
  // With a golden apple in the bag, break off sooner so the eat path gets its turn: a fight with endermen ran a bot from
  // 20 health to dead over 30 s with three apples, the fight holding the body all the way down.
  while (Date.now() < until && !targetDead && target.isValid !== false && bot.health > breakAt() && !explosiveEmergency(bot)) {
    // While guarding, a creeper walking up is guard's job; staying on this mob would let it reach the owner.
    if (target.name !== 'creeper' && creeperForGuard(bot, body.activeSkill)) {
      handedOver = true;
      break;
    }
    const d = target.position.distanceTo(bot.entity.position);
    if (d > 8) break;
    // Head under water and air running low: break off so the drowning reflex can swim up in time. A fight chased an
    // enderman into water for 15 s, and the swim up came too late (stage 5 on seed 42 drowned with all its gear).
    const headIn = bot.blockAt(bot.entity.position.offset(0, 1.62, 0))?.name;
    if ((headIn === 'water' || headIn === 'flowing_water') && ((bot as any).oxygenLevel ?? 20) < 14) break;
    await bot.lookAt(meleeAimPoint(target), true);
    // Behind the shield while an archer has its bow drawn and the bot is still closing in; down for the swing. At arm's
    // length from a hard hitter, up between swings.
    const hasShieldNow = (bot.inventory?.slots as any[])?.[45]?.name === 'shield';
    const hardNear = SHIELD_FROM.test(target.name ?? '') || hasShieldHardNear();
    const swingMs = fightSwingIntervalMs(target.name, hasShieldNow, hardNear, bot.health ?? 20);
    if (d > 3) setShield(bot, shouldShieldApproaching(target.name, d, archerAiming(bot)) || (hardNear && hasShieldNow));
    else shieldBetweenSwings(bot, target, lastSwing, swingMs, hardNear);
    if (d > 3) {
      bot.setControlState('back', false);
      const toward = target.position.minus(bot.entity.position);
      const creeperInPath = Object.values(bot.entities).some(
        (e) => e !== bot.entity && e.name === 'creeper' && (e as any).isValid !== false && e.position && e.position.distanceTo(target.position) < 4.5 && e.position.distanceTo(bot.entity.position) < 6
      );
      const towardLen = Math.hypot(toward.x, toward.z) || 1;
      const stepOutOfRoof =
        target.name === 'enderman' &&
        bot.blockAt(bot.entity.position.offset(0, 2, 0))?.boundingBox === 'block' &&
        bot.blockAt(bot.entity.position.offset((toward.x / towardLen) * 1.1, 2, (toward.z / towardLen) * 1.1))?.boundingBox !== 'block';
      if (stepOutOfRoof || dropAhead(bot, toward.x, toward.z, [0.5, 1, 1.8]) || creeperInPath) {
        // A ledge or a creeper between the bot and the mob: let it come or let guard/flee handle the creeper.
        bot.setControlState('forward', false);
        bot.setControlState('sprint', false);
      } else {
        bot.setControlState('forward', true);
        bot.setControlState('sprint', d > 4);
        bot.setControlState('jump', (bot.entity as any).isCollidedHorizontally === true);
      }
    } else {
      bot.setControlState('forward', false);
      bot.setControlState('sprint', false);
      bot.setControlState('back', hardNear && hasShieldNow && d < 2.6 && !dropAhead(bot, -(target.position.x - bot.entity.position.x), -(target.position.z - bot.entity.position.z)));
      // ~0.65 s matches a sword's attack cooldown (950 ms against shielded wither skeletons so blocking uptime stays high).
      const nowMs = Date.now();
      if (nowMs - lastSwing > swingMs) {
        let strikeTarget: Entity = target;
        for (const e of Object.values(bot.entities)) {
          if (e === bot.entity || e === target || !e?.position || !e.name || (e as any).isValid === false) continue;
          if (!HOSTILE.has(e.name) || FLEE_FROM.has(e.name)) continue;
          if (e.position.distanceTo(bot.entity.position) <= 3.4 && nowMs - (aggroSwungAt.get(e.id) ?? 0) > 2500) {
            strikeTarget = e;
            break;
          }
        }
        if (strikeTarget !== target) {
          aggroSwungAt.set(strikeTarget.id, nowMs);
          await bot.lookAt(meleeAimPoint(strikeTarget), true);
        }
        setShield(bot, false);
        await meleeStrike(bot, strikeTarget, { crit: false, sprintReset: true });
        lastSwing = Date.now();
        shieldBetweenSwings(bot, target, lastSwing - 60, swingMs, hardNear);
      }
    }
    await sleep(100);
  }
  } finally {
    bot.off('entityHurt', onHurt);
    bot.off('entityDead', onDead);
  }
  setShield(bot, false);
  bot.clearControlStates();
  const emergency = bot.health <= breakAt() || Boolean(explosiveEmergency(bot));
  const dead = targetDead || target.isValid === false;
  log({ reflex: 'fight', detail: `${target.name} ${dead ? 'killed or gone' : handedOver ? 'left to guard: a creeper is coming' : hurt || emergency ? 'left or bot hurt' : 'out of reach: left alone for 30 s'}` });
  if (dead) return 'killed';
  if (handedOver) return 'handed_over';
  // Cut short by low health or a creeper is not "out of reach": ignoring the mob for 30 s would let it walk to the owner.
  if (hurt || emergency) return 'engaged';
  return 'unreachable';
}

/** True in the End with the dragon or its breath close: healing there is the dragon fight's to do (it gets clear first). */
function nearDragon(bot: Bot): boolean {
  if (!String((bot as any).game?.dimension ?? '').includes('the_end')) return false;
  const me = bot.entity?.position;
  if (!me) return false;
  // A breath cloud close by too: the breath reflex will step out mid-meal, and the meal is lost (they took turns
  // cancelling each other until a fight died with four golden apples).
  return Object.values(bot.entities ?? {}).some((e: any) => {
    if (!e?.position) return false;
    if (e.name === 'ender_dragon') return e.position.distanceTo(me) < 16;
    if (e.name === 'area_effect_cloud') return Math.hypot(e.position.x - me.x, e.position.z - me.z) <= (typeof e.metadata?.[8] === 'number' ? e.metadata[8] : 3) + 2;
    return false;
  });
}

/** True when the bot stands inside a breath cloud right now. */
function inBreath(bot: Bot): boolean {
  const me = bot.entity?.position;
  if (!me) return false;
  return Object.values(bot.entities ?? {}).some((e: any) => e?.name === 'area_effect_cloud' && e.position && Math.abs(e.position.y - me.y) <= 3 && Math.hypot(e.position.x - me.x, e.position.z - me.z) <= (typeof e.metadata?.[8] === 'number' ? e.metadata[8] : 3) + 0.5);
}

/** Bounds `bot.consume()` so a mid-bite item deactivation never deadlocks `withInventoryLock`. */
async function consumeWithTimeout(bot: Bot, timeoutMs = 2400): Promise<void> {
  try {
    await sharedConsumeWithTimeout(bot, timeoutMs);
  } catch {
    try { bot.deactivateItem(); } catch { /* ignore */ }
  }
}

/** In an emergency a golden apple first: it can always be eaten and heals at once (absorption, regeneration). */
function emergencyFood(bot: Bot): any | null {
  return bot.inventory.items().find((i) => i.name === 'enchanted_golden_apple' || i.name === 'golden_apple') ?? bestFood(bot);
}

function bestFood(bot: Bot): any | null {
  const foods: any = (bot.registry as any).foodsByName ?? {};
  let best: any = null;
  let bestPoints = 0;
  for (const it of bot.inventory.items()) {
    const f = foods[it.name];
    if (!f || BAD_FOOD.has(it.name)) continue;
    // Raw meat only in need (food 4 or under, health 8 or under): a hungry bot ate each raw beef and mutton the moment it
    // was picked up, and twice the furnace was left with nothing to cook.
    if (RAW_MEAT.has(it.name) && (bot.food ?? 20) > 4 && (bot.health ?? 20) > 8) continue;
    // Raw meat ranks below any cooked or ready food.
    const points = RAW_MEAT.has(it.name) ? f.foodPoints / 100 : f.foodPoints;
    if (points > bestPoints) {
      best = it;
      bestPoints = points;
    }
  }
  return best;
}

/**
 * Makes every walk, dig and placement pause while a reflex holds the body, at the one place all skills go
 * through: the bot's own pathfinder.goto, dig and placeBlock. A call made during a reflex waits for the release;
 * a walk or dig that the reflex interrupted starts again afterwards. Skills never see the interruption.
 */
const wrapped = new WeakSet<object>();
let lastDrownAt = 0;
function installPauseWrappers(bot: Bot): void {
  if (wrapped.has(bot)) return;
  wrapped.add(bot);
  const interruptedByReflex = () => body.reflexActive || body.releasedWithin(750);
  const pf: any = (bot as any).pathfinder;
  if (pf && typeof pf.goto === 'function') {
    const goto = pf.goto.bind(pf);
    pf.goto = async (goal: any) => {
      let drownInterrupts = 0;
      for (let attempt = 0; ; attempt++) {
        await body.waitForRelease();
        try {
          return await goto(goal);
        } catch (err) {
          if (Date.now() - lastDrownAt < 3000 && ++drownInterrupts > 2) throw err;
          if (attempt < 30 && interruptedByReflex()) continue;
          throw err;
        }
      }
    };
  }
  const dig = bot.dig.bind(bot);
  (bot as any).dig = async (...args: any[]) => {
    for (let attempt = 0; ; attempt++) {
      await body.waitForRelease();
      try {
        return await (dig as any)(...args);
      } catch (err) {
        if (attempt < 10 && interruptedByReflex()) continue;
        throw err;
      }
    }
  };
  const placeBlock = bot.placeBlock.bind(bot);
  (bot as any).placeBlock = async (...args: any[]) => {
    await body.waitForRelease();
    return (placeBlock as any)(...args);
  };
}

const PACK_NEUTRAL = /^(zombified_piglin|piglin)$/;

/**
 * Picks who hurt the bot: nearest truly hostile mob within 5 blocks first, then a visible archer within 24 blocks,
 * and only then non-pack neutral attackers at arm's length — never blaming an innocent zombified_piglin for a blaze
 * hit or fall nearby (stage4_20261109_09 attacked one after a blaze fight and died to the angered pack).
 */
export function shouldSkipBlockedBomb(fusing: boolean, dist: number, los: boolean, now: number, blockedUntil: number): boolean {
  if (fusing || now >= blockedUntil) return false;
  return dist > 3.5 || !los;
}

export function pickHurtBlame(bot: Bot, hasSight: (e: Entity) => boolean, repeatHurt = false): Entity | null {
  const pos = bot.entity.position;
  const ents = Object.values(bot.entities);
  let best: Entity | null = null;
  let bestD = 5;
  let hostileNearby = false;
  for (const e of ents) {
    if (e === bot.entity || !e.position || !e.name || !HOSTILE.has(e.name) || (e as any).isValid === false) continue;
    const d = e.position.distanceTo(pos);
    if (d < 12) hostileNearby = true;
    if (d < bestD) {
      bestD = d;
      best = e;
    }
  }
  if (best) return best;

  // Repeated melee-range damage without any hostile within 5 blocks means a nearby neutral pack mob (piglin /
  // zombified_piglin) is actively hitting the bot, even if a blaze or skeleton is watching from afar (seed 42).
  if (repeatHurt) {
    const burning = (((bot.entity as any)?.metadata?.[0] ?? 0) & 0x01) !== 0;
    const hasGoldArmor = [5, 6, 7, 8].some((s) => /^golden_/.test((bot.inventory?.slots as any[])?.[s]?.name ?? ''));
    let packD = 3.2;
    let packHit: Entity | null = null;
    for (const e of ents) {
      if (e === bot.entity || !e.position || (e as any).isValid === false || !PACK_NEUTRAL.test(e.name ?? '')) continue;
      const d = e.position.distanceTo(pos);
      if (e.name === 'zombified_piglin' && (burning || d > 2.1)) continue;
      if (e.name === 'piglin' && hasGoldArmor && (hostileNearby || burning || bot.entity.onGround === false || d > 2.1)) continue;
      if (d < packD) {
        packD = d;
        packHit = e;
      }
    }
    if (packHit) return packHit;
  }

  let archerD = 24;
  for (const e of ents) {
    if (e === bot.entity || !e.position || !e.name || !COVER_FROM.has(e.name) || (e as any).isValid === false) continue;
    const d = e.position.distanceTo(pos);
    if (d < archerD && hasSight(e)) {
      archerD = d;
      best = e;
    }
  }
  if (best) return best;

  let fallbackD = 5;
  for (const e of ents) {
    const kind = String(e.type);
    if (e === bot.entity || !e.position || (e as any).isValid === false || kind === 'player' || kind === 'animal') continue;
    if (kind !== 'hostile' && kind !== 'mob') continue;
    const d = e.position.distanceTo(pos);
    // Neutral pack mobs are only blamed at point-blank (< 2.8) when grounded and no hostile is within 12.
    if (PACK_NEUTRAL.test(e.name ?? '') && (hostileNearby || bot.entity.onGround === false || d >= 2.8)) continue;
    if (d < fallbackD) {
      fallbackD = d;
      best = e;
    }
  }
  return best;
}

export function shouldPillarHoglin(fromName: string | undefined, health: number, pillarBlocks: number, elapsedSinceLastPillarMs: number, onGround: boolean | undefined, vy: number | undefined): boolean {
  if (!fromName || !/^(hoglin|zoglin)$/.test(fromName) || health > 14 || pillarBlocks < 3 || elapsedSinceLastPillarMs <= 20000) return false;
  // A hoglin's tusk toss lifts the bot off the ground right as health drops <= 14; wait to land instead of falling through to flee.
  return onGround !== false || Math.abs(vy ?? 0) < 0.8;
}

/** Starts the reflex guard on this bot. Returns a function that stops it. */
export function installReflexGuard(bot: Bot, onEvent: (e: ReflexEvent) => void = () => undefined): () => void {
  installPauseWrappers(bot);
  ProgressWatchdog.isPaused = () => body.reflexActive;
  let busy = false;
  const fsm = new ReflexStateMachine();
  const outOfReach = new Map<number, number>();
  let lastCoverAt = 0;
  let lastCoverPlaceFailAt = 0;
  let lastHurtBy: Entity | null = null;
  let lastHurtAt = 0;
  let lastHpDropAt = 0;
  let prevHealth = typeof bot.health === 'number' ? bot.health : 20;
  let zombifiedPiglinAggroUntil = 0;
  let recentHurtTimes: number[] = [];
  const bombBlockedUntil = new Map<number, number>();

  const onHurt = (entity: Entity) => {
    if (entity !== bot.entity) return;
    // Drowning, burning, lava and suffocation hurt without an attacker; don't go looking for one.
    const head = bot.blockAt(bot.entity.position.offset(0, 1, 0))?.name;
    const feet = bot.blockAt(bot.entity.position)?.name;
    const burning = (((bot.entity as any)?.metadata?.[0] ?? 0) & 0x01) !== 0;
    if (head === 'water' || feet === 'lava' || feet === 'fire' || head === 'lava' || (bot.entity as any).onFire || burning) return;
    const now = Date.now();
    recentHurtTimes = recentHurtTimes.filter((t) => now - t < 4000);
    recentHurtTimes.push(now);
    const best = pickHurtBlame(bot, (e) => hasLineOfSight(bot, e), recentHurtTimes.length >= 2);
    if (best) {
      lastHurtBy = best;
      lastHurtAt = now;
      if (best.name === 'zombified_piglin') zombifiedPiglinAggroUntil = now + 25000;
    }
  };
  bot.on('entityHurt', onHurt);

  const onDropped = (reason: string, heldMs: number) => onEvent({ reflex: reason, detail: `hold dropped after ${Math.round(heldMs / 1000)} s` });
  body.on('dropped', onDropped);
  const act = async (reason: string, fn: () => Promise<void>) => {
    if (!canPreemptReflex(body.reason, reason)) return;
    busy = true;
    body.takeover(reason);
    stopEverything(bot);
    onEvent({ reflex: reason, detail: 'took over' });
    try {
      // Bounded: a reflex whose awaits never finished (a block placement waiting on an update) kept every other reflex
      // out and the bot standing still until it was killed.
      let timer: NodeJS.Timeout | undefined;
      const timedOut = await Promise.race([
        body.runAsReflex(fn).then(() => false),
        new Promise<boolean>((r) => {
          timer = setTimeout(() => r(true), REFLEX_ACT_MAX_MS);
        }),
      ]);
      clearTimeout(timer);
      if (timedOut) onEvent({ reflex: reason, detail: `gave up after ${REFLEX_ACT_MAX_MS / 1000} s` });
    } catch (err) {
      onEvent({ reflex: reason, detail: `error: ${(err as Error).message}` });
    } finally {
      bot.clearControlStates();
      if (bot.entity && bot.blockAt(bot.entity.position.offset(0, -0.2, 0))?.name === 'magma_block') {
        bot.setControlState('sneak', true);
      }
      body.release(reason);
      busy = false;
      onEvent({ reflex: reason, detail: 'released' });
    }
  };

  let lastAppleAt = 0;
  let eatCooldownUntil = 0;
  let lastLedgeLog = 0;
  let lastPillarAt = 0;
  let unarmedFleeBlockedUntil = 0;
  const magmaFailedDest = new Map<string, number>();
  const magmaSpotHits = new Map<string, { count: number; until: number }>();
  let lastMagmaLogAt = 0;
  const tick = () => {
    if (busy || !bot.entity) return;
    if (typeof bot.health === 'number') {
      if (bot.health < prevHealth - 0.1) lastHpDropAt = Date.now();
      prevHealth = bot.health;
    }
    // Another reflex holds the body (a water clutch mid-fall, a step out of breath or off the void): leave it be. The
    // eat reflex took over five times during one fall, swapping food in for the water bucket, and the clutch failed.
    const pos = bot.entity.position;
    // In lava, getting out comes before the fire reflex: seed 42 burned from 20 health to dead in five seconds in a lava
    // pool while the fire reflex held the body to pour water on itself, and this reflex stood aside for it.
    const inLava = isTouchingLava(bot);
    if (body.reflexActive && !canPreemptReflex(body.reason, inLava ? 'lava' : 'drowning')) return;
    const head = bot.blockAt(pos.offset(0, 1, 0));
    const eyeIn = () => bot.blockAt(bot.entity.position.offset(0, 1.62, 0));
    const headWater = underWater(head);
    const eyeWater = underWater(eyeIn());
    const hurtRecentlyUnderwater = eyeWater && Date.now() - Math.max(lastHurtAt, lastHpDropAt) < 2500;
    const oxygenLevel = (bot as any).oxygenLevel as number | undefined;
    const threat = nearestThreat(bot, 8);
    const fightThreat = nearestThreat(bot, 8, true, outOfReach, true);
    const recentAttacker = lastHurtBy && Date.now() - lastHurtAt < 3000 && lastHurtBy.isValid !== false ? lastHurtBy : null;
    const from = threat ?? recentAttacker;
    const fleeAt = fleeHealthThreshold(bot, from);
    const bomb = explosiveEmergency(bot);
    const activeBomb = Boolean(bomb && !shouldSkipBlockedBomb(creeperFusing(bomb), bomb.position.distanceTo(pos), hasLineOfSight(bot, bomb), Date.now(), bombBlockedUntil.get(bomb.id) ?? 0));
    const pillaredAboveMeleePre = Boolean(
      from &&
        /^(hoglin|zoglin|piglin_brute|ravager|zombie|husk|drowned|spider|cave_spider)$/.test(from.name ?? '') &&
        pos.y >= from.position.y + 1.6,
    );
    const hasOffhandShieldPre = (bot.inventory.slots as any[])?.[45]?.name === 'shield';
    const archerCoveredOrShieldedPre = Boolean(
      from &&
        COVER_FROM.has(from.name ?? '') &&
        ((threat ? threat.position.distanceTo(pos) : recentAttacker ? recentAttacker.position.distanceTo(pos) : Infinity) >= 4) &&
        (!hasLineOfSight(bot, from) || hasOffhandShieldPre),
    );
    const signals: ReflexSignals = {
      inLava,
      underwater: headWater || eyeWater,
      oxygenLevel: oxygenLevel ?? 20,
      hurtRecentlyUnderwater,
      explosiveEmergency: activeBomb,
      health: bot.health ?? 20,
      food: bot.food ?? 20,
      threatNear: Boolean(from),
      fleeEnterHealth: fleeAt,
      cornered: isCornered() || pillaredAboveMeleePre || archerCoveredOrShieldedPre,
      shieldNeeded: false,
      canEat: !(bot as any).currentWindow && !isStandingOnMagma(bot) && !nearDragon(bot) && Boolean(bot.entity.onGround),
    };
    const fsmStep = fsm.step(signals);
    if (fsmStep.changed && (fsmStep.next === 'drowning' || fsmStep.next === 'flee' || fsmStep.next === 'lava')) {
      onEvent({ reflex: fsmStep.next, detail: `state ${fsmStep.reason}` });
    }

    // 1. Lava: swim to nearest dry shore within 24 blocks, or bridge/pillar off nearby submerged solid blocks.
    if (inLava) {
      void act('lava', async () => {
        const startedAt = Date.now();
        const until = startedAt + 12000;
        const FILL_BLOCKS = ['netherrack', 'cobblestone', 'cobbled_deepslate', 'dirt', 'soul_sand', 'soul_soil', 'basalt', 'blackstone', 'nether_bricks', 'stone', 'oak_planks'];
        let drySince = 0;
        while (Date.now() < until) {
          if (isTouchingLava(bot)) {
            drySince = 0;
          } else {
            if (drySince === 0) drySince = Date.now();
            // Exit hysteresis: stay in lava escape until grounded and dry for >= 400ms
            // so mid-jump air ticks do not release the bot straight back into the same lava pool.
            if (bot.entity?.onGround && Date.now() - drySince >= 400) break;
          }
          const fyNow = Math.floor(bot.entity.position.y);
          const dryOpen = (b: any) => Boolean(b?.position) && AIR_LIKE.test(bot.blockAt(b.position.offset(0, 1, 0))?.name ?? '') && AIR_LIKE.test(bot.blockAt(b.position.offset(0, 2, 0))?.name ?? '');
          const noAdjacentLava = (b: any) => Boolean(b?.position) && ![[1, 0], [-1, 0], [0, 1], [0, -1]].some(([dx, dz]) => /lava/.test(bot.blockAt(b.position.offset(dx, 1, dz))?.name ?? ''));
          const safe =
            bot.findBlock({
              matching: (b: any) => b.boundingBox === 'block' && b.name !== 'magma_block',
              maxDistance: 24,
              useExtraInfo: (b: any) => Boolean(b?.position) && b.position.y <= fyNow + 1 && dryOpen(b) && noAdjacentLava(b),
            }) ??
            bot.findBlock({
              matching: (b: any) => b.boundingBox === 'block' && b.name !== 'magma_block',
              maxDistance: 24,
              useExtraInfo: (b: any) => dryOpen(b) && noAdjacentLava(b),
            }) ??
            bot.findBlock({
              matching: (b: any) => b.boundingBox === 'block' && b.name !== 'magma_block',
              maxDistance: 24,
              useExtraInfo: dryOpen,
            });
          if (safe) {
            await bot.lookAt(safe.position.offset(0.5, 1.6, 0.5), true);
          }
          if (shouldPlaceLavaPillar(safe?.position?.y, bot.entity.position.y, Date.now() - startedAt)) {
            const item = bot.inventory.items().find((it) => FILL_BLOCKS.includes(it.name));
            const anchor = item
              ? bot.findBlock({
                  matching: (b: any) => b.boundingBox === 'block' && b.name !== 'magma_block',
                  maxDistance: 4,
                  useExtraInfo: (b: any) => {
                    const above = bot.blockAt(b.position.offset(0, 1, 0));
                    return !above || above.boundingBox !== 'block';
                  },
                })
              : null;
            if (item && anchor) {
              try {
                await bot.equip(item, 'hand');
                await placeBlockWithTimeout(bot, anchor, new Vec3(0, 1, 0), 350).catch(() => undefined);
              } catch { /* ignore placement error */ }
            }
          }
          bot.setControlState('jump', true);
          bot.setControlState('forward', true);
          bot.setControlState('sprint', true);
          await sleep(100);
        }
      });
      return;
    }

    // 1b. Magma underfoot: crouch (magma does not burn a crouching player) and step off onto plain floor. Seed 20261109
    // stood on one at the end of a tunnel to its fortress for seventeen seconds and burned to death.
    if (isStandingOnMagma(bot) && bot.entity.onGround) {
      bot.setControlState('sneak', true);
      void act('lava', async () => {
        const fy = Math.floor(bot.entity.position.y);
        const fx = Math.floor(bot.entity.position.x);
        const fz = Math.floor(bot.entity.position.z);
        const air2 = (p: Vec3) => AIR_LIKE.test(bot.blockAt(p.offset(0, 1, 0))?.name ?? '') && AIR_LIKE.test(bot.blockAt(p.offset(0, 2, 0))?.name ?? '');
        const headClear = AIR_LIKE.test(bot.blockAt(bot.entity.position.floored().offset(0, 2, 0))?.name ?? '');
        const raw: Vec3[] = [];
        const maxTopY = fy + (headClear ? 1 : 0);
        for (let dx = -5; dx <= 5; dx++) {
          for (let dz = -5; dz <= 5; dz++) {
            for (let y = fy - 3; y < maxTopY; y++) {
              const p = new Vec3(fx + dx, y, fz + dz);
              const b = bot.blockAt(p);
              if (!b || b.boundingBox !== 'block' || b.name === 'magma_block') continue;
              if (air2(p)) raw.push(p);
            }
          }
        }
        const pathWalkable = (p: Vec3) => {
          const dx = p.x + 0.5 - pos.x;
          const dz = p.z + 0.5 - pos.z;
          const dist = Math.hypot(dx, dz);
          const steps = Math.max(1, Math.ceil(dist));
          for (let s = 1; s <= steps; s++) {
            const t = s / steps;
            const cx = Math.floor(pos.x + dx * t);
            const cz = Math.floor(pos.z + dz * t);
            const ceiling = bot.blockAt(new Vec3(cx, fy + 1, cz));
            if (ceiling?.boundingBox === 'block') return false;
            const feetB = bot.blockAt(new Vec3(cx, fy, cz));
            if (feetB?.boundingBox === 'block' && !headClear) return false;
            if (s < steps) {
              const hasStep = [fy - 1, fy - 2, fy - 3, fy].some((sy) => bot.blockAt(new Vec3(cx, sy, cz))?.boundingBox === 'block');
              if (!hasStep) return false;
            }
          }
          return true;
        };
        const nowMagma = Date.now();
        for (const [k, exp] of magmaFailedDest) if (exp <= nowMagma) magmaFailedDest.delete(k);
        for (const [k, rec] of magmaSpotHits) if (rec.until <= nowMagma) magmaSpotHits.delete(k);
        const spotKey = `${fx},${fy},${fz}`;
        const prevHit = magmaSpotHits.get(spotKey);
        const hitCount = prevHit && prevHit.until > nowMagma ? prevHit.count + 1 : 1;
        magmaSpotHits.set(spotKey, { count: hitCount, until: nowMagma + 15000 });
        const candidates = raw
          .filter((p) => {
            if ((magmaFailedDest.get(`${p.x},${p.y},${p.z}`) ?? 0) > nowMagma) return false;
            if (!pathWalkable(p)) return false;
            const dist = Math.hypot(p.x + 0.5 - pos.x, p.z + 0.5 - pos.z);
            if (dist <= 1.7) return true;
            return !dropAhead(bot, p.x + 0.5 - pos.x, p.z + 0.5 - pos.z, [0.5, 1, 1.5]);
          })
          .sort((a, b) => (Math.abs((a.y + 1) - fy) > 0 ? 10 : 0) + a.distanceTo(pos) - ((Math.abs((b.y + 1) - fy) > 0 ? 10 : 0) + b.distanceTo(pos)));
        bot.setControlState('sneak', true);
        if (!candidates.length || hitCount >= 2) {
          // Completely boxed in OR ping-ponging repeatedly on the same magma spot: cover it with a safe block underfoot.
          const placeItem = ['cobblestone', 'netherrack', 'dirt', 'cobbled_deepslate', 'blackstone']
            .map((n) => bot.inventory.items().find((i: any) => i.name === n))
            .find(Boolean);
          const feetCell = bot.entity.position.floored();
          const baseBlock = bot.blockAt(feetCell.offset(0, -1, 0));
          const feetName = bot.blockAt(feetCell)?.name ?? '';
          if (placeItem && headClear && baseBlock && (AIR_LIKE.test(feetName) || /fire|snow|carpet/.test(feetName))) {
            await bot.equip(placeItem, 'hand').catch(() => undefined);
            bot.setControlState('jump', true);
            await sleep(160);
            await placeBlockWithTimeout(bot, baseBlock, new Vec3(0, 1, 0), 350).catch(() => undefined);
            bot.setControlState('jump', false);
            if (!isStandingOnMagma(bot)) {
              magmaSpotHits.delete(spotKey);
            } else {
              await sleep(600);
            }
            return;
          }
          if (!candidates.length) {
            await sleep(1500);
            return;
          }
        }
        for (const p of candidates.slice(0, 4)) {
          if (!isStandingOnMagma(bot)) break;
          if (Date.now() - lastMagmaLogAt > 4000) {
            lastMagmaLogAt = Date.now();
            onEvent({ reflex: 'lava', detail: `magma underfoot: crouching off it to ${p.x} ${p.y + 1} ${p.z}` });
          }
          const stepStart = bot.entity.position.clone();
          const stepAt = Date.now();
          const until = stepAt + 2000;
          while (Date.now() < until && isStandingOnMagma(bot)) {
            await bot.lookAt(p.offset(0.5, 1.6, 0.5), true);
            bot.setControlState('sneak', true);
            bot.setControlState('forward', true);
            bot.setControlState('jump', p.y + 1 > Math.floor(bot.entity.position.y) && headClear && (bot.entity as any).isCollidedHorizontally === true);
            await sleep(100);
            if (Date.now() - stepAt > 550 && bot.entity.position.distanceTo(stepStart) < 0.15) break;
          }
          bot.setControlState('jump', false);
          if (isStandingOnMagma(bot)) {
            magmaFailedDest.set(`${p.x},${p.y},${p.z}`, Date.now() + 15000);
          }
        }
      });
      return;
    }

    // 2. Drowning: swim straight up until there is air.
    // Kelp, seagrass and waterlogged blocks are water too: the reflex let go each time the head rose into kelp, the task
    // pulled the bot back under, and seed 20261109 drowned after twenty rounds of that.
    if (fsmStep.next === 'drowning' || shouldTriggerDrowning(headWater, eyeWater, oxygenLevel, Date.now() - Math.max(lastHurtAt, lastHpDropAt) < 2500)) {
      lastDrownAt = Date.now();
      void act('drowning', async () => {
        lastDrownAt = Date.now();
        const until = Date.now() + 25000;
        let lastY = bot.entity.position.y;
        let stillSince = Date.now();
        let lastSwimTryPos: Vec3 | null = null;
        while (Date.now() < until && (bot.health ?? 20) > 0 && underWater(eyeIn())) {
          await bot.look(bot.entity.yaw, Math.PI / 2, true);
          bot.setControlState('jump', true);
          await sleep(100);
          // Not rising: swim out from under the overhang, or dig the ceiling block with enough time for the underwater
          // mining penalty (seed 20261109 under iron ore / at y=55.2, seed 42 pinned at y=61.2 under a riverbank).
          if (bot.entity.position.y > lastY + 0.1) {
            lastY = bot.entity.position.y;
            stillSince = Date.now();
            lastSwimTryPos = null;
          } else if (Date.now() - stillSince > 700) {
            const p = bot.entity.position;
            const over = findCeilingBlock((pt) => bot.blockAt(pt), p);
            const swimStalled = lastSwimTryPos !== null && p.distanceTo(lastSwimTryPos) < 0.4;
            const open = swimStalled && over ? null : findOpenWaterSurface((pt) => bot.blockAt(pt), Math.floor(p.x), Math.floor(p.y), Math.floor(p.z));
            if (open) {
              lastSwimTryPos = p.clone();
              await bot.lookAt(new Vec3(open.x + 0.5, p.y + (over ? 0.8 : 1), open.z + 0.5), true);
              bot.setControlState('jump', !over);
              bot.setControlState('forward', true);
              await sleep(900);
              bot.setControlState('forward', false);
            } else {
              if (over) {
                try {
                  // Standing on a solid floor avoids the 5x airborne mining penalty on top of the 5x underwater penalty.
                  const standFloor = bot.blockAt(p.offset(0, -1, 0))?.boundingBox === 'block';
                  if (standFloor) {
                    bot.setControlState('jump', false);
                    await sleep(150);
                  }
                  const notOnGround = !bot.entity.onGround;
                  let bestT = 5000;
                  if (typeof (over as any).digTime === 'function') {
                    let best: any = null;
                    bestT = (over as any).digTime(null, false, true, notOnGround, [], {});
                    for (const it of bot.inventory.items()) {
                      const t = (over as any).digTime(it.type, false, true, notOnGround, [], {});
                      if (t < bestT) { best = it; bestT = t; }
                    }
                    if (best && bot.heldItem?.type !== best.type) await bot.equip(best, 'hand').catch(() => undefined);
                  }
                  const digCapMs = drowningDigTimeoutMs(bestT, until - Date.now());
                  onEvent({ reflex: 'drowning', detail: `digging ceiling ${over.name} at ${over.position?.x},${over.position?.y},${over.position?.z} (est ${Math.round(bestT)}ms, cap ${digCapMs}ms, stand=${standFloor})` });
                  await Promise.race([bot.dig(over, true).catch(() => undefined), sleep(digCapMs)]);
                  try { (bot as any).stopDigging?.(); } catch { /* idle */ }
                  if (bestT > 12000) lastSwimTryPos = null;
                } catch {
                  // try again next round
                }
                if (!findCeilingBlock((pt) => bot.blockAt(pt), bot.entity.position)) lastSwimTryPos = null;
              } else {
                lastSwimTryPos = null;
              }
            }
            stillSince = Date.now();
          }
        }
        // Breathe before handing back: recover past hysteresis exit (oxygen >= 18) instead of dropping back under the bank at air=85.
        const breathe = Date.now() + 6000;
        while (Date.now() < breathe && (bot.health ?? 20) > 0 && ((bot as any).oxygenLevel ?? 20) < 18 && (underWater(bot.blockAt(bot.entity.position)) || underWater(eyeIn()))) {
          bot.setControlState('jump', true);
          await sleep(100);
        }
        lastDrownAt = Date.now();
        // If still bobbing in water next to a dry shore block, hop onto the shore before releasing so skills do not dive back under the bank.
        if (underWater(bot.blockAt(bot.entity.position))) {
          const p = bot.entity.position;
          const fx = Math.floor(p.x);
          const fy = Math.floor(p.y);
          const fz = Math.floor(p.z);
          let shore: Vec3 | null = null;
          let bestD = Infinity;
          for (let dx = -3; dx <= 3; dx++) {
            for (let dz = -3; dz <= 3; dz++) {
              for (const y of [fy, fy - 1, fy + 1]) {
                const fl = bot.blockAt(new Vec3(fx + dx, y, fz + dz));
                const ft = bot.blockAt(new Vec3(fx + dx, y + 1, fz + dz));
                const hd = bot.blockAt(new Vec3(fx + dx, y + 2, fz + dz));
                if (fl?.boundingBox === 'block' && ft && !underWater(ft) && AIR_LIKE.test(ft.name) && hd && !underWater(hd) && AIR_LIKE.test(hd.name)) {
                  const d = Math.hypot(fx + dx + 0.5 - p.x, fz + dz + 0.5 - p.z);
                  if (d < bestD) { bestD = d; shore = new Vec3(fx + dx + 0.5, y + 1, fz + dz + 0.5); }
                }
              }
            }
          }
          if (shore) {
            const untilShore = Date.now() + 2500;
            while (Date.now() < untilShore && underWater(bot.blockAt(bot.entity.position))) {
              await bot.lookAt(shore.offset(0, 1, 0), true);
              bot.setControlState('forward', true);
              bot.setControlState('jump', true);
              await sleep(100);
            }
          }
        }
      });
      return;
    }

    // 3. Flee a creeper (or warden, ravager) that is close, or anything dangerous when health is low.
    // A creeper is an emergency when its fuse is lit or it is within 3 blocks; further off it is only a target (see the
    // guard skill), so a walking creeper is not run from. Warden, ravager and elder guardian are still fled at 7.
    if (bomb && !shouldSkipBlockedBomb(creeperFusing(bomb), bomb.position.distanceTo(pos), hasLineOfSight(bot, bomb), Date.now(), bombBlockedUntil.get(bomb.id) ?? 0)) {
      // Run until clear of the range that called the emergency, with a margin: hurt, that range is 8, and a run that
      // stopped at 6.5 started again at once, a few blocks at a time, until the creeper caught seed 42 on 5.6 health.
      const clearAt = (bot.health ?? 20) <= 8 ? 10 : 6.5;
      const stall = fleeStallThreshold(creeperFusing(bomb));
      void act('flee', async () => {
        const hasShield = (bot.inventory?.slots as any[])?.[45]?.name === 'shield';
        const shieldCreeper = async () => {
          setShield(bot, true);
          bot.setControlState('back', true);
          const blockUntil = Date.now() + 1400;
          while (Date.now() < blockUntil && (bomb as any).isValid !== false && creeperFusing(bomb)) {
            await bot.lookAt(meleeAimPoint(bomb), true).catch(() => undefined);
            await sleep(80);
          }
          bot.setControlState('back', false);
          setShield(bot, false);
        };
        // Point-blank fusing creeper with a shield: turning our back to climb stairs takes full blast damage; face it with shield raised instead.
        if (hasShield && creeperFusing(bomb) && bomb.position.distanceTo(bot.entity.position) <= 3.5) {
          await shieldCreeper();
          return;
        }
        const away = await moveAwayFrom(bot, bomb.position, 4000, () => bomb.isValid === false || (!creeperFusing(bomb) && bomb.position.distanceTo(bot.entity.position) > clearAt) || bomb.position.distanceTo(bot.entity.position) > 12, stall, hasShield);
        if (!away) {
          const dBomb = bomb.position.distanceTo(bot.entity.position);
          if (hasShield && creeperFusing(bomb) && dBomb <= 3.5) {
            await shieldCreeper();
            return;
          }
          const canHit = bomb.isValid !== false && dBomb <= 4 && hasLineOfSight(bot, bomb);
          if (!canHit && !creeperFusing(bomb)) {
            bombBlockedUntil.set(bomb.id, Date.now() + 8000);
            return;
          }
          if (canHit) {
            await bestWeaponInHand(bot);
            onEvent({ reflex: 'flee', detail: `cornered by a creeper at ${Math.round(bot.health)} health: hit it back` });
            const hasShield = (bot.inventory?.slots as any[])?.[45]?.name === 'shield';
            const strikeAndHold = async () => {
              await bot.lookAt(meleeAimPoint(bomb), true).catch(() => undefined);
              await meleeStrike(bot, bomb, { crit: false, sprintReset: true });
            };
            await strikeAndHold();
            if (hasShield && creeperFusing(bomb)) {
              bot.setControlState('back', true);
              setShield(bot, true);
              const blockUntil = Date.now() + 1200;
              while (Date.now() < blockUntil && (bomb as any).isValid !== false && creeperFusing(bomb)) {
                await bot.lookAt(meleeAimPoint(bomb), true).catch(() => undefined);
                await sleep(100);
              }
              setShield(bot, false);
              bot.setControlState('back', false);
            } else {
              // Without a shield when cornered, keep knocking/finishing the fusing creeper every sword cooldown
              // instead of stalling back into moveAwayFrom while the 1.5s fuse finishes (seed 20261109 pit death).
              const finishUntil = Date.now() + 2400;
              while (
                Date.now() < finishUntil &&
                (bomb as any).isValid !== false &&
                creeperFusing(bomb) &&
                bomb.position.distanceTo(bot.entity.position) <= 4.5
              ) {
                const backVec = bot.entity.position.minus(bomb.position);
                if (!dropAhead(bot, backVec.x, backVec.z, [0.4, 0.9])) {
                  await bot.lookAt(meleeAimPoint(bomb), true).catch(() => undefined);
                  bot.setControlState('back', true);
                }
                await sleep(450);
                bot.setControlState('back', false);
                if ((bomb as any).isValid === false || !creeperFusing(bomb)) break;
                const dNow = bomb.position.distanceTo(bot.entity.position);
                if (dNow <= 4.2 && hasLineOfSight(bot, bomb)) {
                  await strikeAndHold();
                } else {
                  break;
                }
              }
              bot.setControlState('back', false);
            }
          }
        }
      });
      return;
    }
    if (threat && threat.name !== 'creeper' && FLEE_FROM.has(threat.name!) && threat.position.distanceTo(pos) < 7) {
      void act('flee', async () => void (await moveAwayFrom(bot, threat.position, 4000, () => threat.isValid === false || threat.position.distanceTo(bot.entity.position) > 12)));
      return;
    }
    // Low on health with the nearest mob still a few blocks off: eat first, then deal with it (fleeing never heals).
    const packZPiglinDist = Date.now() < zombifiedPiglinAggroUntil
      ? (Object.values(bot.entities ?? {}) as any[]).reduce((best, e) => (e?.name === 'zombified_piglin' && e.isValid !== false && e.position ? Math.min(best, e.position.distanceTo(pos)) : best), Infinity)
      : Infinity;
    const baseNearestD = threat ? threat.position.distanceTo(pos) : recentAttacker ? recentAttacker.position.distanceTo(pos) : null;
    const nearestD = packZPiglinDist < Infinity ? Math.min(baseNearestD ?? Infinity, packZPiglinDist) : baseNearestD;
    // Badly hurt with a golden apple: eat it whatever the hunger (it can always be eaten, and heals at once). At full food
    // the emergency path below never ate, and a fight walked from 4 health to dead with four golden apples.
    const apple = bot.inventory.items().find((i) => i.name === 'enchanted_golden_apple' || i.name === 'golden_apple');
    // Only standing in the breath itself stops it (the breath reflex steps out first); a fight that skipped it near the
    // dragon or a cloud went from 11 health to dead with four golden apples.
    if (apple && !(bot as any).currentWindow && bot.health <= APPLE_HEALTH && !inBreath(bot) && bot.entity.onGround && Date.now() - lastAppleAt > 8000) {
      lastAppleAt = Date.now();
      void act('eat', async () => {
        await withInventoryLock(async () => {
          await bot.equip(apple, 'hand');
          await consumeWithTimeout(bot);
        });
        await bestWeaponInHand(bot);
      });
      return;
    }
    const fireballInAir = (Object.values(bot.entities ?? {}) as any[]).some(
      (e) =>
        e !== bot.entity &&
        e?.isValid !== false &&
        e?.position &&
        (((e.name === 'fireball' || e.name === 'dragon_fireball') && e.position.distanceTo(pos) <= 32) ||
          (e.name === 'ghast' && e.position.distanceTo(pos) <= 64 && isCharging(e))),
    );
    const rangedShooterLoS =
      (Object.values(bot.entities ?? {}) as any[]).find(
        (e) =>
          e !== bot.entity &&
          e?.isValid !== false &&
          e?.position &&
          ((COVER_FROM.has(e?.name) && e.position.distanceTo(pos) <= 24) || (e?.name === 'ghast' && e.position.distanceTo(pos) <= 64)) &&
          hasLineOfSight(bot, e),
      ) ?? null;
    const endermanClose = (Object.values(bot.entities ?? {}) as any[]).some(
      (e) => e !== bot.entity && e?.isValid !== false && e?.name === 'enderman' && e?.position && e.position.distanceTo(pos) <= 10,
    );
    // Beside the dragon, a meal is cut short by its wings and breath: the fight backs off, then heals.
    if (!(bot as any).currentWindow && Date.now() >= eatCooldownUntil && !isBurning(bot) && shouldEatUnderPressure(bot.health, bot.food, nearestD, Boolean(rangedShooterLoS || fireballInAir), endermanClose) && !nearDragon(bot) && bot.entity.onGround) {
      const food = emergencyFood(bot);
      if (food) {
        void act('eat', async () => {
          const foodBefore = bot.food ?? 20;
          const t0 = Date.now();
          try {
            await withInventoryLock(async () => {
              await bot.equip(food, 'hand');
              await consumeWithTimeout(bot);
            });
          } catch {
            eatCooldownUntil = Date.now() + 2500;
          }
          if (shouldApplyEatBackoff(Date.now() - t0, foodBefore, bot.food ?? foodBefore)) {
            eatCooldownUntil = Date.now() + 2500;
          }
          // The weapon back in hand: a guard that ate its last bread ended the night empty-handed (guard_night_kit, seed 42).
          await bestWeaponInHand(bot);
        });
        return;
      }
    }
    // A hoglin runs as fast as the bot: fleeing one, seed 42 went from 12.9 health to dead in fourteen seconds. Hoglins
    // do not climb: pillar up three blocks out of its reach instead, when there are blocks to stand on.
    const pillarBlocks = bot.inventory.items().filter((i) => /^(cobblestone|cobbled_deepslate|netherrack|dirt|blackstone)$/.test(i.name)).reduce((n, i) => n + i.count, 0);
    if (shouldPillarHoglin(from?.name, bot.health, pillarBlocks, Date.now() - lastPillarAt, bot.entity.onGround, bot.entity.velocity?.y)) {
      lastPillarAt = Date.now();
      const pillarHeight = pillarBlocks >= 4 ? 4 : 3;
      const hasShieldPillar = (bot.inventory.slots as any[])?.[45]?.name === 'shield';
      void act('pillar', async () => {
        if (hasShieldPillar && from?.position) {
          await bot.lookAt(from.position.offset(0, 1.2, 0), true).catch(() => undefined);
          setShield(bot, true);
        }
        const settleUntil = Date.now() + 800;
        while (Date.now() < settleUntil && (!bot.entity.onGround || (bot.blockAt(bot.entity.position.floored().offset(0, -1, 0)) as any)?.boundingBox !== 'block')) {
          await sleep(50);
        }
        setShield(bot, false);
        const r = await pillarUp(bot, pillarHeight);
        await bestWeaponInHand(bot);
        // Apply full 20s cooldown on success or ceiling obstruction so flee/fight runs instead of thumping overhead blocks every 2s.
        lastPillarAt =
          r.status === 'success' || /ceiling obstruction/i.test(String((r as any).reason ?? ''))
            ? Date.now()
            : Date.now() - 18000;
        onEvent({ reflex: 'pillar', detail: `${from!.name} too close at ${Math.round(bot.health)} health: ${r.status === 'success' ? 'pillared up out of its reach' : `pillar ${r.status}${(r as any).reason ? ` (${(r as any).reason})` : ''}`}` });
        const endermanClose = Object.values(bot.entities ?? {}).some(
          (e: any) => e !== bot.entity && e?.isValid !== false && e?.name === 'enderman' && e.position?.distanceTo(bot.entity.position) <= 8,
        );
        if (r.status !== 'success' && endermanClose && hasShieldPillar) {
          setCornered(15000);
        } else if (r.status !== 'success' && from?.position && !hasShieldPillar) {
          await moveAwayFrom(bot, from.position, 2500, () => from!.isValid === false || from!.position.distanceTo(bot.entity.position) > 12);
        }
      });
      return;
    }
    if (recentAttacker && recentAttacker.position.distanceTo(pos) < 3.5) outOfReach.delete(recentAttacker.id);
    const attackerReachable = recentAttacker && (outOfReach.get(recentAttacker.id) ?? 0) <= Date.now();
    // Place cover or raise shield against an active shooter BEFORE turning unshielded to flee (running uphill from a
    // skeleton with setShield(false) let seed 7 die from 10 HP in 5 s without ever blocking LoS so eat could run),
    // including blazes under 14 HP when no melee mob is right on top of the bot.
    const closeNonShooterMelee = (Object.values(bot.entities ?? {}) as any[]).some(
      (e) =>
        e !== bot.entity &&
        e?.isValid !== false &&
        e?.position &&
        HOSTILE.has(e?.name ?? '') &&
        !COVER_FROM.has(e?.name ?? '') &&
        (e.name !== 'zombified_piglin' || Date.now() < zombifiedPiglinAggroUntil) &&
        e.position.distanceTo(pos) < 4,
    );
    const meleeCanFinish = (e: Entity | null) =>
      Boolean(
        e &&
          e.name !== 'blaze' &&
          (outOfReach.get(e.id) ?? 0) <= Date.now() &&
          e.position.distanceTo(pos) < 5 &&
          worthBrawling(hasFightingItem(bot), e) &&
          bot.health > effectiveFightBreakHealth(bot, e),
      );
    const coverTarget =
      recentAttacker && COVER_FROM.has(recentAttacker.name ?? '') && !meleeCanFinish(recentAttacker) && (!attackerReachable || recentAttacker.position.distanceTo(pos) >= 6 || bot.health <= fleeAt) && hasLineOfSight(bot, recentAttacker)
        ? recentAttacker
        : rangedShooterLoS &&
            COVER_FROM.has(rangedShooterLoS.name ?? '') &&
            !meleeCanFinish(rangedShooterLoS) &&
            bot.health <= Math.max(fleeAt, EMERGENCY_EAT_HEALTH, rangedShooterLoS.name === 'blaze' ? 14 : 0) &&
            !closeNonShooterMelee
          ? rangedShooterLoS
          : null;
    if (!body.holdCover && coverTarget && bot.entity.onGround && Date.now() - lastCoverAt > 4000) {
      const canPlace = Date.now() - lastCoverPlaceFailAt > 10000;
      const canCover = canPlace && hasCoverSupport((p) => bot.blockAt(p), pos.floored(), coverTarget.position);
      const hasShield = (bot.inventory.slots as any[])?.[45]?.name === 'shield';
      if (canCover || hasShield) {
        lastCoverAt = Date.now();
        const archer = coverTarget;
        void act('cover', async () => {
          const distNow = archer.position.distanceTo(bot.entity.position);
          const placed = canCover ? await takeCover(bot, archer) : 0;
          if (canCover && placed === 0) lastCoverPlaceFailAt = Date.now();
          if (placed > 0 && !shouldRaiseShieldAfterCover(archer.name, distNow, hasShield)) {
            onEvent({ reflex: 'cover', detail: `${archer.name} shooting from ${distNow.toFixed(0)} blocks: placed ${placed} block(s) of cover` });
            await bestWeaponInHand(bot);
          } else if (hasShield) {
            // Over a cliff edge, when takeCover placed 0 blocks, or when a blaze hovers <= 6 blocks away (where 1-2 blocks
            // of ground cover do not stop point-blank fireballs — stage5_42_55 burned from 14 to 0.6 HP across 4 cover cycles).
            await bot.lookAt(archer.position.offset(0, 1.5, 0), true);
            setShield(bot, true);
            const note = placed > 0 ? `placed ${placed} block(s) + shield` : canCover ? 'no cover placed' : 'over a drop';
            onEvent({ reflex: 'cover', detail: `${archer.name} shooting from ${distNow.toFixed(0)} blocks (${note}): blocking with shield` });
            const until = Date.now() + 1200;
            while (Date.now() < until && archer.isValid !== false && hasLineOfSight(bot, archer)) {
              await bot.lookAt(archer.position.offset(0, 1.5, 0), true).catch(() => undefined);
              await sleep(100);
            }
            setShield(bot, false);
            // Re-raise shield quickly (~300ms) when shield-only, or leave ~2s after placing close-blaze cover so flee/shelter can act.
            lastCoverAt = placed > 0 ? Date.now() - 2000 : Date.now() - 3700;
          } else {
            onEvent({ reflex: 'cover', detail: `${archer.name} shooting from ${distNow.toFixed(0)} blocks: placed 0 block(s) of cover` });
            await bestWeaponInHand(bot);
          }
        });
        return;
      }
    }
    const pillaredAboveMelee = Boolean(
      from &&
        /^(hoglin|zoglin|piglin_brute|ravager|zombie|husk|drowned|spider|cave_spider)$/.test(from.name ?? '') &&
        pos.y >= from.position.y + 1.6,
    );
    const hasOffhandShield = (bot.inventory.slots as any[])?.[45]?.name === 'shield';
    const archerCoveredOrShielded = Boolean(
      from &&
        COVER_FROM.has(from.name ?? '') &&
        (nearestD ?? Infinity) >= 4 &&
        (!hasLineOfSight(bot, from) || hasOffhandShield),
    );
    if (from && fleeAt > 0 && (fsmStep.next === 'flee' || bot.health <= fleeAt) && !pillaredAboveMelee && !archerCoveredOrShielded) {
      void act('flee', async () => {
        if (await moveAwayFrom(bot, from.position, 5000, () => from.isValid === false || from.position.distanceTo(bot.entity.position) > 16)) return;
        setCornered(15000);
        onEvent({ reflex: 'flee', detail: `cornered by ${from.name} at ${Math.round(bot.health)} health: fighting back` });
      });
      return;
    }

    // 4. Fight a hostile mob that is close, or whatever just hit us.
    // One hitting the bot from arm's length is in reach, whatever was marked: a wither skeleton marked out of reach (its
    // kind with it) took seed 20261109 from 19 health to dead in four seconds while the bot walked on and never struck.
    // Never the dragon: fight_dragon times its swings to its hurt window and stance; a reflex swing put the sword in the
    // hand mid-clutch once.
    const fightTarget = attackerReachable && recentAttacker!.name !== 'creeper' && recentAttacker!.name !== 'ender_dragon' && recentAttacker!.position.distanceTo(pos) < 6 ? recentAttacker : fightThreat && fightThreat.position.distanceTo(pos) < 4.5 ? fightThreat : null;
    // Bare fists do 1 damage: a brawl with a healthy zombie only trades the bot's health for nothing (shelter_adjacent
    // seed 42 lost 12 hp punching for 15 s before the shelter even started). Step away instead.
    if (fightTarget && !body.holdFight && shouldFleeUnarmed(hasFightingItem(bot), fightTarget, Date.now(), unarmedFleeBlockedUntil)) {
      void act('flee', async () => {
        const away = await moveAwayFrom(bot, fightTarget.position, 3000, () => fightTarget.isValid === false || fightTarget.position.distanceTo(bot.entity.position) > 10);
        if (!away) {
          unarmedFleeBlockedUntil = Date.now() + 10000;
          setCornered(15000);
        }
      });
      return;
    }
    if (fightTarget && !body.holdFight && worthBrawling(hasFightingItem(bot), fightTarget) && bot.health > effectiveFightBreakHealth(bot, fightTarget)) {
      void act('fight', async () => {
        // A mob that just died is suppressed briefly during its 1 s death animation; an unreachable mob for 30 s.
        const outcome = await fight(bot, fightTarget, onEvent, Date.now() < zombifiedPiglinAggroUntil);
        if (outcome === 'killed') outOfReach.set(fightTarget.id, Date.now() + 3000);
        else if (outcome === 'handed_over') outOfReach.set(fightTarget.id, Date.now() + 2000);
        else if (outcome === 'unreachable') {
          // The rest of its kind close by are as hard to reach (cave spiders from a spawner in cobwebs): each one fought
          // in turn for 15 s kept the bot from a 9 s dig for twelve minutes on seed 7.
          const until = Date.now() + OUT_OF_REACH_MS;
          for (const e of Object.values(bot.entities) as any[]) {
            if (e?.name === fightTarget.name && e.position && e.position.distanceTo(fightTarget.position) < 10) outOfReach.set(e.id, until);
          }
          outOfReach.set(fightTarget.id, until);
        }
      });
      return;
    }

    // 5. Eat when hungry, or when hurt and too hungry to heal, and nothing is near.
    const packDangerNear = Date.now() < zombifiedPiglinAggroUntil && (Object.values(bot.entities ?? {}) as any[]).some((e) => e?.name === 'zombified_piglin' && e.isValid !== false && e.position && e.position.distanceTo(pos) < 8);
    const threatOrRanged = Boolean(threat) || packDangerNear || fireballInAir || Boolean(rangedShooterLoS);
    if (!(bot as any).currentWindow && Date.now() >= eatCooldownUntil && !isBurning(bot) && !isStandingOnMagma(bot) && !threatOrRanged && (fsmStep.next === 'eat' || shouldEat(bot.health, bot.food, false)) && !nearDragon(bot) && bot.entity.onGround) {
      const food = bestFood(bot);
      if (food) {
        void act('eat', async () => {
          const foodBefore = bot.food ?? 20;
          const t0 = Date.now();
          try {
            await withInventoryLock(async () => {
              await bot.equip(food, 'hand');
              await consumeWithTimeout(bot);
            });
          } catch {
            eatCooldownUntil = Date.now() + 2500;
          }
          if (shouldApplyEatBackoff(Date.now() - t0, foodBefore, bot.food ?? foodBefore)) {
            eatCooldownUntil = Date.now() + 2500;
          }
          // The weapon back in hand: a guard that ate its last bread ended the night empty-handed (guard_night_kit, seed 42).
          await bestWeaponInHand(bot);
        });
      }
    }
  };

  const timer = setInterval(tick, 250);
  // At a Nether ledge, stop: whatever carries the bot on (a walk, a hop, momentum), there is no water to land in and the
  // lava sea is below. Seed 7's stage 4 went over an edge at full health from y 82 to the lava at y 24 in three seconds,
  // and seed 20261109's from a fortress bridge. On every physics tick, after the pathfinder's own handler: cleared every
  // 250 ms, the pathfinder pressed forward again 50 ms later, and seed 7 jumped against a wall on a cliff, drifted along
  // it and fell from y 91 into the lava sea.
  let ledgeHitSpot: Vec3 | null = null;
  let ledgeHitCount = 0;
  let ledgeHitAt = 0;
  const ledge = () => {
    const onMagmaEscape = body.reflexActive && bot.entity && isStandingOnMagma(bot);
    if (Date.now() < ledgeStopOffUntil || body.bridging || onMagmaEscape || !shouldStopAtNetherLedge(bot)) return;
    for (const c of ['forward', 'back', 'left', 'right', 'sprint', 'jump'] as const) {
      bot.setControlState(c, false);
    }
    if ((bot.entity?.onGround || ((bot.entity as any)?.velocity?.y ?? -1) > -0.45) && (bot.entity as any).velocity) {
      (bot.entity as any).velocity.x = 0;
      (bot.entity as any).velocity.z = 0;
    }
    const now = Date.now();
    const pos = bot.entity.position;
    if (ledgeHitSpot && now - ledgeHitAt < 6000 && pos.distanceTo(ledgeHitSpot) <= 2) {
      ledgeHitCount++;
    } else {
      ledgeHitSpot = pos.clone();
      ledgeHitCount = 1;
    }
    ledgeHitAt = now;
    if (ledgeHitCount >= 2) {
      try { (bot as any).pathfinder?.setGoal?.(null); } catch { /* ignore */ }
      ledgeHitCount = 0;
    }
    if (now - lastLedgeLog > 10000) {
      lastLedgeLog = now;
      onEvent({ reflex: 'ledge', detail: `stopped at a drop ahead at ${pos.floored()}` });
    }
  };
  bot.on('physicsTick', ledge);
  const stopArmor = installArmorUpkeep(bot, onEvent);
  // The void comes first of all: it runs on every physics tick, whatever else holds the body.
  const stopVoid = installVoidGuard(bot, onEvent);
  // Then dragon breath, which armour does not stop (the End only).
  const stopBreath = installBreathGuard(bot, onEvent);
  // And a long fall (a dragon's fling): water bucket clutch.
  const stopFall = installFallGuard(bot, onEvent);
  // Never meet an enderman's eyes while walking.
  const stopGaze = installEndermanGaze(bot);
  return () => {
    bot.off('physicsTick', ledge);
    stopVoid();
    stopBreath();
    stopFall();
    stopGaze();
    stopArmor();
    ProgressWatchdog.isPaused = () => false;
    clearInterval(timer);
    bot.off('entityHurt', onHurt);
    body.off('dropped', onDropped);
  };
}
