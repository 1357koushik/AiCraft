import type { Bot } from 'mineflayer';
import { pillarUp } from '../skills/pillar.js';
import { Vec3 } from 'vec3';
import { body } from './body.js';
import { canPreemptReflex } from './state_machine.js';
import { placeBlockWithTimeout } from '../utils/bot_timeout.js';
import { noFloorColumn, BlockAt } from './void_guard.js';
import { FluidBlockAt, fluidAimPoint } from '../skills/fluid_aim.js';
import { besideDrop } from '../skills/world.js';

/**
 * Dragon breath: the lingering purple cloud (an area_effect_cloud) the dragon leaves with its fireball and breathes
 * while perched deals magic damage, which armour does not reduce. The first live dragon fight in full diamond armour
 * went from 20 health to dead in 4 s standing in it, while go_to was stuck beside a tower. This reflex, on in the End
 * only, steps out of a cloud (or away from an incoming dragon fireball) whatever skill holds the body, and never off
 * an edge into the void.
 */

export type Hazard = { kind: 'cloud' | 'fireball'; pos: { x: number; y: number; z: number }; radius: number };

/** Margin beyond a cloud's radius that still counts as in it (the bot's own width, and the cloud growing). */
const CLOUD_MARGIN = 1.2;
/** An incoming dragon fireball this close is stepped away from before it lands. */
const FIREBALL_NEAR = 6;

/** The hazard the bot stands in or under, nearest first, or null. */
export function hazardAt(me: { x: number; y: number; z: number }, hazards: Hazard[]): Hazard | null {
  let best: Hazard | null = null;
  let bestD = Infinity;
  for (const h of hazards) {
    const flat = Math.hypot(h.pos.x - me.x, h.pos.z - me.z);
    const inside = h.kind === 'cloud' ? flat <= h.radius + CLOUD_MARGIN && Math.abs(h.pos.y - me.y) <= 3 : Math.hypot(flat, h.pos.y - me.y) <= FIREBALL_NEAR;
    if (inside && flat < bestD) {
      best = h;
      bestD = flat;
    }
  }
  return best;
}

/** Count of the 8 surrounding columns around (x, y, z) that drop 4+ blocks or contain lava/fire. */
export function rimDropCount(blockAt: BlockAt, x: number, y: number, z: number): number {
  const solid = (bx: number, by: number, bz: number) => (blockAt(bx, by, bz) as any)?.boundingBox === 'block';
  const hazard = (bx: number, by: number, bz: number) => /lava|fire/.test((blockAt(bx, by, bz) as any)?.name ?? '');
  let drops = 0;
  for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1], [1, 1], [1, -1], [-1, 1], [-1, -1]]) {
    const nx = x + dx;
    const nz = z + dz;
    if (hazard(nx, y, nz) || hazard(nx, y - 1, nz) || [1, 2, 3, 4].every((k) => !solid(nx, y - k, nz))) drops++;
  }
  return drops;
}

/**
 * Picks an adjacent solid-floor cell with strictly fewer surrounding drops (including a 1-block climb out of a crater),
 * or null when not beside a drop or no safer adjacent cell exists (seed 7 ghast blast off y=81 bridge tip).
 */
export function pickSaferRimCell(blockAt: BlockAt, feet: { x: number; y: number; z: number }): { x: number; y: number; z: number } | null {
  const curDrops = rimDropCount(blockAt, feet.x, feet.y, feet.z);
  if (curDrops === 0) return null;
  const solid = (bx: number, by: number, bz: number) => (blockAt(bx, by, bz) as any)?.boundingBox === 'block';
  const open = (bx: number, by: number, bz: number) => !solid(bx, by, bz) && !solid(bx, by + 1, bz) && !/lava|fire/.test((blockAt(bx, by, bz) as any)?.name ?? '');
  let best: { x: number; y: number; z: number; drops: number; dy: number; diag: number } | null = null;
  for (const dy of [0, 1]) {
    if (dy === 1 && solid(feet.x, feet.y + 2, feet.z)) continue;
    for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1], [1, 1], [1, -1], [-1, 1], [-1, -1]]) {
      const cx = feet.x + dx;
      const cy = feet.y + dy;
      const cz = feet.z + dz;
      if (!solid(cx, cy - 1, cz) || !open(cx, cy, cz)) continue;
      if (dx !== 0 && dz !== 0) {
        if (!solid(feet.x + dx, cy - 1, feet.z) || !open(feet.x + dx, cy, feet.z)) continue;
        if (!solid(feet.x, cy - 1, feet.z + dz) || !open(feet.x, cy, feet.z + dz)) continue;
      }
      const drops = rimDropCount(blockAt, cx, cy, cz);
      if (drops >= curDrops) continue;
      const diag = dx !== 0 && dz !== 0 ? 1 : 0;
      if (!best || drops < best.drops || (drops === best.drops && (diag < best.diag || (diag === best.diag && dy < best.dy)))) {
        best = { x: cx, y: cy, z: cz, drops, dy, diag };
      }
    }
  }
  return best ? { x: best.x, y: best.y, z: best.z } : null;
}

/**
 * When trapped beside a drop facing a charging ghast (explosion knockback ignores shield and sneak),
 * picks a cardinal cell between the bot and the ghast where placing a blast-resistant block gives immediate cover.
 */
