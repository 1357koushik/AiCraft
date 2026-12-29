import type { Bot } from 'mineflayer';
import { Vec3 } from 'vec3';
import { body } from '../reflexes/body.js';
import { ProgressWatchdog, SkillContext } from './contract.js';
import { updatePathfinderMovements } from '../actions/techniques.js';

/**
 * Small helpers shared by the gathering skills (chop_tree, mine, collect_drops).
 * Everything here honours ctx.signal: a Mineflayer call cannot be cancelled, so on abort we stop the
 * pathfinder and the dig ourselves and let the awaiting call settle.
 */

export const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

export const stripNs = (s: string) => s.replace(/^minecraft:/, '');

export const EYE_HEIGHT = 1.62;
/** How far from the eye a block may be and still be broken. Vanilla allows about 4.5; keep a margin. */
export const DIG_REACH = 4.3;

/**
 * Stops the pathfinder only if it has a goal. Calling stop() while idle leaves a flag set that makes the next
 * goto() reject at once with "Path was stopped", so an idle stop must be avoided.
 */
export function stopPathfinder(bot: Bot): void {
  try {
    const pf = (bot as any).pathfinder;
    if (pf && (pf.goal || pf.isMoving?.())) {
      pf.stop();
      pf.setGoal(null);
    }
  } catch {
    // nothing to stop
  }
}

export function stopMotion(bot: Bot): void {
  stopPathfinder(bot);
  try {
    bot.stopDigging();
  } catch {
    // not digging
  }
  try {
    bot.clearControlStates();
  } catch {
    // ignore
  }
}

/** Stops movement and digging the moment the step is cancelled. Returns a function that removes the listener. */
export function stopOnAbort(ctx: SkillContext): () => void {
  const handler = () => stopMotion(ctx.bot);
  if (ctx.signal.aborted) handler();
  else ctx.signal.addEventListener('abort', handler, { once: true });
  return () => ctx.signal.removeEventListener('abort', handler);
}

export function eyeDistance(bot: Bot, pos: Vec3): number {
  const eye = bot.entity.position.offset(0, EYE_HEIGHT, 0);
  return eye.distanceTo(pos.offset(0.5, 0.5, 0.5));
}

export function isLava(name?: string): boolean {
  return name === 'lava';
}
export function isLiquid(name?: string): boolean {
  return name === 'lava' || name === 'water';
}

export const FACE_OFFSETS: Vec3[] = [new Vec3(1, 0, 0), new Vec3(-1, 0, 0), new Vec3(0, 1, 0), new Vec3(0, -1, 0), new Vec3(0, 0, 1), new Vec3(0, 0, -1)];

/** True when the bot can add one more of `itemName` (a free slot, or a partial stack of it). */
export function canHold(bot: Bot, itemName: string, stackSize = 64): boolean {
  if (bot.inventory.emptySlotCount() > 0) return true;
  return bot.inventory.items().some((i) => i.name === itemName && i.count < Math.min(stackSize, i.stackSize ?? stackSize));
}

export function countItems(bot: Bot, match: (name: string) => boolean): number {
  let n = 0;
  for (const it of bot.inventory.items()) if (match(it.name)) n += it.count;
  return n;
}

/**
 * A goal that is reached from any standing position whose eye is within `reach` of the block's centre,
 * except a position in the block's own column at or above it (standing on a block you mean to break).
 */
export class GoalReachBlock {
  /** `standable` can veto standing spots (for example ones with the head in water). */
  constructor(private readonly pos: Vec3, private readonly reach = DIG_REACH - 0.4, private readonly standable?: (x: number, y: number, z: number) => boolean) {}
  heuristic(node: { x: number; y: number; z: number }): number {
    const dx = node.x + 0.5 - (this.pos.x + 0.5);
    const dz = node.z + 0.5 - (this.pos.z + 0.5);
    const dy = node.y + EYE_HEIGHT - (this.pos.y + 0.5);
    return Math.max(0, Math.hypot(dx, dy, dz) - this.reach);
  }
  isEnd(node: { x: number; y: number; z: number }): boolean {
    if (node.x === this.pos.x && node.z === this.pos.z && node.y >= this.pos.y) return false;
    if (this.standable && !this.standable(node.x, node.y, node.z)) return false;
    const dx = node.x + 0.5 - (this.pos.x + 0.5);
    const dz = node.z + 0.5 - (this.pos.z + 0.5);
    const dy = node.y + EYE_HEIGHT - (this.pos.y + 0.5);
    return Math.hypot(dx, dy, dz) <= this.reach;
  }
  hasChanged(): boolean {
    return false;
  }
  isValid(): boolean {
    return true;
  }
}

