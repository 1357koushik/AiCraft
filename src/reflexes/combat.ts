import type { Bot } from 'mineflayer';
import type { Entity } from 'prismarine-entity';
import { Vec3 } from 'vec3';

/**
 * Shared combat primitives for `reflexes/guard`, `skills/guard`, and `skills/hunt`:
 * block line-of-sight checks, tick-level melee (sprint reset + jump critical hits), and bow shots.
 */

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const EYE_HEIGHT = 1.62;
const PASSABLE_SOLIDS = new Set(['water', 'flowing_water', 'lava', 'short_grass', 'tall_grass', 'fern', 'large_fern', 'vine', 'torch', 'wall_torch', 'snow']);

/** Pure line-of-sight check between two 3D points using `blockAt`. Solid full blocks break sight. */
export function hasLineOfSightAt(blockAt: (p: Vec3) => any, from: Vec3, to: Vec3): boolean {
  const delta = to.minus(from);
  const dist = delta.norm();
  if (dist < 0.25) return true;
  const steps = Math.ceil(dist / 0.35);
  const lastCell = (p: Vec3) => Math.floor(p.x) === Math.floor(to.x) && Math.floor(p.y) === Math.floor(to.y) && Math.floor(p.z) === Math.floor(to.z);
  for (let i = 1; i < steps; i++) {
    const t = i / steps;
    const p = from.plus(delta.scaled(t));
    const cell = p.floored();
    if (lastCell(cell)) continue;
    const b = blockAt(cell);
    if (!b) return false;
    if (b.boundingBox === 'block' && !PASSABLE_SOLIDS.has(b.name)) return false;
  }
  return true;
}

const ARCHERS = new Set(['skeleton', 'stray', 'bogged', 'pillager']);
/** Walking speed in blocks per tick, for working out which mob reaches the protected spot first. */
const MOB_SPEED: Record<string, number> = { zombie: 0.23, husk: 0.23, drowned: 0.23, zombie_villager: 0.23, spider: 0.3, cave_spider: 0.3, creeper: 0.25 };
const DEFAULT_SPEED = 0.25;
/** An archer this close that can see the protected spot is shooting at it. */
const ARCHER_THREAT_RANGE = 15;
/** A creeper that can reach the spot within this many seconds outranks any melee mob not already at the spot. */
const CREEPER_URGENT_S = 10;

/** Seconds a melee mob needs to get within hitting range (1.5 blocks) of the spot it is `fromSpot` blocks from. */
export function secondsToReach(name: string, fromSpot: number): number {
  return Math.max(0, fromSpot - 1.5) / ((MOB_SPEED[name] ?? DEFAULT_SPEED) * 20);
}

/**
 * How urgent a hostile mob is for whatever is being protected (the owner for guard, the bot for the reflexes); lower
 * group first, then lower eta:
 * 0. a melee mob already within `atSpot` blocks;
 * 1. an archer that can see the spot from within 15 blocks, or a creeper that can reach it within 10 s;
 * 2. any other melee mob;
 * 3. any other archer.
 * eta is the seconds a melee mob needs to arrive, or an archer's distance. Line of sight to the bot is not part of it:
 * callers use it only to break ties.
 */
export function threatRank(name: string, fromSpot: number, seesSpot: boolean, atSpot = 2): { group: number; eta: number } {
  if (ARCHERS.has(name)) return { group: seesSpot && fromSpot <= ARCHER_THREAT_RANGE ? 1 : 3, eta: fromSpot };
  const eta = secondsToReach(name, fromSpot);
  return { group: fromSpot <= atSpot ? 0 : name === 'creeper' && eta < CREEPER_URGENT_S ? 1 : 2, eta };
}

/** True when there is an unobstructed line of sight from the bot's eyes to the target entity's upper torso. */
export function hasLineOfSight(bot: Bot, target: Entity): boolean {
  if (!bot.entity?.position || !target?.position || typeof bot.blockAt !== 'function') return true;
  const from = bot.entity.position.offset(0, EYE_HEIGHT, 0);
  const to = target.position.offset(0, (target.height ?? 1.8) * 0.75, 0);
  return hasLineOfSightAt((p) => bot.blockAt(p), from, to);
}