export function pickGhastCoverCell(
  blockAt: BlockAt,
  feet: { x: number; y: number; z: number },
  ghastPos: { x: number; z: number },
): { anchor: { x: number; y: number; z: number }; target: { x: number; y: number; z: number } } | null {
  const solid = (x: number, y: number, z: number) => blockAt(x, y, z)?.boundingBox === 'block';
  const open = (x: number, y: number, z: number) => !solid(x, y, z);
  const gx = ghastPos.x - (feet.x + 0.5);
  const gz = ghastPos.z - (feet.z + 0.5);
  const gLen = Math.hypot(gx, gz) || 1;
  const ux = gx / gLen;
  const uz = gz / gLen;
  const dirs = ([[1, 0], [-1, 0], [0, 1], [0, -1]] as Array<[number, number]>)
    .map(([dx, dz]) => ({ dx, dz, dot: dx * ux + dz * uz }))
    .filter((d) => d.dot > 0.2)
    .sort((a, b) => b.dot - a.dot);
  for (const { dx, dz } of dirs) {
    const cx = feet.x + dx;
    const cz = feet.z + dz;
    const fy = feet.y;
    if (solid(cx, fy, cz) && open(cx, fy + 1, cz)) {
      return { anchor: { x: cx, y: fy, z: cz }, target: { x: cx, y: fy + 1, z: cz } };
    }
    if (open(cx, fy, cz) && solid(cx, fy - 1, cz)) {
      return { anchor: { x: cx, y: fy - 1, z: cz }, target: { x: cx, y: fy, z: cz } };
    }
  }
  return null;
}

/** Never sprint/sidestep a ghast fireball when beside a drop (narrow bridge/rim): stay crouched and shield/deflect instead. */
export function shouldSidestepFireball(atRim: boolean, hasSafeFloor: boolean): boolean {
  return !atRim && hasSafeFloor;
}

/** True when repeated ghast charges at the same local spot should trigger cover + retreat instead of standing still shielding. */
export function shouldRetreatFromGhastBombardment(repeatCount: number, hasSafeStep: boolean): boolean {
  return repeatCount >= 2 && hasSafeStep;
}

/**
 * When still beside a drop facing a charging ghast and no neighbor strictly lowers drop count (e.g. a 1-wide rim),
 * pick an adjacent solid, open cell most perpendicular to the ghast line so the blast does not crater underfoot.
 */
export function pickGhastRimDodge(
  blockAt: BlockAt,
  feet: { x: number; y: number; z: number },
  ghastPos: { x: number; z: number },
): { x: number; y: number; z: number } | null {
  const solid = (x: number, y: number, z: number) => blockAt(x, y, z)?.boundingBox === 'block';
  const open = (x: number, y: number, z: number) => !solid(x, y, z) && !solid(x, y + 1, z);
  const gx = ghastPos.x - (feet.x + 0.5);
  const gz = ghastPos.z - (feet.z + 0.5);
  const gLen = Math.hypot(gx, gz) || 1;
  const ux = gx / gLen;
  const uz = gz / gLen;

  let best: { x: number; y: number; z: number; drops: number; perp: number } | null = null;
  for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
    const cx = feet.x + dx;
    const cz = feet.z + dz;
    const cy = feet.y;
    if (!solid(cx, cy - 1, cz) || !open(cx, cy, cz)) continue;
    const drops = rimDropCount(blockAt, cx, cy, cz);
    const perp = 1 - Math.abs(dx * ux + dz * uz);
    if (!best || drops < best.drops || (drops === best.drops && perp > best.perp)) {
      best = { x: cx, y: cy, z: cz, drops, perp };
    }
  }
  return best ? { x: best.x, y: best.y, z: best.z } : null;
}

/**
 * The direction to step out: straight away from the hazard, or the nearest turn of it (up to 135 degrees either side)
 * that does not lead over the void. Null when every way out is over the void.
 */
export function escapeHeading(blockAt: BlockAt, me: { x: number; y: number; z: number }, from: { x: number; z: number }): { x: number; z: number } | null {
  let ax = me.x - from.x;
  let az = me.z - from.z;
  const n = Math.hypot(ax, az);
  if (n < 0.05) {
    ax = 1;
    az = 0;
  } else {
    ax /= n;
    az /= n;
  }
  for (const deg of [0, 45, -45, 90, -90, 135, -135]) {
    const r = (deg * Math.PI) / 180;
    const dx = ax * Math.cos(r) - az * Math.sin(r);
    const dz = ax * Math.sin(r) + az * Math.cos(r);
    let safe = true;
    for (const step of [1, 2, 3]) {
      const x = me.x + dx * step;
      const z = me.z + dz * step;
      if (noFloorColumn(blockAt, x, me.y, z)) safe = false;
      // A wall at the feet or the head (a tower) is no way out either: the bot stood running into one in the breath.
      const feet: any = blockAt(Math.floor(x), Math.floor(me.y), Math.floor(z));
      const head: any = blockAt(Math.floor(x), Math.floor(me.y) + 1, Math.floor(z));
      const above: any = blockAt(Math.floor(x), Math.floor(me.y) + 2, Math.floor(z));
      // A one-block step up is fine (the escape jumps it); a wall at the head, or a step with no room above, is not.
      if (step === 1 && (head?.boundingBox === 'block' || (feet?.boundingBox === 'block' && above?.boundingBox === 'block'))) safe = false;
    }
    if (safe) return { x: dx, z: dz };
  }
  return null;
}

const FIRE = /^(fire|soul_fire)$/;

/**
 * Standing in fire (a blaze's fireball lights the ground): the nearest of the eight cells around that has no fire,
 * room for the body and a floor, or null. The blaze arena run burned to death standing in it.
 */
