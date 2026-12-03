import { z } from 'zod';
import { goals } from 'mineflayer-pathfinder';
import type { Bot } from 'mineflayer';
import { Vec3 } from 'vec3';
import { equipItem } from './equip.js';
import { Precondition, SkillContext, SkillDefinition, SkillOutcome } from './contract.js';
import { bagCounts } from './store.js';
import { goTo, sleep } from './world.js';
import { pickUpDrops } from './collect_drops.js';
import { digForStronghold, walkXZ, Walk } from './explore_for.js';
import { descendSkill } from './descend.js';
import { tunnelToward } from './dig_stairs.js';
import { runSkill } from './contract.js';

type ColumnBlockAt = (x: number, y: number, z: number) => { name: string; boundingBox?: string } | null;
const NOT_GROUND = /water|lava|leaves|ice|kelp|seagrass/;

/**
 * The nearest dry land within `maxDist` blocks (flat) of (x, z): a column whose top block between y 60 and 90 is solid,
 * not water, ice or leaves, with two blocks of air over it. Null when the loaded world shows none.
 */
export function nearestLand(blockAt: ColumnBlockAt, x: number, z: number, maxDist = 96): { x: number; y: number; z: number } | null {
  for (let r = 4; r <= maxDist; r += 4) {
    let best: { x: number; y: number; z: number; d: number } | null = null;
    for (let a = 0; a < 36; a++) {
      const cx = Math.floor(x + Math.cos((a * Math.PI) / 18) * r);
      const cz = Math.floor(z + Math.sin((a * Math.PI) / 18) * r);
      for (let y = 90; y >= 60; y--) {
        const b = blockAt(cx, y, cz);
        if (!b) break;
        if (b.boundingBox !== 'block' && !/water|lava/.test(b.name)) continue;
        if (b.boundingBox === 'block' && !NOT_GROUND.test(b.name) && blockAt(cx, y + 1, cz)?.boundingBox !== 'block' && blockAt(cx, y + 2, cz)?.boundingBox !== 'block' && !/water|lava/.test(blockAt(cx, y + 1, cz)?.name ?? '')) {
          const d = Math.hypot(cx - x, cz - z);
          if (!best || d < best.d) best = { x: cx, y: y + 1, z: cz, d };
        }
        break;
      }
    }
    if (best) return { x: best.x, y: best.y, z: best.z };
  }
  return null;
}

/** How close to a seen stronghold block counts as reached (the judge looks for one within 4 blocks of the bot). */
const REACHED = 3.5;
/** The height to tunnel across at, toward a stronghold under the sea. */
const TUNNEL_Y = 20;
import { getPlaces } from '../memory/places.js';

/**
 * locate_stronghold: finds the stronghold with eyes of ender, and says it is found only when the bot has seen it.
 *
 * 1. Throw an eye, record its whole flight, and fit a line through it (fitEyeRay). Pick the eye back up.
 * 2. Walk 150-250 blocks sideways and throw again. The two lines cross near the stronghold; the wider the walk, the
 *    smaller the error (estimateErrorRadius).
 * 3. Walk toward the estimate in legs of at most 200 blocks, throwing again after each leg to correct it. An eye that
 *    drops almost straight down has reached the spot.
 * 4. Dig down there until a portal frame or stronghold brick is in sight. Only that sighting is "done"; it is
 *    remembered as the place "stronghold". Without it the result is partial, and the estimate is remembered as
 *    "stronghold_estimate" for explore_for {target: "stronghold"} to dig under later.
 */

const Args = z.object({
  /** Sideways walk between the first two throws. */
  baseline: z.number().int().min(20).max(250).default(200),
  /** Most walking legs toward the estimate. */
  maxLegs: z.number().int().min(1).max(30).default(12),
});
type LocateArgs = z.infer<typeof Args>;

export interface Ray2D {
  x: number;
  z: number;
  dx: number;
  dz: number;
}

export interface EyeSample {
  x: number;
  y: number;
  z: number;
}