/** True when jumping for a falling critical hit is safe (on ground, clear ceiling, healthy, dry). */
/**
 * Where to look when swinging at a mob: high on the body, except an enderman's, which is aimed at the middle. An
 * enderman looked at in the eyes from within 4 blocks teleports away (the game's stare check allows only about
 * 0.025 / distance off its eyes), so aiming at 0.8 of its height made every swing chase it off.
 */
export function meleeAimPoint(e: { position: Vec3; height?: number; name?: string }): Vec3 {
  return e.position.offset(0, (e.height ?? 1.8) * (e.name === 'enderman' ? 0.45 : 0.8), 0);
}

export function canJumpCrit(bot: Bot): boolean {
  if (!bot.entity?.position) return false;
  if ((bot.entity as any).onGround === false) return false;
  if (bot.health !== undefined && bot.health <= 8) return false;
  if (typeof bot.blockAt !== 'function') return true;
  const pos = bot.entity.position;
  const feet = bot.blockAt(pos);
  if (feet && (feet.name === 'water' || feet.name === 'lava')) return false;
  const above = bot.blockAt(pos.offset(0, 2.2, 0));
  return !above || above.boundingBox !== 'block';
}

export interface MeleeOptions {
  /**
   * How far from the target's position a swing is still sent (default 4). A big mob is hit on its box, not its centre:
   * the dragon fight stood 5.2 blocks from the perched dragon's centre and every swing was skipped by this check.
   */
  reach?: number;
  crit?: boolean;
  sprintReset?: boolean;
}

/**
 * Executes a single timed melee strike: either a jump-crit (jump, wait until downward velocity, strike)
 * or a sprint-reset knockback strike. Never throws if the target dies mid-windup.
 */
export async function meleeStrike(bot: Bot, target: Entity, opts: MeleeOptions = {}): Promise<boolean> {
  if (!target || (target as any).isValid === false) return false;
  if (opts.crit && canJumpCrit(bot)) {
    bot.setControlState('sprint', false);
    bot.setControlState('jump', true);
    const deadline = Date.now() + 450;
    while (Date.now() < deadline && (target as any).isValid !== false) {
      await sleep(50);
      const vy = bot.entity?.velocity?.y ?? 0;
      if (vy < -0.05) break;
    }
    bot.setControlState('jump', false);
    if ((target as any).isValid !== false && target.position.distanceTo(bot.entity.position) <= (opts.reach ?? 4.0)) {
      await bot.lookAt(meleeAimPoint(target), true);
      bot.attack(target);
      return true;
    }
    return false;
  }

  // A fresh sprint start gives a knock-back hit, but only for a bot that is walking in: from a standstill it would only
  // push the bot into the mob.
  const reset = opts.sprintReset === true && (bot as any).getControlState?.('forward') === true;
  if (reset) {
    bot.setControlState('sprint', false);
    bot.setControlState('sprint', true);
  }
  if ((target as any).isValid !== false && target.position.distanceTo(bot.entity.position) <= (opts.reach ?? 4.0)) {
    bot.attack(target);
    if (reset) bot.setControlState('sprint', false);
    return true;
  }
  return false;
}

const ARROW_NAMES = new Set(['arrow', 'spectral_arrow', 'tipped_arrow']);

/** True when the bot carries a bow and at least one arrow. */
export function hasBowAndArrows(bot: Bot): boolean {
  const items = bot.inventory?.items?.() ?? [];
  const hasBow = bot.heldItem?.name === 'bow' || items.some((i) => i.name === 'bow');
  const hasArrow = items.some((i) => ARROW_NAMES.has(i.name) && i.count > 0);
  return hasBow && hasArrow;
}

/** Arrow physics per tick (vanilla): move, then slow by drag, then fall. Full-draw launch speed in blocks per tick. */
export const ARROW = { speed: 3, gravity: 0.05, drag: 0.99 };

/** Where an arrow shot at `pitch` (radians, up is positive) is after it has covered `horiz` blocks flat: its height change, and ticks. */
function arrowAt(pitch: number, horiz: number): { dy: number; ticks: number } | null {
  let h = 0;
  let y = 0;
  let vh = ARROW.speed * Math.cos(pitch);
  let vy = ARROW.speed * Math.sin(pitch);
  for (let t = 1; t <= 400; t++) {
    const nh = h + vh;
    if (nh >= horiz) {
      const f = (horiz - h) / vh;
      return { dy: y + vy * f, ticks: t - 1 + f };
    }
    h = nh;
    y += vy;
    vh *= ARROW.drag;
    vy = vy * ARROW.drag - ARROW.gravity;
    if (vh < 1e-3) return null;
  }
  return null;
}