export function fireExit(blockAt: BlockAt, me: { x: number; y: number; z: number }): { x: number; z: number } | null {
  const fx = Math.floor(me.x);
  const fy = Math.floor(me.y);
  const fz = Math.floor(me.z);
  const name = (x: number, y: number, z: number) => (blockAt(x, y, z) as any)?.name ?? 'air';
  if (!FIRE.test(name(fx, fy, fz)) && !FIRE.test(name(fx, fy + 1, fz))) return null;
  const open = (x: number, y: number, z: number) => {
    const b: any = blockAt(x, y, z);
    return !b || (b.boundingBox !== 'block' && !FIRE.test(b.name) && !/lava/.test(b.name));
  };
  for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1], [1, 1], [1, -1], [-1, 1], [-1, -1]]) {
    const x = fx + dx;
    const z = fz + dz;
    if (open(x, fy, z) && open(x, fy + 1, z) && (blockAt(x, fy - 1, z) as any)?.boundingBox === 'block') return { x: x + 0.5 - me.x, z: z + 0.5 - me.z };
  }
  return null;
}

/** True when the entity is on fire (bit 0 of its shared flags, metadata index 0). */
export function isBurning(e: any): boolean {
  const flags = e?.metadata?.[0];
  return typeof flags === 'number' && (flags & 0x01) !== 0;
}

/** A ghast's charging flag (metadata 16, is_charging): it shows the open-mouthed face about a second before firing. */
export function isCharging(e: any): boolean {
  return e?.metadata?.[16] === true;
}

/**
 * Mobs whose hit can throw the bot off a Nether edge, close by: a wither skeleton's knocked seed 20261109 off a
 * fortress edge at y 60 into the lava sea.
 */
const KNOCKERS = /^(wither_skeleton|piglin_brute|hoglin|zoglin|magma_cube|skeleton)$/;

/** True when a blaze is within 20 blocks, a ghast within 48, or a knocking melee mob within 8. */
function rangedNear(bot: Bot): boolean {
  const me = bot.entity.position;
  return (Object.values(bot.entities ?? {}) as any[]).some(
    (e) => e?.position && ((e.name === 'blaze' && e.position.distanceTo(me) <= 20) || (e.name === 'ghast' && e.position.distanceTo(me) <= 48) || (KNOCKERS.test(e.name ?? '') && e.position.distanceTo(me) <= 8)),
  );
}

/** The nearest ghast within 64 blocks charging a fireball, else null. */
function chargingGhast(bot: Bot): any | null {
  const me = bot.entity.position;
  let best: any = null;
  for (const e of Object.values(bot.entities ?? {}) as any[]) {
    if (e?.name !== 'ghast' || !e.position || !isCharging(e)) continue;
    const d = e.position.distanceTo(me);
    if (d <= 64 && (!best || d < best.position.distanceTo(me))) best = e;
  }
  return best;
}

/**
 * True when the ambient rim step-back should step off a Nether ledge; yields while another guard/reflex holds
 * the body (`fight`/`flee`/`eat`/`lava`) so `stepOffRim` does not spin the bot away mid-swing (seed 20261109 magma cube).
 */
export function shouldStepOffRimNow(inNether: boolean, elapsedMs: number, hasRangedNear: boolean, activeReason: string | null, health = 20, activeSkill: string | null = null, bridging = false): boolean {
  if (!inNether || elapsedMs <= 2000 || !hasRangedNear || bridging) return false;
  if (health <= 12 || activeSkill === 'shelter') return false;
  return !activeReason || !/^(fight|flee|eat|lava|drowning|fall|void|cover)$/.test(activeReason);
}

/**
 * True when stepping sideways along unit vector (px, pz) keeps at least 4 blocks of solid, unobstructed floor ahead
 * without any >= 3-block cliff drop or lava/fire hazard, so sidestepping a ghast or dragon fireball cannot run off a
 * Nether cliff or over lava (seed 7 fell from y=76 into y=28 lava when depth=64 saw the lakebed below).
 */
export function safeFireballSidestep(blockAt: BlockAt, me: { x: number; y: number; z: number }, px: number, pz: number, maxDist = 4): boolean {
  const fy = Math.floor(me.y);
  for (const k of [0.5, 1, 1.5, 2, 2.5, 3, 3.5, 4]) {
    if (k > maxDist) break;
    const x = me.x + px * k;
    const z = me.z + pz * k;
    if (noFloorColumn(blockAt, x, me.y, z, 3)) return false;
    const fx = Math.floor(x);
    const fz = Math.floor(z);
    for (let dy = 0; dy <= 3; dy++) {
      const b: any = blockAt(fx, fy - dy, fz);
      if (/lava|fire/.test(b?.name ?? '')) return false;
      if (dy >= 1 && b?.boundingBox === 'block') break;
    }
    const feet: any = blockAt(fx, fy, fz);
    const head: any = blockAt(fx, fy + 1, fz);
    const above: any = blockAt(fx, fy + 2, fz);
    if (/lava|fire/.test(head?.name ?? '')) return false;
    if (k <= 3 && (head?.boundingBox === 'block' || (feet?.boundingBox === 'block' && above?.boundingBox === 'block'))) return false;
  }
  return true;
}

/**
 * A dragon fireball closing on the bot within 24 blocks, as the sideways heading to step out of its line (the side
 * with 4 blocks of clear floor, nearer side first); null when none is coming. `seen` keeps each fireball's last position.
 */