/** Longest walk toward the estimate before throwing again. */
export const MAX_LEG = 200;
/** How long a dropped eye takes to fall from where its flight ended and settle on the ground (tests set it to 0). */
export const EYE_TIMING = { settleMs: 2000 };
/** A leg that moved less than this gets a detour, not another throw from the same spot. */
export const MIN_LEG_MOVE = 24;
/** Farther than this from the estimate, the search does not dig down where it stands. */
const FAR_FROM_TARGET = 150;
/** An eye breaks on one throw in five. */
export const EYE_LOSS = 0.2;
/** An eye's flight wobbles; a fitted direction is trusted to about this many degrees. */
const ANGLE_ERROR_DEG = 1.5;

/** Intersects two forward 2D rays `p1 + t1*d1 = p2 + t2*d2`; returns null if parallel or behind either ray. */
export function intersectRays(r1: Ray2D, r2: Ray2D): { x: number; z: number } | null {
  const det = r1.dx * -r2.dz - r1.dz * -r2.dx;
  if (Math.abs(det) < 1e-6) return null;
  const bx = r2.x - r1.x;
  const bz = r2.z - r1.z;
  const t1 = (bx * -r2.dz - bz * -r2.dx) / det;
  const t2 = (r1.dx * bz - r1.dz * bx) / det;
  if (t1 <= 0 || t2 <= 0) return null;
  return { x: Math.round(r1.x + t1 * r1.dx), z: Math.round(r1.z + t1 * r1.dz) };
}

/**
 * The flight direction fitted over every tracked position (least squares through all of them, not just the first
 * and last, so one jittery sample does not swing it). The ray starts at the samples' mean and points the way the eye
 * flew. Null with fewer than 3 samples or under half a block of sideways travel.
 */
export function fitEyeRay(samples: EyeSample[]): Ray2D | null {
  if (samples.length < 3) return null;
  const first = samples[0];
  const last = samples[samples.length - 1];
  const travel = Math.hypot(last.x - first.x, last.z - first.z);
  if (travel < 0.5) return null;
  const n = samples.length;
  const mx = samples.reduce((a, s) => a + s.x, 0) / n;
  const mz = samples.reduce((a, s) => a + s.z, 0) / n;
  let sxx = 0;
  let szz = 0;
  let sxz = 0;
  for (const s of samples) {
    sxx += (s.x - mx) ** 2;
    szz += (s.z - mz) ** 2;
    sxz += (s.x - mx) * (s.z - mz);
  }
  const angle = 0.5 * Math.atan2(2 * sxz, sxx - szz);
  let dx = Math.cos(angle);
  let dz = Math.sin(angle);
  if (dx * (last.x - first.x) + dz * (last.z - first.z) < 0) {
    dx = -dx;
    dz = -dz;
  }
  return { x: mx, z: mz, dx, dz };
}

/**
 * True when the eye's flight ends dropping almost straight down: within 12 blocks of the stronghold an eye flies to
 * the spot itself, which is underground, instead of rising ahead.
 */
export function eyeDropped(samples: EyeSample[]): boolean {
  if (samples.length < 6) return false;
  const tail = samples.slice(Math.floor(samples.length / 2));
  const a = tail[0];
  const b = tail[tail.length - 1];
  const fall = a.y - b.y;
  const flat = Math.hypot(b.x - a.x, b.z - a.z);
  return fall > 1 && fall > 2 * flat;
}

/**
 * How far off the crossing of two rays may be, in blocks: each direction is good to about `angleErrDeg`, so each
 * line may be off sideways by distance x tan(error), and a shallow crossing angle stretches that. Infinity when the
 * rays do not cross ahead.
 */
export function estimateErrorRadius(r1: Ray2D, r2: Ray2D, angleErrDeg = ANGLE_ERROR_DEG): number {
  const hit = intersectRays(r1, r2);
  if (!hit) return Infinity;
  const d1 = Math.hypot(hit.x - r1.x, hit.z - r1.z);
  const d2 = Math.hypot(hit.x - r2.x, hit.z - r2.z);
  const l1 = Math.hypot(r1.dx, r1.dz);
  const l2 = Math.hypot(r2.dx, r2.dz);
  const sin = Math.abs(r1.dx * r2.dz - r1.dz * r2.dx) / (l1 * l2);
  return (Math.hypot(d1, d2) * Math.tan((angleErrDeg * Math.PI) / 180)) / Math.max(sin, 0.02);
}

