import type { Bot } from 'mineflayer';
import { Vec3 } from 'vec3';
import type { SkillContext } from './contract.js';
import { pickUpDrops } from './collect_drops.js';
import { equipFastest } from './dig_stairs.js';
import { digWithTimeout } from '../utils/bot_timeout.js';

/**
 * Unified placed-station tracker for portable utility stations:
 * `crafting_table`, `furnace` / `smoker` / `blast_furnace`, and `*_bed`.
 *
 * Per-bot ownership is stored in a WeakMap so pre-existing village/base stations are
 * never dismantled while self-placed stations are reused nearby and recovered before leaving.
 */

export type PortableStationKind = 'crafting_table' | 'furnace' | 'smoker' | 'blast_furnace' | 'bed';

export interface TrackedStation {
  kind: PortableStationKind;
  blockName: string;
  pos: Vec3;
  placedAtMs: number;
}

const RAW_FOOD_SET = new Set(['beef', 'porkchop', 'mutton', 'chicken', 'rabbit', 'cod', 'salmon', 'potato', 'kelp']);
const RAW_ORE_SET = new Set(['raw_iron', 'raw_gold', 'raw_copper', 'iron_ore', 'gold_ore', 'copper_ore']);

export function stationKindOf(name: string): PortableStationKind | null {
  if (name === 'crafting_table') return 'crafting_table';
  if (name === 'furnace' || name === 'smoker' || name === 'blast_furnace') return name;
  if (/_bed$/.test(name)) return 'bed';
  return null;
}

const placedByBot = new WeakMap<object, TrackedStation[]>();

function listFor(bot: object): TrackedStation[] {
  let list = placedByBot.get(bot);
  if (!list) {
    list = [];
    placedByBot.set(bot, list);
  }
  return list;
}

/** Records a self-placed portable station for later reuse and recovery. */
export function recordPlacedStation(bot: object, blockName: string, pos: { x: number; y: number; z: number }): TrackedStation | null {
  const kind = stationKindOf(blockName);
  if (!kind) return null;
  const list = listFor(bot);
  const p = new Vec3(Math.floor(pos.x), Math.floor(pos.y), Math.floor(pos.z));
  const existing = list.find((s) => s.pos.x === p.x && s.pos.y === p.y && s.pos.z === p.z && s.kind === kind);
  if (existing) return existing;
  const entry: TrackedStation = { kind, blockName, pos: p, placedAtMs: Date.now() };
  list.push(entry);
  return entry;
}

export function getTrackedStations(bot: object, kind?: PortableStationKind): TrackedStation[] {
  const list = listFor(bot);
  return kind ? list.filter((s) => s.kind === kind) : [...list];
}

export function forgetTrackedStation(bot: object, pos: { x: number; y: number; z: number }): void {
  const list = listFor(bot);
  const x = Math.floor(pos.x);
  const y = Math.floor(pos.y);
  const z = Math.floor(pos.z);
  for (let i = list.length - 1; i >= 0; i--) {
    if (list[i].pos.x === x && list[i].pos.y === y && list[i].pos.z === z) list.splice(i, 1);
  }
}

/** Returns the nearest still-present tracked station of `kind` within `maxDist`, pruning stale entries. */
export function findReusableTrackedStation(bot: Bot, kind: PortableStationKind, maxDist = 24): TrackedStation | null {
  const me = bot.entity?.position;
  if (!me) return null;
  const list = listFor(bot);
  let best: { entry: TrackedStation; dist: number } | null = null;
  for (let i = list.length - 1; i >= 0; i--) {
    const entry = list[i];
    if (entry.kind !== kind) continue;
    const live = bot.blockAt(entry.pos);
    if (!live || stationKindOf(live.name) !== kind) {
      list.splice(i, 1);
      continue;
    }
    const dist = me.distanceTo(entry.pos);
    if (dist <= maxDist && (!best || dist < best.dist)) best = { entry, dist };
  }
  return best?.entry ?? null;
}

/**
 * Pure decision helper matching `shouldRecoverPlacedFurnace` semantics across all portable stations:
 * - `furnace`/`smoker`/`blast_furnace`: recover when done and no sibling raw food/ore inputs remain.
 * - `crafting_table`: recover when done crafting.
 * - `bed`: recover when done sleeping through the night.
 */
export function shouldRecoverStation(
  blockName: string,
  status: string,
  inv: Record<string, number>,
  currentInput?: string,
): boolean {
  const kind = stationKindOf(blockName);
  if (!kind || status !== 'done') return false;
  if (kind === 'furnace' || kind === 'smoker' || kind === 'blast_furnace') {
    if (currentInput && RAW_FOOD_SET.has(currentInput)) {
      return !Object.entries(inv).some(([k, v]) => RAW_FOOD_SET.has(k) && v > 0);
    }
    if (currentInput && RAW_ORE_SET.has(currentInput)) {
      return !Object.entries(inv).some(([k, v]) => RAW_ORE_SET.has(k) && v > 0);
    }
  }
  return true;
}

/** Breaks a self-placed station, collects its dropped item, and removes it from the tracker if gone. */
export async function recoverTrackedStation(
  ctx: SkillContext,
  pos: { x: number; y: number; z: number },
  blockName: string,
  evidence: string[],
): Promise<boolean> {
  const bot = ctx.bot;
  const atPos = new Vec3(Math.floor(pos.x), Math.floor(pos.y), Math.floor(pos.z));
  const kind = stationKindOf(blockName);
  if (!kind || ctx.signal.aborted) return false;
  try {
    const live = bot.blockAt(atPos);
    if (!live || stationKindOf(live.name) !== kind) {
      forgetTrackedStation(bot, atPos);
      return false;
    }
    await equipFastest(bot, live).catch(() => undefined);
    await digWithTimeout(bot, live, true);
    await pickUpDrops(ctx, {
      radius: 4,
      around: atPos.offset(0.5, 0.5, 0.5),
      wanted: (n: string) => stationKindOf(n) === kind,
      windowMs: 3000,
    }).catch(() => undefined);
    const stillThere = bot.blockAt(atPos);
    const broken = !stillThere || stationKindOf(stillThere.name) !== kind;
    if (broken) forgetTrackedStation(bot, atPos);
    const hasNow = bot.inventory.items().some((i) => stationKindOf(i.name) === kind);
    evidence.push(`recovered ${blockName}: ${hasNow ? 'in the bag' : 'not picked up'}`);
    return broken;
  } catch {
    return false;
  }
}

/** Recovers all tracked portable stations within `maxDist` blocks before leaving an area. */
export async function recoverNearbyTrackedStations(
  ctx: SkillContext,
  maxDist = 12,
  evidence: string[] = [],
  kinds?: readonly PortableStationKind[],
): Promise<string[]> {
  const bot = ctx.bot;
  const me = bot.entity?.position;
  if (!me || ctx.signal.aborted) return [];
  const recovered: string[] = [];
  const candidates = getTrackedStations(bot).filter(
    (s) => me.distanceTo(s.pos) <= maxDist && (!kinds || kinds.includes(s.kind)),
  );
  for (const s of candidates) {
    if (ctx.signal.aborted) break;
    if (await recoverTrackedStation(ctx, s.pos, s.blockName, evidence)) {
      recovered.push(s.blockName);
    }
  }
  return recovered;
}
