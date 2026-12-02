import { z } from 'zod';
import type { Bot } from 'mineflayer';
import { equipItem } from './equip.js';
import { Precondition, SkillContext, SkillDefinition, SkillOutcome } from './contract.js';
import { travel } from './go_to.js';
import { bagCounts } from './store.js';
import { sleep } from './world.js';

/**
 * locate_stronghold: throws two `ender_eye`s from two spaced spots, tracks each spawned
 * `eye_of_ender` entity's actual world-space displacement `(dx, dz)` (avoiding yaw sign conventions),
 * and intersects the two rays to estimate the stronghold `(x, z)`.
 */

const Args = z.object({
  baseline: z.number().int().min(20).max(96).default(36),
});
type LocateArgs = z.infer<typeof Args>;

export interface Ray2D {
  x: number;
  z: number;
  dx: number;
  dz: number;
}

/** Intersects two forward 2D rays `p1 + t1*d1 = p2 + t2*d2`; returns null if parallel or behind either ray. */
export function intersectRays(r1: Ray2D, r2: Ray2D): { x: number; z: number } | null {
  const det = r1.dx * (-r2.dz) - r1.dz * (-r2.dx);
  if (Math.abs(det) < 1e-6) return null;
  const bx = r2.x - r1.x;
  const bz = r2.z - r1.z;
  const t1 = (bx * (-r2.dz) - bz * (-r2.dx)) / det;
  const t2 = (r1.dx * bz - r1.dz * bx) / det;
  if (t1 <= 0 || t2 <= 0) return null;
  return { x: Math.round(r1.x + t1 * r1.dx), z: Math.round(r1.z + t1 * r1.dz) };
}

async function throwAndTrackEye(bot: Bot, signal: AbortSignal): Promise<Ray2D | null> {
  if (await equipItem(bot, 'ender_eye', 'hand')) return null;
  const start = bot.entity.position.clone();
  const known = new Set(Object.keys(bot.entities ?? {}));
  bot.activateItem();
  let eye: any = null;
  for (let i = 0; i < 20 && !signal.aborted; i++) {
    await sleep(50);
    for (const [id, e] of Object.entries(bot.entities ?? {})) {
      if (known.has(id)) continue;
      if ((e as any)?.name === 'eye_of_ender' || (e as any)?.name === 'ender_eye') {
        eye = e;
        break;
      }
    }
    if (eye) break;
  }
  if (!eye) return null;
  const p0 = eye.position.clone();
  let pLast = p0.clone();
  for (let i = 0; i < 24 && !signal.aborted && eye.isValid !== false; i++) {
    await sleep(75);
    if (eye.position) pLast = eye.position.clone();
  }
  const dx = pLast.x - p0.x;
  const dz = pLast.z - p0.z;
  if (Math.hypot(dx, dz) < 0.25) return null;
  return { x: start.x, z: start.z, dx, dz };
}

function evaluate(bot: Bot): Precondition {
  if ((bagCounts(bot).ender_eye ?? 0) < 2) {
    return { ok: false, cause: 'missing_item', message: `Need at least 2 ender_eye to triangulate (have ${bagCounts(bot).ender_eye ?? 0}).`, fix: 'craft ender_eye' };
  }
  return { ok: true };
}

export const locateStrongholdSkill: SkillDefinition<LocateArgs> = {
  name: 'locate_stronghold',
  summary: 'locate_stronghold {baseline?=36}: throw two ender_eye from spaced points and triangulate the stronghold (x, z) from their world flight paths.',
  args: Args,
  check(ctx) {
    return evaluate(ctx.bot);
  },
  async run(ctx, args): Promise<SkillOutcome> {
    const bot = ctx.bot;
    const pre = evaluate(bot);
    if (!pre.ok) return { status: 'failed', cause: pre.cause, message: pre.message, fix: pre.fix, evidence: [] };
    const evidence: string[] = [];

    const r1 = await throwAndTrackEye(bot, ctx.signal);
    if (!r1) return { status: 'failed', cause: 'no_progress', message: 'Could not observe the first eye of ender flight.', evidence };
    evidence.push(`ray1 from (${r1.x.toFixed(0)},${r1.z.toFixed(0)}) dir (${r1.dx.toFixed(1)},${r1.dz.toFixed(1)})`);

    // Walk perpendicular to the first ray for a wide baseline.
    const len = Math.hypot(r1.dx, r1.dz);
    const px = (-r1.dz / len) * args.baseline;
    const pz = (r1.dx / len) * args.baseline;
    const me = bot.entity.position;
    await travel(ctx, Math.round(me.x + px), Math.round(me.y), Math.round(me.z + pz), 3);

    const r2 = await throwAndTrackEye(bot, ctx.signal);
    if (!r2) return { status: 'partial', cause: 'no_progress', message: 'Tracked the first eye, but could not observe the second eye.', evidence };
    evidence.push(`ray2 from (${r2.x.toFixed(0)},${r2.z.toFixed(0)}) dir (${r2.dx.toFixed(1)},${r2.dz.toFixed(1)})`);

    const hit = intersectRays(r1, r2);
    if (!hit) {
      return { status: 'partial', cause: 'no_progress', message: 'The two eye flights were nearly parallel; move further sideways and try again.', evidence };
    }
    evidence.push(`estimated stronghold at ${hit.x}, ${hit.z}`);
    return { status: 'done', message: `Estimated stronghold near x=${hit.x}, z=${hit.z}.`, evidence };
  },
};
