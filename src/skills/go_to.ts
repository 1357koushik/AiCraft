import { z } from 'zod';
import { digStairsUp, openAbove } from './dig_stairs.js';
import type { Bot } from 'mineflayer';
import { goals } from 'mineflayer-pathfinder';
import { updatePathfinderMovements } from '../actions/techniques.js';
import { getPlaces, normalizeName } from '../memory/places.js';
import { ProgressWatchdog, SkillContext, SkillDefinition, SkillOutcome, FailureCause } from './contract.js';
import { crossWaterByBoat } from './boat.js';
import { Vec3 } from 'vec3';
import { bridgeToward, crossingAhead, nextBridgeCell, voidBetween } from './void_bridge.js';
import { sleep } from './world.js';

/**
 * go_to: walk to a point. No distance cap: a long trip is split into legs of at most LEG blocks so the
 * pathfinder never has to search a huge area at once. Progress is measured as the distance still to go.
 *
 * `travel` is exported for the other skills (place, store, take) that need to walk somewhere first.
 */

const Args = z
  .object({
    x: z.number().finite().optional(),
    y: z.number().finite().optional(),
    z: z.number().finite().optional(),
    /** A name set with remember_place ("base"); used instead of x, y, z. */
    place: z.string().min(1).max(40).optional(),
    range: z.number().min(0).max(64).default(1),
  })
  .refine((a) => a.place !== undefined || (a.x !== undefined && a.y !== undefined && a.z !== undefined), { message: 'give x, y and z, or a place name' });
type GoToArgs = z.infer<typeof Args>;

/** Longest straight stretch handed to the pathfinder in one go. */
const LEG = 64;
/** How long the distance left may fail to improve. Detours around walls legitimately move away first. */
const STALL_MS = 15000;

export interface TravelResult {
  ok: boolean;
  cause?: FailureCause;
  message: string;
  start: string;
  end: string;
  /** Straight-line distance still to go (to the target point). */
  left: number;
}

const fmt = (v: { x: number; y: number; z: number }) => `${v.x.toFixed(1)}, ${v.y.toFixed(1)}, ${v.z.toFixed(1)}`;

function centre(x: number, y: number, z: number) {
  return { x: Math.floor(x) + 0.5, y, z: Math.floor(z) + 0.5 };
}

function distanceLeft(bot: Bot, x: number, y: number, z: number): number {
  const p = bot.entity.position;
  const c = centre(x, y, z);
  return Math.hypot(p.x - c.x, p.y - c.y, p.z - c.z);
}

/** Runs one pathfinder goal; resolves to an error message or null on success. Stops the pathfinder on abort or stall. */
async function runGoal(ctx: SkillContext, goal: any, watchdog: ProgressWatchdog, measure: () => number): Promise<{ error: string | null; stalled: boolean; aborted: boolean }> {
  const bot: any = ctx.bot;
  const done = bot.pathfinder.goto(goal).then(
    () => null as string | null,
    (e: Error) => String(e?.message ?? e)
  );
  for (;;) {
    const finished = await Promise.race([done, new Promise<'tick'>((r) => setTimeout(() => r('tick'), 250))]);
    if (finished !== 'tick') return { error: finished, stalled: false, aborted: false };
    watchdog.report(measure());
    if (ctx.signal.aborted || watchdog.stuck) {
      bot.pathfinder.stop();
      await Promise.race([done, new Promise((r) => setTimeout(r, 1000))]);
      // stop() only raises a flag the pathfinder acts on at its next reset: left set, it made the next walk end at once
      // with "Path was stopped" (every hop after a stall in the End failed that way). Clear it.
      try {
        bot.pathfinder.setGoal(null);
      } catch {
        // ignore
      }
      return { error: null, stalled: !ctx.signal.aborted, aborted: ctx.signal.aborted };
    }
  }
}

/**
 * Walks to within `range` blocks of (x, y, z). Never throws.
 */
