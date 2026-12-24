import { z } from 'zod';
import type { Bot } from 'mineflayer';
import { goals } from 'mineflayer-pathfinder';
import { Vec3 } from 'vec3';
import { runSkill, SkillContext, SkillDefinition, SkillOutcome } from './contract.js';
import { descendSkill } from './descend.js';
import { restSkill } from './rest.js';
import { shelterSkill } from './shelter.js';
import { goTo, setWalkFloor, sleep } from './world.js';
import { crossWaterByBoat } from './boat.js';
import { atSurface, digStairsUp, leaveWater, skyAbove, tunnelToward } from './dig_stairs.js';
import { findBlocksAsync, getPlaces, kindOf, scanPlacesNow, stateIdsFor, VILLAGE_BLOCKS } from '../memory/places.js';
import { ExploreMetricsTracker } from './explore_metrics.js';
import { recordTacticEvent } from '../utils/nav_telemetry.js';

/**
 * explore_for: go looking for a kind of block ("iron_ore", "oak_log", "sand") or a village, until one is
 * within reach of sight or the distance budget is used up (ROADMAP.md Phase 3, CAPABILITIES.md 6 and 20).
 *
 * Order of work: look at what is already loaded around the bot; then go to the nearest place the memory
 * (src/memory/places.ts) knows; then walk outward in legs, along `direction` or in an expanding square spiral,
 * looking at the loaded chunks after every leg and during it. Legs use the shared pathfinder settings (no lava,
 * drops of at most 3 blocks, no digging), so it only walks surface ground and caves it can path into. Ores that
 * lie deep underground are reported with their depth: reaching them is a separate mining step.
 */

const DIRECTIONS = ['north', 'south', 'east', 'west', 'northeast', 'northwest', 'southeast', 'southwest'] as const;
type Direction = (typeof DIRECTIONS)[number];

const Args = z.object({
  target: z.string().min(1).transform((s) => s.trim().toLowerCase().replace(/^minecraft:/, '').replace(/[\s-]+/g, '_')),
  maxDistance: z.number().int().min(16).max(2048).optional(),
  direction: z
    .string()
    .transform((s) => s.trim().toLowerCase().replace(/[\s_-]+/g, ''))
    .pipe(z.enum(DIRECTIONS))
    .optional(),
});
type ExploreArgs = z.infer<typeof Args>;

const effectiveMaxDistance = (a: ExploreArgs): number => a.maxDistance ?? (a.target === 'village' || a.target === 'villages' ? 1536 : 256);

/** How far the bot looks in the loaded chunks (the server sends 10 chunks = 160 blocks around the bot). */
const SIGHT = 112;
/** A block this close counts as "found": mine and chop_tree look 48 blocks around them, and reaching is easier from near. */
const CLOSE = 24;
/** Distance between spiral waypoints. Smaller than 2 x SIGHT so the looked-at squares overlap. */
const SPIRAL_STEP = 80;
/** One straight stretch handed to the pathfinder. */
const LEG = 56;
/** Longest walk is this many times maxDistance. */
const WALK_BUDGET_FACTOR = 8;
/** Legs in a row that could not be walked before the search stops as unreachable. */
const MAX_FAILED_LEGS = 10;

// ---------------------------------------------------------------------------------------------
// Pure parts (unit tested)
// ---------------------------------------------------------------------------------------------

export interface Target {
  label: string;
  /** Registry block names that count. */
  names: string[];
  /** Recorded as a structure in the memory rather than as a resource. */
  structure?: boolean;
}

const ORE_WORDS = ['coal', 'iron', 'copper', 'gold', 'redstone', 'lapis', 'diamond', 'emerald'];
const RAW_TO_ORE: Record<string, string> = { raw_iron: 'iron_ore', raw_copper: 'copper_ore', raw_gold: 'gold_ore', lapis_lazuli: 'lapis_ore' };

export function resolveTarget(blockNames: string[], rawTarget: string): Target | null {
  const t = rawTarget;
  const has = (n: string) => blockNames.includes(n);
  if (t === 'village' || t === 'villages') return { label: 'village', names: VILLAGE_BLOCKS.filter(has), structure: true };
  if (t === 'fortress' || t === 'nether_fortress') return { label: 'nether_fortress', names: ['nether_bricks', 'nether_brick_fence'].filter(has), structure: true };
  if (t === 'bastion' || t === 'bastion_remnant') return { label: 'bastion', names: ['polished_blackstone_bricks', 'gilded_blackstone'].filter(has), structure: true };
  if (t === 'stronghold') return { label: 'stronghold', names: ['end_portal_frame', 'mossy_stone_bricks', 'cracked_stone_bricks'].filter(has), structure: true };
  if (t === 'far_spot') return { label: 'far_spot', names: [] };
  if (['log', 'logs', 'tree', 'trees', 'wood'].includes(t)) return { label: 'logs', names: blockNames.filter((n) => /_(log|stem)$/.test(n) && !n.startsWith('stripped_')) };
  let name = RAW_TO_ORE[t] ?? t;
  if (ORE_WORDS.includes(name)) name = `${name}_ore`;
  if (name === 'red_sand_dune') return null;
  if (!has(name)) return null;
  const base = kindOf(name);
  const names = [base, `deepslate_${base}`].filter((n) => has(n) && (n === base || /_ore$/.test(base)));
  return { label: base, names: names.length ? names : [name] };
}

const DIR_VECTORS: Record<Direction, [number, number]> = {
  north: [0, -1],
  south: [0, 1],
  east: [1, 0],
  west: [-1, 0],
  northeast: [Math.SQRT1_2, -Math.SQRT1_2],
  northwest: [-Math.SQRT1_2, -Math.SQRT1_2],
  southeast: [Math.SQRT1_2, Math.SQRT1_2],
  southwest: [-Math.SQRT1_2, Math.SQRT1_2],
};

/**
 * Where to walk, in order. With a direction: points along that heading every `step` blocks up to maxDistance.
 * Without: a square spiral around the start with `step` between rings, until a ring would pass maxDistance.
 * Points are offsets from the start.
 */
export function searchWaypoints(maxDistance: number, direction?: Direction, step = SPIRAL_STEP): Array<{ dx: number; dz: number }> {
  const out: Array<{ dx: number; dz: number }> = [];
  if (direction) {
    const [vx, vz] = DIR_VECTORS[direction];
    const n = Math.ceil(maxDistance / step);
    for (let k = 1; k <= n; k++) {
      const d = Math.min(k * step, maxDistance);
      out.push({ dx: Math.round(vx * d), dz: Math.round(vz * d) });
    }
    return out;
  }
  // Square spiral on a grid: (1,0) (1,1) (0,1) (-1,1) (-1,0) (-1,-1) (0,-1) (1,-1) (2,-1) ...
  let i = 0;
  let j = 0;
  let dirI = 1;
  let dirJ = 0;
  let segment = 1;
  let passed = 0;
  let turns = 0;
  const limit = Math.floor(maxDistance / step);
  for (let guard = 0; guard < 10000; guard++) {
    i += dirI;
    j += dirJ;
    if (Math.max(Math.abs(i), Math.abs(j)) > Math.max(limit, 1)) break;
    out.push({ dx: i * Math.min(step, maxDistance), dz: j * Math.min(step, maxDistance) });
    passed++;
    if (passed === segment) {
      passed = 0;
      [dirI, dirJ] = [-dirJ, dirI]; // turn 90 degrees
      turns++;
      if (turns % 2 === 0) segment++;
    }
  }
  return out;
}

const COMPASS = ['east', 'south-east', 'south', 'south-west', 'west', 'north-west', 'north', 'north-east'];
export function compass(dx: number, dz: number): string {
  const a = (Math.atan2(dz, dx) * 180) / Math.PI;
  return COMPASS[Math.round(((a + 360) % 360) / 45) % 8];
}

// ---------------------------------------------------------------------------------------------
// Strongholds: underground, so looking from the surface is not enough
// ---------------------------------------------------------------------------------------------

/**
 * True when the straight line from the bot to (x, z), sampled every 3 blocks up to `horizon` (default one 56-block hop) out,
 * has three samples in a row open all the way down to the lava sea: no solid ground from the bot's height to y 32
 * (lava does not count). Checking beyond one hop caused seed 7 to skip valid 40 m ridge paths because of gaps 80 m out.
 */