/** Cancels a goto that is pending: stop() makes it reject; never wait on it forever. */
async function cancelGoto(bot: any, done: Promise<boolean>): Promise<void> {
  try {
    bot.pathfinder.stop();
    // stop() only raises a flag the pathfinder acts on at its next reset; clear it now so the next goto starts clean.
    bot.pathfinder.setGoal(null);
  } catch {
    // ignore
  }
  try {
    bot.stopDigging();
    bot.clearControlStates();
  } catch {
    // ignore
  }
  await Promise.race([done, sleep(1500)]);
}

export interface GoResult {
  ok: boolean;
  reason: 'arrived' | 'no_path' | 'stuck' | 'aborted' | 'error';
  detail?: string;
}

/**
 * Runs the pathfinder to a goal. `remaining` returns a number that shrinks as the bot gets closer; the walk
 * is abandoned only when that number stops improving for `stuckMs`, not after a fixed time.
 */
/** How long the bot may sit motionless while being driven before goTo nudges it, and how many times per walk. */
const FROZEN_MS = 1500;
const MAX_NUDGES = 3;

// Seed 20261109 stepped 0.6 blocks off an edge at z=42.0 during a flee when [1, 2] checked z=43,44 and skipped z=42.
export function dropAhead(bot: Bot, dx: number, dz: number, ahead: number[] = [0.4, 1, 2]): boolean {
  const len = Math.hypot(dx, dz);
  if (len < 1e-6) return false;
  const me = bot.entity.position;
  const y0 = Math.floor(me.y);
  for (const k of ahead) {
    const x = Math.floor(me.x + (dx / len) * k);
    const z = Math.floor(me.z + (dz / len) * k);
    let landed = false;
    for (let y = y0; y >= y0 - 4; y--) {
      const b: any = bot.blockAt(new Vec3(x, y, z));
      if (b?.name === 'lava') return true;
      if (b && (b.boundingBox === 'block' || b.name === 'water')) {
        landed = true;
        break;
      }
    }
    if (!landed) return true;
  }
  return false;
}

/**
 * Gets the bot off a block corner it has caught on: a short hop toward the centre of the cell it stands in. A bot whose
 * 0.6-wide hitbox ends exactly on a block face (z 2.3 against a block at z 1) can sit a hair inside it, and then neither
 * the pathfinder nor a plain walk moves it (phase8_end_walk seed 42 froze at 72.81, 59, 2.3 for the whole step).
 */
export async function nudgeFree(bot: Bot): Promise<void> {
  const p = bot.entity.position;
  const centre = new Vec3(Math.floor(p.x) + 0.5, p.y, Math.floor(p.z) + 0.5);
  const away = Math.hypot(centre.x - p.x, centre.z - p.z) < 0.05 ? p.offset(-Math.sin(bot.entity.yaw), 0, -Math.cos(bot.entity.yaw)) : centre;
  // Not over a drop or 1-block gap: a jump forward spans [0.4..1.2] blocks, and seed 7's overhang at (85.3, 73, 58.7)
  // stepped off a 1-block lip when only the 1.2 m cell ahead had a floor.
  if (dropAhead(bot, away.x - p.x, away.z - p.z, [0.4, 0.8, 1.2])) return;
  try {
    await bot.lookAt(away.offset(0, 1.6, 0), true);
  } catch {
    // keep the current look
  }
  bot.setControlState('jump', true);
  bot.setControlState('forward', true);
  await sleep(300);
  bot.setControlState('forward', false);
  bot.setControlState('jump', false);
  await sleep(100);
}

/**
 * A height below which walking is made very costly (not forbidden), or null. Exploring sets it a few blocks under where
 * each leg starts: the goal is only x and z, and the cheapest path often ran down a ravine into caves (seed 42's
 * stronghold search died at y -26; seed 20261109's to a stalagmite at y 28).
 */