export async function travel(ctx: SkillContext, x: number, y: number, z: number, range: number, stallMs = STALL_MS, swim = false): Promise<TravelResult> {
  const bot: any = ctx.bot;
  const start = fmt(bot.entity.position);
  const result = (ok: boolean, message: string, cause?: FailureCause): TravelResult => ({
    ok,
    cause,
    message,
    start,
    end: fmt(bot.entity.position),
    left: Number(distanceLeft(ctx.bot, x, y, z).toFixed(2)),
  });
  if (!bot.pathfinder) return result(false, 'The pathfinder is not loaded.', 'unknown');
  const movements = updatePathfinderMovements(ctx.bot);
  if (movements && swim) {
    for (const n of ['water', 'flowing_water']) {
      const id = (ctx.bot.registry as any).blocksByName?.[n]?.id;
      if (id !== undefined) movements.blocksToAvoid?.delete(id);
    }
  }

  const watchdog = new ProgressWatchdog(stallMs, distanceLeft(ctx.bot, x, y, z));
  const measure = () => distanceLeft(ctx.bot, x, y, z);
  let replans = 0;
  let emptyLegs = 0;

  for (let leg = 0; leg < 200; leg++) {
    if (ctx.signal.aborted) return result(false, 'Cancelled while walking.', 'interrupted');
    const boat = await crossWaterByBoat(ctx, Math.floor(x) + 0.5, Math.floor(z) + 0.5, range);
    if (ctx.signal.aborted) return result(false, 'Cancelled while walking.', 'interrupted');
    if (boat.used) watchdog.touch();
    const p = bot.entity.position;
    const flat = Math.hypot(p.x - (Math.floor(x) + 0.5), p.z - (Math.floor(z) + 0.5));
    let goal: any;
    if (flat > LEG) {
      // Intermediate waypoint straight toward the target; only x and z matter, the pathfinder finds the ground.
      const f = (LEG - 4) / flat;
      const wx = p.x + ((Math.floor(x) + 0.5) - p.x) * f;
      const wz = p.z + ((Math.floor(z) + 0.5) - p.z) * f;
      goal = new goals.GoalNearXZ(Math.floor(wx), Math.floor(wz), 3);
    } else {
      goal = new goals.GoalNear(Math.floor(x), Math.floor(y), Math.floor(z), range);
    }
    const r = await runGoal(ctx, goal, watchdog, measure);
    if (r.aborted) return result(false, 'Cancelled while walking.', 'interrupted');
    if (r.stalled) return result(false, `No progress toward the target for ${Math.round(stallMs / 1000)} s; ${measure().toFixed(1)} blocks left.`, 'no_progress');
    if (r.error) {
      if (/No path/i.test(r.error)) return result(false, `The pathfinder found no path (${r.error}).`, 'unreachable');
      if (/too long|timeout|timed out/i.test(r.error) && replans++ < 2) {
        watchdog.touch();
        continue; // The search ran out of time; the bot has moved a little, so search again from here.
      }
      if (/cancel|stopped|changed/i.test(r.error)) return result(false, `The walk was cut short (${r.error}).`, ctx.signal.aborted ? 'interrupted' : 'no_progress');
      return result(false, `The pathfinder failed: ${r.error}`, /too long|timeout|timed out/i.test(r.error) ? 'no_progress' : 'unknown');
    }
    // mineflayer-pathfinder resolves goto as a success when the path it found is empty (nowhere to move), so a goal
    // "reached" short of its range is no arrival: the dragon fight took "Arrived, 48.95 blocks from the target" for
    // one, many times a second. Check the distance.
    if (goal instanceof goals.GoalNear) {
      if (measure() > range + 1.5) return result(false, `The pathfinder found no way closer (an empty path), ${measure().toFixed(1)} blocks from the target.`, 'unreachable');
      watchdog.touch();
      return result(true, 'Arrived.');
    }
    const wp = goal as any;
    if (typeof wp.x === 'number' && Math.hypot(bot.entity.position.x - (wp.x + 0.5), bot.entity.position.z - (wp.z + 0.5)) > 6) {
      if (emptyLegs++ >= 1) return result(false, `The pathfinder found no way toward the next waypoint (an empty path), ${measure().toFixed(1)} blocks from the target.`, 'unreachable');
      continue;
    }
    watchdog.touch();
  }
  return result(false, 'Too many legs; the target is farther than 12000 blocks or the bot keeps being pushed back.', 'no_progress');
}