function incomingFireball(bot: Bot, seen: Map<number, Vec3>): { x: number; z: number; ball: any } | null {
  const me = bot.entity.position;
  const blockAt: BlockAt = (x, y, z) => bot.blockAt(new Vec3(x, y, z)) as any;
  let out: { x: number; z: number; ball: any } | null = null;
  const live = new Set<number>();
  for (const e of Object.values(bot.entities ?? {}) as any[]) {
    // A ghast's fireball too: its blast threw seed 7 off a cliff at y 91 into the Nether's lava sea.
    if ((e?.name !== 'dragon_fireball' && e?.name !== 'fireball') || !e.position) continue;
    live.add(e.id);
    const prev = seen.get(e.id);
    seen.set(e.id, e.position.clone());
    if (!prev || out) continue;
    const d = e.position.distanceTo(me);
    if (d > 24 || d >= prev.distanceTo(me)) continue;
    const vx = e.position.x - prev.x;
    const vz = e.position.z - prev.z;
    const n = Math.hypot(vx, vz);
    if (n < 0.01) continue;
    // Across its line, on the side the bot already is, else the other; never into a wall or off a ledge.
    const px = -vz / n;
    const pz = vx / n;
    const side = (me.x - e.position.x) * px + (me.z - e.position.z) * pz >= 0 ? 1 : -1;
    for (const limit of [4, 2]) {
      for (const s of [side, -side]) {
        if (safeFireballSidestep(blockAt, me, px * s, pz * s, limit)) {
          out = { x: px * s, z: pz * s, ball: e };
          break;
        }
      }
      if (out) break;
    }
    // No clear sidestep: still report it, so a shield can block or deflect it.
    if (!out && e.name === 'fireball') out = { x: 0, z: 0, ball: e };
  }
  for (const id of [...seen.keys()]) if (!live.has(id)) seen.delete(id);
  return out;
}

/**
 * The position of the dragon when it flies close to the bot at about its height and is not perched at the centre
 * (beside a perched dragon the fight keeps hitting it, which stills its wings), else null.
 */
export function swoopingDragon(bot: Bot): { x: number; y: number; z: number } | null {
  const me = bot.entity.position;
  for (const e of Object.values(bot.entities ?? {}) as any[]) {
    if (e?.name !== 'ender_dragon' || !e.position) continue;
    const p = e.position;
    const perched = Math.hypot(p.x, p.z) <= 3.5 && p.y <= 72;
    if (perched) return null;
    const flat = Math.hypot(p.x - me.x, p.z - me.z);
    if (flat <= SWOOP_CLEAR && p.y - me.y >= -4 && p.y - me.y <= 8) return p;
  }
  return null;
}

/**
 * A flying, unperched dragon closing on the bot within DIVE_WATCH blocks at about its height, as the sideways heading out
 * of its path (the side with floor, nearer first); null otherwise. `seen` keeps its last position.
 */
export function diveAcross(bot: Bot, seen: { pos: Vec3 | null }): { x: number; z: number } | null {
  const me = bot.entity.position;
  const e: any = Object.values(bot.entities ?? {}).find((x: any) => x?.name === 'ender_dragon' && x.position);
  if (!e) {
    seen.pos = null;
    return null;
  }
  const prev = seen.pos;
  seen.pos = e.position.clone();
  const p = e.position;
  if (!prev || (Math.hypot(p.x, p.z) <= 3.5 && p.y <= 72)) return null;
  const flat = Math.hypot(p.x - me.x, p.z - me.z);
  if (flat > DIVE_WATCH || p.y - me.y < -4 || p.y - me.y > 12 || flat >= Math.hypot(prev.x - me.x, prev.z - me.z)) return null;
  const vx = p.x - prev.x;
  const vz = p.z - prev.z;
  const n = Math.hypot(vx, vz);
  if (n < 0.05) return null;
  const blockAt: BlockAt = (x, y, z) => bot.blockAt(new Vec3(x, y, z)) as any;
  const px = -vz / n;
  const pz = vx / n;
  const side = (me.x - p.x) * px + (me.z - p.z) * pz >= 0 ? 1 : -1;
  for (const s of [side, -side]) if (![1, 2, 3].some((k) => noFloorColumn(blockAt, me.x + px * s * k, me.y, me.z + pz * s * k))) return { x: px * s, z: pz * s };
  return null;
}

/** How far out (flat) a diving dragon is watched. */
const DIVE_WATCH = 22;

/** How close (flat) a flying dragon may come before the bot gets clear of it. */
const SWOOP_CLEAR = 10;

/** Reads the hazards around the bot from its entity list. */
function hazardsOf(bot: Bot): Hazard[] {
  const out: Hazard[] = [];
  for (const e of Object.values(bot.entities ?? {}) as any[]) {
    if (!e?.position || e === bot.entity) continue;
    if (e.name === 'area_effect_cloud') {
      // The cloud's radius is in its metadata; default to the breath cloud's starting size.
      const meta: any[] = e.metadata ?? [];
      const r = typeof meta[8] === 'number' ? meta[8] : 3;
      out.push({ kind: 'cloud', pos: e.position, radius: r });
    } else if (e.name === 'dragon_fireball') out.push({ kind: 'fireball', pos: e.position, radius: 0 });
  }
  return out;
}