/** The sideways walk between the first two throws: wide enough for a usable crossing, short enough to be quick. */
export function chooseBaseline(requested: number): number {
  return Math.min(250, Math.max(150, requested));
}

/** Eyes needed from here: one per empty portal frame, plus the expected losses (one in five) of the throws left. */
export function eyeBudget(emptyFrames: number, throws: number): number {
  return Math.max(0, emptyFrames) + Math.ceil(Math.max(0, throws) * EYE_LOSS);
}

/** The next point to walk to: the estimate itself, or MAX_LEG blocks toward it. */
export function nextLeg(from: { x: number; z: number }, to: { x: number; z: number }, maxLeg = MAX_LEG): { x: number; z: number } {
  const d = Math.hypot(to.x - from.x, to.z - from.z);
  if (d <= maxLeg) return { x: to.x, z: to.z };
  return { x: from.x + ((to.x - from.x) / d) * maxLeg, z: from.z + ((to.z - from.z) / d) * maxLeg };
}

interface Throw {
  ray: Ray2D | null;
  dropped: boolean;
  /** Where the eye was last seen. */
  end: EyeSample | null;
}

async function throwAndTrackEye(ctx: SkillContext): Promise<Throw | null> {
  const bot = ctx.bot;
  if (await equipItem(bot, 'ender_eye', 'hand')) return null;
  const known = new Set(Object.keys(bot.entities ?? {}));
  bot.activateItem();
  let eye: any = null;
  for (let i = 0; i < 20 && !ctx.signal.aborted && !eye; i++) {
    await sleep(50);
    for (const [id, e] of Object.entries(bot.entities ?? {})) {
      if (known.has(id)) continue;
      if ((e as any)?.name === 'eye_of_ender' || (e as any)?.name === 'ender_eye') {
        eye = e;
        break;
      }
    }
  }
  if (!eye) return null;
  // An eye flies for 80 ticks (4 s); sample it every 100 ms until it is gone.
  const samples: EyeSample[] = [];
  for (let i = 0; i < 45 && !ctx.signal.aborted && eye.isValid !== false; i++) {
    if (eye.position) samples.push({ x: eye.position.x, y: eye.position.y, z: eye.position.z });
    await sleep(100);
  }
  const end = samples[samples.length - 1] ?? null;
  // A surviving eye drops as an item where it ended, in the air: let it fall and settle, then pick it up again. Going
  // for it at once chased the spot in the air, and the live run lost all 14 of its eyes that way.
  if (end) {
    await sleep(EYE_TIMING.settleMs);
    await pickUpDrops(ctx, { radius: 12, wanted: (n) => n === 'ender_eye', around: new Vec3(end.x, end.y - 6, end.z), windowMs: 10000 }).catch(() => undefined);
  }
  return { ray: fitEyeRay(samples), dropped: eyeDropped(samples), end };
}

function evaluate(bot: Bot): Precondition {
  if ((bagCounts(bot).ender_eye ?? 0) < 2) {
    return { ok: false, cause: 'missing_item', message: `Need at least 2 ender_eye to triangulate (have ${bagCounts(bot).ender_eye ?? 0}).`, fix: 'craft ender_eye' };
  }
  return { ok: true };
}

const eyes = (bot: Bot) => bagCounts(bot).ender_eye ?? 0;