/**
 * Yaw and pitch (mineflayer's convention) that put a full-draw arrow from `from` onto `target`, leading a target that
 * moves at `targetVel` blocks per tick; null when no angle reaches it. The flat arc is chosen (shortest flight).
 */
export function bowAim(from: Vec3, target: Vec3, targetVel?: Vec3, lob = false): { yaw: number; pitch: number; ticks: number } | null {
  let aimAt = target;
  let solution: { yaw: number; pitch: number; ticks: number } | null = null;
  for (let round = 0; round < 4; round++) {
    const dx = aimAt.x - from.x;
    const dz = aimAt.z - from.z;
    const horiz = Math.hypot(dx, dz);
    const dy = aimAt.y - from.y;
    // Height reached at `horiz` rises with pitch up to the best angle; bisect between the straight line and that angle.
    let lo = Math.atan2(dy, Math.max(horiz, 1e-6)) - 0.2;
    let hi = lo;
    let best = -Infinity;
    for (let p = lo; p <= Math.PI / 2 - 0.01; p += 0.01) {
      const r = arrowAt(p, horiz);
      if (r && r.dy > best) {
        best = r.dy;
        hi = p;
      }
    }
    if (best < dy) return null;
    const startLo = lo;
    if (lob) {
      // The high arc: between the angle that reaches highest and straight up, the height at `horiz` falls with pitch.
      // An arrow on it comes down onto the target from above, over an edge a flat shot would clip (End crystal towers).
      let a = hi;
      let b = Math.PI / 2 - 0.01;
      for (let i = 0; i < 50; i++) {
        const mid = (a + b) / 2;
        const r = arrowAt(mid, horiz);
        if (r && r.dy >= dy) a = mid;
        else b = mid;
      }
      hi = a;
    } else {
      lo = Math.max(startLo, -Math.PI / 2 + 0.01);
      for (let i = 0; i < 50; i++) {
        const mid = (lo + hi) / 2;
        const r = arrowAt(mid, horiz);
        if (r && r.dy < dy) lo = mid;
        else hi = mid;
      }
    }
    const r = arrowAt(hi, horiz);
    if (!r) return null;
    solution = { yaw: Math.atan2(-dx, -dz), pitch: hi, ticks: r.ticks };
    if (!targetVel) break;
    aimAt = target.plus(targetVel.scaled(r.ticks));
  }
  return solution;
}

/**
 * Draws a held bow and shoots `target`, aiming with bowAim from the bot's eyes at the target's upper body and leading it
 * by its velocity. Out to 28 blocks, or 60 with `longRange` (End crystals, a far blaze); false when out of reach.
 */
export async function shootBowAt(bot: Bot, target: Entity, chargeMs = 1050, opts: { longRange?: boolean; stopIf?: () => boolean; lob?: boolean; aimFrac?: number } = {}): Promise<boolean> {
  if (!hasBowAndArrows(bot) || !target?.position || (target as any).isValid === false) return false;
  const dist = target.position.distanceTo(bot.entity.position);
  if (dist < 4 || dist > (opts.longRange ? 60 : 28)) return false;
  const aim = () => {
    const eye = bot.entity.position.offset(0, EYE_HEIGHT, 0);
    const point = target.position.offset(0, (target.height ?? 1.8) * (opts.aimFrac ?? 0.7), 0);
    return bowAim(eye, point, (target as any).velocity, opts.lob);
  };
  const first = aim();
  if (!first) return false;
  try {
    await bot.look(first.yaw, first.pitch, true);
    bot.activateItem();
    const until = Date.now() + chargeMs;
    while (Date.now() < until && (target as any).isValid !== false) {
      await sleep(100);
      // Something else took the body (a reflex eating): leave the hand alone. Releasing the bow here once cancelled
      // the reflex's meal every time, and the blaze arena run burned to death with food in its bag.
      if (opts.stopIf?.()) return false;
      const a = aim();
      if (a) await bot.look(a.yaw, a.pitch, true);
    }
    bot.deactivateItem();
    return true;
  } catch {
    try {
      bot.deactivateItem();
    } catch {
      // ignore
    }
    return false;
  }
}
