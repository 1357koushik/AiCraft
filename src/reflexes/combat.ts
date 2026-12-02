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

/** True when there is an unobstructed line of sight from the bot's eyes to the target entity's upper torso. */
export function hasLineOfSight(bot: Bot, target: Entity): boolean {
  if (!bot.entity?.position || !target?.position || typeof bot.blockAt !== 'function') return true;
  const from = bot.entity.position.offset(0, EYE_HEIGHT, 0);
  const to = target.position.offset(0, (target.height ?? 1.8) * 0.75, 0);
  return hasLineOfSightAt((p) => bot.blockAt(p), from, to);
}

/** True when jumping for a falling critical hit is safe (on ground, clear ceiling, healthy, dry). */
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
    if ((target as any).isValid !== false && target.position.distanceTo(bot.entity.position) <= 4.0) {
      await bot.lookAt(target.position.offset(0, (target.height ?? 1.8) * 0.8, 0), true);
      bot.attack(target);
      return true;
    }
    return false;
  }

  if (opts.sprintReset) {
    bot.setControlState('sprint', false);
    bot.setControlState('sprint', true);
  }
  if ((target as any).isValid !== false && target.position.distanceTo(bot.entity.position) <= 4.0) {
    bot.attack(target);
    if (opts.sprintReset) bot.setControlState('sprint', false);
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

/** Draws a held bow and shoots toward `target` with simple ballistic lead for gravity. */
export async function shootBowAt(bot: Bot, target: Entity, chargeMs = 1050): Promise<boolean> {
  if (!hasBowAndArrows(bot) || !target?.position || (target as any).isValid === false) return false;
  const dist = target.position.distanceTo(bot.entity.position);
  if (dist < 4 || dist > 28) return false;
  const aim = (d: number) => target.position.offset(0, (target.height ?? 1.8) * 0.7 + d * 0.035, 0);
  try {
    await bot.lookAt(aim(dist), true);
    bot.activateItem();
    const until = Date.now() + chargeMs;
    while (Date.now() < until && (target as any).isValid !== false) {
      await sleep(100);
      await bot.lookAt(aim(target.position.distanceTo(bot.entity.position)), true);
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