export function crossesChasm(bot: Bot, x: number, z: number, horizon = LEG): boolean {
  const me = bot.entity.position;
  const dist = Math.hypot(x - me.x, z - me.z);
  if (dist < 6) return false;
  const y0 = Math.floor(me.y);
  let run = 0;
  for (let d = 4; d <= Math.min(dist, horizon); d += 3) {
    const cx = Math.floor(me.x + ((x - me.x) / dist) * d);
    const cz = Math.floor(me.z + ((z - me.z) / dist) * d);
    let ground = false;
    let known = false;
    for (let y = y0; y >= 32; y--) {
      const b: any = bot.blockAt(new Vec3(cx, y, cz));
      if (!b) continue;
      known = true;
      if (b.boundingBox === 'block' && !/magma/.test(b.name)) {
        ground = true;
        break;
      }
    }
    if (!known || ground) run = 0;
    else if (++run >= 3) return true;
  }
  return false;
}

/** Target Y for Nether exploration tunnels: stay at the rock layer y=42..96 without diving through cliff bottoms into chasms (seed 7). */
export function netherTunnelY(currentY: number): number {
  return Math.min(96, Math.max(42, Math.floor(currentY)));
}

/** Java 1.21.6 Nether fortress/bastion structure-region grid size (blocks). */
export const NETHER_REGION_SIZE = 432;
/** Scan spacing along straight Nether corridors (`SIGHT = 112` sees fortress bricks through walls). */
export const NETHER_SCAN_STEP = 64;
export type CardinalDirection = 'north' | 'south' | 'east' | 'west';

/**
 * Picks the safest cardinal axis for a straight Nether fortress corridor, scoring solid Netherrack floor
 * and absence of lava/chasms 8-48 blocks ahead, with a light tie-break aligned to the 432x432 structure grid.
 */
export function pickBestNetherCardinalAxis(
  blockAt: (p: Vec3) => any,
  pos: { x: number; y: number; z: number },
): CardinalDirection {
  const axes: CardinalDirection[] = ['north', 'south', 'east', 'west'];
  const y0 = Math.floor(pos.y);
  let bestAxis: CardinalDirection = 'north';
  let bestScore = -Infinity;

  for (const axis of axes) {
    const [vx, vz] = DIR_VECTORS[axis];
    let score = 0;
    for (let d = 8; d <= 48; d += 8) {
      const cx = Math.floor(pos.x + vx * d);
      const cz = Math.floor(pos.z + vz * d);
      let solidFloor = false;
      let lavaHit = false;
      for (let dy = 0; dy <= 1; dy++) {
        const name = String(blockAt(new Vec3(cx, y0 + dy, cz))?.name ?? '');
        if (/lava/.test(name)) lavaHit = true;
      }
      for (let dy = -1; dy >= -4; dy--) {
        const b = blockAt(new Vec3(cx, y0 + dy, cz));
        if (!b) continue;
        if (/lava/.test(String(b.name ?? ''))) lavaHit = true;
        if (b.boundingBox === 'block' && !/magma/.test(String(b.name ?? ''))) {
          solidFloor = true;
          break;
        }
      }
      if (lavaHit) score -= 3;
      else if (solidFloor) score += 2;
      else score -= 2;
    }
    // Gentle tie-break toward the nearest 432x432 region boundary/interior along this cardinal axis.
    const coord = axis === 'east' || axis === 'west' ? pos.x : pos.z;
    const mod = ((coord % NETHER_REGION_SIZE) + NETHER_REGION_SIZE) % NETHER_REGION_SIZE;
    const towardHigh = (vx > 0 || vz > 0);
    const distToNextRegion = towardHigh ? NETHER_REGION_SIZE - mod : mod;
    score -= distToNextRegion * 0.001;

    if (score > bestScore) {
      bestScore = score;
      bestAxis = axis;
    }
  }
  return bestAxis;
}

/**
 * Straight cardinal corridor waypoints aligned to Java 1.21.6's 432x432 Nether region grid.
 * Scans every `step` (default 64) blocks out to `maxDistance` so loaded chunks spot fortress bricks through walls
 * without spiraling across lava cliffs.
 */
export function netherCorridorWaypoints(
  maxDistance: number,
  primary: CardinalDirection,
  step = NETHER_SCAN_STEP,
): Array<{ dx: number; dz: number }> {
  const [vx, vz] = DIR_VECTORS[primary];
  const out: Array<{ dx: number; dz: number }> = [];
  const n = Math.max(1, Math.ceil(maxDistance / step));
  for (let k = 1; k <= n; k++) {
    const d = Math.min(k * step, maxDistance);
    out.push({ dx: Math.round(vx * d), dz: Math.round(vz * d) });
  }
  return out;
}

/**
 * True when an incomplete leg still carried the bot >= 12 horizontal blocks to ground not recently visited
 * (`recent` keeps recent leg endpoints so ridge ping-ponging still counts as failed, seed 7).
 */
export function legMadeProgress(movedHoriz: number, endPos: { x: number; z: number }, recent: Array<{ x: number; z: number }>, minMove = 12): boolean {
  if (movedHoriz < minMove) return false;
  return !recent.some((p) => Math.hypot(endPos.x - p.x, endPos.z - p.z) < minMove);
}

/**
 * Next Nether plateau breakout direction index: stay locked on `triedIdx` when it gained reach
 * instead of rotating 90 degrees into a perpendicular bridge.
 */
export function nextBreakoutIdx(triedIdx: number, gainedReach: boolean, dirCount = 4): number {
  const safe = ((triedIdx % dirCount) + dirCount) % dirCount;
  return gainedReach ? safe : (safe + 1) % dirCount;
}

/** Sidestep angles around blocked legs: locked straight cardinal Nether fortress corridors never bounce ±60°. */
export function exploreSidesteps(inNether: boolean, targetLabel: string, legCrossesChasm: boolean): number[] {
  if (!inNether) return [60, -60, 120, -120];
  if (targetLabel === 'nether_fortress' || legCrossesChasm) return [];
  return [60, -60];
}

/**
 * Candidate plateau breakout angles (radians, atan2(dz, dx)).
 * When locked onto a straight `corridorAxis`, excludes the exact opposite heading so a breakout
 * can never dig backwards down the corridor it just carved.
 */
export function breakoutAngles(
  breakoutIdx: number,
  corridorAxis: CardinalDirection | null,
  lastBreakoutAngle: number | null = null,
): number[] {
  const dirs = [0, Math.PI / 2, Math.PI, -Math.PI / 2];
  const ordered = dirs.map((_, idx) => dirs[(breakoutIdx + idx) % dirs.length]);
  return ordered.filter((a) => {
    if (corridorAxis) {
      const [cvx, cvz] = DIR_VECTORS[corridorAxis];
      if (Math.cos(a) * cvx + Math.sin(a) * cvz <= -0.5) return false;
    }
    if (lastBreakoutAngle !== null) {
      const dotPrev = Math.cos(a) * Math.cos(lastBreakoutAngle) + Math.sin(a) * Math.sin(lastBreakoutAngle);
      if (dotPrev <= -0.5) return false;
    }
    return true;
  });
}

/**
 * Computes the next straight Nether corridor target from the current corridor anchor (which re-anchors
 * perpendicularly after plateau breakouts so the bot advances from its new lane instead of doubling back
 * into the cliff it just escaped).
 */
/**
 * Maximum loop iterations for an outward search.
 * Straight Nether corridors recompute `nextDist` from live `reach`, so short unsafe/chasm stops must not
 * exhaust the fixed `maxDist / 64` waypoint count at 260m while still under the walk/time/stall caps.
 */
export function maxExploreIterations(waypointCount: number, corridorActive: boolean): number {
  return corridorActive ? Math.max(waypointCount * 4, 64) : waypointCount;
}

export function corridorWaypointXZ(
  start: { x: number; z: number },
  anchor: { x: number; z: number },
  axis: CardinalDirection,
  nextDist: number,
): { x: number; z: number } {
  const [cvx, cvz] = DIR_VECTORS[axis];
  if (cvx !== 0) return { x: start.x + Math.round(cvx * nextDist), z: anchor.z };
  return { x: anchor.x, z: start.z + Math.round(cvz * nextDist) };
}

/**
 * Re-anchors the perpendicular coordinate of a locked Nether corridor when a breakout displaced the bot
 * off-axis by at least `minShift` blocks.
 */
export function reanchorCorridor(
  anchor: { x: number; z: number },
  pos: { x: number; z: number },
  axis: CardinalDirection,
  minShift = 12,
): { x: number; z: number } {
  const [cvx] = DIR_VECTORS[axis];
  if (cvx !== 0) {
    return Math.abs(pos.z - anchor.z) >= minShift ? { x: anchor.x, z: pos.z } : anchor;
  }
  return Math.abs(pos.x - anchor.x) >= minShift ? { x: pos.x, z: anchor.z } : anchor;
}