/** Installs the breath guard. Returns a function that removes it. */
export function installBreathGuard(bot: Bot, onEvent: (e: { reflex: string; detail: string }) => void = () => undefined): () => void {
  let running = false;
  const blockAt: BlockAt = (x, y, z) => bot.blockAt(new Vec3(x, y, z)) as any;
  const runLease = async <T>(reason: 'fire' | 'breath', fn: () => Promise<T>): Promise<T | undefined> => {
    if (!canPreemptReflex(body.reason, reason)) return undefined;
    running = true;
    body.takeover(reason);
    try {
      return await body.runAsReflex(fn);
    } finally {
      body.release(reason);
      running = false;
    }
  };
  const stepOutOfFire = async (dir: { x: number; z: number }) =>
    runLease('fire', async () => {
      onEvent({ reflex: 'fire', detail: 'standing in fire: stepping out' });
      try {
        try {
          (bot as any).pathfinder?.setGoal?.(null);
        } catch {
          // no pathfinder
        }
        // A drawn bow walks at a fifth of the pace: the ninth live fight stood in the breath "stepping out" for 4 s with
        // the fight's bow still drawn. Let it go first.
        try {
          bot.deactivateItem();
        } catch {
          // nothing in use
        }
        await bot.look(Math.atan2(-dir.x, -dir.z), 0, true);
        bot.setControlState('forward', true);
        const until = Date.now() + 800;
        while (Date.now() < until && fireExit(blockAt, bot.entity.position)) await new Promise((r) => setTimeout(r, 50));
      } finally {
        bot.clearControlStates();
      }
    });
  const putOut = async () =>
    runLease('fire', async () => {
      onEvent({ reflex: 'fire', detail: 'burning: putting it out with the water bucket' });
      try {
        const water = bot.inventory.items().find((i) => i.name === 'water_bucket');
        if (!water) return;
        await bot.equip(water, 'hand');
        await bot.look(bot.entity.yaw, -Math.PI / 2, true);
        bot.activateItem();
        await new Promise((r) => setTimeout(r, 400));
        // Take the water back from the nearest source it can see: straight down took nothing once the water had run off,
        // and stage 3 on seed 7 then had no water bucket to cast obsidian with.
        const blockAt: FluidBlockAt = (x, y, z) => bot.blockAt(new Vec3(x, y, z)) as any;
        for (let tries = 0; tries < 3 && !bot.inventory.items().some((i) => i.name === 'water_bucket'); tries++) {
          const bucket = bot.inventory.items().find((i) => i.name === 'bucket');
          if (!bucket) break;
          const eye = bot.entity.position.offset(0, 1.62, 0);
          const sources = (bot.findBlocks({ matching: (b: any) => b.name === 'water' && (b.metadata ?? 0) === 0, maxDistance: 4, count: 8 }) as Vec3[]).sort((a, b) => a.distanceTo(eye) - b.distanceTo(eye));
          const aim = sources.map((s) => fluidAimPoint(blockAt, eye, s, 'water')).find(Boolean);
          await bot.equip(bucket, 'hand');
          if (aim) await bot.lookAt(aim, true);
          else await bot.look(bot.entity.yaw, -Math.PI / 2, true);
          bot.activateItem();
          await new Promise((r) => setTimeout(r, 300));
        }
      } catch {
        // the next tick tries again
      } finally {
        lastPutOut = Date.now();
      }
    });
  let lastPutOut = 0;
  /** Last seen positions of dragon fireballs, to tell where each is heading. */
  const fireballSeen = new Map<number, Vec3>();
  /** The dragon's last seen position, to tell where it is heading. */
  const dragonSeen: { pos: Vec3 | null } = { pos: null };
  const sidestep = async (dir: { x: number; z: number; ball?: any }) =>
    runLease('breath', async () => {
      const p0 = bot.entity.position;
      const safeAhead = ![0.6, 1.2, 1.8].some((s) => noFloorColumn(blockAt, p0.x + dir.x * s, p0.y, p0.z + dir.z * s, 3));
      if (dir.ball?.name === 'fireball' && !shouldSidestepFireball(besideDrop(bot, p0.floored()), safeAhead)) {
        bot.setControlState('sneak', true);
        return;
      }
      const ballLabel = dir.ball?.name === 'fireball' ? 'ghast fireball' : 'dragon fireball';
      onEvent({ reflex: 'breath', detail: `${ballLabel} heading this way: stepping aside` });
      try {
        try {
          (bot as any).pathfinder?.setGoal?.(null);
          bot.deactivateItem();
        } catch {
          // nothing to stop
        }
        const startPos = bot.entity.position.clone();
        await bot.look(Math.atan2(-dir.x, -dir.z), 0, true);
        bot.setControlState('forward', true);
        bot.setControlState('sprint', true);
        const until = Date.now() + 600;
        while (Date.now() < until) {
          await new Promise((r) => setTimeout(r, 50));
          const p = bot.entity.position;
          if (Math.hypot(p.x - startPos.x, p.z - startPos.z) >= 2.6) break;
          if ([0.6, 1.2, 1.8].some((s) => noFloorColumn(blockAt, p.x + dir.x * s, p.y, p.z + dir.z * s, 3))) {
            if (bot.entity?.onGround && (bot.entity as any).velocity) {
              (bot.entity as any).velocity.x = 0;
              (bot.entity as any).velocity.z = 0;
            }
            break;
          }
          bot.setControlState('jump', (bot.entity as any).isCollidedHorizontally === true);
        }
      } finally {
        bot.clearControlStates();
      }
    });
  /**
   * A ghast's fireball within 4.5 blocks is hit back the way it came: blocked on a shield, it still detonates at
   * the bot, craters netherrack rims and throws the bot (seed 7 fell off y=72 to y=38 after blocking one).
   */
  const deflectAttemptAt = new Map<number, number>();
  const deflect = async (ball: any): Promise<boolean> => {
    const eye = bot.entity.position.offset(0, 1.6, 0);
    const now = Date.now();
    // Fireballs have a 1.0-block hitbox; swinging from <=5.5m every tick (50ms) hits before impact.
    if ((deflectAttemptAt.get(ball.id) ?? 0) + 50 > now || ball.position.distanceTo(eye) > 5.5) return false;
    deflectAttemptAt.set(ball.id, now);
    if (deflectAttemptAt.size > 50) deflectAttemptAt.clear();
    try {
      const dx = ball.position.x - eye.x;
      const dy = ball.position.y - eye.y;
      const dz = ball.position.z - eye.z;
      await bot.look(Math.atan2(-dx, -dz), Math.atan2(dy, Math.hypot(dx, dz)), true);
      try { bot.deactivateItem(); } catch { /* not raised */ }
      bot.attack(ball);
      if ((bot.inventory.slots as any[])[45]?.name === 'shield') bot.activateItem(true);
    } catch {
      // gone already
    }
    return true;
  };
  let lastRimStep = 0;
  let lastRimLogAt = 0;
  const recentRimCells = new Map<string, number>();
  /** A cell next to the bot off the rim (solid floor, open, not itself beside a drop), or null. */
  const offRimCell = (): { x: number; y: number; z: number } | null => {
    const f = bot.entity.position.floored();
    const c = pickSaferRimCell(blockAt, f);
    if (!c) return null;
    const now = Date.now();
    if ((recentRimCells.get(`${c.x},${c.y},${c.z}`) ?? 0) > now) return null;
    return c;
  };
  const stepOffRim = async () => {
    const hasShield = (bot.inventory.slots as any[])?.[45]?.name === 'shield';
    if (hasShield) {
      try { bot.activateItem(true); } catch { /* ignore */ }
    }
    try {
      for (let step = 0; step < 3; step++) {
        const c = offRimCell();
        if (!c) break;
        const f = bot.entity.position.floored();
        const coolUntil = Date.now() + 20000;
        recentRimCells.set(`${f.x},${f.y},${f.z}`, coolUntil);
        if (recentRimCells.size > 32) {
          for (const [k, exp] of recentRimCells) if (exp <= Date.now()) recentRimCells.delete(k);
        }
        if (Date.now() - lastRimLogAt > 6000) {
          lastRimLogAt = Date.now();
          onEvent({ reflex: 'breath', detail: `beside a drop with a mob about: stepping away to ${c.x} ${c.y} ${c.z}` });
        }
        await bot.lookAt(new Vec3(c.x + 0.5, c.y + 1.6, c.z + 0.5), true);
        if (besideDrop(bot, f)) bot.setControlState('sneak', true);
        bot.setControlState('forward', true);
        if (c.y > f.y && !besideDrop(bot, c)) bot.setControlState('jump', true);
        const until = Date.now() + 650;
        while (Date.now() < until && bot.entity.position.floored().distanceTo(new Vec3(c.x, c.y, c.z)) > 0) await new Promise((r) => setTimeout(r, 50));
        bot.clearControlStates();
        // Cool down `c` unconditionally (reached or not) so a 1-wide bridge tip cannot ping-pong onto the same rim cell.
        recentRimCells.set(`${c.x},${c.y},${c.z}`, Date.now() + 20000);
        if (bot.entity.position.floored().distanceTo(new Vec3(c.x, c.y, c.z)) > 0) {
          break;
        }
      }
    } finally {
      if (hasShield) {
        try { bot.deactivateItem(); } catch { /* ignore */ }
      }
    }
  };
  let ghastShieldSpot: Vec3 | null = null;
  let ghastShieldAt = 0;
  let ghastShieldCount = 0;
  let lastGhastLogAt = 0;
  const blockGhast = async (ghast: any) => {
    const dodged = await runLease('breath', async () => {
      const now = Date.now();
      const posNow = bot.entity.position;
      if (ghastShieldSpot && now - ghastShieldAt < 25_000 && posNow.distanceTo(ghastShieldSpot) <= 8) {
        ghastShieldCount++;
      } else {
        ghastShieldSpot = posNow.clone();
        ghastShieldCount = 1;
      }
      ghastShieldAt = now;
      if (now - lastGhastLogAt > 8000) {
        lastGhastLogAt = now;
        onEvent({ reflex: 'breath', detail: 'ghast charging a fireball: shield up facing it' });
      }
      let dodge: { x: number; z: number; ball: any } | null = null;
      try {
        try {
          (bot as any).pathfinder?.setGoal?.(null);
        } catch {
          // nothing to stop
        }
        bot.clearControlStates();
        // Beside a drop, a step away from it first: a blocked fireball still explodes at the bot and throws it, and seed 7
        // went off the same rim into the lava sea that way with the shield up.
        await stepOffRim();
        const rimNow = bot.entity.position.floored();
        const atRim = besideDrop(bot, rimNow);
        if (atRim || ghastShieldCount >= 2) {
          const rimDodge = pickGhastRimDodge(blockAt, rimNow, ghast.position);
          if (shouldRetreatFromGhastBombardment(ghastShieldCount, Boolean(rimDodge)) || (atRim && rimDodge)) {
            onEvent({ reflex: 'breath', detail: `ghast rim dodge: moving to ${rimDodge!.x} ${rimDodge!.y} ${rimDodge!.z}` });
            await bot.lookAt(new Vec3(rimDodge!.x + 0.5, rimDodge!.y + 1.6, rimDodge!.z + 0.5), true).catch(() => undefined);
            bot.setControlState('sneak', true);
            bot.setControlState('forward', true);
            const untilMove = Date.now() + 750;
            while (Date.now() < untilMove && bot.entity.position.floored().distanceTo(new Vec3(rimDodge!.x, rimDodge!.y, rimDodge!.z)) > 0) {
              await new Promise((r) => setTimeout(r, 50));
            }
            bot.clearControlStates();
          }
          if (besideDrop(bot, bot.entity.position.floored()) || ghastShieldCount >= 2) {
            bot.setControlState('sneak', true);
            const cover = pickGhastCoverCell(blockAt, bot.entity.position.floored(), ghast.position);
            // Only place genuinely blast-resistant stone blocks (netherrack has 0.4 blast resistance and shatters under ghast blasts).
            const BLAST_BLOCKS = ['cobblestone', 'cobbled_deepslate', 'blackstone', 'basalt', 'stone', 'andesite', 'diorite', 'granite'];
            const blockItem = BLAST_BLOCKS.map((n) => bot.inventory.items().find((i: any) => i.name === n)).find(Boolean);
            const anchor = cover ? bot.blockAt(new Vec3(cover.anchor.x, cover.anchor.y, cover.anchor.z)) : null;
            if (cover && blockItem && anchor) {
              try {
                onEvent({ reflex: 'breath', detail: `ghast rim cover: placing ${blockItem.name} at ${cover.target.x} ${cover.target.y} ${cover.target.z}` });
                await bot.equip(blockItem, 'hand');
                await placeBlockWithTimeout(bot, anchor, new Vec3(0, 1, 0), 900).catch(() => undefined);
                // Stack a second block at eye height so the fireball cannot fly over the 1-high wall and blast the bot off.
                const lower = bot.blockAt(new Vec3(cover.target.x, cover.target.y, cover.target.z));
                const upper = bot.blockAt(new Vec3(cover.target.x, cover.target.y + 1, cover.target.z));
                if (lower?.boundingBox === 'block' && (!upper || upper.boundingBox !== 'block')) {
                  await placeBlockWithTimeout(bot, lower, new Vec3(0, 1, 0), 900).catch(() => undefined);
                }
              } catch { /* keep shielding */ }
            }
          }
        }
        await bot.lookAt(ghast.position.offset(0, 2, 0), true);
        bot.activateItem(true);
        const until = Date.now() + 1500;
        let quietSince = 0;
        while (Date.now() < until) {
          const inc = incomingFireball(bot, fireballSeen);
          if (inc && (inc.x !== 0 || inc.z !== 0) && shouldSidestepFireball(besideDrop(bot, bot.entity.position.floored()), true)) {
            dodge = inc;
            break;
          }
          const ball = (Object.values(bot.entities) as any[]).filter((e) => e?.name === 'fireball' && e.position && e.position.distanceTo(bot.entity.position) < 30).sort((a, b) => a.position.distanceTo(bot.entity.position) - b.position.distanceTo(bot.entity.position))[0];
          if (ball && (await deflect(ball))) continue;
          if (ball && ball.position.distanceTo(bot.entity.position) > 8) {
            await bot.lookAt(ball.position, true).catch(() => undefined);
          } else if (!ball) {
            await bot.lookAt(ghast.position.offset(0, 2, 0), true).catch(() => undefined);
          }
          // Down again once the ghast has stopped charging and no fireball is near, for a moment.
          if (!ball && !isCharging(ghast)) {
            if (!quietSince) quietSince = Date.now();
            if (Date.now() - quietSince > 400) break;
          } else quietSince = 0;
          await new Promise((r) => setTimeout(r, 25));
        }
      } finally {
        try {
          bot.deactivateItem();
        } catch {
          // already down
        }
        bot.clearControlStates();
      }
      return dodge;
    });
    if (dodged) return sidestep(dodged);
  };
  const blockFireball = async (ball: any) => {
    const dodged = await runLease('breath', async () => {
      onEvent({ reflex: 'breath', detail: 'ghast fireball heading this way: blocking it with the shield' });
      let dodge: { x: number; z: number; ball: any } | null = null;
      try {
        try {
          (bot as any).pathfinder?.setGoal?.(null);
        } catch {
          // nothing to stop
        }
        bot.clearControlStates();
        // Do not burn 650ms walking stepOffRim once a fireball is already in flight: face & deflect/shield immediately (seed 7 y=75 crater).
        if (besideDrop(bot, bot.entity.position.floored())) bot.setControlState('sneak', true);
        await bot.lookAt(ball.position, true);
        bot.activateItem(true);
        const until = Date.now() + 2000;
        while (Date.now() < until && ball.isValid !== false && bot.entities[ball.id]) {
          const inc = incomingFireball(bot, fireballSeen);
          if (inc && (inc.x !== 0 || inc.z !== 0) && shouldSidestepFireball(besideDrop(bot, bot.entity.position.floored()), true)) {
            dodge = inc;
            break;
          }
          if (await deflect(ball)) continue;
          if (ball.position.distanceTo(bot.entity.position) > 4.5) {
            await bot.lookAt(ball.position, true).catch(() => undefined);
          }
          await new Promise((r) => setTimeout(r, 20));
        }
        if (!dodge) await new Promise((r) => setTimeout(r, 250));
      } finally {
        try {
          bot.deactivateItem();
        } catch {
          // already down
        }
        bot.clearControlStates();
      }
      return dodge;
    });
    if (dodged) return sidestep(dodged);
  };
  // Fire in the bot's own cells goes out with a punch. Stepping out needs a free cell beside it, and stage 4 on seed
  // 20261109 burned to death in a pocket it had dug, with fire in it and no free cell around.
  const punchOut = async (b: any) =>
    runLease('fire', async () => {
      onEvent({ reflex: 'fire', detail: `standing in fire: punching it out at ${b.position}` });
      try {
        (bot as any).pathfinder?.setGoal?.(null);
      } catch {
        // no pathfinder
      }
      await Promise.race([bot.dig(b, true).catch(() => undefined), new Promise((r) => setTimeout(r, 600))]);
    });
  const onTick = async () => {
    if (running || !bot.entity) return;
    if (!canPreemptReflex(body.reason, 'fire') || body.reason === 'drowning') return;
    const p = bot.entity.position;
    // In lava the lava reflex climbs out; pouring water or punching fire there only kept it from doing so.
    if ([bot.blockAt(p), bot.blockAt(p.offset(0, 1, 0))].some((b: any) => b?.name === 'lava')) return;
    const own = [bot.blockAt(p), bot.blockAt(p.offset(0, 1, 0))].find((b: any) => b && FIRE.test(b.name));
    if (own) return punchOut(own);
    const fire = fireExit(blockAt, bot.entity.position);
    if (fire) return stepOutOfFire(fire);
    // Set alight (a blaze's fireball): burning ignores armour. Water puts it out, except in the Nether.
    const dimension = String((bot as any).game?.dimension ?? '');
    if (isBurning(bot.entity) && !dimension.includes('nether') && Date.now() - lastPutOut > 2000 && bot.inventory.items().some((i) => i.name === 'water_bucket')) return putOut();
    // A dragon's or a ghast's fireball flies straight at where the bot was when it left: step across its line early. A
    // fight standing still to shoot took a dragon's square on and lost 20 health in 3 s in the cloud it left.
    if (/the_end|the_nether/.test(dimension)) {
      // Any blaze or ghast about and the bot beside a drop: step back from the edge BEFORE freezing to shield a ghast fireball
      // so the explosion does not crater the netherrack rim underfoot (seed 7 doomed to fall by Ghast at y=76).
      if (shouldStepOffRimNow(dimension.includes('nether'), Date.now() - lastRimStep, rangedNear(bot), body.reason, bot.health ?? 20, body.activeSkill, body.bridging)) {
        lastRimStep = Date.now();
        if (offRimCell()) {
          await runLease('breath', async () => {
            try {
              (bot as any).pathfinder?.setGoal?.(null);
              await stepOffRim();
            } finally {
              bot.clearControlStates();
              lastRimStep = Date.now();
            }
          });
          return;
        }
      }
      // A ghast about to fire (its charging flag comes about a second before the fireball): shield up facing it now. Up
      // only once the fireball was seen coming, the shield rose 0.17 s before the hit (it needs 0.25 s), and seed 7 was
      // thrown off a cliff at y 97 into the lava sea anyway.
      const incoming = incomingFireball(bot, fireballSeen);
      // Sidestep out of the fireball's path first whenever off a rim with safe floor; on a narrow bridge/rim,
      // never sprint sideways into a drop — stay crouched and deflect/block behind the shield instead (seed 7 y=80->37).
      const atRimTick = besideDrop(bot, bot.entity.position.floored());
      if (incoming && (incoming.x !== 0 || incoming.z !== 0) && (incoming.ball?.name !== 'fireball' || shouldSidestepFireball(atRimTick, true))) return sidestep(incoming);
      const charging = dimension.includes('nether') && (bot.inventory.slots as any[])[45]?.name === 'shield' ? chargingGhast(bot) : null;
      if (charging) return blockGhast(charging);
      if (incoming && incoming.ball?.name === 'fireball' && (bot.inventory.slots as any[])[45]?.name === 'shield') return blockFireball(incoming.ball);
    }
    if (!String((bot as any).game?.dimension ?? '').includes('the_end')) return;
    const me = bot.entity.position;
    // A dragon flying low past the bot throws it: its wing pushes pile up on the server and arrive as one big velocity
    // (logged at 3.9 sideways and 2.2 up with the dragon 2-4 blocks off, then a fatal fall). Keep clear of a flying one.
    // React while it is still coming, across its path: getting clear only once it was within 10 blocks was 0.7 s too
    // late (the push came at 3.5 blocks).
    const across = diveAcross(bot, dragonSeen);
    if (across) {
      onEvent({ reflex: 'breath', detail: 'the dragon is diving this way: stepping out of its path' });
      return sidestep(across);
    }
    const swoop = swoopingDragon(bot);
    if (swoop) {
      const away = escapeHeading(blockAt, me, swoop);
      if (away) {
        onEvent({ reflex: 'breath', detail: 'the dragon is flying low close by: getting clear' });
        return sidestep(away);
      }
    }
    const h = hazardAt(me, hazardsOf(bot));
    if (!h) return;
    const dir = escapeHeading(blockAt, me, h.pos);
    if (!dir) return;
    await runLease('breath', async () => {
      onEvent({ reflex: 'breath', detail: `${h.kind === 'cloud' ? 'in dragon breath' : 'dragon fireball coming'}: stepping out` });
      try {
        try {
          (bot as any).pathfinder?.setGoal?.(null);
        } catch {
          // no pathfinder
        }
        // A drawn bow walks at a fifth of the pace: the ninth live fight stood in the breath "stepping out" for 4 s with
        // the fight's bow still drawn. Let it go first.
        try {
          bot.deactivateItem();
        } catch {
          // nothing in use
        }
        await bot.look(Math.atan2(-dir.x, -dir.z), 0, true);
        bot.setControlState('forward', true);
        bot.setControlState('sprint', true);
        const from = bot.entity.position.clone();
        const until = Date.now() + 1500;
        while (Date.now() < until) {
          await new Promise((r) => setTimeout(r, 100));
          // Out of a dip: jump the step rather than walk into it.
          bot.setControlState('jump', (bot.entity as any).isCollidedHorizontally === true);
          const p = bot.entity.position;
          if (!hazardAt(p, hazardsOf(bot))) break;
          if (noFloorColumn(blockAt, p.x + dir.x, p.y, p.z + dir.z)) break; // the edge: stop rather than fall
        }
        // Walled in (a dip beside a tower): a cloud is a thin layer on the ground, so two blocks up is out of it. A live
        // fight stood 12 s "stepping out" against a tower and died in the breath.
        bot.clearControlStates();
        if (bot.entity.position.distanceTo(from) < 0.8 && h.kind === 'cloud' && hazardAt(bot.entity.position, hazardsOf(bot))) {
          onEvent({ reflex: 'breath', detail: 'could not walk out of the breath: pillaring up out of it' });
          await pillarUp(bot, 2).catch(() => undefined);
        }
      } finally {
        bot.clearControlStates();
      }
    });
  };
  const tick = () => {
    void onTick();
  };
  bot.on('physicsTick', tick);
  return () => bot.off('physicsTick', tick);
}