let walkFloor: number | null = null;
export function setWalkFloor(y: number | null): void {
  walkFloor = y;
}
let allowPillar = false;
/** Lets the pathfinder pillar straight up (jump and place a block beneath) on the walks that follow, or not. */
export function setAllowPillar(on: boolean): void {
  allowPillar = on;
}
let allowPortal = false;
/** Lets the pathfinder walk into nether/end portal blocks during deliberate portal traversal only. */
export function setAllowPortal(on: boolean): void {
  allowPortal = on;
}
/** Extra path cost for a block under the walk floor. */
export const BELOW_FLOOR_COST = 40;
/** Blocks piglins guard: breaking one angers every piglin that sees it. */
const PIGLIN_GUARDED = ['nether_gold_ore', 'gilded_blackstone', 'gold_block', 'chest', 'trapped_chest', 'barrel', 'shulker_box'];
/** In the Nether, cells below this are not walked into (the lava sea's top is y 31). */
export const NETHER_FLOOR = 34;

/** Extra path cost for a step beside a Nether drop of 5 or more. */
export const RIM_COST = 15;

/** True when a horizontal neighbour of the cell `p` (feet level) is open with nothing to land on for 5 blocks under it. */
export function besideDrop(bot: Bot, p: { x: number; y: number; z: number }): boolean {
  const solid = (x: number, y: number, z: number) => (bot.blockAt(new Vec3(x, y, z)) as any)?.boundingBox === 'block';
  for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
    const x = p.x + dx;
    const z = p.z + dz;
    if (solid(x, p.y, z) || !bot.blockAt(new Vec3(x, p.y - 1, z))) continue;
    let floor = false;
    for (let y = p.y - 1; y >= p.y - 5 && !floor; y--) floor = solid(x, y, z);
    if (!floor) return true;
  }
  return false;
}

/** True when the two blocks under `p` are both open (air, liquid, fire): breaking `p` would leave a drop of 2 or more. */
export function overDrop(bot: Bot, p: { x: number; y: number; z: number }): boolean {
  for (const dy of [1, 2]) {
    const under = bot.blockAt(new Vec3(p.x, p.y - dy, p.z)) as any;
    if (!under || under.boundingBox === 'block') return false;
  }
  return true;
}
/** Extra path cost for a step through crimson forest (hoglins) in the Nether. */
const CRIMSON_COST = 4;
/** Over the pathfinder's 100 move-cost limit: such a move is never taken. */
const NETHER_BELOW_COST = 1000;

/**
 * Extra path cost for a cell with pointed dripstone hanging within 4 blocks over it: a stalactite falls when its
 * ceiling is mined or shaken, and stage 3 on seed 20261109 died to one 10 s into the run.
 */
export const DRIPSTONE_COST = 30;
export function dripstoneOver(bot: any, b: any): number {
  const p = b?.position;
  if (!p || typeof bot.blockAt !== 'function') return 0;
  for (let dy = 1; dy <= 4; dy++) {
    const over = bot.blockAt(p.offset(0, dy, 0));
    if (!over) return 0;
    if (over.name === 'pointed_dripstone') return DRIPSTONE_COST;
    if (over.boundingBox === 'block' && over.name !== 'dripstone_block') return 0;
  }
  return 0;
}

/** How long a walk waits for reflexes before counting the time against its progress again. */
const REFLEX_PAUSE_MAX_MS = 90000;