/** Resolves the target of a go_to step: the coordinates, or the named place. */
function targetOf(a: GoToArgs): { x: number; y: number; z: number } | null {
  if (a.x !== undefined && a.y !== undefined && a.z !== undefined && a.place === undefined) return { x: a.x, y: a.y, z: a.z };
  const p = a.place !== undefined ? getPlaces().getNamed(a.place) : null;
  return p ? { x: p.x, y: p.y, z: p.z } : null;
}

/** Hop length and most hops per try for hopToward. */
const HOP = 14;
/** How long a hop may make no progress before the next detour is tried. */
const HOP_STALL_MS = 6000;
/** How far to the side a detour around something on the line goes. */
const DETOUR = 8;
const MAX_HOPS = 12;

const inEnd = (bot: Bot) => String((bot as any).game?.dimension ?? '').includes('the_end');

/**
 * The cells toward `target` as the crossing would step, each with the height of its floor below foot level and
 * whether a wall stands at foot or head height: "x,z floor N" or "x,z wall". For a failed walk in the End, so a stall
 * can be read from the run folder instead of guessed.
 */
function terrainAhead(bot: Bot, target: { x: number; y: number; z: number }, cells = 10): string {
  const solidAt = (x: number, y: number, z: number) => (bot.blockAt(new Vec3(x, y, z)) as any)?.boundingBox === 'block';
  const p = bot.entity.position;
  const fy = Math.floor(p.y);
  let at = { x: p.x, z: p.z };
  const out: string[] = [`from ${Math.floor(p.x)},${fy},${Math.floor(p.z)}; ${crossingAhead((x, y, z) => bot.blockAt(new Vec3(x, y, z)) as any, p, target, bot.health).kind}`];
  for (let i = 0; i < cells; i++) {
    const n = nextBridgeCell(at, target);
    if (n.x === Math.floor(at.x) && n.z === Math.floor(at.z)) break;
    let desc = '';
    if (solidAt(n.x, fy, n.z) || solidAt(n.x, fy + 1, n.z)) desc = `wall to ${[0, 1, 2, 3].filter((d) => solidAt(n.x, fy + d, n.z)).length}`;
    else {
      let d = 1;
      while (d <= 64 && !solidAt(n.x, fy - d, n.z)) d++;
      desc = d > 64 ? 'void' : `floor -${d - 1}`;
    }
    out.push(`${n.x},${n.z} ${desc}`);
    at = { x: n.x + 0.5, z: n.z + 0.5 };
  }
  return out.join('; ');
}

/** True when a bridge or a drop lies within a few cells toward `target`: the pathfinder will not plan across it. */
const needsCrossing = (bot: Bot, target: { x: number; y: number; z: number }) => ['bridge', 'drop'].includes(endStepOf(bot, target));

/** The next End crossing step toward `target` from where the bot stands: 'walk', 'bridge', 'drop' or 'blocked'. */
function endStepOf(bot: Bot, target: { x: number; y: number; z: number }): string {
  const p = bot.entity?.position;
  if (!p) return 'walk';
  return crossingAhead((x, y, z) => bot.blockAt(new Vec3(x, y, z)) as any, p, target, bot.health).kind;
}

function voidAheadOf(bot: Bot, target: { x: number; z: number }): boolean {
  const p = bot.entity?.position;
  if (!p) return false;
  return voidBetween((x, y, z) => bot.blockAt(new Vec3(x, y, z)) as any, p, target);
}

/** In the End, bridges first when the way ahead crosses the void, then walks. Notes what it bridged in `bridged`. */
async function walkOrBridge(ctx: SkillContext, target: { x: number; y: number; z: number }, range: number, bridged: string[]): Promise<TravelResult> {
  if (inEnd(ctx.bot) && (voidAheadOf(ctx.bot, target) || needsCrossing(ctx.bot, target))) {
    const b = await bridgeToward(ctx, target);
    bridged.push(`bridged ${b.placed} block(s) over the void${b.drops ? ` and dropped ${b.drops} time(s)` : ''} (${b.stop === 'clear' ? 'reached ground' : b.stop === 'no_blocks' ? 'no blocks left' : b.stop})`);
  }
  return travel(ctx, target.x, target.y, target.z, range);
}