/**
 * Builds the deduplicated list of forbidden reverse headings passed to `tunnelToward` during both
 * straight Nether corridor legs and plateau breakouts, preventing U-turns back down the corridor
 * or T-junction reversals back down the most recent breakout bridge.
 */
export function buildTunnelForbidDirs(
  corridorAxis: CardinalDirection | null,
  activeBreakoutAngle: number | null,
  lastBreakoutAngle: number | null,
): Array<{ dx: number; dz: number }> {
  const out: Array<{ dx: number; dz: number }> = [];
  const pushUnique = (rawDx: number, rawDz: number) => {
    const dx = rawDx === 0 ? 0 : rawDx;
    const dz = rawDz === 0 ? 0 : rawDz;
    if ((dx !== 0 || dz !== 0) && !out.some((d) => d.dx === dx && d.dz === dz)) {
      out.push({ dx, dz });
    }
  };
  if (corridorAxis) pushUnique(-DIR_VECTORS[corridorAxis][0], -DIR_VECTORS[corridorAxis][1]);
  if (activeBreakoutAngle !== null) {
    pushUnique(-Math.round(Math.cos(activeBreakoutAngle)), -Math.round(Math.sin(activeBreakoutAngle)));
  }
  if (lastBreakoutAngle !== null) {
    pushUnique(-Math.round(Math.cos(lastBreakoutAngle)), -Math.round(Math.sin(lastBreakoutAngle)));
  }
  return out;
}

export function shouldBreakNetherPlateau(inNether: boolean, legs: number, plateauLegs: number, reach: number, maxDist = 1024): boolean {
  return inNether && legs >= 4 && plateauLegs >= 4 && reach < maxDist * 0.75;
}

/**
 * When every horizontal plateau-breakout direction moves less than `minHoriz` blocks (for example,
 * boxed in by lava pockets on allowed headings while reverse headings are forbidden), try escaping
 * vertically over or under the single-level pocket.
 */
export function shouldTryVerticalBreakout(inNether: boolean, breakMoved: number, minHoriz = 4): boolean {
  return inNether && breakMoved < minHoriz;
}

/** Target elevations for a Nether vertical breakout: climb +8 up to y=105, else descend -8 to NETHER_WALK_FLOOR. */
export function verticalBreakoutTargetY(currentY: number, step = 8, maxY = 105, minY = NETHER_WALK_FLOOR): { up: number | null; down: number | null } {
  const y = Math.floor(currentY);
  return {
    up: y + step <= maxY ? y + step : null,
    down: y - step >= minY ? y - step : null,
  };
}

/**
 * Abort a stalled Nether search only after multiple plateau breakouts fail to extend `reach`, rather than aborting
 * on the exact iteration the first breakout runs (stage4_7_81 stopped at 66m after a single 4.7s breakout attempt).
 */
export function shouldAbortNetherStall(inNether: boolean, plateauStalls: number, breakoutsWithoutGain: number, maxBreakouts = 4): boolean {
  return inNether && (breakoutsWithoutGain >= maxBreakouts || plateauStalls >= maxBreakouts * 4);
}

/**
 * Skip a Nether leg straight across a chasm unless `maxSkips` legs in a row were already skipped (meaning the bot sits on
 * a cliff peninsula where every straight ray crosses the lava sea, so pathfinding around the shore must run, seed 7).
 */
export function shouldSkipChasmLeg(nether: boolean, crosses: boolean, chasmSkipsInRow: number, maxSkips = 4): boolean {
  return nether && crosses && chasmSkipsInRow < maxSkips;
}

/** Blocks that mark a stronghold. A portal frame settles it; brick alone could be a ruin, so it takes several. */
export const STRONGHOLD_FRAME = 'end_portal_frame';
export const STRONGHOLD_BRICKS = ['stone_bricks', 'mossy_stone_bricks', 'cracked_stone_bricks', 'infested_stone_bricks', 'infested_mossy_stone_bricks', 'infested_cracked_stone_bricks'];
const BRICKS_NEEDED = 6;
/**
 * How far around the bot to look for stronghold blocks: the client holds every block of its loaded chunks, so a
 * stronghold 53 blocks off is known without a tunnel to it (the live run ended that close and looked only 16 out).
 */
export const STRONGHOLD_LOOK = 64;
/** Other spots to dig down at, relative to the first, when the first is refused (lava, water). */
const DIG_SPOTS: Array<[number, number]> = [[16, 0], [-16, 0], [0, 16], [0, -16]];
/** Depths to dig down to in turn, looking around after each (strongholds lie roughly between y 50 and y -40). */
export const STRONGHOLD_DEPTHS = [40, 20, 0, -20, -40];

/** The block that proves a stronghold among `hits` (nearest first): a portal frame, else one of 6+ bricks; else null. */
export function strongholdSign<T extends { name: string }>(hits: T[]): T | null {
  const frame = hits.find((h) => h.name === STRONGHOLD_FRAME);
  if (frame) return frame;
  const bricks = hits.filter((h) => STRONGHOLD_BRICKS.includes(h.name));
  return bricks.length >= BRICKS_NEEDED ? bricks[0] : null;
}

/** Looks within `radius` of the bot for a stronghold sign. */
export function lookForStronghold(bot: Bot, radius = STRONGHOLD_LOOK): { name: string; position: Vec3 } | null {
  const reg = (bot.registry as any).blocksByName ?? {};
  const ids = [STRONGHOLD_FRAME, ...STRONGHOLD_BRICKS].map((n) => reg[n]?.id).filter((id) => id !== undefined);
  if (!ids.length || typeof (bot as any).findBlocks !== 'function') return null;
  const me = bot.entity.position;
  const hits = (bot.findBlocks({ matching: ids, maxDistance: radius, count: 64 }) as Vec3[])
    .map((p) => ({ name: bot.blockAt(p)?.name ?? '', position: p }))
    .sort((a, b) => a.position.distanceTo(me) - b.position.distanceTo(me));
  return strongholdSign(hits);
}

/**
 * Digs a staircase down from where the bot stands, stopping at each of STRONGHOLD_DEPTHS to look around for a
 * stronghold sign. Returns the sign, or null when none was seen down to the last depth (or the digging stopped).
 */
export async function digForStronghold(ctx: SkillContext, evidence: string[]): Promise<{ name: string; position: Vec3 } | null> {
  const bot = ctx.bot;
  let sign = lookForStronghold(bot);
  if (sign) return sign;
  const start = bot.entity.position.clone();
  // Dig down here; where the way down is refused (lava, water) or blocked, walk to another spot nearby and try there.
  for (let spot = 0; spot <= DIG_SPOTS.length; spot++) {
    if (ctx.signal.aborted) return null;
    if (spot > 0) {
      const [dx, dz] = DIG_SPOTS[spot - 1];
      const walked = await walkXZ(ctx, { walked: 0, last: null }, start.x + dx, start.z + dz, 3, () => false);
      evidence.push(`trying another spot ${dx} ${dz} from the first: ${walked}`);
      if (walked === 'aborted') return null;
    }
    let refused = false;
    for (const y of STRONGHOLD_DEPTHS) {
      if (ctx.signal.aborted) return null;
      if (Math.floor(bot.entity.position.y) <= y + 4) continue;
      const r = await runSkill(descendSkill, ctx, { y });
      evidence.push(`dug down toward y ${y}: ${r.status}${r.cause ? ` (${r.cause})` : ''}`);
      sign = lookForStronghold(bot);
      if (sign) return sign;
      if (r.status !== 'done') {
        refused = true;
        break;
      }
    }
    if (!refused) return null; // dug to the last depth here and saw nothing: another spot would not see more
  }
  return null;
}

// ---------------------------------------------------------------------------------------------
// Walking
// ---------------------------------------------------------------------------------------------

export interface Walk {
  /** Blocks walked so far, summed over all legs. */
  walked: number;
  last: { x: number; z: number } | null;
  /** The last dry ground the bot stood on (not water): where to dig down from when what it seeks lies under the sea. */
  lastLand?: { x: number; y: number; z: number };
}

export type WalkEnd = 'arrived' | 'stopped' | 'no_path' | 'stuck' | 'aborted' | 'error';

/**
 * Walks to within `range` blocks (flat) of x, z in legs of at most LEG blocks. `stop` is asked about once a
 * second and a true answer ends the walk early ('stopped').
 */