export async function goTo(ctx: SkillContext, goal: any, remaining: () => number, stuckMs = 8000, canDig = true, thinkMs?: number, swim = false): Promise<GoResult> {
  const bot: any = ctx.bot;
  if (!bot.pathfinder) return { ok: false, reason: 'error', detail: 'pathfinder plugin not loaded' };
  if (ctx.signal.aborted) return { ok: false, reason: 'aborted' };
  const movements = updatePathfinderMovements(ctx.bot, { allowPillaring: allowPillar, allowPortal });
  if (movements) movements.canDig = canDig;
  // No bridging over the Nether's drops: seed 7's stage 4 bridged out at y 80 over the lava sea, a placement one block
  // down did not take, and it walked off onto nothing (55 blocks into the lava). Blocks are placed there only when
  // pillaring is asked for (up to a blaze spawner).
  if (movements && String((ctx.bot as any).game?.dimension ?? '').includes('nether') && !allowPillar) (movements as any).scafoldingBlocks = [];
  // No sprinting in the Nether: a sprint or a sprint-jump overshoots a narrow landing, and the ledge stop cannot act in
  // the air. Elsewhere it is set back on for each walk (the flee code turns it on too).
  if (movements) (movements as any).allowSprinting = !String((ctx.bot as any).game?.dimension ?? '').includes('nether');
  // Gold the piglins guard is not dug through: breaking it turns every piglin in sight on the bot whatever it wears, and
  // seed 42's stage 5, golden helmet on, was chased by piglins into the lava sea after a walk that dug.
  if (movements && String((ctx.bot as any).game?.dimension ?? '').includes('nether')) {
    for (const n of PIGLIN_GUARDED) {
      const id = (ctx.bot.registry as any).blocksByName?.[n]?.id;
      if (id !== undefined) movements.blocksCantBreak?.add(id);
    }
  }
  // A drop's landing cell is not seen by the step costs: stage 4 on seed 20261109 dropped from y 35 into the lava sea
  // at y 30. In the Nether, no landing below NETHER_FLOOR (unless the bot is already lower).
  if (movements && !(movements as any).__netherLanding) {
    const orig = (movements as any).getLandingBlock.bind(movements);
    (movements as any).getLandingBlock = (node: any, dir: any) => {
      const land = orig(node, dir);
      const b: any = ctx.bot;
      if (land?.position && String(b.game?.dimension ?? '').includes('nether') && land.position.y < Math.min(NETHER_FLOOR, Math.floor(b.entity.position.y))) return null;
      return land;
    };
    (movements as any).__netherLanding = true;
  }
  if (movements) {
    // The floor is read when each block is costed, not fixed here: the movements outlive this walk, and hunt's follow
    // goal (set on the pathfinder directly) went on paying an old walk's floor.
    (movements as any).exclusionAreasStep = [
      (b: any) => dripstoneOver(ctx.bot, b),
      (b: any) => (walkFloor !== null && b?.position && b.position.y < walkFloor ? BELOW_FLOOR_COST : 0),
      // The Nether's lava sea (top at y 31): no path goes down to its shores unless the bot is there already. A cost was
      // not enough: stage 4 on seed 20261109 walked from y 41 down into it on 5 health looking for the spawner.
      (b: any) => (b?.position && String(ctx.bot.game?.dimension ?? '').includes('nether') && b.position.y < Math.min(NETHER_FLOOR, Math.floor(ctx.bot.entity.position.y)) ? NETHER_BELOW_COST : 0),
      // Keep off cliff rims in the Nether: seed 7's stage 4 went over the same rim three times, each after a small drop
      // or a jump beside it carried it on, from y 87-97 into the lava sea.
      (b: any) => (b?.position && String(ctx.bot.game?.dimension ?? '').includes('nether') && besideDrop(ctx.bot, b.position) ? RIM_COST : 0),
      // Round crimson forest where there is a way: its hoglins took seed 42's stage 5 from 17 health to dead on its way
      // through to the warped forest beyond.
      (b: any) => {
        if (!b?.position || !String(ctx.bot.game?.dimension ?? '').includes('nether')) return 0;
        const id = (ctx.bot as any).world?.getBiome?.(b.position);
        return (ctx.bot.registry as any).biomes?.[id]?.name === 'crimson_forest' ? CRIMSON_COST : 0;
      },
    ];
    // Nor any block broken low in the Nether: stage 4 on seed 20261109 stood at y 36, dug down beneath itself and fell
    // through to the lava sea at y 29.
    (movements as any).exclusionAreasBreak = [
      // Nothing below the feet at all (digging down through a fortress bridge at y 61 dropped seed 20261109 thirty blocks
      // into the lava sea); its own level and above stay open, so it can still dig sideways out of a pocket.
      (b: any) => (b?.position && String(ctx.bot.game?.dimension ?? '').includes('nether') && b.position.y < Math.floor(ctx.bot.entity.position.y + 0.2) ? NETHER_BELOW_COST : 0),
      // Nor a block with a drop under it: that rule reads the height the walk started at, and a path that climbs first
      // can dig out a floor higher up. Seed 7's stage 4 climbed from y 89 to 97 on a cliff and fell 60 blocks with full
      // health. A head-high block (the feet cell under it, then a floor) stays open.
      (b: any) => (b?.position && String(ctx.bot.game?.dimension ?? '').includes('nether') && overDrop(ctx.bot, b.position) ? NETHER_BELOW_COST : 0),
    ];
  }
  if (movements && swim) {
    // Wading across shallow water is allowed (explore_for); it stays expensive in the path cost, lava stays avoided.
    for (const n of ['water', 'flowing_water']) {
      const id = (ctx.bot.registry as any).blocksByName?.[n]?.id;
      if (id !== undefined) movements.blocksToAvoid?.delete(id);
    }
  }
  // Bounded planning time per target so an unreachable one is given up quickly instead of burning the watchdog.
  bot.pathfinder.thinkTimeout = thinkMs ?? 5000;
  const watchdog = new ProgressWatchdog(stuckMs, remaining());
  let failure: string | null = null;
  let lastEmptyStatus: string | null = null;
  let sawGoalReached = false;
  const onPathUpdate = (results: any) => {
    if (!results) return;
    if (results.path?.length === 0 && (results.status === 'noPath' || results.status === 'timeout')) {
      lastEmptyStatus = results.status;
    } else if (results.path?.length > 0) {
      lastEmptyStatus = null;
    }
  };
  const onGoalReached = () => {
    sawGoalReached = true;
    lastEmptyStatus = null;
  };
  bot.on?.('path_update', onPathUpdate);
  bot.on?.('goal_reached', onGoalReached);
  const start = () =>
    bot.pathfinder.goto(goal).then(
      () => true,
      (err: Error) => {
        failure = err?.message ?? String(err);
        return false;
      }
    );
  let done: Promise<boolean> = start();
  const goStart = Date.now();
  let lastPos = bot.entity.position.clone();
  let still = Date.now();
  let nudges = 0;
  try {
  for (;;) {
    const finished = await Promise.race([done, sleep(250).then(() => null)]);
    // While a reflex holds the body the walk is paused inside pathfinder.goto (see src/reflexes/guard.ts);
    // that time is not lack of progress.
    if (body.reflexActive && Date.now() - goStart < REFLEX_PAUSE_MAX_MS) {
      watchdog.touch();
      // A real wait: with `done` already settled the race above resolves as a microtask, and looping on it never let a
      // timer run, so the reflex could never finish (the stall watch killed stage 2 on seed 42 inside goTo).
      await sleep(100);
      continue;
    }
    if (finished !== null) {
      // mineflayer-pathfinder's goto() resolves with no error whenever results.path.length === 0, even when status is 'noPath' or 'timeout'.
      if (finished && !sawGoalReached && lastEmptyStatus) {
        stopPathfinder(bot);
        try {
          bot.clearControlStates();
        } catch {
          // no controls
        }
        return {
          ok: false,
          reason: lastEmptyStatus === 'noPath' ? 'no_path' : 'error',
          detail: lastEmptyStatus === 'noPath' ? 'No path to the goal!' : 'Took to long to decide path to goal!',
        };
      }
      if (finished) return { ok: true, reason: 'arrived' };
      // Let go of the keys: a walk that failed mid-step ("took too long to decide") left the bot walking on, and stage 4
      // on seed 20261109 went straight off a ledge at y 36 into the lava sea the same second.
      stopPathfinder(bot);
      try {
        bot.clearControlStates();
      } catch {
        // no controls
      }
      if (ctx.signal.aborted) return { ok: false, reason: 'aborted' };
      const msg = String(failure ?? '');
      // Stopped by us (stop() rejects with "Path was stopped before it could be completed").
      return { ok: false, reason: /no path/i.test(msg) ? 'no_path' : 'error', detail: msg };
    }
    if (ctx.signal.aborted) {
      await cancelGoto(bot, done);
      return { ok: false, reason: 'aborted' };
    }
    watchdog.report(remaining());
    if (watchdog.stuck) {
      await cancelGoto(bot, done);
      return { ok: false, reason: 'stuck', detail: `no closer for ${Math.round(watchdog.stalledForMs / 1000)} s` };
    }
    // Driven but not moving at all: caught on a block corner. Stop, hop off it, and set off again.
    const now = bot.entity.position;
    if (now.distanceTo(lastPos) > 0.05) {
      lastPos = now.clone();
      still = Date.now();
    } else if (
      nudges < MAX_NUDGES &&
      ((Date.now() - still > FROZEN_MS && bot.pathfinder.isMoving?.() && !bot.pathfinder.isMining?.() && !bot.pathfinder.isBuilding?.()) ||
        (Date.now() - still > FROZEN_MS * 3 && !bot.pathfinder.isMining?.()))
    ) {
      nudges++;
      await cancelGoto(bot, done);
      failure = null;
      await nudgeFree(ctx.bot);
      lastPos = bot.entity.position.clone();
      still = Date.now();
      done = start();
    }
  }
  } finally {
    bot.removeListener?.('path_update', onPathUpdate);
    bot.removeListener?.('goal_reached', onGoalReached);
  }
}

export const posKey = (p: { x: number; y: number; z: number }) => `${Math.floor(p.x)},${Math.floor(p.y)},${Math.floor(p.z)}`;