/** The standing height at a column (one above its highest solid block), or null when the column is not loaded. */
function standY(bot: Bot, x: number, z: number, fromY: number): number | null {
  for (let y = Math.min(fromY + 24, 255); y >= fromY - 24; y--) {
    const b: any = bot.blockAt(new Vec3(x, y, z));
    if (!b) return null;
    if (b.boundingBox === 'block') return y + 1;
  }
  return null;
}

/**
 * Short hops toward `target`, each to the ground HOP blocks along the line. One long path over the End's broken
 * terrain made the pathfinder think past its limit and stop (the dragon fight stalled 37 blocks short of the centre);
 * a hop is a small search. Stops at the first hop that fails, or when within `range`.
 */
async function hopToward(ctx: SkillContext, target: { x: number; y: number; z: number }, range: number, notes: string[]): Promise<TravelResult | null> {
  const bot = ctx.bot;
  let last: TravelResult | null = null;
  for (let i = 0; i < MAX_HOPS && !ctx.signal.aborted; i++) {
    const p = bot.entity.position;
    const flat = Math.hypot(target.x - p.x, target.z - p.z);
    if (flat <= range) break;
    const k = Math.min(1, HOP / flat);
    const hx = Math.floor(p.x + (target.x - p.x) * k);
    const hz = Math.floor(p.z + (target.z - p.z) * k);
    const hy = flat <= HOP ? target.y : standY(bot, hx, hz, Math.floor(p.y)) ?? Math.floor(p.y);
    // A short stall limit: stood 15 s against a tower, the bot was caught in dragon breath twice.
    last = await travel(ctx, hx + 0.5, hy, hz + 0.5, flat <= HOP ? range : 3, HOP_STALL_MS);
    if (!last.ok) {
      notes.push(`hop ${i + 1} to ${hx} ${hy} ${hz} failed: ${last.message}`);
      // Something stands on the line (an obsidian tower lies straight between the arrival platform and the centre):
      // step to one side of it, then the other, and carry on from there.
      let around = false;
      for (const side of [1, -1]) {
        const q = bot.entity.position;
        const ux = (target.x - q.x) / (Math.hypot(target.x - q.x, target.z - q.z) || 1);
        const uz = (target.z - q.z) / (Math.hypot(target.x - q.x, target.z - q.z) || 1);
        const dx = Math.floor(q.x + ux * 6 - uz * DETOUR * side);
        const dz = Math.floor(q.z + uz * 6 + ux * DETOUR * side);
        const dy = standY(bot, dx, dz, Math.floor(q.y)) ?? Math.floor(q.y);
        const r = await travel(ctx, dx + 0.5, dy, dz + 0.5, 3, HOP_STALL_MS);
        notes.push(`detour ${side > 0 ? 'left' : 'right'} to ${dx} ${dy} ${dz}: ${r.ok ? 'ok' : r.message}`);
        if (r.ok) {
          around = true;
          break;
        }
      }
      if (!around) return last;
    }
  }
  if (last) notes.push(`hopped to ${fmt(bot.entity.position)}`);
  return last;
}