/** Walks and jumps by hand toward (x, z), then to its left and right, about a second each. */
async function stepOffByHand(bot: Bot, x: number, z: number): Promise<void> {
  const p0 = bot.entity.position;
  const base = Math.atan2(-(x - p0.x), -(z - p0.z));
  for (const turn of [0, Math.PI / 2, -Math.PI / 2]) {
    const start = bot.entity.position.clone();
    await bot.look(base + turn, 0, true);
    bot.setControlState('forward', true);
    bot.setControlState('jump', true);
    await sleep(1000);
    bot.clearControlStates();
    await sleep(150);
    if (bot.entity.position.distanceTo(start) >= 1.5) return;
  }
}

/** Targets found on the surface, looked for from the open sky. */
const SURFACE_TARGET = /(_log$|^logs$|village|^water$|sand$|^clay$|sugar_cane|pumpkin|melon|_leaves$|_mushroom$|^far_spot$)/;

/** The Nether's walk floor: a few blocks over the lava sea. */
export const NETHER_WALK_FLOOR = 36;

/**
 * The nearest point (8-block grid) within `radius` whose biome, as the loaded chunks give it, is `name`; null when
 * none is loaded. Used to head for a biome directly instead of spiralling out.
 */
export function nearestBiomeXZ(bot: any, name: string, radius = 192): { x: number; z: number } | null {
  const me = bot.entity?.position;
  if (!me || typeof bot.world?.getBiome !== 'function') return null;
  const y = Math.floor(me.y);
  let best: { x: number; z: number } | null = null;
  let bestD = Infinity;
  for (let dx = -radius; dx <= radius; dx += 8) {
    for (let dz = -radius; dz <= radius; dz += 8) {
      const d = Math.hypot(dx, dz);
      if (d > radius || d >= bestD) continue;
      const id = bot.world.getBiome(new Vec3(Math.floor(me.x + dx), y, Math.floor(me.z + dz)));
      if (bot.registry?.biomes?.[id]?.name !== name) continue;
      best = { x: Math.floor(me.x + dx) + 0.5, z: Math.floor(me.z + dz) + 0.5 };
      bestD = d;
    }
  }
  return best;
}

export async function walkXZ(ctx: SkillContext, walk: Walk, x: number, z: number, range: number, stop: () => boolean): Promise<WalkEnd> {
  const bot = ctx.bot;
  const flatTo = (tx: number, tz: number) => Math.hypot(bot.entity.position.x - tx, bot.entity.position.z - tz);
  const maxLegs = Math.max(80, Math.ceil((flatTo(x, z) / LEG) * 3) + 20);
  for (let leg = 0; leg < maxLegs; leg++) {
    if (ctx.signal.aborted) return 'aborted';
    const flat = flatTo(x, z);
    if (flat <= range + 0.5) return 'arrived';
    const boat = await crossWaterByBoat(ctx, x, z, range, stop);
    if (ctx.signal.aborted) return 'aborted';
    if (boat.stopped) return 'stopped';
    if (boat.used && flatTo(x, z) <= range + 0.5) return 'arrived';
    let wx = x;
    let wz = z;
    let wr = range;
    const intermediate = flat > LEG + 8;
    if (intermediate) {
      const p = bot.entity.position;
      wx = p.x + ((x - p.x) * LEG) / flat;
      wz = p.z + ((z - p.z) * LEG) / flat;
      wr = 3;
    }
    const child = new AbortController();
    const onParent = () => child.abort();
    ctx.signal.addEventListener('abort', onParent, { once: true });
    let stoppedEarly = false;
    let lastLook = Date.now();
    const remaining = () => {
      const p = bot.entity.position;
      if (walk.last) walk.walked += Math.hypot(p.x - walk.last.x, p.z - walk.last.z);
      walk.last = { x: p.x, z: p.z };
      if (bot.entity.onGround && !(bot.entity as any).isInWater) {
        const under = bot.blockAt(p.offset(0, -0.5, 0)) as any;
        if (under && under.boundingBox === 'block' && !/water|ice|leaves/.test(under.name)) walk.lastLand = { x: Math.floor(p.x), y: Math.floor(p.y), z: Math.floor(p.z) };
      }
      if (!stoppedEarly && Date.now() - lastLook > 1000) {
        lastLook = Date.now();
        if (stop()) {
          stoppedEarly = true;
          child.abort();
        }
      }
      return flatTo(wx, wz);
    };
    walk.last = { x: bot.entity.position.x, z: bot.entity.position.z };
    const legStartY = bot.entity.position.y;
    let r;
    // In the overworld, keep the walk near the surface it starts on (see setWalkFloor). In the Nether, off the shores of
    // the lava sea (its top is y 31): stage 5 on seed 42 went down to y 33 looking for a warped forest and died in it.
    const dim = String((bot.game as any)?.dimension ?? '');
    setWalkFloor(dim.includes('overworld') ? Math.floor(legStartY) - 6 : dim.includes('nether') ? NETHER_WALK_FLOOR : null);
    try {
      // canDig false: exploring never tunnels, it goes around.
      r = await goTo({ ...ctx, signal: child.signal }, new goals.GoalNearXZ(Math.floor(wx), Math.floor(wz), wr), remaining, 15000, false, 8000, true);
      // Unless there is no way around: out of a pit or a ravine, digging is the only way (the live stronghold search
      // stood at the bottom of one for six minutes, throwing eye after eye).
      // In the Nether the pathfinder never goes below y 34 now (see goTo), so its dig cannot open the way to the lava
      // sea; the by-hand steps below are left out there (stage 5 on seed 42 fell 25 blocks into it five seconds after a
      // dig started, before that floor). Without any digging, stage 4 on seed 20261109 stood boxed in for seven minutes.
      // Not in the Nether, though: there the search legs and the forest walk tunnel instead, checking every floor, and
      // the digging walk went off a cliff into the lava sea twice in one afternoon (seed 7 from y 99, seed 42 from 54),
      // each within 11 s of starting.
      if (!r.ok && (r.reason === 'stuck' || r.reason === 'no_path') && !ctx.signal.aborted && !stoppedEarly && !dim.includes('nether')) {
        const before = bot.entity.position.clone();
        if ((bot.entity as any).isInWater) {
          await leaveWater(ctx, 14);
          if ((bot.entity as any).isInWater && !ctx.signal.aborted) await stepOffByHand(bot, wx, wz);
          const feetW = { x: Math.floor(bot.entity.position.x), y: Math.floor(bot.entity.position.y + 0.01), z: Math.floor(bot.entity.position.z) };
          const blockAtW = (bx: number, by: number, bz: number) => bot.blockAt(new Vec3(bx, by, bz)) as any;
          if ((bot.entity as any).isInWater && !skyAbove(blockAtW, feetW) && !ctx.signal.aborted) {
            await digStairsUp(ctx, { x: Math.floor(wx), z: Math.floor(wz) }, 24, true, true);
          }
          ctx.log(`[explore_for] swam/stepped off by hand in water to ${bot.entity.position.floored()}`);
        } else {
          ctx.log(`[explore_for] walk to ${Math.floor(wx)} ${Math.floor(wz)} failed (${r.reason}); trying again, digging where it must`);
          r = await goTo({ ...ctx, signal: child.signal }, new goals.GoalNearXZ(Math.floor(wx), Math.floor(wz), wr), remaining, 20000, true, 8000, true);
          // Not even one block moved: the pathfinder will not plan from this spot (the stronghold search stood 20 minutes
          // beside a ruined portal's lava and water). Step off it by hand, toward the waypoint, then to each side.
          if (!r.ok && bot.entity.position.distanceTo(before) < 1 && !ctx.signal.aborted && !dim.includes('nether')) {
            await stepOffByHand(bot, wx, wz);
            ctx.log(`[explore_for] stepped off by hand to ${bot.entity.position.floored()}`);
            // Still where it was: dig a short tunnel toward the waypoint without the pathfinder (seed 42's stronghold
            // search stood in a notch on a hillside for its whole run, every path "stuck").
            if (bot.entity.position.distanceTo(before) < 1.5 && !ctx.signal.aborted) {
              const t = await tunnelToward(ctx, { x: Math.floor(wx), y: Math.floor(bot.entity.position.y), z: Math.floor(wz) }, 2, 12);
              ctx.log(`[explore_for] dug ${t.steps} blocks toward ${Math.floor(wx)} ${Math.floor(wz)} by hand: ${t.stop}${t.detail ? ` (${t.detail})` : ''}`);
            }
          }
        }
      }
    } finally {
      setWalkFloor(null);
      ctx.signal.removeEventListener('abort', onParent);
    }
    remaining(); // count the last stretch
    if (ctx.signal.aborted) return 'aborted';
    if (stoppedEarly) return 'stopped';
    // The goal is only x and z, so a leg can go down into a ravine and on through caves (seed 42's stronghold search
    // ended at y -26, shot by skeletons). Well below where the leg began and out of the sky: climb back up first.
    const feet = { x: Math.floor(bot.entity.position.x), y: Math.floor(bot.entity.position.y), z: Math.floor(bot.entity.position.z) };
    const blockAtC = (bx: number, by: number, bz: number) => bot.blockAt(new Vec3(bx, by, bz)) as any;
    if ((bot.game as any)?.dimension?.includes('overworld') && feet.y < legStartY - 6 && !skyAbove(blockAtC, feet)) {
      const up = await digStairsUp(ctx, { x, z }, 120, true);
      ctx.log(`[explore_for] went ${Math.round(legStartY - feet.y)} blocks down into a cave; dug back up toward the sky: ${up.stop} after ${up.steps} steps (y ${Math.floor(bot.entity.position.y)})`);
      if (ctx.signal.aborted) return 'aborted';
    }
    if (!r.ok) ctx.log(`[explore_for] walk to ${Math.floor(wx)} ${Math.floor(wz)} failed: ${r.reason} ${r.detail ?? ''} (at ${bot.entity.position.x.toFixed(0)} ${bot.entity.position.y.toFixed(0)} ${bot.entity.position.z.toFixed(0)})`);
    if (!r.ok) return r.reason === 'no_path' ? 'no_path' : r.reason === 'stuck' ? 'stuck' : r.reason === 'aborted' ? 'aborted' : 'error';
  }
  return 'stuck';
}