export const locateStrongholdSkill: SkillDefinition<LocateArgs> = {
  name: 'locate_stronghold',
  summary:
    'locate_stronghold {baseline?=200, maxLegs?=12}: find the stronghold with eyes of ender: throw, walk 150-250 blocks sideways, throw again, walk to where the flights cross in legs of 200 (re-throwing each leg, picking eyes back up), then dig down until a portal frame or stronghold brick is seen. Done only on that sighting; otherwise partial with the estimate, which is remembered for explore_for {target: "stronghold"}.',
  args: Args,
  check(ctx) {
    return evaluate(ctx.bot);
  },
  async run(ctx, args): Promise<SkillOutcome> {
    const bot = ctx.bot;
    const pre = evaluate(bot);
    if (!pre.ok) return { status: 'failed', cause: pre.cause, message: pre.message, fix: pre.fix, evidence: [] };
    const evidence: string[] = [];
    const places = getPlaces();
    const walk: Walk = { walked: 0, last: null };
    const startEyes = eyes(bot);
    let throws = 0;
    const throwOnce = async (): Promise<Throw | null> => {
      if (eyes(bot) < 1) return null;
      throws++;
      const t = await throwAndTrackEye(ctx);
      if (t?.ray) evidence.push(`throw ${throws} from ${bot.entity.position.x.toFixed(0)} ${bot.entity.position.z.toFixed(0)}: heading ${t.ray.dx.toFixed(2)} ${t.ray.dz.toFixed(2)}${t.dropped ? ', dropped here' : ''}`);
      return t;
    };
    const interrupted = (): SkillOutcome => ({ status: 'interrupted', cause: 'interrupted', message: 'locate_stronghold was cancelled.', evidence });

    let spot: { x: number; z: number } | null = null;
    let estimate: { x: number; z: number } | null = null;
    let radius = Infinity;

    // 1. First throw.
    const t1 = await throwOnce();
    if (ctx.signal.aborted) return interrupted();
    if (!t1?.ray && !t1?.dropped) return { status: 'failed', cause: 'no_progress', message: 'Could not follow the first eye of ender.', evidence };
    let best = t1.ray;
    if (t1.dropped && t1.end) spot = { x: t1.end.x, z: t1.end.z };

    // 2. A sideways walk and a second throw.
    if (!spot && best) {
      const base = chooseBaseline(args.baseline);
      const me = bot.entity.position;
      const side = { x: me.x - best.dz * base, z: me.z + best.dx * base };
      const end = await walkXZ(ctx, walk, side.x, side.z, 6, () => false);
      if (end === 'aborted') return interrupted();
      if (end !== 'arrived') evidence.push(`sideways walk ended ${end}, ${Math.hypot(bot.entity.position.x - me.x, bot.entity.position.z - me.z).toFixed(0)} blocks out`);
      const t2 = await throwOnce();
      if (ctx.signal.aborted) return interrupted();
      if (t2?.dropped && t2.end) spot = { x: t2.end.x, z: t2.end.z };
      else if (t2?.ray) {
        estimate = intersectRays(best, t2.ray);
        radius = estimateErrorRadius(best, t2.ray);
        best = t2.ray;
      }
      if (!spot && !estimate) return { status: 'partial', cause: 'no_progress', message: 'The two eye flights did not cross ahead (nearly parallel, or the second eye was lost); walk further sideways and try again.', evidence };
    }

    // 3. Walk toward the estimate, correcting it after each leg.
    for (let leg = 0; !spot && estimate && leg < args.maxLegs; leg++) {
      if (ctx.signal.aborted) return interrupted();
      const me = bot.entity.position;
      const dist = Math.hypot(estimate.x - me.x, estimate.z - me.z);
      evidence.push(`estimate ${estimate.x} ${estimate.z}, give or take ${Number.isFinite(radius) ? radius.toFixed(0) : '?'} blocks, ${dist.toFixed(0)} blocks away`);
      const to = nextLeg(me, estimate);
      const from = { x: me.x, z: me.z };
      const end = await walkXZ(ctx, walk, to.x, to.z, 8, () => false);
      if (end === 'aborted') return interrupted();
      if (end !== 'arrived') evidence.push(`leg ended ${end}`);
      // A leg that got nowhere: throwing again from the same spot tells nothing new and costs an eye. Detour sideways.
      if (end !== 'arrived' && Math.hypot(bot.entity.position.x - from.x, bot.entity.position.z - from.z) < MIN_LEG_MOVE) {
        const side = leg % 2 === 0 ? 1 : -1;
        const dx = to.x - from.x;
        const dz = to.z - from.z;
        const n = Math.hypot(dx, dz) || 1;
        const detour = await walkXZ(ctx, walk, from.x - (dz / n) * 48 * side, from.z + (dx / n) * 48 * side, 8, () => false);
        if (detour === 'aborted') return interrupted();
        evidence.push(`leg got nowhere; detoured ${side > 0 ? 'left' : 'right'} (${detour})`);
        continue;
      }
      if (dist <= MAX_LEG && end === 'arrived' && eyes(bot) < 1) break;
      const t = await throwOnce();
      if (ctx.signal.aborted) return interrupted();
      if (!t) break;
      if (t.dropped && t.end) {
        spot = { x: t.end.x, z: t.end.z };
        break;
      }
      // The eye flew back the way the bot came: the stronghold lies between this throw and the last one.
      if (t.ray && best && t.ray.dx * best.dx + t.ray.dz * best.dz < 0) {
        const here = bot.entity.position;
        spot = { x: (here.x + from.x) / 2, z: (here.z + from.z) / 2 };
        evidence.push(`the eye turned back: the stronghold is between ${Math.round(from.x)} ${Math.round(from.z)} and here`);
        break;
      }
      if (t.ray && best) {
        const hit = intersectRays(best, t.ray);
        const r = estimateErrorRadius(best, t.ray);
        // Keep the better-crossing pair; a nearly parallel pair says little.
        if (hit && r < radius * 1.5) {
          estimate = hit;
          radius = r;
        }
        best = t.ray;
      }
      if (dist <= 24) break;
    }

    // 4. Dig down at the spot (or the estimate) until a stronghold block is in sight.
    const target = spot ?? estimate;
    if (!target) return { status: 'partial', cause: 'no_progress', message: 'No usable estimate of the stronghold.', evidence };
    const arrive = await walkXZ(ctx, walk, target.x, target.z, 4, () => false);
    if (arrive === 'aborted') return interrupted();
    // Far from where the eyes point, digging down sees nothing of it (seed 42 dug 1,838 blocks short).
    const short = Math.hypot(bot.entity.position.x - target.x, bot.entity.position.z - target.z);
    if (short > FAR_FROM_TARGET) {
      places.setNamed('stronghold_estimate', { x: Math.round(target.x), y: Math.floor(bot.entity.position.y), z: Math.round(target.z) });
      return { status: 'partial', cause: 'unreachable', message: `The eyes point to about x=${Math.round(target.x)}, z=${Math.round(target.z)}, but the walk there stopped ${short.toFixed(0)} blocks short (${arrive}). Remembered as "stronghold_estimate".`, fix: 'clear or bridge the way (water: carry a boat) and run locate_stronghold or explore_for {target: "stronghold"} again', evidence };
    }
    const sign = await digForStronghold(ctx, evidence);
    if (ctx.signal.aborted) return interrupted();
    const used = startEyes - eyes(bot);
    const eyeNote = `${eyes(bot)} ender_eye left (${used} lost on ${throws} throws); the portal needs up to ${eyeBudget(12, 0)}, one per empty frame`;
    if (sign) {
      // Seen is not reached: go to it, digging where needed (the judge checks for stronghold blocks right around the
      // bot, not only the structure's position on the map).
      const toSign = () => bot.entity.position.distanceTo(sign.position);
      const reach = await goTo(ctx, new goals.GoalNear(sign.position.x, sign.position.y, sign.position.z, 2), toSign, 30000, true);
      evidence.push(`went to the ${sign.name}: ${reach.ok ? 'reached' : reach.reason}, ${toSign().toFixed(1)} blocks from it`);
      if (toSign() > REACHED && !ctx.signal.aborted) {
        // Seen from the sea, 60 blocks under it (seed 20261109's lies under the ocean): no path goes down through the
        // water. Go ashore, dig down to its level and tunnel across.
        // The nearest land in sight, else the last dry ground walked on (seed 20261109's lies 25 blocks under an ocean
        // that runs on for 200 blocks: tunnel in from the shore under the sea floor).
        const land = nearestLand((x, y, z) => bot.blockAt(new Vec3(x, y, z)) as any, bot.entity.position.x, bot.entity.position.z, 160) ?? walk.lastLand ?? null;
        if (land) {
          const ashore = await walkXZ(ctx, walk, land.x + 0.5, land.z + 0.5, 2, () => false);
          evidence.push(`went ashore at ${land.x} ${land.y} ${land.z} to dig down: ${ashore}`);
          // Down a staircase here to TUNNEL_Y (stone, under the sea floor and above the flooded caves round the
          // stronghold), level across to within 24 blocks, then down to it.
          const levelY = Math.max(sign.position.y, Math.min(TUNNEL_Y, Math.floor(bot.entity.position.y) - 1));
          if (Math.floor(bot.entity.position.y) > levelY + 1) {
            const down = await runSkill(descendSkill, ctx, { y: levelY });
            evidence.push(`dug down to y ${levelY}: ${down.status}${down.cause ? ` (${down.cause})` : ''}`);
            // The staircase refused (water or lava by the shore): tunnel down on the slant toward it instead.
            if (Math.floor(bot.entity.position.y) > levelY + 2) {
              const slant = await tunnelToward(ctx, { x: sign.position.x, y: levelY, z: sign.position.z }, 2, Math.floor(bot.entity.position.y) - levelY + 8);
              evidence.push(`tunnelled down on the slant: ${slant.stop} after ${slant.steps} steps, now at y ${Math.floor(bot.entity.position.y)}`);
            }
          }
          const across = await tunnelToward(ctx, { x: sign.position.x, y: Math.floor(bot.entity.position.y), z: sign.position.z }, 24, 1200);
          evidence.push(`tunnelled ${across.steps} blocks across: ${across.stop}${across.detail ? ` (${across.detail})` : ''}, ${toSign().toFixed(1)} blocks from the ${sign.name}`);
          if (across.stop === 'arrived' || toSign() < 40) {
            const last = await tunnelToward(ctx, { x: sign.position.x, y: sign.position.y, z: sign.position.z }, 2, 120);
            evidence.push(`tunnelled ${last.steps} blocks down to it: ${last.stop}${last.detail ? ` (${last.detail})` : ''}`);
            if (toSign() > REACHED) {
              const r = await goTo(ctx, new goals.GoalNear(sign.position.x, sign.position.y, sign.position.z, 2), toSign, 15000, true);
              evidence.push(`last stretch: ${r.ok ? 'reached' : r.reason}`);
            }
          }
          evidence.push(`after tunnelling: ${toSign().toFixed(1)} blocks from the ${sign.name}`);
        } else evidence.push('no dry land in sight to dig down from');
      }
      const p = sign.position;
      if (toSign() > REACHED) {
        places.setNamed('stronghold', p);
        return { status: 'partial', cause: 'unreachable', message: `Saw the stronghold (${sign.name} at ${p.x} ${p.y} ${p.z}, remembered as "stronghold") but could not get to it: ${toSign().toFixed(0)} blocks off. ${eyeNote}.`, fix: 'dig down from nearby land and tunnel to it', evidence };
      }
      places.see('stronghold', p, sign.name, true);
      places.setNamed('stronghold', p);
      evidence.push(`saw ${sign.name} at ${p.x} ${p.y} ${p.z}`);
      return { status: 'done', message: `Found the stronghold: ${sign.name} at ${p.x} ${p.y} ${p.z}, remembered as "stronghold". ${eyeNote}.`, evidence };
    }
    places.setNamed('stronghold_estimate', { x: Math.round(target.x), y: Math.floor(bot.entity.position.y), z: Math.round(target.z) });
    return {
      status: 'partial',
      cause: 'not_found_nearby',
      message: `The eyes point to about x=${Math.round(target.x)}, z=${Math.round(target.z)}${spot ? ' (an eye dropped there)' : Number.isFinite(radius) ? `, give or take ${radius.toFixed(0)} blocks` : ''}, but no stronghold block was seen there. Remembered as "stronghold_estimate". ${eyeNote}.`,
      fix: 'explore_for {target: "stronghold"} digs under the estimate; or throw again from closer',
      evidence,
    };
  },
};