export const goToSkill: SkillDefinition<GoToArgs> = {
  name: 'go_to',
  summary: 'go_to {x, y, z, range?=1} or {place, range?}: walk (pathfinding around obstacles, any distance) to within `range` blocks of a point, or of a place named with remember_place.',
  args: Args,
  check(ctx, args) {
    if (!(ctx.bot as any).pathfinder) return { ok: false, cause: 'unknown', message: 'The pathfinder is not available.' };
    if (!ctx.bot.entity) return { ok: false, cause: 'unknown', message: 'The bot is not in the world.' };
    const t = targetOf(args);
    if (!t) {
      const known = getPlaces().listNamed().map((p) => p.name);
      return { ok: false, cause: 'invalid_args', message: `I do not know a place called "${normalizeName(args.place ?? '')}".${known.length ? ` Known places: ${known.join(', ')}.` : ' No places are remembered yet.'}`, fix: 'use remember_place first, or give x, y, z' };
    }
    if (Math.abs(t.y) > 400) return { ok: false, cause: 'invalid_args', message: `y=${t.y} is outside the world.` };
    return { ok: true };
  },
  async run(ctx, args): Promise<SkillOutcome> {
    const target = targetOf(args)!;
    const bridged: string[] = [];
    // Shut in under the End's stone at the start (the arrival platform is sealed on some seeds): climb out first. Left
    // to itself, the pathfinder tunnelled 100 blocks sideways at under a block a second.
    if (inEnd(ctx.bot) && !openAbove((x, y, z) => ctx.bot.blockAt(new Vec3(x, y, z)) as any, ctx.bot.entity.position.floored())) {
      const up = await digStairsUp(ctx, target);
      bridged.push(`dug ${up.steps} stair(s) up first (${up.stop}${up.detail ? `: ${up.detail}` : ''})`);
    }
    let t = await walkOrBridge(ctx, target, args.range, bridged);
    // A walk can end at the next gap (the platform, then a dip between islands): bridge and walk again, a few times.
    // A walk can end at the next gap or ledge (the platform, a cliff above it): cross it and walk on, a few times.
    for (let round = 1; !t.ok && round < 4 && inEnd(ctx.bot) && !ctx.signal.aborted; round++) {
      if (needsCrossing(ctx.bot, target)) {
        t = await walkOrBridge(ctx, target, args.range, bridged);
        continue;
      }
      // A long path over broken ground can be past what the pathfinder will think through: try short hops first.
      const hopStart = ctx.bot.entity.position.clone();
      const hop = await hopToward(ctx, target, args.range, bridged);
      if (hop?.ok && distanceLeft(ctx.bot, target.x, target.y, target.z) <= args.range + 1) {
        t = hop;
        break;
      }
      if (hopStart.distanceTo(ctx.bot.entity.position) >= 4) {
        t = await travel(ctx, target.x, target.y, target.z, args.range);
        continue;
      }
      // Shut in under solid ground (the platform sealed in end stone, or a tunnel the pathfinder dug and left): dig a
      // staircase up and out toward the target, then walk on.
      const feet = ctx.bot.entity.position.floored();
      if (!openAbove((x, y, z) => ctx.bot.blockAt(new Vec3(x, y, z)) as any, feet)) {
        const up = await digStairsUp(ctx, target);
        bridged.push(`dug ${up.steps} stair(s) up (${up.stop}${up.detail ? `: ${up.detail}` : ''})`);
        if (up.steps > 0) {
          t = await travel(ctx, target.x, target.y, target.z, args.range);
          continue;
        }
      }
      // The pathfinder gave up with no gap in sight (it will not plan across even 3 blocks of void, so it stops on the
      // slope short of one): walk the straight line to the gap, cross it, and walk on (phase8_end_walk, seed 42).
      const pos = ctx.bot.entity.position.clone();
      const b = await bridgeToward(ctx, target, 160, true);
      bridged.push(`walked the line ${pos.distanceTo(ctx.bot.entity.position).toFixed(0)} blocks, bridged ${b.placed}${b.drops ? `, dropped ${b.drops} time(s)` : ''} (${b.stop})`);
      if (b.stop !== 'clear' && pos.distanceTo(ctx.bot.entity.position) < 1) break;
      t = await travel(ctx, target.x, target.y, target.z, args.range);
    }
    const evidence = [`start ${t.start}`, `end ${t.end}`, `distance left ${t.left}`, ...bridged];
    if (!t.ok && inEnd(ctx.bot)) evidence.push(`terrain ahead: ${terrainAhead(ctx.bot, target)}`);
    if (bridged.some((b) => /no blocks/.test(b)) && !t.ok) {
      return { status: 'failed', cause: 'missing_item', message: `The way crosses the void and the bot has no blocks left to bridge with. ${t.message}`, evidence, fix: 'bring cobblestone or end stone to bridge with' };
    }
    if (t.ok) return { status: 'done', message: `Arrived at ${t.end} (${t.left} blocks from the target).`, evidence };
    return {
      status: t.cause === 'interrupted' ? 'interrupted' : 'failed',
      cause: t.cause ?? 'unknown',
      message: t.message,
      evidence,
      fix: t.cause === 'unreachable' ? 'pick a different target, or clear or bridge the way' : undefined,
    };
  },
};