// ---------------------------------------------------------------------------------------------
// The skill
// ---------------------------------------------------------------------------------------------

function resolve(bot: Bot, target: string): Target | null {
  return resolveTarget(Object.keys((bot.registry as any).blocksByName), target);
}

const fmtPos = (p: { x: number; y: number; z: number }) => `${Math.floor(p.x)} ${Math.floor(p.y)} ${Math.floor(p.z)}`;

/** True when the bot is not swimming in water and has a non-liquid solid block directly underfoot. */
export function isDrySolidSpot(bot: any): boolean {
  if (bot.entity?.isInWater) return false;
  const pos = bot.entity?.position;
  if (!pos || typeof bot.blockAt !== 'function') return true;
  const floored = pos.floored();
  const feet = bot.blockAt(floored);
  const below = bot.blockAt(floored.offset(0, -1, 0));
  if (/water|lava/.test(feet?.name ?? '')) return false;
  return below?.boundingBox === 'block' && !/water|lava/.test(below?.name ?? '');
}

export const exploreForSkill: SkillDefinition<ExploreArgs> = {
  name: 'explore_for',
  summary:
    'explore_for {target, maxDistance?, direction?}: walk (or boat across wide water) the surface looking for a block kind (iron_ore, oak_log, sand, water, ...) or a "village" (defaults to 1536 blocks for villages, 256 otherwise; max 2048), going to a remembered place first, else outward along direction (north/south/east/west/northeast...) or in a spiral. Ends within ~40 blocks of what it found and says where. Deep underground ores are only located, not reached: mining down is a separate step.',
  args: Args,
  check(ctx, a) {
    if (!(ctx.bot as any).pathfinder) return { ok: false, cause: 'unknown', message: 'The pathfinder is not available.' };
    if (!ctx.bot.entity) return { ok: false, cause: 'unknown', message: 'The bot is not in the world.' };
    if (!resolve(ctx.bot, a.target)) {
      return { ok: false, cause: 'invalid_args', message: `"${a.target}" is not a block I can search for (use a block id such as iron_ore, oak_log, sand, water, or "village", "logs").`, fix: 'use a block name' };
    }
    return { ok: true };
  },
  async run(ctx, a): Promise<SkillOutcome> {
    const bot = ctx.bot;
    const target = resolve(bot, a.target)!;
    const places = getPlaces();
    // Things that grow or lie on the surface are looked for from the open sky: seed 20261109 went after a tree from
    // underground by its portal at y 33, through caves for ten minutes, into lava. Off a portal first (its blocks over
    // the head stop every staircase up), then a staircase up.
    const blockAtC = (x: number, y: number, z: number) => bot.blockAt(new Vec3(x, y, z)) as any;
    const feetC = () => ({ x: Math.floor(bot.entity.position.x), y: Math.floor(bot.entity.position.y + 0.01), z: Math.floor(bot.entity.position.z) });
    if (/overworld/.test(String((bot.game as any)?.dimension ?? '')) && SURFACE_TARGET.test(a.target) && !atSurface(blockAtC, feetC())) {
      const portalNear = () => Boolean(bot.findBlock({ matching: (b: any) => b.name === 'nether_portal', maxDistance: 2 }));
      const me = bot.entity.position.clone();
      for (const [dx, dz] of [[0, 3], [0, -3], [3, 0], [-3, 0]]) {
        if (!portalNear() || ctx.signal.aborted) break;
        await goTo(ctx, new goals.GoalNear(Math.floor(me.x) + dx, Math.floor(me.y), Math.floor(me.z) + dz, 1), () => 0, 6000, true);
      }
      for (const [dx, dz] of [[1, 0], [0, 1], [-1, 0], [0, -1]]) {
        if (atSurface(blockAtC, feetC()) || ctx.signal.aborted) break;
        const up = await digStairsUp(ctx, { x: bot.entity.position.x + dx * 64, z: bot.entity.position.z + dz * 64 }, 200, true);
        ctx.log(`[explore_for] dug stairs up to the sky first: ${up.stop} after ${up.steps} steps, now at y ${feetC().y}`);
      }
    }
    const start = bot.entity.position.clone();
    const evidence: string[] = [`start ${fmtPos(start)}`, `target ${target.label} (${target.names.join(', ')})`];
    const walk: Walk = { walked: 0, last: null };
    const rejected: Vec3[] = [];
    const startedAt = Date.now();
    let legs = 0;
    let okLegs = 0;
    let failedInRow = 0;
    let reach = 0;
    const headings = new Set<string>();
    const metrics = new ExploreMetricsTracker(target.label, String((bot.game as any)?.dimension ?? 'unknown'), startedAt);

    const isRejected = (p: Vec3) => rejected.some((r) => r.distanceTo(p) < 24);
    const states = stateIdsFor(bot, target.names);
    const look = async (radius: number): Promise<Vec3[]> => {
      if (target.label === 'far_spot' || !states.size) return [];
      const hits = (await findBlocksAsync(bot, states, radius, 16)).filter((p) => !isRejected(p));
      if (target.structure && target.label === 'village') {
        const me = bot.entity.position;
        for (const e of Object.values(bot.entities)) {
          if (!e?.position || (e as any).isValid === false || e.name !== 'villager') continue;
          const p = e.position.floored();
          if (p.distanceTo(me) <= radius && !isRejected(p)) hits.push(p);
        }
        hits.sort((a, b) => a.distanceTo(me) - b.distanceTo(me));
      }
      return hits;
    };
    const nearestHit = async (radius: number): Promise<Vec3 | null> => (await look(radius))[0] ?? null;
    // While walking, the pathfinder loop asks a plain yes/no once a second; the look itself runs in the background.
    let peeking = false;
    let peekSaw = false;
    const peek = (): boolean => {
      if (!peeking) {
        peeking = true;
        look(SIGHT).then((h) => { peekSaw = h.length > 0; }, () => undefined).finally(() => { peeking = false; });
      }
      return peekSaw;
    };

    const success = async (p: Vec3, how: string): Promise<SkillOutcome> => {
      const me = bot.entity.position;
      const dy = Math.round(p.y - me.y);
      const d = me.distanceTo(p.offset(0.5, 0.5, 0.5));
      try {
        await scanPlacesNow(bot, places);
      } catch {
        // memory is a convenience
      }
      places.see(target.structure ? target.label : kindOf(bot.blockAt(p)?.name ?? target.label), p, bot.blockAt(p)?.name ?? target.label, Boolean(target.structure));
      const where = `${compass(p.x - me.x, p.z - me.z)} of you, ${d.toFixed(0)} blocks away${dy <= -6 ? `, ${-dy} below you` : dy >= 6 ? `, ${dy} above you` : ''}`;
      const deep = dy <= -8 && /_ore$/.test(target.label) ? ` It is underground: explore_for only walks the surface and caves it can path into, so reaching it means mining down (a separate step, e.g. mine {block, count}).` : '';
      evidence.push(`found ${bot.blockAt(p)?.name ?? target.label} at ${fmtPos(p)}`, `walked ${walk.walked.toFixed(0)} blocks in ${legs} legs`, `end ${fmtPos(me)}`);
      const fm = metrics.emit(walk.walked, reach, 'found');
      ctx.log(`[explore_for] metrics: ${JSON.stringify(fm)}`);
      return {
        status: 'done',
        message: `Found ${target.label} at ${fmtPos(p)}, ${where} (${how}; walked ${walk.walked.toFixed(0)} blocks).${deep}`,
        evidence,
      };
    };

    const interrupted = (): SkillOutcome => ({ status: 'interrupted', cause: 'interrupted', message: `explore_for was cancelled after ${walk.walked.toFixed(0)} blocks.`, evidence });

    /** Walks toward a sighting until it is close enough to work on; null when it could not be reached. */
    const approach = async (p: Vec3): Promise<'ok' | 'aborted' | 'failed'> => {
      const me = bot.entity.position;
      if (me.distanceTo(p) <= CLOSE) return 'ok';
      const end = await walkXZ(ctx, walk, p.x + 0.5, p.z + 0.5, 8, () => false);
      if (end === 'aborted') return 'aborted';
      let flat = Math.hypot(bot.entity.position.x - p.x, bot.entity.position.z - p.z);
      if (bot.entity.position.distanceTo(p) <= CLOSE * 1.6 || flat <= 16) return 'ok';
      // A structure in sight within 64 blocks is found: the next step works its way onto it (the blaze search pillars and
      // tunnels along the fortress). Seed 7 saw its fortress 106 blocks off, could not walk to it and searched on until a
      // skeleton shot it, 2755 blocks walked.
      if (target.structure && bot.entity.position.distanceTo(p) <= 64) return 'ok';
      // In the Nether, tunnel toward what it cannot walk to, above the lava sea.
      if (/nether/.test(String((bot.game as any)?.dimension ?? ''))) {
        for (let tries = 0; tries < 4 && flat > 16 && !ctx.signal.aborted; tries++) {
          const me2 = bot.entity.position;
          const step = Math.min(32, flat);
          const tx = Math.floor(me2.x + ((p.x - me2.x) / flat) * step);
          const tz = Math.floor(me2.z + ((p.z - me2.z) / flat) * step);
          const t = await tunnelToward(ctx, { x: tx, y: Math.max(40, Math.floor(me2.y)), z: tz }, 2, 60);
          evidence.push(`tunnelled toward ${fmtPos(p)}: ${t.stop} after ${t.steps} steps`);
          if (t.steps === 0) break;
          flat = Math.hypot(bot.entity.position.x - p.x, bot.entity.position.z - p.z);
          if (target.structure && bot.entity.position.distanceTo(p) <= 64) return 'ok';
        }
        if (flat <= 16) return 'ok';
      }
      evidence.push(`could not get near ${fmtPos(p)} (${end}, ${flat.toFixed(0)} blocks away)`);
      return 'failed';
    };

    const tryHit = async (hit: Vec3 | null, how: string): Promise<SkillOutcome | null> => {
      if (!hit) return null;
      const r = await approach(hit);
      if (r === 'aborted') return interrupted();
      if (r === 'ok') return await success((await nearestHit(CLOSE * 1.6)) ?? hit, how);
      rejected.push(hit);
      return null;
    };

    // 1. Anything already loaded around the bot.
    peekSaw = false;
    const first = await tryHit(await nearestHit(SIGHT), 'already in view');
    if (first) return first;

    // 2. A stronghold estimate from locate_stronghold: walk there and dig down, since a stronghold is underground.
    const estimate = target.label === 'stronghold' ? places.getNamed('stronghold_estimate') : null;
    if (estimate) {
      evidence.push(`going to the remembered stronghold estimate at ${estimate.x} ${estimate.z}`);
      const end = await walkXZ(ctx, walk, estimate.x + 0.5, estimate.z + 0.5, 8, () => false);
      if (end === 'aborted') return interrupted();
      const sign = await digForStronghold(ctx, evidence);
      if (ctx.signal.aborted) return interrupted();
      if (sign) return await success(sign.position, 'dug down at the remembered estimate');
      evidence.push('no stronghold block seen under the estimate');
    }

    const maxDist = effectiveMaxDistance(a);

    // 3. A place the memory knows.
    // The memory is filled in the overworld only: in the Nether, stage 4 on seed 20261109 walked to an overworld coal ore's
    // coordinates and onto magma. Cap remembered hits to `maxDist` so relocating 1200 blocks never drags the bot back.
    const inOverworld = /overworld/.test(String((bot.game as any)?.dimension ?? 'overworld'));
    const remembered = (inOverworld ? places.known(target.label, start, Boolean(target.structure)) : [])
      .filter((s) => !isRejected(new Vec3(s.x, s.y, s.z)) && Math.hypot(s.x - start.x, s.z - start.z) <= maxDist)
      .slice(0, 2);
    for (const s of remembered) {
      if (ctx.signal.aborted) return interrupted();
      evidence.push(`going to remembered ${target.label} at ${s.x} ${s.y} ${s.z}`);
      ctx.log(`[explore_for] going to remembered ${target.label} at ${s.x} ${s.y} ${s.z}`);
      const here = new Vec3(s.x, s.y, s.z);
      peekSaw = false;
      const end = await walkXZ(ctx, walk, s.x + 0.5, s.z + 0.5, 12, peek);
      if (end === 'aborted') return interrupted();
      const got = await tryHit(await nearestHit(SIGHT), 'from memory');
      if (got) return got;
      // Either it is gone (someone mined it) or the way is blocked; do not trust this entry again today.
      if (end === 'arrived') places.forget(target.label, s, Boolean(target.structure));
      rejected.push(here);
    }

    // 4. Search outward.
    const cap = maxDist * WALK_BUDGET_FACTOR;
    const inNetherStart = /nether/.test(String((bot.game as any)?.dimension ?? ''));
    let waypoints: Array<{ dx: number; dz: number }>;
    let corridorAxis: CardinalDirection | null = null;
    if (inNetherStart && target.label === 'nether_fortress') {
      corridorAxis = (a.direction && ['north', 'south', 'east', 'west'].includes(a.direction)
        ? (a.direction as CardinalDirection)
        : pickBestNetherCardinalAxis((p) => bot.blockAt(p), start));
      waypoints = netherCorridorWaypoints(maxDist, corridorAxis, NETHER_SCAN_STEP);
      ctx.log(`[explore_for] Nether fortress corridor: heading ${corridorAxis} (432x432 grid, scan every ${NETHER_SCAN_STEP}m)`);
      recordTacticEvent({
        from: 'spiral',
        to: 'corridor',
        reason: corridorAxis,
        pos: [Math.round(start.x), Math.round(start.y), Math.round(start.z)],
      });
    } else {
      waypoints = searchWaypoints(maxDist, a.direction as Direction | undefined);
    }
    let chasmSkipsInRow = 0;
    let plateauLegs = 0;
    let plateauStalls = 0;
    let breakoutsWithoutGain = 0;
    let breakoutIdx = 0;
    let lastBreakoutAngle: number | null = null;
    let zeroStepStallPos: Vec3 | null = null;
    let zeroStepStalls = 0;
    let corridorAnchor = { x: start.x, z: start.z };
    const recentEnds: Array<{ x: number; z: number }> = [];
    const maxIters = maxExploreIterations(waypoints.length, corridorAxis !== null);
    for (let wi = 0; wi < maxIters; wi++) {
      if (ctx.signal.aborted) return interrupted();
      if (walk.walked > cap) break;
      if (corridorAxis && reach >= maxDist - 8) break;
      let w = waypoints[Math.min(wi, waypoints.length - 1)];
      let wx = start.x + w.dx;
      let wz = start.z + w.dz;
      // On straight Nether fortress corridors, aim ahead of current `reach` from the re-anchored lane so
      // short unsafe/chasm stops do not burn waypoints and plateau breakouts never double back into old cliffs.
      if (corridorAxis && reach < maxDist - NETHER_SCAN_STEP) {
        const nextDist = Math.min(maxDist, Math.max(NETHER_SCAN_STEP, Math.floor(reach / NETHER_SCAN_STEP + 1) * NETHER_SCAN_STEP));
        const targetXZ = corridorWaypointXZ(start, corridorAnchor, corridorAxis, nextDist);
        wx = targetXZ.x;
        wz = targetXZ.z;
        w = { dx: wx - start.x, dz: wz - start.z };
      }
      headings.add(compass(w.dx, w.dz));
      const inNether = /nether/.test(String((bot.game as any)?.dimension ?? ''));
      if (inNether && (bot.health ?? 20) < 12 && !ctx.signal.aborted) {
        const sh = await runSkill(shelterSkill, ctx, { minutes: 1.5, untilHealth: 18, open_after: true });
        if ((bot.health ?? 20) < 16 && !ctx.signal.aborted) {
          await runSkill(restSkill, ctx, { health: 18, maxSec: 60 });
        }
        ctx.log(`[explore_for] healed mid-search in Nether (${sh.status}; health ${Math.round(bot.health ?? 0)})`);
      }
      const legCrossesChasm = inNether && crossesChasm(bot, wx, wz);
      if (shouldSkipChasmLeg(inNether, legCrossesChasm, chasmSkipsInRow, 1)) {
        chasmSkipsInRow++;
        metrics.recordChasmSkip();
        recordTacticEvent({
          from: 'walk',
          to: 'skip_leg',
          reason: 'chasm',
          pos: [Math.round(bot.entity.position.x), Math.round(bot.entity.position.y), Math.round(bot.entity.position.z)],
        });
        evidence.push(`left out the leg to ${Math.floor(wx)} ${Math.floor(wz)}: it crosses a chasm`);
        ctx.log(`[explore_for] left out the leg to ${Math.floor(wx)} ${Math.floor(wz)}: it crosses a chasm`);
        continue;
      }
      chasmSkipsInRow = 0;
      legs++;
      const legOrigin = { x: bot.entity.position.x, z: bot.entity.position.z };
      peekSaw = false;
      // Walk open terrain first (4.3 m/s vs ~0.5 m/s crouching tunnel); breath_guard, ledge, and cover protect rims,
      // and the post-walk fallback below tunnels through when a ridge or cave blocks walking (seed 7).
      let end = await walkXZ(ctx, walk, wx, wz, 6, peek);
      if (end === 'aborted') return interrupted();
      // Water, a cliff or a thicket in the way: step aside at an angle (never digging), then try the point again.
      // In the Nether skip backward +/-120 turns and skip sidesteps entirely when already facing a chasm leg.
      const sidesteps = exploreSidesteps(inNether, target.label, legCrossesChasm);
      if ((end === 'stuck' || end === 'no_path' || end === 'error') && sidesteps.length) {
        recordTacticEvent({
          from: 'walk',
          to: 'sidestep',
          reason: end,
          pos: [Math.round(bot.entity.position.x), Math.round(bot.entity.position.y), Math.round(bot.entity.position.z)],
        });
      }
      for (const turn of end === 'stuck' || end === 'no_path' || end === 'error' ? sidesteps : []) {
        const me = bot.entity.position;
        const heading = Math.atan2(wz - me.z, wx - me.x) + (turn * Math.PI) / 180;
        peekSaw = false;
        const side = await walkXZ(ctx, walk, me.x + Math.cos(heading) * 40, me.z + Math.sin(heading) * 40, 6, peek);
        if (side === 'aborted') return interrupted();
        if (side === 'stopped') {
          end = 'stopped';
          break;
        }
        if (side !== 'arrived') continue;
        evidence.push(`sidestepped ${turn} degrees around an obstacle`);
        peekSaw = false;
        end = await walkXZ(ctx, walk, wx, wz, 6, peek);
        if (end === 'aborted') return interrupted();
        if (end === 'arrived' || end === 'stopped') break;
      }
      // In the Nether, tunnel on toward a leg the walks could not cover: seed 7's search stuck on leg after leg across
      // soul sand and basalt, walked 2729 blocks without reaching new ground, and never saw the fortress it had found
      // before.
      if (end !== 'arrived' && end !== 'stopped' && /nether/.test(String((bot.game as any)?.dimension ?? '')) && !ctx.signal.aborted) {
        recordTacticEvent({
          from: 'walk',
          to: 'tunnel',
          reason: end,
          pos: [Math.round(bot.entity.position.x), Math.round(bot.entity.position.y), Math.round(bot.entity.position.z)],
        });
        for (let t = 0; t < 2; t++) {
          const me2 = bot.entity.position;
          const flat = Math.hypot(wx - me2.x, wz - me2.z);
          if (flat < 12) break;
          const step = Math.min(32, flat);
          const forbidDirs = buildTunnelForbidDirs(corridorAxis, null, lastBreakoutAngle);
          const tr = await tunnelToward(ctx, { x: Math.floor(me2.x + ((wx - me2.x) / flat) * step), y: netherTunnelY(me2.y + 0.01), z: Math.floor(me2.z + ((wz - me2.z) / flat) * step) }, 2, 60, corridorAxis ? 12 : 3, forbidDirs.length ? forbidDirs : undefined);
          ctx.log(`[explore_for] corridor tunnel toward ${Math.floor(wx)},${Math.floor(wz)}: ${tr.stop} after ${tr.steps} steps (at ${Math.floor(bot.entity.position.x)},${Math.floor(bot.entity.position.y)},${Math.floor(bot.entity.position.z)})${tr.detail ? ` [${tr.detail}]` : ''}`);
          evidence.push(`tunnelled toward leg ${Math.floor(wx)} ${Math.floor(wz)}: ${tr.stop} after ${tr.steps} steps`);
          if (peek()) {
            end = 'stopped';
            break;
          }
          if (tr.steps === 0) {
            const pNow = bot.entity.position;
            if (zeroStepStallPos && pNow.distanceTo(zeroStepStallPos) <= 2) zeroStepStalls++;
            else {
              zeroStepStallPos = pNow.clone();
              zeroStepStalls = 1;
            }
            break;
          } else {
            zeroStepStalls = 0;
            zeroStepStallPos = null;
          }
        }
        if (end !== 'stopped') {
          end = await walkXZ(ctx, walk, wx, wz, 6, peek);
          if (end === 'aborted') return interrupted();
        }
      }
      const nowEnd = { x: bot.entity.position.x, z: bot.entity.position.z };
      const movedLeg = Math.hypot(nowEnd.x - legOrigin.x, nowEnd.z - legOrigin.z);
      if (end === 'arrived' || end === 'stopped' || legMadeProgress(movedLeg, nowEnd, recentEnds)) {
        okLegs++;
        failedInRow = 0;
        metrics.recordLeg(true);
      } else {
        failedInRow++;
        metrics.recordLeg(false);
        evidence.push(`leg to ${Math.floor(wx)} ${Math.floor(wz)} ended: ${end}`);
      }
      recentEnds.push(nowEnd);
      if (recentEnds.length > 8) recentEnds.shift();
      const prevReach = reach;
      reach = Math.max(reach, Math.hypot(bot.entity.position.x - start.x, bot.entity.position.z - start.z));
      if (target.label === 'far_spot' && reach >= maxDist - 32) {
        for (let shore = 0; shore < 6 && !isDrySolidSpot(bot) && !ctx.signal.aborted; shore++) {
          const cur = bot.entity.position;
          const dist = Math.hypot(cur.x - start.x, cur.z - start.z) || 1;
          const ux = (cur.x - start.x) / dist;
          const uz = (cur.z - start.z) / dist;
          const endShore = await walkXZ(ctx, walk, cur.x + ux * 96, cur.z + uz * 96, 6, () => isDrySolidSpot(bot));
          if (endShore === 'aborted') return interrupted();
        }
        const me = bot.entity.position;
        reach = Math.max(reach, Math.hypot(me.x - start.x, me.z - start.z));
        evidence.push(`reached ${Math.round(reach)}m from start at ${fmtPos(me)} in ${legs} legs`);
        return {
          status: 'done',
          message: `Walked ${Math.round(reach)} blocks (${compass(me.x - start.x, me.z - start.z)}) to ${fmtPos(me)}.`,
          evidence,
        };
      }
      let ranBreakout = false;
      plateauLegs = reach <= prevReach + 8 ? plateauLegs + 1 : 0;
      if (zeroStepStalls >= 2) plateauLegs = Math.max(plateauLegs, 4);
      if (end !== 'stopped' && shouldBreakNetherPlateau(inNether, legs, plateauLegs, reach, maxDist) && !ctx.signal.aborted) {
        ranBreakout = true;
        zeroStepStalls = 0;
        zeroStepStallPos = null;
        const beforeBreak = bot.entity.position.clone();
        const prevReachBeforeBreak = reach;
        const dirs = [0, Math.PI / 2, Math.PI, -Math.PI / 2];
        const ordered = breakoutAngles(breakoutIdx, corridorAxis, lastBreakoutAngle);
        const safeAngles = ordered.filter((a) => !crossesChasm(bot, beforeBreak.x + Math.cos(a) * 20, beforeBreak.z + Math.sin(a) * 20));
        // Prefer land/non-chasm directions only; do not radiate `+`/`T` bridges across multiple chasm directions from one spot.
        const tryAngles = safeAngles.length ? safeAngles : ordered.slice(0, 1);
        recordTacticEvent({
          from: 'walk',
          to: 'breakout',
          reason: 'plateau',
          pos: [Math.round(beforeBreak.x), Math.round(beforeBreak.y), Math.round(beforeBreak.z)],
        });
        let gainedReach = false;
        let bestMoved = 0;
        let lastTriedIdx = breakoutIdx;
        for (const baseAngle of tryAngles) {
          if (ctx.signal.aborted || end === 'stopped') break;
          lastTriedIdx = dirs.indexOf(baseAngle);
          const ux = Math.cos(baseAngle);
          const uz = Math.sin(baseAngle);
          const dirStart = bot.entity.position.clone();
          ctx.log(`[explore_for] breaking out of Nether plateau (${reach.toFixed(0)}m after ${legs} legs) along ${compass(ux, uz)}`);
          for (let seg = 0; seg < 6 && !ctx.signal.aborted; seg++) {
            const mp = bot.entity.position.clone();
            if (seg > 0 && crossesChasm(bot, mp.x + ux * 12, mp.z + uz * 12)) break;
            const forbidDirs = buildTunnelForbidDirs(corridorAxis, baseAngle, lastBreakoutAngle);
            const tr = await tunnelToward(ctx, { x: Math.floor(mp.x + ux * 32), y: netherTunnelY(mp.y + 0.01), z: Math.floor(mp.z + uz * 32) }, 2, 60, corridorAxis ? 12 : 3, forbidDirs);
            ctx.log(`[explore_for] plateau breakout seg ${seg + 1} (${compass(ux, uz)}): ${tr.stop} after ${tr.steps} steps (at ${Math.floor(bot.entity.position.x)},${Math.floor(bot.entity.position.y)},${Math.floor(bot.entity.position.z)})${tr.detail ? ` [${tr.detail}]` : ''}`);
            evidence.push(`plateau breakout seg ${seg + 1}: ${tr.stop} after ${tr.steps} steps`);
            reach = Math.max(reach, Math.hypot(bot.entity.position.x - start.x, bot.entity.position.z - start.z));
            if (peek()) {
              end = 'stopped';
              break;
            }
            if (tr.steps === 0 || tr.stop === 'stuck' || bot.entity.position.distanceTo(mp) < 2) break;
          }
          const dirMoved = Math.hypot(bot.entity.position.x - dirStart.x, bot.entity.position.z - dirStart.z);
          bestMoved = Math.max(bestMoved, dirMoved);
          if (reach > prevReachBeforeBreak + 4) {
            gainedReach = true;
            break;
          }
          if (dirMoved >= 8) break;
        }
        let breakMoved = Math.max(bestMoved, Math.hypot(bot.entity.position.x - beforeBreak.x, bot.entity.position.z - beforeBreak.z));
        let verticalMoved = 0;
        if (end !== 'stopped' && shouldTryVerticalBreakout(inNether, breakMoved) && !ctx.signal.aborted) {
          const { up, down } = verticalBreakoutTargetY(bot.entity.position.y);
          const escapeAngle = ordered[0] ?? 0;
          const vStart = bot.entity.position.clone();
          recordTacticEvent({
            from: 'breakout',
            to: 'vertical_breakout',
            reason: 'lava_pocket',
            pos: [Math.round(vStart.x), Math.round(vStart.y), Math.round(vStart.z)],
          });
          if (up !== null) {
            const toward = { x: Math.floor(vStart.x + Math.cos(escapeAngle) * 16), z: Math.floor(vStart.z + Math.sin(escapeAngle) * 16) };
            const ur = await digStairsUp(ctx, toward, 20, false, false, up);
            verticalMoved = Math.max(verticalMoved, Math.abs(bot.entity.position.y - vStart.y));
            ctx.log(`[explore_for] vertical breakout up to y=${up}: ${ur.stop} after ${ur.steps} steps (at ${Math.floor(bot.entity.position.x)},${Math.floor(bot.entity.position.y)},${Math.floor(bot.entity.position.z)})${ur.detail ? ` [${ur.detail}]` : ''}`);
            evidence.push(`vertical breakout up to y=${up}: ${ur.stop} after ${ur.steps} steps`);
            if (peek()) end = 'stopped';
          }
          if (end !== 'stopped' && verticalMoved < 4 && down !== null && !ctx.signal.aborted) {
            const dStart = bot.entity.position.clone();
            const dr = await runSkill(descendSkill, ctx, { y: down, useBest: true });
            verticalMoved = Math.max(verticalMoved, Math.abs(bot.entity.position.y - dStart.y));
            ctx.log(`[explore_for] vertical breakout down to y=${down}: ${dr.status} (at ${Math.floor(bot.entity.position.x)},${Math.floor(bot.entity.position.y)},${Math.floor(bot.entity.position.z)}) [${dr.message}]`);
            evidence.push(`vertical breakout down to y=${down}: ${dr.status}`);
            if (peek()) end = 'stopped';
          }
          reach = Math.max(reach, Math.hypot(bot.entity.position.x - start.x, bot.entity.position.z - start.z));
          breakMoved = Math.max(breakMoved, Math.hypot(bot.entity.position.x - beforeBreak.x, bot.entity.position.z - beforeBreak.z));
          if (reach > prevReachBeforeBreak + 4) gainedReach = true;
        }
        if (breakMoved >= 8 && verticalMoved < 4) lastBreakoutAngle = dirs[lastTriedIdx] ?? null;
        if (corridorAxis && (breakMoved >= 8 || verticalMoved >= 4)) {
          const updated = reanchorCorridor(corridorAnchor, bot.entity.position, corridorAxis);
          if (updated.x !== corridorAnchor.x || updated.z !== corridorAnchor.z) {
            corridorAnchor = updated;
            ctx.log(`[explore_for] re-anchored ${corridorAxis} corridor lane to (${Math.round(corridorAnchor.x)}, ${Math.round(corridorAnchor.z)})`);
          }
        }
        breakoutIdx = nextBreakoutIdx(lastTriedIdx, breakMoved >= 8 && gainedReach, dirs.length);
        if (breakMoved >= 8 && gainedReach) {
          okLegs++;
          failedInRow = 0;
          plateauStalls = 0;
          breakoutsWithoutGain = 0;
          metrics.recordBreakout(true);
        } else {
          if (verticalMoved >= 4) {
            okLegs++;
            failedInRow = 0;
          }
          breakoutsWithoutGain++;
          metrics.recordBreakout(false);
        }
        plateauLegs = 0;
      }
      if (!ranBreakout) plateauStalls = reach > prevReach + 8 ? 0 : plateauStalls + 1;
      metrics.emit(walk.walked, reach);
      const maxFailed = inNether ? 24 : MAX_FAILED_LEGS;
      if (failedInRow >= maxFailed || shouldAbortNetherStall(inNether, plateauStalls, breakoutsWithoutGain)) break;
      if (inNether && target.structure && Date.now() - startedAt >= 900_000) {
        evidence.push(`stopped Nether ${target.label} search after 15 min so hub-travel can try another quadrant`);
        break;
      }
      try {
        await scanPlacesNow(bot, places);
      } catch {
        // ignore
      }
      const got = await tryHit(await nearestHit(SIGHT), end === 'stopped' ? 'seen while walking' : 'seen after a leg');
      if (got) return got;
    }

    const searched = a.direction ? `heading ${a.direction}` : `in a spiral (${[...headings].join(', ') || 'no leg completed'})`;
    const finalMetrics = metrics.emit(walk.walked, reach, okLegs === 0 && legs > 0 ? 'unreachable' : 'not_found_nearby');
    ctx.log(`[explore_for] metrics: ${JSON.stringify(finalMetrics)}`);
    evidence.push(`walked ${walk.walked.toFixed(0)} blocks in ${legs} legs (${okLegs} completed)`, `seconds ${Math.round((Date.now() - startedAt) / 1000)}`);
    if (okLegs === 0 && legs > 0) {
      return {
        status: 'failed',
        cause: 'unreachable',
        message: `Could not walk anywhere to look for ${target.label}: ${failedInRow} legs in a row had no path or made no progress.`,
        fix: 'try a different direction, or clear a way out (water, cliffs and lava are avoided)',
        evidence,
      };
    }
    return {
      status: 'failed',
      cause: 'not_found_nearby',
      message: `No ${target.label} found: searched ${searched}, up to about ${Math.round(reach)} blocks from the start (limit ${maxDist}), walking ${walk.walked.toFixed(0)} blocks.${failedInRow >= MAX_FAILED_LEGS ? ' The search stopped early because the way was blocked.' : ''} It may be underground (only surface and cave ground is searched).`,
      fix: a.direction ? 'try another direction or a larger maxDistance' : 'try a direction, a larger maxDistance, or a different place',
      evidence,
    };
  },
};
